//! `gen-metrics-fixtures --out <dir>`: writes the golden metrics fixtures (09 section 5.4, section 10 F4; CMP-011).
//! CI only; not part of the runtime image, and not part of the library: the addon has no compile-time
//! dependency on `tests/` or on this code (review note T06-R1).
//!
//! Batches are built with upstream's own encoder (`MetricEvent::with_timestamp`, `MetricsBatch`); each
//! `<name>.decoded.json` is the glue decoder's output for that file. Everything is deterministic: fixed
//! timestamps and a fixed-key-order printer.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use clap::Parser;
use git_ai::metrics::events::DaemonIngestAnomalyValues;
use git_ai::metrics::{
    AgentUsageValues, CheckpointValues, CommittedValues, EventAttributes, InstallHooksValues, MetricEvent,
    MetricsBatch, OtelTraceValues, PosEncoded, RewriteCommittedValues, SessionEventValues, TokenUsageValues,
};
use gitai_native::metrics::{TsField, decode_metrics_batch};
use gitai_native::session::claude_session_key;
use serde_json::{Value, json};

#[derive(Parser)]
#[command(about = "Write the golden metrics fixtures from the pinned upstream encoder")]
struct Args {
    /// Directory to write the fixtures into (created if missing).
    #[arg(long)]
    out: PathBuf,
}

fn main() -> io::Result<()> {
    let args = Args::parse();
    write_fixtures(&args.out)
}

/// The note fixture, read at run time so the library never depends on `tests/` (review note T06-R1).
const NOTE_PATH: &str = "../../../tests/fixtures/notes/ai_session.txt";
const COMMIT_SHA: &str = "7734793b756b3921c88db5375a8c156e9532447b";
const CLAUDE_UUID: &str = "cb947e5b-246e-4253-a953-631f7e464c6b";
const T0: u32 = 1_730_000_000;

/// Hand-written, not encoder output: one valid event, three structurally broken ones and one unknown id.
const BAD_EVENTS: &str = concat!(
    r#"{"v":1,"events":[{"t":1730000000,"e":1,"v":{"0":3,"3":["all"],"5":[0]},"#,
    r#""a":{"0":"1.7.6","1":"https://github.com/acme/alpha"}},{"t":"oops","e":1},7,{"t":1,"e":4,"v":[]},"#,
    r#"{"t":1,"e":99,"v":{"0":1}}]}"#,
    "\n"
);

/// Writes the 8 batch files and their `.decoded.json` goldens into `dir` (created if missing).
fn write_fixtures(dir: &Path) -> io::Result<()> {
    let note = fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join(NOTE_PATH))?;
    fs::create_dir_all(dir)?;
    let encoded =
        |events: Vec<MetricEvent>| serde_json::to_value(MetricsBatch::new(events)).map(|b| pretty(&b));
    let files = [
        ("all_event_ids", encoded(all_event_ids(&note))?),
        ("bad_events", BAD_EVENTS.to_string()),
        ("checkpoint_ai", encoded(checkpoint_ai())?),
        ("committed_basic", encoded(vec![committed_basic(&note)])?),
        ("committed_human_only", encoded(vec![committed_human_only()])?),
        ("rewrite_committed", encoded(vec![rewrite_committed(T0, &note)])?),
        ("session_event_claude", encoded(session_event_claude())?),
        ("token_usage_reemit", encoded(token_usage_reemit())?),
    ];
    for (name, body) in files {
        let decoded = decode_metrics_batch(body.as_bytes())
            .map_err(|err| io::Error::other(format!("{name}: {}", err.message)))?;
        fs::write(dir.join(format!("{name}.json")), &body)?;
        fs::write(
            dir.join(format!("{name}.decoded.json")),
            pretty(&decoded.to_json(TsField::Iso8601)),
        )?;
    }
    Ok(())
}

fn commit_attrs() -> EventAttributes {
    EventAttributes::with_version("1.7.6")
        .repo_url("https://github.com/acme/alpha")
        .author("Dev One <dev1@acme.test>")
        .commit_sha(COMMIT_SHA)
}

fn claude_attrs() -> EventAttributes {
    EventAttributes::with_version("1.7.6")
        .repo_url("https://github.com/acme/alpha")
        .author("Dev One <dev1@acme.test>")
        .tool("claude")
        .model("claude-sonnet-4-5")
        .external_session_id(CLAUDE_UUID)
        .session_id(claude_session_key(CLAUDE_UUID))
}

fn ai_pairs() -> Vec<String> {
    vec!["all".to_string(), "claude::claude-sonnet-4-5".to_string()]
}

fn committed_basic(note: &str) -> MetricEvent {
    let values = CommittedValues::new()
        .human_additions(3)
        .git_diff_added_lines(15)
        .tool_model_pairs(ai_pairs())
        .ai_additions(vec![12, 12])
        .ai_accepted(vec![10, 10])
        .authorship_note(note);
    MetricEvent::with_timestamp(T0, &values, commit_attrs().to_sparse())
}

fn committed_human_only() -> MetricEvent {
    let values = CommittedValues::new()
        .human_additions(5)
        .git_diff_added_lines(5)
        .tool_model_pairs(vec!["all".to_string()])
        .ai_additions(vec![0]);
    MetricEvent::with_timestamp(T0, &values, commit_attrs().to_sparse())
}

fn checkpoint(t: u32, file_path: &str, lines: u32) -> MetricEvent {
    let values = CheckpointValues::new()
        .checkpoint_ts(u64::from(t))
        .kind("ai_agent")
        .file_path(file_path)
        .lines_added(lines)
        .lines_deleted(0)
        .lines_added_sloc(lines)
        .lines_deleted_sloc(0);
    MetricEvent::with_timestamp(t, &values, claude_attrs().to_sparse())
}

fn checkpoint_ai() -> Vec<MetricEvent> {
    vec![
        checkpoint(T0, "src/main.rs", 12),
        checkpoint(T0 + 60, "src/lib.rs", 7),
    ]
}

fn session_event_claude() -> Vec<MetricEvent> {
    let id = |n: u32| format!("e1000000-0000-4000-8000-00000000000{n}");
    let line = |n: u32, kind: &str, parent: Value, content: Value| {
        json!({
            "type": kind,
            "uuid": id(n),
            "parentUuid": parent,
            "sessionId": CLAUDE_UUID,
            "message": {"role": if kind == "assistant" { "assistant" } else { "user" }, "content": content},
        })
    };
    let user = line(1, "user", Value::Null, json!("add a hello function"));
    let assistant = line(
        2,
        "assistant",
        json!(id(1)),
        json!([{"type": "tool_use", "id": "toolu_01", "name": "Edit", "input": {"file_path": "src/main.rs"}}]),
    );
    let result = line(
        3,
        "user",
        json!(id(2)),
        json!([{"type": "tool_result", "tool_use_id": "toolu_01", "content": "ok"}]),
    );
    let events = [
        SessionEventValues::with_ids(user, Some(id(1)), None, None),
        SessionEventValues::with_ids(assistant, Some(id(2)), Some(id(1)), None),
        SessionEventValues::with_ids(result, Some(id(3)), Some(id(2)), Some("toolu_01".to_string())),
    ];
    events
        .iter()
        .zip(0..)
        .map(|(values, n)| MetricEvent::with_timestamp(T0 + n, values, claude_attrs().to_sparse()))
        .collect()
}

fn token_usage(t: u32, output: u64, total: u64, seq: u64) -> MetricEvent {
    let values = TokenUsageValues::new()
        .bucket_ts(1_729_998_000)
        .input_tokens(1_200)
        .output_tokens(output)
        .cache_read_tokens(5_000)
        .cache_write_tokens(300)
        .total_tokens(total)
        .message_count(4)
        .emitted_seq(seq)
        .speed(0);
    MetricEvent::with_timestamp(t, &values, claude_attrs().to_sparse())
}

fn token_usage_reemit() -> Vec<MetricEvent> {
    vec![
        token_usage(T0, 900, 7_400, 1),
        token_usage(T0 + 300, 850, 7_350, 2),
    ]
}

fn rewrite_committed(t: u32, note: &str) -> MetricEvent {
    let values = RewriteCommittedValues::new()
        .human_additions(2)
        .git_diff_added_lines(14)
        .tool_model_pairs(ai_pairs())
        .ai_additions(vec![12, 12])
        .ai_accepted(vec![12, 12])
        .authorship_note(note)
        .operation_kind("squash_merge")
        .original_commit_shas((1..=3).map(|d: u32| d.to_string().repeat(40)).collect());
    MetricEvent::with_timestamp(t, &values, commit_attrs().to_sparse())
}

fn all_event_ids(note: &str) -> Vec<MetricEvent> {
    let committed = CommittedValues::new()
        .human_additions(1)
        .tool_model_pairs(vec!["all".to_string()])
        .ai_additions(vec![0]);
    let hooks = InstallHooksValues::new()
        .tool_id("claude".to_string())
        .status("installed".to_string());
    let checkpoint = CheckpointValues::new()
        .checkpoint_ts(u64::from(T0 + 3))
        .kind("ai_agent")
        .file_path("src/main.rs")
        .lines_added(1)
        .lines_deleted(0)
        .lines_added_sloc(1)
        .lines_deleted_sloc(0);
    let session = SessionEventValues::new(json!({"type": "user", "uuid": "e1"}));
    let trace = OtelTraceValues::with_ids(
        json!({"name": "claude_code.tool", "spanId": "abc"}),
        Some("abc".into()),
        None,
        None,
    );
    vec![
        MetricEvent::with_timestamp(T0, &committed, commit_attrs().to_sparse()),
        MetricEvent::with_timestamp(T0 + 1, &AgentUsageValues::new(), commit_attrs().to_sparse()),
        MetricEvent::with_timestamp(T0 + 2, &hooks, commit_attrs().to_sparse()),
        MetricEvent::with_timestamp(T0 + 3, &checkpoint, commit_attrs().to_sparse()),
        MetricEvent::with_timestamp(T0 + 4, &session, claude_attrs().to_sparse()),
        MetricEvent::with_timestamp(T0 + 5, &trace, claude_attrs().to_sparse()),
        rewrite_committed(T0 + 6, note),
        MetricEvent::with_timestamp(
            T0 + 7,
            &DaemonIngestAnomalyValues::new(1, 2, 3, 4),
            commit_attrs().to_sparse(),
        ),
        token_usage(T0 + 8, 100, 6_600, 1),
    ]
}

/// Pretty JSON with a fixed key order (sparse arrays are `HashMap`s): decimal-number keys first, numerically,
/// then the other keys by bytes; two-space indent; trailing newline.
fn pretty(value: &Value) -> String {
    let mut out = String::new();
    write_pretty(value, 0, &mut out);
    out.push('\n');
    out
}

fn write_pretty(value: &Value, depth: usize, out: &mut String) {
    let indent = |out: &mut String, depth: usize| out.push_str(&"  ".repeat(depth));
    match value {
        Value::Array(items) if !items.is_empty() => {
            out.push_str("[\n");
            for (i, item) in items.iter().enumerate() {
                indent(out, depth + 1);
                write_pretty(item, depth + 1, out);
                out.push_str(if i + 1 < items.len() { ",\n" } else { "\n" });
            }
            indent(out, depth);
            out.push(']');
        }
        Value::Object(map) if !map.is_empty() => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by_key(|(key, _)| (key.parse::<u64>().map_or((1, 0), |n| (0, n)), key.as_bytes()));
            out.push_str("{\n");
            let count = entries.len();
            for (i, (key, item)) in entries.into_iter().enumerate() {
                indent(out, depth + 1);
                out.push_str(&Value::String(key.clone()).to_string());
                out.push_str(": ");
                write_pretty(item, depth + 1, out);
                out.push_str(if i + 1 < count { ",\n" } else { "\n" });
            }
            indent(out, depth);
            out.push('}');
        }
        other => out.push_str(&other.to_string()),
    }
}
