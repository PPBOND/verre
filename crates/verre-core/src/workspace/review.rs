use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use verre_agent_api::Result;
use verre_proto::rpc::{
    FilePreviewContent, FileReview, GitReviewResult, GitReviewRow, GitReviewRowKind as Kind,
    ReviewSide,
};

use super::{
    contained_path, has_git_component, preview_relative, read_file, relative_path, Repository,
    TEXT_LIMIT,
};
use crate::bad_request;

const ROW_LIMIT: usize = 12_000;

pub(crate) fn file_snapshot(content: &FilePreviewContent) -> Option<FileReview> {
    let FilePreviewContent::Text {
        text, truncated, ..
    } = content
    else {
        return None;
    };
    let mut last_line = text.lines().count();
    if *truncated && !text.ends_with('\n') {
        last_line = last_line.saturating_sub(1);
    } else if !truncated && text.is_empty() {
        last_line = 1;
    }
    Some(FileReview {
        snapshot: fingerprint(&[
            if *truncated { b"prefix" } else { b"text" },
            text.as_bytes(),
        ]),
        last_line: last_line as u32,
        notes: Vec::new(),
    })
}

pub(crate) fn fingerprint(parts: &[&[u8]]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part);
    }
    format!("{:x}", hash.finalize())
}

pub(crate) fn tree_directory(root: &Path, raw: &str) -> Result<PathBuf> {
    let path = if raw.is_empty() {
        root.to_owned()
    } else {
        contained_path(root, &relative_path(raw)?)?
    };
    if !path.is_dir() || path.strip_prefix(root).is_ok_and(has_git_component) {
        return Err(bad_request("Expected a workspace directory"));
    }
    Ok(path)
}

fn checked_path(root: &Path, raw: &str) -> Result<(String, PathBuf)> {
    let path = relative_path(raw)?;
    let resolved = contained_path(root, &path)?;
    if resolved.strip_prefix(root).is_ok_and(has_git_component) || resolved.is_dir() {
        return Err(bad_request("Expected a work tree file"));
    }
    Ok((preview_relative(&path), resolved))
}

impl Repository {
    pub(crate) async fn review(mut self, raw: &str, old: Option<&str>) -> Result<GitReviewResult> {
        let (path, _) = checked_path(self.root(), raw)?;
        let old = old
            .map(|raw| checked_path(self.root(), raw).map(|(path, _)| path))
            .transpose()?;
        self.disable_filters().await?;
        let base = match self.head().await? {
            Some(head) => head,
            None => self.empty_tree().await?,
        };
        let mut paths = vec![path.as_str()];
        if let Some(old) = old.as_deref() {
            let rename = self
                .run(
                    &[
                        "diff",
                        "--cached",
                        "--name-status",
                        "-z",
                        "--find-renames",
                        "--no-ext-diff",
                        "--no-textconv",
                        base.line(),
                        "--",
                        old,
                        &path,
                    ],
                    TEXT_LIMIT,
                )
                .await?;
            let matches = rename.is_some_and(|output| {
                let mut fields = output.data.split(|byte| *byte == 0);
                fields
                    .next()
                    .is_some_and(|status| status.starts_with(b"R") || status.starts_with(b"C"))
                    && fields.next() == Some(old.as_bytes())
                    && fields.next() == Some(path.as_bytes())
                    && fields.next() == Some(b"".as_slice())
                    && fields.next().is_none()
            });
            if !matches {
                return Err(bad_request("Git rename changed. Refresh the changes list"));
            }
            paths.push(old);
        }
        let mut args = vec![
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--no-relative",
            "--word-diff=none",
            "--submodule=short",
            "--ignore-submodules=dirty",
            "--output-indicator-new=+",
            "--output-indicator-old=-",
            "--output-indicator-context= ",
            "--unified=3",
            "--inter-hunk-context=0",
            "--find-renames",
            base.line(),
            "--",
        ];
        args.extend(paths);
        let output = self
            .run(&args, TEXT_LIMIT)
            .await?
            .ok_or_else(|| crate::internal("Could not read Git diff"))?;
        let snapshot = fingerprint(&[
            base.line().as_bytes(),
            path.as_bytes(),
            old.as_deref().unwrap_or_default().as_bytes(),
            &output.data,
            &[u8::from(output.truncated)],
        ]);
        let mut result = GitReviewResult {
            old_path: Some(old.unwrap_or_else(|| path.clone())),
            path,
            snapshot,
            rows: Vec::new(),
            binary: false,
            truncated: output.truncated,
            notes: Vec::new(),
        };
        if output.data.is_empty() {
            let untracked = self
                .run(
                    &[
                        "ls-files",
                        "--others",
                        "--exclude-standard",
                        "-z",
                        "--",
                        &result.path,
                    ],
                    TEXT_LIMIT,
                )
                .await?;
            if untracked.is_some_and(|output| {
                output.data.strip_suffix(b"\0") == Some(result.path.as_bytes())
            }) {
                let root = self.root;
                let path = result.path.clone();
                let file =
                    tokio::task::spawn_blocking(move || read_file(Some(&root), &path, false))
                        .await
                        .map_err(crate::internal)??;
                result.old_path = None;
                if let (
                    FilePreviewContent::Text {
                        text, truncated, ..
                    },
                    Some(review),
                ) = (file.content, file.review)
                {
                    result.snapshot =
                        fingerprint(&[result.snapshot.as_bytes(), review.snapshot.as_bytes()]);
                    result.truncated = truncated || review.last_line as usize > ROW_LIMIT;
                    result.rows = text
                        .lines()
                        .take((review.last_line as usize).min(ROW_LIMIT))
                        .enumerate()
                        .map(|(index, line)| row(Kind::Added, line, None, Some(index as u32 + 1)))
                        .collect();
                } else {
                    result.binary = true;
                }
            }
            return Ok(result);
        }

        let text = String::from_utf8_lossy(&output.data);
        let patch = if output.truncated && !text.ends_with('\n') {
            text.rsplit_once('\n').map_or("", |(complete, _)| complete)
        } else {
            &text
        };
        result.binary = patch
            .lines()
            .any(|line| line.starts_with("Binary files ") || line == "GIT binary patch");
        if !result.binary {
            result.rows = patch_rows(patch, &mut result.truncated);
        }
        Ok(result)
    }
}

fn row(kind: Kind, text: &str, old_line: Option<u32>, new_line: Option<u32>) -> GitReviewRow {
    GitReviewRow {
        kind,
        text: text.into(),
        old_line,
        new_line,
    }
}

fn hunk_range(range: &str, prefix: char) -> Option<(u32, u32)> {
    let range = range.strip_prefix(prefix)?;
    let (start, count) = range.split_once(',').unwrap_or((range, "1"));
    let start = start.parse::<u32>().ok()?;
    let count = count.parse::<u32>().ok()?;
    (count == 0 || start > 0).then_some((start, start.checked_add(count)?))
}

fn hunk(line: &str) -> Option<((u32, u32), (u32, u32))> {
    let mut words = line.strip_prefix("@@ ")?.split_whitespace();
    let old = hunk_range(words.next()?, '-')?;
    let new = hunk_range(words.next()?, '+')?;
    (words.next()? == "@@").then_some((old, new))
}

fn patch_rows(patch: &str, truncated: &mut bool) -> Vec<GitReviewRow> {
    let mut rows = Vec::new();
    let mut cursor = None;
    for line in patch.lines() {
        if rows.len() == ROW_LIMIT {
            *truncated = true;
            break;
        }
        if let Some(range) = hunk(line) {
            cursor = Some(range);
            rows.push(row(Kind::Hunk, line, None, None));
        } else if line == "\\ No newline at end of file" {
            rows.push(row(Kind::Meta, line, None, None));
        } else if let Some(((old, old_end), (new, new_end))) = cursor.as_mut() {
            let entry = match line.as_bytes().first() {
                Some(b' ') if old < old_end && new < new_end => {
                    let entry = row(Kind::Context, &line[1..], Some(*old), Some(*new));
                    *old += 1;
                    *new += 1;
                    entry
                }
                Some(b'-') if old < old_end => {
                    let entry = row(Kind::Removed, &line[1..], Some(*old), None);
                    *old += 1;
                    entry
                }
                Some(b'+') if new < new_end => {
                    let entry = row(Kind::Added, &line[1..], None, Some(*new));
                    *new += 1;
                    entry
                }
                _ => {
                    cursor = None;
                    continue;
                }
            };
            rows.push(entry);
        } else if line.starts_with("rename from ")
            || line.starts_with("rename to ")
            || line.starts_with("old mode ")
            || line.starts_with("new mode ")
        {
            rows.push(row(Kind::Meta, line, None, None));
        }
    }
    rows
}

pub(crate) fn side_path(
    result: &GitReviewResult,
    side: ReviewSide,
    start: u32,
    end: u32,
) -> Option<&str> {
    let mut next = start;
    for row in &result.rows {
        if row.kind == Kind::Hunk {
            next = start;
        }
        let line = match side {
            ReviewSide::Old => row.old_line,
            ReviewSide::New => row.new_line,
            ReviewSide::Source => return None,
        };
        if line == Some(next) {
            if next == end {
                return match side {
                    ReviewSide::Old => result.old_path.as_deref(),
                    ReviewSide::New => Some(&result.path),
                    ReviewSide::Source => None,
                };
            }
            next += 1;
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracks_independent_hunk_offsets_and_rejects_gaps() {
        let patch = "@@ -10,3 +20,4 @@\n same\n-old\n+new\n+another\n last\n\\ No newline at end of file\n@@ -90 +101 @@\n-other\n+fresh";
        let rows = patch_rows(patch, &mut false);
        assert_eq!((rows[1].old_line, rows[1].new_line), (Some(10), Some(20)));
        assert_eq!((rows[2].old_line, rows[2].new_line), (Some(11), None));
        assert_eq!((rows[4].old_line, rows[4].new_line), (None, Some(22)));
        let result = GitReviewResult {
            path: "new".into(),
            old_path: Some("old".into()),
            snapshot: String::new(),
            rows,
            binary: false,
            truncated: false,
            notes: vec![],
        };
        assert_eq!(side_path(&result, ReviewSide::Old, 10, 12), Some("old"));
        assert_eq!(side_path(&result, ReviewSide::New, 21, 23), Some("new"));
        assert_eq!(side_path(&result, ReviewSide::New, 23, 101), None);
        assert_eq!(side_path(&result, ReviewSide::Old, 20, 20), None);
    }

    #[test]
    fn excludes_only_the_incomplete_last_line_from_source_anchors() {
        let preview = |text: &str, truncated| FilePreviewContent::Text {
            text: text.into(),
            language: None,
            truncated,
        };
        assert_eq!(
            file_snapshot(&preview("a\r\n非", false)).unwrap().last_line,
            2
        );
        assert_eq!(
            file_snapshot(&preview("a\r\n非", true)).unwrap().last_line,
            1
        );
        assert_eq!(file_snapshot(&preview("a\r\n", true)).unwrap().last_line, 1);
        assert_eq!(file_snapshot(&preview("", false)).unwrap().last_line, 1);
    }
}
