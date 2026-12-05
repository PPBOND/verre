use std::{
    collections::HashMap,
    fs::{self, Metadata, OpenOptions},
    io::Read,
    path::{Component, Path, PathBuf},
};

use verre_proto::{Item, ItemKind, ToolContent, ToolKind, ToolStatus};

pub(crate) fn created_files(cwd: &Path, items: &[Item]) -> Vec<(PathBuf, String)> {
    let mut created = HashMap::new();
    for item in items {
        let ItemKind::ToolCall(tool) = &item.kind else {
            continue;
        };
        if tool.kind != ToolKind::Edit || tool.status != ToolStatus::Completed {
            continue;
        }
        for content in &tool.content {
            let ToolContent::Diff {
                path,
                old_text,
                new_text,
                unified,
                created: added,
            } = content
            else {
                continue;
            };
            let Some(path) = relative_file(cwd, Path::new(path)) else {
                continue;
            };
            let previous = created.remove(&path);
            if unified.is_none()
                && (*added == Some(true)
                    || previous.is_some_and(|text| Some(text) == old_text.as_deref()))
            {
                if let Some(text) = new_text.as_deref() {
                    created.insert(path, text);
                }
            }
        }
    }
    created
        .into_iter()
        .map(|(path, text)| (path, text.to_owned()))
        .collect()
}

fn relative_file(cwd: &Path, path: &Path) -> Option<PathBuf> {
    let path = if path.is_absolute() {
        path.strip_prefix(cwd).ok()?
    } else {
        path
    };
    let mut relative = PathBuf::new();
    for component in path.components() {
        let Component::Normal(part) = component else {
            return None;
        };
        let name = part.to_str()?;
        if name.contains(':') || protected_component(name) {
            return None;
        }
        relative.push(part);
    }
    (!relative.as_os_str().is_empty()).then_some(relative)
}

fn protected_component(name: &str) -> bool {
    [
        ".git", ".verre", ".vetro", ".codex", ".claude", ".gemini", ".agents", ".kiro", ".cursor",
        ".config", "AppData",
    ]
    .iter()
    .any(|protected| name.eq_ignore_ascii_case(protected))
}

pub(crate) fn recycle_files(
    root: &Path,
    files: Vec<(PathBuf, String)>,
    protected: &[PathBuf],
) -> usize {
    let Ok(root) = fs::canonicalize(root).map(crate::files::display_path) else {
        return 0;
    };
    if root
        .iter()
        .filter_map(|part| part.to_str())
        .any(protected_component)
    {
        return 0;
    }
    files
        .into_iter()
        .filter(|(relative, _)| {
            !protected
                .iter()
                .any(|store| root.join(relative).starts_with(store))
        })
        .filter_map(|(relative, expected)| unchanged_file(&root, &relative, expected.as_bytes()))
        .filter(|path| trash::delete(path).is_err())
        .count()
}

fn unchanged_file(root: &Path, relative: &Path, expected: &[u8]) -> Option<PathBuf> {
    let mut path = root.to_path_buf();
    for component in relative_file(root, relative)?.components() {
        path.push(component);
        let metadata = fs::symlink_metadata(&path).ok()?;
        if is_link(&metadata) {
            return None;
        }
    }
    let metadata = fs::symlink_metadata(&path).ok()?;
    if !metadata.is_file() || metadata.len() != expected.len() as u64 {
        return None;
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let mut file = options.open(&path).ok()?;
    let opened = file.metadata().ok()?;
    if !opened.is_file() || is_link(&opened) || opened.len() != metadata.len() {
        return None;
    }
    let mut buffer = [0; 8192];
    for chunk in expected.chunks(buffer.len()) {
        let target = &mut buffer[..chunk.len()];
        file.read_exact(target).ok()?;
        if target != chunk {
            return None;
        }
    }
    (file.read(&mut buffer[..1]).ok()? == 0).then_some(path)
}

fn is_link(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

#[cfg(test)]
mod tests {
    use super::*;
    use verre_proto::ToolCall;

    #[test]
    fn requires_explicit_creation_and_a_known_final_snapshot() {
        let file = |path: &str, old: Option<&str>, new: &str, created: bool| ToolContent::Diff {
            path: path.into(),
            old_text: old.map(str::to_owned),
            new_text: Some(new.into()),
            unified: None,
            created: created.then_some(true),
        };
        let items = [Item {
            id: "changes".into(),
            ordinal: 1,
            ts: None,
            turn_id: None,
            kind: ItemKind::ToolCall(ToolCall {
                call_id: "changes".into(),
                kind: ToolKind::Edit,
                name: None,
                title: "Edit files".into(),
                status: ToolStatus::Completed,
                input: None,
                output: None,
                content: vec![
                    file("existing.txt", None, "new", false),
                    file("changed.txt", None, "added", true),
                    file("changed.txt", None, "incomplete change", false),
                    file("created.txt", None, "added", true),
                    file("created.txt", Some("added"), "complete update", false),
                ],
                locations: Vec::new(),
                child_thread_ids: Vec::new(),
            }),
        }];
        assert_eq!(
            created_files(Path::new("workspace"), &items),
            [(PathBuf::from("created.txt"), "complete update".into())]
        );
    }

    #[test]
    fn only_unchanged_regular_workspace_files_are_eligible() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let file = Path::new("report.txt");
        fs::write(root.join(file), "generated").unwrap();
        assert_eq!(
            unchanged_file(root, file, b"generated"),
            Some(root.join(file))
        );
        assert!(unchanged_file(root, file, b"user edit").is_none());
        assert!(unchanged_file(root, Path::new("../report.txt"), b"generated").is_none());
        assert!(relative_file(root, Path::new(".codex/sessions/log")).is_none());
        assert!(relative_file(root, Path::new(".git/config")).is_none());

        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            fs::write(outside.path().join(file), "generated").unwrap();
            std::os::unix::fs::symlink(outside.path(), root.join("link")).unwrap();
            assert!(unchanged_file(root, Path::new("link/report.txt"), b"generated").is_none());
        }
    }
}
