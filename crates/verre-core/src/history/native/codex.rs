use std::{borrow::Cow, collections::HashSet, io::Read};

use rusqlite::{Connection, OptionalExtension, Row};
use serde_json::json;
use verre_agent_api::{ItemDraft, Transcript, codex_internal_source, codex_web_source};
use verre_proto::{
    ContentBlock, Item, ItemKind, StopReason, ThreadUsage, TokenUsage, ToolCall, ToolContent,
    ToolKind, ToolStatus, rpc::ThreadItemsResult,
};
use verre_store_antigravity::sqlite::open_readonly;

use super::*;
use crate::history::record_mark;

pub(super) fn inventory(root: &Path) -> Result<Inventory> {
    let mut inventory = Inventory::default();
    for (folder, archived) in [("sessions", false), ("archived_sessions", true)] {
        for (id, mut parts) in rollouts(&root.join(folder))? {
            parts.sort_unstable();
            let mut mark = parts
                .iter()
                .filter_map(|path| file_mark(path))
                .collect::<String>();
            mark.push_str(":source");
            if parts
                .iter()
                .any(|path| path.extension().is_some_and(|ext| ext == "zst"))
            {
                mark.push_str(":compressed");
            }
            insert_file(&mut inventory.files, id, parts, mark, archived);
        }
    }
    let mut web_ids = HashSet::new();
    let state = database(root, "state_");
    if let Some(path) = state {
        match read_state(&path, &mut inventory.files, &mut web_ids) {
            Ok(()) => inventory.authoritative = true,
            Err(error) => inventory
                .errors
                .push(format!("{}: {error}", path.display())),
        }
    }
    if let Some(path) = database(root, "thread_history_") {
        if let Err(error) = read_projection_inventory(&path, &mut inventory.files) {
            inventory
                .errors
                .push(format!("{}: {error}", path.display()));
        }
    }
    for name in ["codex.db", "codex-dev.db"] {
        let path = root.join("sqlite").join(name);
        if path.is_file() {
            if let Err(error) = read_catalog(&path, &mut inventory.files) {
                inventory
                    .errors
                    .push(format!("{}: {error}", path.display()));
            }
        }
    }
    inventory.files.retain(|id, _| !web_ids.contains(id));
    for file in inventory.files.values_mut() {
        if file.record.as_ref().is_none_or(|record| {
            record.resumable || record.origin.as_deref() == Some("history projection")
        }) {
            file.mark.push_str(":spawn-activity");
        }
    }
    Ok(inventory)
}

fn read_state(
    path: &Path,
    files: &mut HashMap<String, NativeFile>,
    web_ids: &mut HashSet<String>,
) -> Result<()> {
    let conn = open_readonly(path).map_err(internal)?;
    let mut stmt = conn.prepare("SELECT * FROM threads").map_err(internal)?;
    let mut rows = stmt.query([]).map_err(internal)?;
    while let Some(row) = rows.next().map_err(internal)? {
        let id: String = row.get("id").map_err(internal)?;
        let source: String = row.get("source").map_err(internal)?;
        let src = serde_json::from_str(&source).unwrap_or(Value::String(source));
        if codex_web_source(&src) {
            web_ids.insert(id);
            continue;
        }
        let title = column(row, "name").or_else(|| column(row, "title"));
        let preview = column(row, "preview").or_else(|| column(row, "first_user_message"));
        let archived = row.get::<_, bool>("archived").unwrap_or_default();
        let rollout = column(row, "rollout_path").map(PathBuf::from);
        let origin = column(row, "originator");
        let parent = column(row, "attached_thread_parent_id").or_else(|| parent(&src));
        let record = SessionRecord {
            native_id: id.clone(),
            title: title
                .or_else(|| preview.clone())
                .unwrap_or_else(|| "Codex thread".into()),
            preview,
            cwd: column(row, "cwd").map(PathBuf::from),
            created_at: times(row, "created_at_ms", "created_at"),
            updated_at: times(row, "updated_at_ms", "updated_at").unwrap_or_default(),
            source: source_kind(&src, origin.as_deref()),
            origin: origin.or_else(|| src.as_str().map(str::to_owned)),
            model: column(row, "model"),
            resumable: true,
            parent_native_id: parent,
            internal: codex_internal_source(&src),
        }
        .classify("codex");
        let file = files.remove(&id);
        let (mut paths, disk_mark) = file.map(|file| (file.paths, file.mark)).unwrap_or_default();
        if paths.is_empty() {
            paths.extend(rollout);
        }
        let mark = format!(
            "{archived}{}{disk_mark}{}",
            record_mark(&record),
            paths
                .first()
                .and_then(|path| file_mark(path))
                .unwrap_or_default()
        );
        files.insert(
            id,
            NativeFile {
                record: Some(record),
                paths,
                mark,
                archived,
            },
        );
    }
    Ok(())
}

fn read_projection_inventory(path: &Path, files: &mut HashMap<String, NativeFile>) -> Result<()> {
    let conn = open_readonly(path).map_err(internal)?;
    let mut stmt = conn
        .prepare("SELECT thread_id, next_rollout_ordinal FROM thread_history_projection_state")
        .map_err(internal)?;
    let mut rows = stmt.query([]).map_err(internal)?;
    while let Some(row) = rows.next().map_err(internal)? {
        let id: String = row.get(0).map_err(internal)?;
        let ordinal: i64 = row.get(1).map_err(internal)?;
        if let Some(file) = files.get_mut(&id) {
            file.mark.push_str(&format!(":{ordinal}"));
            continue;
        }
        let span = conn.query_row(
                "SELECT min(started_at), max(coalesce(completed_at,started_at)), count(*) FROM thread_turns WHERE thread_id=?1",
                [&id], |row| Ok((row.get(0)?, row.get::<_, Option<i64>>(1)?, row.get::<_, i64>(2)?))
            ).map_err(internal)?;
        if span.2 == 0 {
            continue;
        }
        let mut record = blank(id.clone(), path, "Codex thread");
        record.created_at = span.0;
        record.updated_at = span.1.unwrap_or_default();
        record.origin = Some("history projection".into());
        files.insert(
            id,
            NativeFile {
                record: Some(record.classify("codex")),
                mark: format!("projection:{ordinal}"),
                archived: false,
                paths: Vec::new(),
            },
        );
    }
    Ok(())
}

fn read_catalog(path: &Path, files: &mut HashMap<String, NativeFile>) -> Result<()> {
    let conn = open_readonly(path).map_err(internal)?;
    let exists = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='local_thread_catalog')",
            [],
            |row| row.get::<_, bool>(0),
        )
        .map_err(internal)?;
    if !exists {
        return Ok(());
    }
    let mut stmt = conn
        .prepare(
            "SELECT thread_id, display_title, source_created_at, source_updated_at, cwd
             FROM local_thread_catalog
             WHERE missing_candidate=0 AND host_id='local' AND source_kind != 'chatgpt'
             ORDER BY source_updated_at DESC",
        )
        .map_err(internal)?;
    let mut rows = stmt.query([]).map_err(internal)?;
    while let Some(row) = rows.next().map_err(internal)? {
        let id: String = row.get(0).map_err(internal)?;
        if files.contains_key(&id) {
            continue;
        }
        let title: String = row.get(1).map_err(internal)?;
        let created: f64 = row.get(2).map_err(internal)?;
        let updated: f64 = row.get(3).map_err(internal)?;
        let raw_cwd: Option<String> = row.get(4).map_err(internal)?;
        let record = SessionRecord {
            native_id: id.clone(),
            title,
            preview: None,
            cwd: raw_cwd.map(PathBuf::from),
            created_at: Some((created * 1000.0) as i64),
            updated_at: (updated * 1000.0) as i64,
            source: ThreadSource::Desktop,
            origin: Some("Codex desktop catalog (local)".into()),
            model: None,
            resumable: false,
            parent_native_id: None,
            internal: false,
        }
        .classify("codex");
        files.insert(
            id,
            NativeFile {
                mark: record_mark(&record),
                record: Some(record),
                paths: Vec::new(),
                archived: false,
            },
        );
    }
    Ok(())
}

fn database(root: &Path, prefix: &str) -> Option<PathBuf> {
    paths(root)
        .ok()?
        .into_iter()
        .filter_map(|path| {
            let version = path
                .file_name()?
                .to_str()?
                .strip_prefix(prefix)?
                .strip_suffix(".sqlite")?
                .parse::<u64>()
                .ok()?;
            Some((version, path))
        })
        .max()
        .map(|(_, path)| path)
}

fn column(row: &Row<'_>, name: &str) -> Option<String> {
    row.get::<_, Option<String>>(name)
        .ok()
        .flatten()
        .filter(|value| !value.trim().is_empty())
}

fn times(row: &Row<'_>, ms: &str, seconds: &str) -> Option<i64> {
    row.get::<_, Option<i64>>(ms).ok().flatten().or_else(|| {
        row.get::<_, i64>(seconds)
            .ok()
            .map(|seconds| seconds.saturating_mul(1000))
    })
}

fn rollouts(dir: &Path) -> Result<HashMap<String, Vec<PathBuf>>> {
    let mut files: HashMap<String, Vec<PathBuf>> = HashMap::new();
    let mut dirs = vec![dir.to_owned()];
    while let Some(dir) = dirs.pop() {
        for path in paths(&dir)? {
            if path.is_symlink() {
                continue;
            }
            if path.is_dir() {
                dirs.push(path);
            } else if let Some(id) = rollout_id(&path) {
                files.entry(id.to_owned()).or_default().push(path);
            }
        }
    }
    Ok(files)
}

fn rollout_id(path: &Path) -> Option<&str> {
    let name = path.file_name()?.to_str()?.strip_prefix("rollout-")?;
    let name = name
        .strip_suffix(".jsonl.zst")
        .or_else(|| name.strip_suffix(".jsonl"))?;
    name.get(20..56).filter(|id| uuid(id))
}

pub(super) fn rollout_record(parts: &[PathBuf], id: String) -> Result<Option<SessionRecord>> {
    let mut record = blank(id, &parts[0], "Codex thread");
    record.resumable = true;
    for row in json_lines::<Value>(&parts[0])?.take(64) {
        let payload = &row["payload"];
        match row["type"].as_str() {
            Some("session_meta") => {
                if codex_web_source(&payload["source"]) {
                    return Ok(None);
                }
                record.origin = string(payload, "originator");
                record.source = source_kind(&payload["source"], record.origin.as_deref());
                record.internal = codex_internal_source(&payload["source"]);
                record.parent_native_id = parent(&payload["source"]);
                record.created_at =
                    timestamp(&payload["timestamp"]).or_else(|| timestamp(&row["timestamp"]));
                record.cwd = string(payload, "cwd").map(PathBuf::from);
            }
            Some("event_msg") if payload["type"] == "user_message" => {
                record.preview = first_text(&payload["message"]);
                if let Some(preview) = &record.preview {
                    record.title = preview
                        .lines()
                        .next()
                        .unwrap_or(preview)
                        .chars()
                        .take(100)
                        .collect();
                }
                break;
            }
            _ => {}
        }
    }
    let mut latest = record.created_at;
    let mut modified = record.updated_at;
    for path in parts {
        modified = modified.max(modified_ms(path));
        for row in json_lines::<RolloutTimestamp>(path)? {
            latest = latest.max(row.timestamp.as_deref().and_then(timestamp_text));
        }
    }
    record.updated_at = latest.unwrap_or(modified);
    Ok(Some(record.classify("codex")))
}

#[derive(serde::Deserialize)]
struct RolloutTimestamp {
    timestamp: Option<String>,
}

fn source_kind(source: &Value, origin: Option<&str>) -> ThreadSource {
    match (
        source.as_str(),
        origin.unwrap_or_default().to_ascii_lowercase().as_str(),
    ) {
        // Threads started before the rename keep the old client name in Codex's store.
        (_, "verre" | "vetro") => ThreadSource::Verre,
        (Some("exec"), _) | (_, "codex_exec") => ThreadSource::Exec,
        (
            _,
            "codex desktop" | "codex_desktop" | "codex_app" | "codex app" | "codex_work_desktop",
        ) => ThreadSource::Desktop,
        (Some("cli"), _) | (_, "codex_cli_rs") => ThreadSource::Cli,
        (Some("vscode"), _) | (_, "codex_vscode") => ThreadSource::Ide,
        _ => ThreadSource::Unknown,
    }
}

fn parent(source: &Value) -> Option<String> {
    string(&source["subagent"]["thread_spawn"], "parent_thread_id")
        .or_else(|| string(&source["subAgent"]["threadSpawn"], "parentThreadId"))
}

fn json_lines<Record: serde::de::DeserializeOwned>(
    path: &Path,
) -> Result<impl Iterator<Item = Record>> {
    let file = File::open(path).map_err(internal)?;
    let reader: Box<dyn Read> = if path.extension().is_some_and(|ext| ext == "zst") {
        Box::new(zstd::Decoder::new(file).map_err(internal)?)
    } else {
        Box::new(file)
    };
    Ok(BufReader::new(reader)
        .split(b'\n')
        .map_while(std::io::Result::ok)
        .filter_map(|line| serde_json::from_slice::<Record>(&line).ok()))
}

fn rollout_parts(root: &Path, id: &str, cached: Option<Vec<PathBuf>>) -> Result<Vec<PathBuf>> {
    let mut parts = if let Some(parts) = cached.filter(|parts| {
        parts
            .iter()
            .all(|path| path.is_file() && !path.is_symlink() && rollout_id(path) == Some(id))
    }) {
        parts
    } else {
        let mut parts = Vec::new();
        for folder in ["sessions", "archived_sessions"] {
            parts.extend(rollouts(&root.join(folder))?.remove(id).unwrap_or_default());
        }
        parts
    };
    if parts.len() > 1 {
        parts.sort_unstable();
    }
    Ok(parts)
}

pub(in crate::history) fn usage(
    root: &Path,
    id: &str,
    cached: Option<Vec<PathBuf>>,
) -> Result<ThreadUsage> {
    let mut parts = rollout_parts(root, id, cached)?;
    if parts.is_empty() {
        parts.extend(state_rollout(root, id)?);
    }
    Ok(read_rollouts(&parts, id, false)?.usage)
}

pub(in crate::history) fn fallback(
    root: &Path,
    id: &str,
    cached: Option<Vec<PathBuf>>,
) -> Result<Option<Transcript>> {
    let mut parts = rollout_parts(root, id, cached)?;
    let compressed = parts
        .iter()
        .any(|path| path.extension().is_some_and(|ext| ext == "zst"));
    let rollout = if compressed {
        let transcript = read_rollouts(&parts, id, true)?;
        if transcript
            .items
            .iter()
            .any(|item| !matches!(item.kind, ItemKind::TurnEnd { .. }))
        {
            return Ok(Some(transcript));
        }
        Some(transcript)
    } else {
        None
    };
    let mut projection_error = None;
    let mut projection = None;
    if let Some(path) = database(root, "thread_history_") {
        match open_readonly(&path)
            .map_err(internal)
            .and_then(|conn| read_projection(&conn, id))
        {
            Ok(transcript) if !transcript.items.is_empty() => projection = Some(transcript),
            Ok(_) => {}
            Err(error) => projection_error = Some(error),
        }
    }
    let rollout = rollout.map_or_else(
        || {
            if parts.is_empty() {
                parts.extend(state_rollout(root, id)?);
            }
            read_rollouts(&parts, id, projection.is_none())
        },
        Ok,
    );
    if let Some(mut transcript) = projection {
        if let Ok(rollout) = rollout {
            transcript.usage = rollout.usage;
        }
        return Ok(Some(transcript));
    }
    let transcript = rollout?;
    if !transcript.items.is_empty() || transcript.usage != ThreadUsage::default() {
        return Ok(Some(transcript));
    }
    projection_error.map_or(Ok(None), Err)
}

pub(in crate::history) fn projection_page(
    root: &Path,
    id: &str,
    before: u64,
    limit: usize,
) -> Result<Option<ThreadItemsResult>> {
    let Some(path) = database(root, "thread_history_") else {
        return Ok(None);
    };
    let conn = open_readonly(&path).map_err(internal)?;
    let mut stmt = conn
        .prepare(
            "SELECT item_json, turn_id, coalesce(started_at_ms,created_at_ms), completed_at_ms,
                    rollout_ordinal
             FROM thread_items
             WHERE thread_id=?1 AND rollout_ordinal >= 0 AND rollout_ordinal < ?2
             ORDER BY rollout_ordinal DESC",
        )
        .map_err(internal)?;
    let before = i64::try_from(before.saturating_sub(1)).unwrap_or(i64::MAX);
    let mut rows = stmt
        .query(rusqlite::params![id, before])
        .map_err(internal)?;
    let mut items = Vec::with_capacity(limit);
    let mut has_more = false;
    while let Some(row) = rows.next().map_err(internal)? {
        let Some(draft) = projection_item(row)? else {
            continue;
        };
        if items.len() == limit {
            has_more = true;
            break;
        }
        let ordinal = u64::try_from(row.get::<_, i64>(4).map_err(internal)?).map_err(internal)? + 1;
        items.push(Item {
            id: draft.id,
            ordinal,
            ts: draft.ts,
            turn_id: draft.turn_id,
            kind: draft.kind,
        });
    }
    items.reverse();
    Ok(Some(ThreadItemsResult { items, has_more }))
}

#[derive(serde::Deserialize)]
struct SearchHeader<'a> {
    #[serde(rename = "type", borrow)]
    kind: Cow<'a, str>,
    #[serde(borrow)]
    id: Cow<'a, str>,
    #[serde(borrow, default)]
    text: Cow<'a, str>,
}

pub(in crate::history) fn projection_find(
    root: &Path,
    id: &str,
    query: &str,
) -> Result<Option<verre_proto::rpc::ThreadFindResult>> {
    use crate::sessions::{MessageSearch, message_text};

    let Some(path) = database(root, "thread_history_") else {
        return Ok(None);
    };
    let mut matches = Vec::new();
    if let Some(mut search) = MessageSearch::new(query) {
        let conn = open_readonly(&path).map_err(internal)?;
        let mut stmt = conn
            .prepare(
                "SELECT item_json, rollout_ordinal FROM thread_items
             WHERE thread_id=?1 AND rollout_ordinal >= 0
             ORDER BY rollout_ordinal",
            )
            .map_err(internal)?;
        let mut rows = stmt.query([id]).map_err(internal)?;
        while let Some(row) = rows.next().map_err(internal)? {
            let raw = row
                .get_ref(0)
                .and_then(|value| Ok(value.as_str()?))
                .map_err(internal)?;
            // Tool payloads can be much larger than a message. The header skips them
            // without allocating their contents or making SQLite parse the same JSON.
            let ordinal =
                u64::try_from(row.get::<_, i64>(1).map_err(internal)?).map_err(internal)? + 1;
            let found = match serde_json::from_str::<SearchHeader<'_>>(raw) {
                Ok(header) if header.kind == "agentMessage" && !header.id.trim().is_empty() => {
                    search.find(&header.id, ordinal, &header.text)
                }
                Ok(header) if header.kind != "userMessage" => None,
                _ => serde_json::from_str(raw)
                    .ok()
                    .and_then(|item| projected_item(item, None, None, false))
                    .and_then(|item| {
                        let text = message_text(&item.kind)?;
                        search.find(&item.id, ordinal, &text)
                    }),
            };
            if let Some(found) = found {
                matches.push(found);
            }
        }
    }
    Ok(Some(verre_proto::rpc::ThreadFindResult { matches }))
}

fn state_rollout(root: &Path, id: &str) -> Result<Option<PathBuf>> {
    let Some(path) = database(root, "state_") else {
        return Ok(None);
    };
    let conn = open_readonly(&path).map_err(internal)?;
    let path = conn
        .query_row(
            "SELECT rollout_path FROM threads WHERE id=?1",
            [id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(internal)?
        .map(PathBuf::from);
    Ok(path.filter(|path| path.is_file() && rollout_id(path) == Some(id)))
}

fn read_rollouts(parts: &[PathBuf], id: &str, include_items: bool) -> Result<Transcript> {
    let mut items: Vec<ItemDraft> = Vec::new();
    let mut positions = HashMap::new();
    let mut usage = ThreadUsage::default();
    let mut turn_usage = None;
    let mut active_turn = None;
    for path in parts {
        let part = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        for (index, row) in json_lines::<Value>(path)?.enumerate() {
            let payload = &row["payload"];
            if row["type"] == "event_msg" && payload["type"] == "token_count" {
                if let Some(snapshot) = rollout_usage(&payload["info"]) {
                    turn_usage.clone_from(&snapshot.last_turn);
                    usage = snapshot;
                }
                continue;
            }
            if !include_items {
                continue;
            }
            if row["type"] == "turn_context" {
                if let Some(turn_id) = string(payload, "turn_id") {
                    active_turn = Some(turn_id);
                }
                continue;
            }
            let ts = timestamp(&row["timestamp"]);
            let kind = match payload["type"].as_str() {
                Some("task_started" | "turn_started") if row["type"] == "event_msg" => {
                    active_turn = string(payload, "turn_id");
                    turn_usage = None;
                    continue;
                }
                Some("task_complete" | "turn_complete") if row["type"] == "event_msg" => {
                    let previous = active_turn.take();
                    if let Some(turn) = string(payload, "turn_id").or(previous) {
                        let item = ItemDraft::turn_end(
                            &turn,
                            StopReason::EndTurn,
                            ts,
                            payload["duration_ms"].as_u64(),
                            turn_usage.take(),
                        );
                        upsert_rollout_item(&mut items, &mut positions, item);
                    } else {
                        verre_agent_api::drift::report(
                            "codex",
                            "rollout task_complete",
                            Some("missing-turn-id"),
                        );
                    }
                    continue;
                }
                Some("turn_aborted") if row["type"] == "event_msg" => {
                    let previous = active_turn.take();
                    if let Some(turn) = string(payload, "turn_id").or(previous) {
                        let item = ItemDraft::turn_end(
                            &turn,
                            StopReason::Cancelled,
                            ts,
                            payload["duration_ms"].as_u64(),
                            turn_usage.take(),
                        );
                        upsert_rollout_item(&mut items, &mut positions, item);
                    }
                    continue;
                }
                Some("item_started" | "item_completed") if row["type"] == "event_msg" => {
                    if let Some(item) = rollout_item(payload, ts, active_turn.as_deref()) {
                        upsert_rollout_item(&mut items, &mut positions, item);
                    }
                    continue;
                }
                Some("patch_apply_end") if row["type"] == "event_msg" => {
                    if payload["success"] == true {
                        if let Some(item) = string(payload, "call_id").and_then(|id| {
                            verre_agent_codex::recorded_file_change(
                                id,
                                string(payload, "turn_id").or_else(|| active_turn.clone()),
                                ts,
                                &payload["changes"],
                            )
                        }) {
                            upsert_rollout_item(&mut items, &mut positions, item);
                        }
                    }
                    continue;
                }
                Some("user_message") if row["type"] == "event_msg" => ItemKind::UserMessage {
                    content: string(payload, "message")
                        .into_iter()
                        .map(|text| ContentBlock::Text { text })
                        .chain(
                            payload["images"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .filter_map(Value::as_str)
                                .map(verre_agent_codex::image_content),
                        )
                        .collect(),
                },
                Some("agent_message") if row["type"] == "event_msg" => ItemKind::AgentMessage {
                    text: string(payload, "message").unwrap_or_default(),
                    streaming: false,
                },
                Some("exec_command_begin" | "exec_command_end") => {
                    let Some(id) = string(payload, "call_id") else {
                        continue;
                    };
                    let command = payload["command"]
                        .as_array()
                        .map(|parts| {
                            parts
                                .iter()
                                .filter_map(Value::as_str)
                                .collect::<Vec<_>>()
                                .join(" ")
                        })
                        .or_else(|| string(payload, "command"));
                    let raw = json!({
                        "id": id, "type": "commandExecution", "command": command,
                        "cwd": payload["cwd"], "aggregatedOutput": payload["aggregated_output"],
                        "exitCode": payload["exit_code"],
                        "status": if payload["type"] == "exec_command_begin" { "inProgress" } else { "completed" },
                    });
                    if let Some(item) = projected_item(
                        raw,
                        ts,
                        string(payload, "turn_id").or_else(|| active_turn.clone()),
                        true,
                    ) {
                        upsert_rollout_item(&mut items, &mut positions, item);
                    }
                    continue;
                }
                _ => continue,
            };
            items.push(ItemDraft {
                id: format!("{id}:{part}:{index}"),
                ts,
                turn_id: string(payload, "turn_id").or_else(|| active_turn.clone()),
                kind,
            });
        }
    }
    Ok(Transcript {
        items,
        usage,
        ..Transcript::default()
    })
}

fn rollout_usage(info: &Value) -> Option<ThreadUsage> {
    let window = info["model_context_window"]
        .as_u64()
        .filter(|window| *window > 0);
    let tokens = |raw: &Value, active_context: bool| {
        let input = raw["input_tokens"].as_u64();
        let output = raw["output_tokens"].as_u64();
        let mut usage = TokenUsage {
            input,
            cached_input: raw["cached_input_tokens"].as_u64(),
            output,
            reasoning: raw["reasoning_output_tokens"].as_u64(),
            context_used: if active_context {
                raw["total_tokens"]
                    .as_u64()
                    .or_else(|| Some(input?.saturating_add(output?)))
            } else {
                None
            },
            context_window: None,
        };
        (usage != TokenUsage::default()).then(|| {
            usage.context_window = window;
            usage
        })
    };
    let last_turn = tokens(&info["last_token_usage"], true);
    let total = tokens(&info["total_token_usage"], false);
    (last_turn.is_some() || total.is_some()).then_some(ThreadUsage {
        last_turn,
        total,
        ..ThreadUsage::default()
    })
}

fn rollout_item(event: &Value, ts: Option<i64>, active_turn: Option<&str>) -> Option<ItemDraft> {
    let item = &event["item"];
    let item_type = item["type"].as_str();
    let Some(native_id) = string(item, "id") else {
        verre_agent_api::drift::report("codex", "rollout item without id", item_type);
        return None;
    };
    let done = event["type"] == "item_completed";
    let turn_id = || string(event, "turn_id").or_else(|| active_turn.map(str::to_owned));
    let mapped = match item_type? {
        "FileChange" | "fileChange" if done && completed_file_change(item) => {
            return verre_agent_codex::recorded_file_change(native_id, turn_id(), ts, &item["changes"]);
        }
        "UserMessage" if done => json!({
            "id": native_id, "type": "userMessage", "content": item["content"],
        }),
        "AgentMessage" if done => {
            let text = text_blocks(&item["content"]).collect::<Vec<_>>().join("\n");
            json!({ "id": native_id, "type": "agentMessage", "text": text })
        }
        "CommandExecution" => json!({
            "id": native_id, "type": "commandExecution", "command": item["command"],
            "cwd": item["cwd"], "aggregatedOutput": item["aggregated_output"], "exitCode": item["exit_code"],
            "status": if done { item["status"].as_str().unwrap_or("completed") } else { "inProgress" },
            "completedAtMs": if done { ts } else { None },
        }),
        "UserMessage" | "AgentMessage" | "FileChange" | "fileChange" => return None,
        other => {
            verre_agent_api::drift::report("codex", "rollout item", Some(other));
            return None;
        }
    };
    projected_item(mapped, ts, turn_id(), true)
}

fn completed_file_change(item: &Value) -> bool {
    matches!(item["status"].as_str(), None | Some("completed"))
}

fn upsert_rollout_item(
    items: &mut Vec<ItemDraft>,
    positions: &mut HashMap<String, usize>,
    mut item: ItemDraft,
) {
    if let Some(previous) = positions.get(&item.id).map(|index| &mut items[*index]) {
        let ts = item.ts;
        item.ts = previous.ts.or(ts);
        if let ItemKind::ToolCall(tool) = &mut item.kind {
            if let ItemKind::ToolCall(old) = &previous.kind {
                if let (
                    Some(ToolContent::Terminal { command, cwd, .. }),
                    Some(ToolContent::Terminal {
                        command: old_command,
                        cwd: old_cwd,
                        ..
                    }),
                ) = (tool.content.first_mut(), old.content.first())
                {
                    if command.is_none() {
                        command.clone_from(old_command);
                    }
                    if cwd.is_none() {
                        cwd.clone_from(old_cwd);
                    }
                }
            }
            if tool.status != ToolStatus::InProgress {
                tool.input = Some(json!({ "completedAtMs": ts }));
            }
        }
        *previous = item;
    } else {
        positions.insert(item.id.clone(), items.len());
        items.push(item);
    }
}

fn text_blocks(value: &Value) -> impl Iterator<Item = &str> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| part["text"].as_str())
}

fn read_projection(conn: &Connection, id: &str) -> Result<Transcript> {
    let mut stmt = conn
        .prepare(
            "SELECT item_json, turn_id, coalesce(started_at_ms,created_at_ms), completed_at_ms
         FROM thread_items WHERE thread_id=?1 ORDER BY rollout_ordinal",
        )
        .map_err(internal)?;
    let mut rows = stmt.query([id]).map_err(internal)?;
    let mut items = Vec::new();
    while let Some(row) = rows.next().map_err(internal)? {
        if let Some(item) = projection_item(row)? {
            items.push(item);
        }
    }
    Ok(Transcript {
        items,
        ..Transcript::default()
    })
}

fn projection_item(row: &Row<'_>) -> Result<Option<ItemDraft>> {
    let raw = row
        .get_ref(0)
        .and_then(|value| Ok(value.as_str()?))
        .map_err(internal)?;
    let Ok(mut raw) = serde_json::from_str::<Value>(raw) else {
        return Ok(None);
    };
    if let Some(completed) = row.get::<_, Option<i64>>(3).map_err(internal)? {
        raw["completedAtMs"] = json!(completed);
    }
    Ok(projected_item(
        raw,
        row.get(2).map_err(internal)?,
        row.get(1).map_err(internal)?,
        true,
    ))
}

fn take_text(raw: &mut Value, key: &str) -> Option<String> {
    match raw.get_mut(key)?.take() {
        Value::String(text) if !text.trim().is_empty() => Some(text),
        _ => None,
    }
}

fn projected_item(
    mut raw: Value,
    ts: Option<i64>,
    turn_id: Option<String>,
    include_attachments: bool,
) -> Option<ItemDraft> {
    let id = take_text(&mut raw, "id")?;
    let item_type = raw.get_mut("type")?.take();
    let kind = match item_type.as_str()? {
        "fileChange" | "FileChange" if completed_file_change(&raw) => {
            return verre_agent_codex::recorded_file_change(id, turn_id, ts, &raw["changes"]);
        }
        "userMessage" => ItemKind::UserMessage {
            content: raw["content"]
                .as_array()?
                .iter()
                .filter_map(|part| {
                    if include_attachments {
                        if let Some(block) = verre_agent_codex::user_content(part) {
                            return Some(block);
                        }
                    }
                    string(part, "text").map(|text| ContentBlock::Text { text })
                })
                .collect(),
        },
        "agentMessage" => ItemKind::AgentMessage {
            text: take_text(&mut raw, "text")?,
            streaming: false,
        },
        "reasoning" => ItemKind::Reasoning {
            text: raw["summary"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("\n"),
            streaming: false,
        },
        "subAgentActivity" => ItemKind::ToolCall(ToolCall {
            call_id: id.clone(),
            kind: ToolKind::Agent,
            name: None,
            title: string(&raw, "kind")?,
            status: ToolStatus::Completed,
            input: None,
            output: Some(json!({ "agentThreadId": raw["agentThreadId"] })),
            content: Vec::new(),
            locations: Vec::new(),
            child_thread_ids: Vec::new(),
        }),
        "commandExecution" | "collabAgentToolCall" => {
            let command = string(&raw, "command");
            let collab = item_type == "collabAgentToolCall";
            ItemKind::ToolCall(ToolCall {
                call_id: id.clone(),
                kind: if collab {
                    ToolKind::Agent
                } else {
                    ToolKind::Execute
                },
                name: string(&raw, "tool"),
                title: command.clone().unwrap_or_else(|| "Codex tool".into()),
                status: match raw["status"].as_str() {
                    Some("inProgress" | "in_progress") => ToolStatus::InProgress,
                    Some("failed" | "declined") => ToolStatus::Failed,
                    _ => ToolStatus::Completed,
                },
                input: Some(
                    json!({ "prompt": raw["prompt"], "completedAtMs": raw["completedAtMs"] }),
                ),
                output: collab.then(|| json!({ "receiverThreadIds": raw["receiverThreadIds"] })),
                content: if collab {
                    Vec::new()
                } else {
                    vec![ToolContent::Terminal {
                        command,
                        cwd: string(&raw, "cwd"),
                        output: take_text(&mut raw, "aggregatedOutput").unwrap_or_default(),
                        output_deferred: None,
                        exit_code: raw["exitCode"]
                            .as_i64()
                            .and_then(|code| i32::try_from(code).ok()),
                    }]
                },
                locations: Vec::new(),
                child_thread_ids: Vec::new(),
            })
        }
        _ => return None,
    };
    Some(ItemDraft {
        id,
        ts,
        turn_id,
        kind,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restores_user_images_when_reopening_a_rollout() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("history.jsonl");
        let row = json!({"type":"event_msg","payload":{
            "type":"user_message", "message":"See diagram", "images":["data:image/png;base64,aW1hZ2U="]
        }});
        fs::write(&path, row.to_string()).unwrap();

        let transcript = read_rollouts(&[path], "thread", true).unwrap();
        let ItemKind::UserMessage { content } = &transcript.items[0].kind else {
            panic!("expected a user message");
        };
        assert!(matches!(content.as_slice(), [
            ContentBlock::Text { text }, ContentBlock::Image { mime_type, data: Some(data), uri: None },
        ] if text == "See diagram" && mime_type == "image/png" && data == "aW1hZ2U="));
    }

    #[test]
    fn restores_completed_file_changes_when_reopening_a_rollout() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("history.jsonl");
        let rows = [
            json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1"}}),
            json!({"type":"event_msg","payload":{"type":"user_message","message":"Edit the files"}}),
            json!({"type":"event_msg","payload":{"type":"patch_apply_end","call_id":"patch-1","success":true,"changes":{
                "D:\\workspace\\src\\a.cpp":{"type":"update","unified_diff":"@@ -1 +1 @@\n-old\n+new\n"}
            }}}),
            json!({"type":"event_msg","payload":{"type":"item_completed","item":{"id":"patch-2","type":"FileChange","status":"completed","changes":{
                "new.txt":{"type":"add","content":"added\n"}
            }}}}),
            json!({"type":"event_msg","payload":{"type":"patch_apply_end","call_id":"failed","success":false,"changes":{
                "skipped.txt":{"type":"add","content":"not written"}
            }}}),
            json!({"type":"event_msg","payload":{"type":"agent_message","message":"Edited two files"}}),
            json!({"type":"event_msg","payload":{"type":"task_complete","turn_id":"turn-1"}}),
        ];
        fs::write(&path, rows.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
        let transcript = read_rollouts(&[path], "thread", true).unwrap();
        assert_eq!(transcript.items.len(), 5);
        assert!(transcript.items.iter().all(|item| item.turn_id.as_deref() == Some("turn-1")));
        let ItemKind::ToolCall(first) = &transcript.items[1].kind else { panic!("Missing legacy patch"); };
        assert_eq!(first.kind, ToolKind::Edit);
        assert!(matches!(&first.content[0],
            ToolContent::Diff { path, unified: Some(diff), .. } if path == r"D:\workspace\src\a.cpp" && diff.contains("+new")
        ));
        let ItemKind::ToolCall(second) = &transcript.items[2].kind else { panic!("Missing completed file-change item"); };
        assert!(matches!(&second.content[0],
            ToolContent::Diff { path, new_text: Some(text), .. } if path == "new.txt" && text == "added\n"
        ));
    }

    #[test]
    fn projects_completed_file_changes_with_their_turn_ids() {
        let item = projected_item(
            json!({"id":"edit","type":"fileChange","status":"completed","changes":[
                {"path":"src/main.rs","kind":{"type":"update"},"diff":"@@ -1 +1 @@\n-old\n+new\n"}
            ]}),
            Some(1),
            Some("turn-2".to_owned()),
            true,
        ).unwrap();
        assert_eq!(item.turn_id.as_deref(), Some("turn-2"));
        let ItemKind::ToolCall(tool) = item.kind else { panic!("Missing file-change item"); };
        assert!(matches!(&tool.content[0],
            ToolContent::Diff { path, unified: Some(diff), .. } if path == "src/main.rs" && diff.contains("+new")
        ));
    }

    #[test]
    fn threads_started_under_the_former_name_still_count_as_verre() {
        for origin in ["verre", "Vetro"] {
            assert_eq!(
                source_kind(&json!("vscode"), Some(origin)),
                ThreadSource::Verre
            );
        }
    }

    #[test]
    fn imports_only_present_local_coding_catalog_rows() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("catalog.db");
        let catalog = Connection::open(&path).unwrap();
        catalog
            .execute_batch(
                "CREATE TABLE local_thread_catalog(thread_id, display_title, source_created_at,
             source_updated_at, cwd, host_id, source_kind, missing_candidate);
             INSERT INTO local_thread_catalog VALUES
                ('local','Local',1.0,2.0,'/project','local','cli',0),
                ('local-web','Web',1.0,2.0,NULL,'local','chatgpt',0),
                ('web','Web',1.0,2.0,NULL,'chatgpt','chatgpt',0),
                ('remote','Remote',1.0,2.0,'/private/tmp/verre-probe','remote-control:mac','cli',0),
                ('missing','Missing',1.0,2.0,NULL,'local','cli',1)",
            )
            .unwrap();
        let mut files = HashMap::new();
        read_catalog(&path, &mut files).unwrap();
        assert_eq!(files.len(), 1);
        let record = files["local"].record.as_ref().unwrap();
        assert_eq!(record.source, ThreadSource::Desktop);
        assert_eq!(record.cwd.as_deref(), Some(Path::new("/project")));
        assert!(!record.resumable);
    }

    #[test]
    fn web_state_records_cannot_be_reintroduced_by_projections() {
        let root = tempfile::tempdir().unwrap();
        let state = Connection::open(root.path().join("state_1.sqlite")).unwrap();
        state
            .execute_batch(
                "CREATE TABLE threads(id, source);
             INSERT INTO threads VALUES ('local','cli'), ('web','chatgpt'), ('cloud','\"cloud\"');",
            )
            .unwrap();
        let history = Connection::open(root.path().join("thread_history_1.sqlite")).unwrap();
        history
            .execute_batch(
                "CREATE TABLE thread_history_projection_state(thread_id, next_rollout_ordinal);
             INSERT INTO thread_history_projection_state VALUES ('web',1), ('projected',1);
             CREATE TABLE thread_turns(thread_id, started_at, completed_at);
             INSERT INTO thread_turns VALUES ('web',1,2), ('projected',1,2);",
            )
            .unwrap();
        let result = inventory(root.path()).unwrap();
        assert!(result.authoritative);
        assert!(result.errors.is_empty());
        assert_eq!(result.files.len(), 2);
        assert!(result.files.contains_key("local"));
        assert!(result.files.contains_key("projected"));
    }

    #[test]
    fn bad_databases_do_not_hide_records_from_healthy_sources() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path();
        fs::create_dir(path.join("sqlite")).unwrap();
        for name in [
            "state_1.sqlite",
            "thread_history_1.sqlite",
            "sqlite/codex.db",
        ] {
            fs::write(path.join(name), "corrupt").unwrap();
        }
        let catalog = Connection::open(path.join("sqlite/codex-dev.db")).unwrap();
        catalog.execute_batch(
            "CREATE TABLE local_thread_catalog(thread_id, display_title, source_created_at,
             source_updated_at, cwd, host_id, source_kind, missing_candidate);
             INSERT INTO local_thread_catalog VALUES ('healthy','Desktop',1.0,2.0,NULL,'local','cli',0)"
        ).unwrap();
        let result = inventory(path).unwrap();
        assert_eq!(result.errors.len(), 3);
        assert!(!result.authoritative);
        assert_eq!(
            result.files["healthy"].record.as_ref().unwrap().title,
            "Desktop"
        );
    }

    #[test]
    fn reads_all_segments_of_a_compressed_rollout() {
        let root = tempfile::tempdir().unwrap();
        let sessions = root.path().join("sessions");
        fs::create_dir(&sessions).unwrap();
        let id = "01a07c95-7d45-7983-a759-ad414c92947e";
        for (clock, suffix, text) in [
            ("00-00-00", "", "first segment"),
            (
                "00-05-00",
                "_01a07cb2-cb63-7610-b7ff-ea388523104b",
                "second segment",
            ),
        ] {
            let path = sessions.join(format!("rollout-2026-09-07T{clock}-{id}{suffix}.jsonl.zst"));
            let body = if suffix.is_empty() {
                json!({"type": "event_msg", "payload": {"type": "user_message", "message": text}})
            } else {
                json!({"type": "event_msg", "payload": {"type": "item_completed", "item": {
                    "type": "UserMessage", "id": "message", "content": [{"type": "text", "text": text}],
                }}})
            };
            let mut line = serde_json::to_vec(&body).unwrap();
            line.push(b'\n');
            let compressed = zstd::encode_all(line.as_slice(), 1).unwrap();
            fs::write(path, compressed).unwrap();
        }
        assert_eq!(inventory(root.path()).unwrap().files.len(), 1);
        let transcript = fallback(root.path(), id, None).unwrap().unwrap();
        assert_eq!(transcript.items.len(), 2);
        assert_ne!(transcript.items[0].id, transcript.items[1].id);
        let actual: Vec<_> = transcript
            .items
            .into_iter()
            .filter_map(|item| {
                let ItemKind::UserMessage { content } = item.kind else {
                    return None;
                };
                match content.into_iter().next() {
                    Some(ContentBlock::Text { text }) => Some(text),
                    _ => None,
                }
            })
            .collect();
        assert_eq!(actual, ["first segment", "second segment"]);
    }

    #[test]
    fn rollout_activity_uses_the_latest_native_timestamp_across_segments() {
        let root = tempfile::tempdir().unwrap();
        let first = root.path().join("first.jsonl");
        let second = root.path().join("second.jsonl.zst");
        fs::write(
            &first,
            concat!(
                r#"{"type":"session_meta","payload":{"timestamp":"2026-09-07T00:00:00Z","source":"cli"}}"#,
                "\n",
                r#"{"type":"event_msg","timestamp":"2026-09-07T00:01:00Z","payload":{"type":"user_message","message":"First prompt"}}"#,
                "\n",
            ),
        )
        .unwrap();
        let tail = concat!(
            r#"{"type":"event_msg","timestamp":"2026-09-07T00:05:00Z","payload":{"type":"task_complete"}}"#,
            "\n",
            r#"{"type":"event_msg","timestamp":"2026-09-07T00:04:00Z"}"#,
            "\n",
            r#"{"type":"metadata","payload":{"title":"Renamed"}}"#,
            "\n",
        );
        fs::write(&second, zstd::encode_all(tail.as_bytes(), 1).unwrap()).unwrap();
        let id = "01a07c95-7d45-7983-a759-ad414c92947e";
        let record = rollout_record(&[first.clone(), second], id.into())
            .unwrap()
            .unwrap();
        assert_eq!(record.title, "First prompt");
        assert_eq!(
            Some(record.updated_at),
            timestamp_text("2026-09-07T00:05:00Z")
        );

        fs::write(&first, "{\"type\":\"metadata\"}\n").unwrap();
        let record = rollout_record(std::slice::from_ref(&first), id.into())
            .unwrap()
            .unwrap();
        assert_eq!(record.updated_at, modified_ms(&first));
    }

    #[test]
    fn aborted_rollout_turns_end_as_cancelled() {
        let root = tempfile::tempdir().unwrap();
        let sessions = root.path().join("sessions");
        fs::create_dir(&sessions).unwrap();
        let id = "01a07c95-7d45-7983-a759-ad414c92947e";
        fs::write(
            sessions.join(format!("rollout-2026-09-07T00-00-00-{id}.jsonl")),
            r#"{"type":"event_msg","payload":{"type":"user_message","message":"Stop me"}}
{"type":"event_msg","timestamp":"2026-09-07T00:00:05Z","payload":{"type":"turn_aborted","turn_id":"turn-one","reason":"interrupted"}}
"#,
        )
        .unwrap();
        let transcript = fallback(root.path(), id, None).unwrap().unwrap();
        let [_, end] = transcript.items.as_slice() else {
            panic!("expected a message and its end");
        };
        assert_eq!(end.turn_id.as_deref(), Some("turn-one"));
        assert!(matches!(
            end.kind,
            ItemKind::TurnEnd {
                stop_reason: StopReason::Cancelled,
                ..
            }
        ));
    }

    #[test]
    fn reads_latest_token_count_with_rollout_or_projection_items() {
        let root = tempfile::tempdir().unwrap();
        let sessions = root.path().join("sessions");
        fs::create_dir(&sessions).unwrap();
        let id = "01a07c95-7d45-7983-a759-ad414c92947e";
        fs::write(
            sessions.join(format!("rollout-2026-09-07T00-00-00-{id}.jsonl")),
            r#"{"type":"event_msg","payload":{"type":"user_message","message":"rollout"}}
{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":9},"total_token_usage":{"input_tokens":9},"model_context_window":200000}}}
{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":42,"cached_input_tokens":12,"output_tokens":8,"reasoning_output_tokens":3,"total_tokens":50},"total_token_usage":{"input_tokens":100,"cached_input_tokens":24,"output_tokens":20,"reasoning_output_tokens":6,"total_tokens":120},"model_context_window":828400}}}
{"type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{}}}
"#,
        )
        .unwrap();

        let transcript = fallback(root.path(), id, None).unwrap().unwrap();
        assert_eq!(transcript.items.len(), 1);
        assert_eq!(
            transcript.usage,
            ThreadUsage {
                last_turn: Some(TokenUsage {
                    input: Some(42),
                    cached_input: Some(12),
                    output: Some(8),
                    reasoning: Some(3),
                    context_used: Some(50),
                    context_window: Some(828_400),
                }),
                total: Some(TokenUsage {
                    input: Some(100),
                    cached_input: Some(24),
                    output: Some(20),
                    reasoning: Some(6),
                    context_used: None,
                    context_window: Some(828_400),
                }),
                rate_limits: Vec::new(),
                output_speed: None,
            }
        );

        let projection = Connection::open(root.path().join("thread_history_1.sqlite")).unwrap();
        projection
            .execute_batch(
                "CREATE TABLE thread_items(thread_id, rollout_ordinal, item_json, turn_id,
             started_at_ms, created_at_ms, completed_at_ms)",
            )
            .unwrap();
        let item = json!({"id": "projected", "type": "agentMessage", "text": "from projection"});
        projection
            .execute(
                "INSERT INTO thread_items VALUES (?1,1,?2,'turn',NULL,0,NULL)",
                (id, item.to_string()),
            )
            .unwrap();
        let projected = fallback(root.path(), id, None).unwrap().unwrap();
        assert_eq!(projected.items[0].id, "projected");
        assert_eq!(projected.usage, transcript.usage);
    }

    #[test]
    fn projection_pages_keep_sparse_ordinals_and_skip_unsupported_items() {
        let root = tempfile::tempdir().unwrap();
        let conn = Connection::open(root.path().join("thread_history_1.sqlite")).unwrap();
        conn.execute_batch(
            "CREATE TABLE thread_items(
            thread_id TEXT, rollout_ordinal INTEGER, item_json TEXT, turn_id TEXT,
            started_at_ms INTEGER, created_at_ms INTEGER, completed_at_ms INTEGER,
            PRIMARY KEY(thread_id,rollout_ordinal)
        )",
        )
        .unwrap();
        for (ordinal, kind) in [
            (3, "agentMessage"),
            (5, "unknown"),
            (9, "agentMessage"),
            (10, "agentMessage"),
        ] {
            conn.execute(
                "INSERT INTO thread_items VALUES ('session', ?1, ?2, 'turn', NULL, 10, NULL)",
                (
                    ordinal,
                    json!({"id": format!("item-{ordinal}"), "type": kind, "text": "answer"})
                        .to_string(),
                ),
            )
            .unwrap();
        }
        let page = projection_page(root.path(), "session", u64::MAX, 2)
            .unwrap()
            .unwrap();
        assert_eq!(
            page.items
                .iter()
                .map(|item| item.ordinal)
                .collect::<Vec<_>>(),
            [10, 11]
        );
        assert!(page.has_more);
        let previous = projection_page(root.path(), "session", page.items[0].ordinal, 2)
            .unwrap()
            .unwrap();
        assert_eq!(previous.items[0].ordinal, 4);
        assert!(!previous.has_more);
        for (ordinal, item) in [
            (20, json!({"id": "output", "type": "commandExecution", "aggregatedOutput": "ANSWER".repeat(2048)})),
            (21, json!({"id": "user", "type": "userMessage", "content": [
                {"text": "ANSWER"}, {"type": "image", "url": "data:image/png;base64,aW1hZ2U="}, {"text": "ÄÖ"},
            ]})),
            (22, json!({"id": "answer", "type": "agentMessage", "text": "ÄÖ äö"})),
        ] {
            conn.execute(
                "INSERT INTO thread_items VALUES ('session', ?1, ?2, 'turn', NULL, 10, NULL)",
                (ordinal, item.to_string()),
            )
            .unwrap();
        }
        let page = projection_page(root.path(), "session", u64::MAX, 2)
            .unwrap()
            .unwrap();
        let ItemKind::UserMessage { content } = &page.items[0].kind else {
            panic!("expected a user message");
        };
        assert!(matches!(&content[1], ContentBlock::Image { mime_type, data: Some(data), uri: None }
            if mime_type == "image/png" && data == "aW1hZ2U="));
        let visit = projection_find(root.path(), "session", "answer\näö")
            .unwrap()
            .unwrap();
        assert_eq!(visit.matches.len(), 1);
        assert_eq!(visit.matches[0].item_id, "user");
        assert_eq!(visit.matches[0].ordinal, 22);
        let visit = projection_find(root.path(), "session", "Äö").unwrap().unwrap();
        assert_eq!(visit.matches.len(), 2);
        assert_eq!(visit.matches[1].item_id, "answer");
        assert_eq!(visit.matches[1].count, 2);
    }

    #[test]
    fn native_exec_state_and_rollout_preserve_explicit_completion_metadata() {
        let root = tempfile::tempdir().unwrap();
        let id = "20000000-0000-4000-8000-000000000002";
        let state = Connection::open(root.path().join("state_5.sqlite")).unwrap();
        state
            .execute_batch(include_str!("../../../tests/fixtures/codex_state.sql"))
            .unwrap();
        drop(state);
        let sessions = root.path().join("sessions");
        fs::create_dir(&sessions).unwrap();
        fs::write(
            sessions.join(format!("rollout-2027-01-15T08-00-00-{id}.jsonl")),
            include_str!("../../../tests/fixtures/codex_rollout.jsonl"),
        )
        .unwrap();

        let inventory = inventory(root.path()).unwrap();
        assert!(inventory.authoritative && inventory.errors.is_empty());
        assert_eq!(inventory.files.len(), 1);
        let record = inventory.files[id].record.as_ref().unwrap();
        assert_eq!(record.source, ThreadSource::Exec);
        assert!(record.internal);
        assert_eq!(record.updated_at, 1_800_000_003_456);
        let transcript = fallback(root.path(), id, None).unwrap().unwrap();
        let [user, answer, first, second] = transcript.items.as_slice() else {
            panic!("expected the two native completion events");
        };
        assert_eq!(first.turn_id, user.turn_id);
        assert_eq!(first.turn_id, answer.turn_id);
        assert!(matches!(&answer.kind, ItemKind::AgentMessage { text, .. } if text == "Plum."));
        assert!(matches!(
            &first.kind,
            ItemKind::TurnEnd {
                stop_reason: StopReason::EndTurn,
                duration_ms: Some(3222),
                usage: Some(TokenUsage {
                    input: Some(12),
                    output: Some(3),
                    ..
                }),
            }
        ));
        assert!(matches!(
            &second.kind,
            ItemKind::TurnEnd {
                duration_ms: None,
                usage: None,
                ..
            }
        ));
    }
}
