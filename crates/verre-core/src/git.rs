//! Read-only Git history, graph and blame, computed in-process with gitoxide.
//!
//! Nothing here starts the git binary. Repositories open with their own and the user's
//! configuration only: no system configuration (finding it on Windows runs git), no include
//! files, and no `GIT_*` overrides. Walks are cached per repository and dropped when the refs
//! they started from change or after `IDLE` without use, which also releases the pack and
//! commit-graph files they map.

mod blame;
mod commit;
mod file_log;
mod graph;
mod log;
mod rename;
#[cfg(test)]
mod tests;

use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard, PoisonError,
    },
    time::{Duration, Instant},
};

use gix::{
    bstr::{BStr, ByteSlice},
    ObjectId,
};
use verre_agent_api::Result;
use verre_proto::rpc::{
    GitBlameParams, GitBlameResult, GitCommitParams, GitCommitResult, GitCommitSummary,
    GitLogParams, GitLogResult, GitRefLabel,
};

use crate::{bad_request, files, internal};

/// Unused walks are dropped after this long.
pub(crate) const IDLE: Duration = Duration::from_secs(30);
const OBJECT_CACHE_BYTES: usize = 8 * 1024 * 1024;
const WALKS: usize = 4;
const BLAMES: usize = 8;

pub(crate) struct Repo {
    repo: gix::Repository,
    root: PathBuf,
}

impl Repo {
    /// Opens the work tree that contains `cwd`; `None` outside a work tree or in a bare repository.
    pub(crate) fn open(cwd: &Path) -> Result<Option<Self>> {
        let cwd = files::directory(cwd)?;
        let options = open_options();
        let Ok(shared) = gix::ThreadSafeRepository::discover_opts(
            &cwd,
            gix::discover::upwards::Options::default(),
            gix::sec::trust::Mapping {
                full: options.clone(),
                reduced: options,
            },
        ) else {
            return Ok(None);
        };
        let Some(root) = shared.work_dir() else {
            return Ok(None);
        };
        let root = files::normalize(root);
        if !cwd.starts_with(&root) {
            return Err(bad_request("Git work tree does not contain the workspace"));
        }
        let mut repo = shared.to_thread_local();
        repo.object_cache_size_if_unset(OBJECT_CACHE_BYTES);
        Ok(Some(Self { repo, root }))
    }

    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    fn key(&self, parts: &[&[u8]]) -> String {
        let mut key = self.repo.git_dir().to_string_lossy().into_owned();
        for part in parts {
            key.push('\0');
            key.push_str(&String::from_utf8_lossy(part));
        }
        key
    }

    fn head(&self) -> Result<Option<ObjectId>> {
        Ok(self
            .repo
            .head()
            .map_err(internal)?
            .id()
            .map(|id| id.detach()))
    }
}

fn open_options() -> gix::open::Options {
    use gix::open::permissions::{Attributes, Config, Environment};
    let mut env = Environment::isolated();
    env.home = gix::sec::Permission::Allow;
    env.xdg_config_home = gix::sec::Permission::Allow;
    gix::open::Options::default().permissions(gix::open::Permissions {
        env,
        config: Config {
            git_binary: false,
            system: false,
            git: true,
            user: true,
            env: false,
            includes: false,
        },
        attributes: Attributes {
            git_binary: false,
            system: false,
            git: true,
        },
    })
}

/// A repository path from the client, checked like the other work tree requests.
fn repo_path(raw: &str) -> Result<String> {
    let path = crate::workspace::relative_path(raw)?;
    Ok(crate::workspace::preview_relative(&path))
}

fn summary(repo: &gix::Repository, id: ObjectId, refs: &[GitRefLabel]) -> Result<GitCommitSummary> {
    let commit = repo.find_commit(id).map_err(internal)?;
    let decoded = commit.decode().map_err(internal)?;
    let author = decoded.author().map_err(internal)?.trim();
    Ok(GitCommitSummary {
        id: id.to_string(),
        parents: decoded.parents().map(|parent| parent.to_string()).collect(),
        subject: decoded.message().summary().to_str_lossy().into_owned(),
        author_name: author.name.to_str_lossy().into_owned(),
        author_email: author.email.to_str_lossy().into_owned(),
        author_time: author.seconds(),
        refs: refs.to_vec(),
        path: None,
    })
}

fn parse_id(repo: &gix::Repository, raw: &str) -> Result<ObjectId> {
    let id =
        ObjectId::from_hex(raw.as_bytes()).map_err(|_| bad_request("Expected a full commit id"))?;
    if id.kind() != repo.object_hash() {
        return Err(bad_request("Expected a full commit id"));
    }
    Ok(id)
}

fn is_binary(data: &[u8]) -> bool {
    data[..data.len().min(8000)].contains(&0)
}

fn lines(data: &[u8]) -> u32 {
    let breaks = memchr::memchr_iter(b'\n', data).count();
    (breaks + usize::from(!data.is_empty() && !data.ends_with(b"\n"))) as u32
}

fn bstr(text: &str) -> &BStr {
    text.as_bytes().as_bstr()
}

struct Slot<T> {
    key: String,
    value: Arc<Mutex<T>>,
    used: Instant,
}

/// A few cached values, most recently used first. Lookups are linear: there are at most eight.
struct Lru<T> {
    slots: VecDeque<Slot<T>>,
    capacity: usize,
}

impl<T> Lru<T> {
    fn new(capacity: usize) -> Self {
        Self {
            slots: VecDeque::with_capacity(capacity),
            capacity,
        }
    }

    fn get(&mut self, key: &str) -> Option<Arc<Mutex<T>>> {
        let index = self.slots.iter().position(|slot| slot.key == key)?;
        let mut slot = self.slots.remove(index)?;
        slot.used = Instant::now();
        let value = slot.value.clone();
        self.slots.push_front(slot);
        Some(value)
    }

    fn insert(&mut self, key: String, value: T) -> Arc<Mutex<T>> {
        self.slots.retain(|slot| slot.key != key);
        self.slots.truncate(self.capacity - 1);
        let value = Arc::new(Mutex::new(value));
        self.slots.push_front(Slot {
            key,
            value: value.clone(),
            used: Instant::now(),
        });
        value
    }

    fn remove_idle(&mut self, now: Instant) {
        self.slots
            .retain(|slot| now.duration_since(slot.used) < IDLE);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(crate) struct Caches {
    logs: Mutex<Lru<log::Walk>>,
    file_logs: Mutex<Lru<file_log::Walk>>,
    blames: Mutex<Lru<blame::Cached>>,
    sweeping: AtomicBool,
}

impl Default for Caches {
    fn default() -> Self {
        Self {
            logs: Mutex::new(Lru::new(WALKS)),
            file_logs: Mutex::new(Lru::new(WALKS)),
            blames: Mutex::new(Lru::new(BLAMES)),
            sweeping: AtomicBool::new(false),
        }
    }
}

impl Caches {
    pub(crate) fn log(&self, repo: &Repo, params: &GitLogParams) -> Result<GitLogResult> {
        let count = (params.count as usize).min(log::PAGE_LIMIT);
        let start = params.start as usize;
        match &params.path {
            Some(path) => {
                let path = repo_path(path)?;
                let head = repo.head()?;
                let key = repo.key(&[b"file", path.as_bytes()]);
                let walk = self.cached(
                    &self.file_logs,
                    key,
                    |walk| walk.head == head,
                    || file_log::Walk::new(repo, head, path.clone()),
                )?;
                let mut walk = lock(&walk);
                walk.page(repo, start, count)
            }
            None => {
                let scope = params.scope.unwrap_or_default();
                let snapshot = log::snapshot(&repo.repo, scope)?;
                let key = repo.key(&[b"log", &[scope as u8]]);
                let walk = self.cached(
                    &self.logs,
                    key,
                    |walk| walk.snapshot == snapshot,
                    || log::Walk::new(&repo.repo, scope, snapshot.clone()),
                )?;
                let mut walk = lock(&walk);
                walk.page(&repo.repo, start, count)
            }
        }
    }

    pub(crate) fn blame(&self, repo: &Repo, params: &GitBlameParams) -> Result<GitBlameResult> {
        let path = repo_path(&params.path)?;
        let file = blame::File::read(repo, &path)?;
        let key = repo.key(&[b"blame", path.as_bytes()]);
        let cached = self.cached(
            &self.blames,
            key,
            |cached| cached.snapshot == file.snapshot,
            || Ok(blame::Cached::new(&file)),
        )?;
        let mut cached = lock(&cached);
        cached.lines(repo, &file, params.start_line, params.end_line)
    }

    pub(crate) fn commit(&self, repo: &Repo, params: &GitCommitParams) -> Result<GitCommitResult> {
        commit::detail(&repo.repo, parse_id(&repo.repo, &params.id)?)
    }

    /// Returns the cached value for `key` when `fresh` accepts it, else builds a new one without
    /// holding the cache lock, since a first walk can take a while.
    fn cached<T>(
        &self,
        cache: &Mutex<Lru<T>>,
        key: String,
        fresh: impl Fn(&T) -> bool,
        build: impl FnOnce() -> Result<T>,
    ) -> Result<Arc<Mutex<T>>> {
        let existing = lock(cache).get(&key);
        if let Some(value) = existing {
            if fresh(&lock(&value)) {
                return Ok(value);
            }
        }
        let value = build()?;
        Ok(lock(cache).insert(key, value))
    }

    /// Whether the caller should start a sweeper; only one runs at a time.
    pub(crate) fn start_sweeper(&self) -> bool {
        !self.sweeping.swap(true, Ordering::AcqRel)
    }

    /// Drops idle walks; returns whether the sweeper should keep running.
    pub(crate) fn sweep(&self) -> bool {
        let now = Instant::now();
        lock(&self.file_logs).remove_idle(now);
        lock(&self.blames).remove_idle(now);
        let mut logs = lock(&self.logs);
        logs.remove_idle(now);
        let busy = !logs.slots.is_empty()
            || !lock(&self.file_logs).slots.is_empty()
            || !lock(&self.blames).slots.is_empty();
        if !busy {
            self.sweeping.store(false, Ordering::Release);
        }
        busy
    }
}
