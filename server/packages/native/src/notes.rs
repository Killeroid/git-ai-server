//! Note parsing through upstream `AuthorshipLog` (NOT-012). The result is the `ParsedNote` JSON shape of
//! 09 section 5.4.

use std::collections::{BTreeMap, BTreeSet};

use git_ai::authorship::authorship_log::LineRange;
use git_ai::authorship::authorship_log_serialization::AuthorshipLog;
use git_ai::authorship::working_log::AgentId;
use serde_json::{Value, json};

use crate::{ErrorCode, NativeError};

/// Parses a serialized note (`ParsedNote`): known-human `h_` lines are skipped, `s_…::t_…` keys become their
/// session part, any other key is a legacy prompt hash. Throws `InvalidNote` when upstream rejects the text.
pub fn parse_note(content: &str) -> Result<Value, NativeError> {
    let log = AuthorshipLog::deserialize_from_string(content)
        .map_err(|err| NativeError::new(ErrorCode::InvalidNote, err.to_string()))?;
    let metadata = &log.metadata;

    let mut ranges: Vec<(String, u32, String, u32)> = Vec::new();
    for file in &log.attestations {
        for entry in &file.entries {
            if entry.hash.starts_with("h_") {
                continue;
            }
            let session_key = entry.hash.split("::").next().unwrap_or_default().to_string();
            for range in &entry.line_ranges {
                let (start, end) = match range {
                    LineRange::Single(line) => (*line, *line),
                    LineRange::Range(start, end) => (*start, *end),
                };
                ranges.push((file.file_path.clone(), start, session_key.clone(), end));
            }
        }
    }
    ranges.sort();

    // Every AI key with lines, plus every metadata record (a session whose lines were all overwritten still
    // counts), keyed and sorted by session key.
    let mut agents: BTreeMap<String, Option<(&AgentId, &Option<String>)>> = BTreeMap::new();
    let keys: BTreeSet<&String> = ranges.iter().map(|range| &range.2).collect();
    for key in keys {
        let record = if key.starts_with("s_") {
            metadata.sessions.get(key).map(|r| (&r.agent_id, &r.human_author))
        } else {
            metadata.prompts.get(key).map(|r| (&r.agent_id, &r.human_author))
        };
        agents.insert(key.clone(), record);
    }
    for (key, record) in &metadata.sessions {
        agents
            .entry(key.clone())
            .or_insert(Some((&record.agent_id, &record.human_author)));
    }
    for (key, record) in &metadata.prompts {
        agents
            .entry(key.clone())
            .or_insert(Some((&record.agent_id, &record.human_author)));
    }
    let sessions: Vec<Value> = agents
        .into_iter()
        .map(|(session_key, record)| match record {
            Some((agent, human_author)) => json!({
                "session_key": session_key,
                "agent": agent.tool,
                "model": if agent.model.is_empty() { Value::Null } else { Value::String(agent.model.clone()) },
                "external_session_id": agent.id,
                "human_author": human_author,
            }),
            None => json!({
                "session_key": session_key,
                "agent": null,
                "model": null,
                "external_session_id": null,
                "human_author": null,
            }),
        })
        .collect();

    let human_only = ranges.is_empty();
    let ranges: Vec<Value> = ranges
        .into_iter()
        .map(|(file_path, start_line, session_key, end_line)| {
            json!({"file_path": file_path, "session_key": session_key, "start_line": start_line, "end_line": end_line})
        })
        .collect();
    Ok(json!({
        "schema_version": metadata.schema_version,
        "base_commit_sha": metadata.base_commit_sha,
        "sessions": sessions,
        "ranges": ranges,
        "human_only": human_only,
    }))
}
