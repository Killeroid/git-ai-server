//! Tests of the napi-free glue over the pinned upstream crate (T06).

use gitai_native::metrics::decode_metrics_batch;
use gitai_native::{ErrorCode, guard};
use serde_json::{Value, json};

fn batch(event: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({ "v": 1, "events": [event] })).unwrap()
}

fn decoded_values(event: Value) -> Value {
    let decoded = decode_metrics_batch(&batch(event)).unwrap();
    assert!(decoded.errors.is_empty(), "{:?}", decoded.errors);
    decoded.events[0].values.clone()
}

fn hostile_bodies() -> Vec<Vec<u8>> {
    let mut deep = "[".repeat(10_000).into_bytes();
    deep.extend("]".repeat(10_000).into_bytes());
    let mut big = b"{\"v\":1,\"events\":[{\"t\":1,\"e\":5,\"v\":{\"0\":\"".to_vec();
    big.extend(std::iter::repeat_n(b'x', 5 * 1024 * 1024));
    big.extend(b"\"}}]}");
    vec![
        Vec::new(),
        b"{".to_vec(),
        deep,
        big,
        vec![0x7b, 0xff, 0xfe, 0x7d],
        br#"{"v":1,"events":[null,[],"x",{"t":1,"e":1,"v":{"0":{"0":[[]]}}}]}"#.to_vec(),
    ]
}

// ING-003: hostile bodies become InvalidBatch or per-event errors; a panic becomes the Native error value.
#[test]
fn glue_does_not_panic_on_hostile_input() {
    for body in hostile_bodies() {
        let outcome = guard(|| decode_metrics_batch(&body));
        match outcome {
            // The 5 MB string decodes as one event; the mixed batch as one event and three errors.
            Ok(decoded) => assert!(!decoded.events.is_empty()),
            Err(err) => assert_eq!(err.code, ErrorCode::InvalidBatch, "{}", err.message),
        }
    }
    let panicked: Result<(), _> = guard(|| panic!("boom"));
    let err = panicked.unwrap_err();
    assert_eq!(err.code, ErrorCode::Native);
    assert!(err.message.contains("boom"), "{}", err.message);
    // A formatted panic message can quote client input: it is not passed on.
    let input = "secret note text";
    let formatted: Result<(), _> = guard(|| panic!("bad input {input}"));
    let err = formatted.unwrap_err();
    assert_eq!(err.code, ErrorCode::Native);
    assert!(!err.message.contains(input), "{}", err.message);
    // The source location is kept for diagnostics (review note T06-R4), also on another thread, as on the
    // libuv threadpool that runs decodeMetricsBatch.
    assert!(err.message.contains("tests/glue.rs:"), "{}", err.message);
    let on_pool = std::thread::spawn(|| guard::<()>(|| panic!("pool {}", 1)))
        .join()
        .unwrap();
    let err = on_pool.unwrap_err();
    assert_eq!(err.code, ErrorCode::Native);
    assert!(err.message.contains("tests/glue.rs:"), "{}", err.message);
}

// ING-001: u64 fields are decimal strings (exact), u32 fields are numbers.
#[test]
fn u64_values_serialize_as_strings() {
    let values = decoded_values(
        json!({"t": 1, "e": 9, "v": {"0": 1_729_998_000u64, "1": u64::MAX, "9": 4, "10": 9_007_199_254_740_993u64}}),
    );
    assert_eq!(values["kind"], "token_usage");
    assert_eq!(values["values"]["input_tokens"], json!("18446744073709551615"));
    assert_eq!(values["values"]["emitted_seq"], json!("9007199254740993"));
    assert_eq!(values["values"]["bucket_ts"], json!("1729998000"));
    assert_eq!(values["values"]["message_count"], json!(4));
}

// ING-003: explicit null stays null, not set stays absent.
#[test]
fn three_state_fields() {
    let explicit = decoded_values(json!({"t": 1, "e": 1, "v": {"0": null}}));
    assert_eq!(explicit["values"].get("human_additions"), Some(&Value::Null));
    let not_set = decoded_values(json!({"t": 1, "e": 1, "v": {}}));
    assert_eq!(not_set["values"].get("human_additions"), None);
    let attrs_null = decode_metrics_batch(&batch(json!({"t": 1, "e": 2, "a": {"1": null}}))).unwrap();
    assert_eq!(attrs_null.events[0].attrs.get("repo_url"), Some(&Value::Null));
    assert_eq!(attrs_null.events[0].attrs.get("author"), None);
}

fn all_positions(count: usize) -> Value {
    let mut map = serde_json::Map::new();
    for pos in 0..count {
        map.insert(pos.to_string(), Value::Null);
    }
    Value::Object(map)
}

fn names(value: &Value) -> Vec<String> {
    value
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect()
}

fn sorted(list: &[&str]) -> Vec<String> {
    let mut list: Vec<String> = list.iter().map(|name| (*name).to_string()).collect();
    list.sort();
    list
}

// ING-001, ING-008: every position set gives exactly the upstream public field names (T06 task table, as
// reconciled with src/metrics/events.rs and src/metrics/attrs.rs at the pinned rev).
#[test]
fn getter_names_match_05() {
    let table: [(u16, &str, &[&str]); 9] = [
        (
            1,
            "committed",
            &[
                "human_additions",
                "git_diff_deleted_lines",
                "git_diff_added_lines",
                "tool_model_pairs",
                "ai_additions",
                "ai_accepted",
                "first_checkpoint_ts",
                "commit_subject",
                "commit_body",
                "authorship_note",
                "hunks",
                "author_ts",
                "commit_ts",
                "patch_id",
                "commit_source",
            ],
        ),
        (2, "agent_usage", &[]),
        (3, "install_hooks", &["tool_id", "status", "message"]),
        (
            4,
            "checkpoint",
            &[
                "checkpoint_ts",
                "kind",
                "file_path",
                "lines_added",
                "lines_deleted",
                "lines_added_sloc",
                "lines_deleted_sloc",
                "external_tool_use_id",
                "edit_kind",
                "checkpoint_type",
                "attribution_recovery_metadata",
            ],
        ),
        (
            5,
            "session_event",
            &[
                "raw_json",
                "external_event_id",
                "external_parent_event_id",
                "external_tool_use_id",
            ],
        ),
        (
            6,
            "otel_trace",
            &[
                "raw_json",
                "external_event_id",
                "external_parent_event_id",
                "external_tool_use_id",
            ],
        ),
        (
            7,
            "rewrite_committed",
            &[
                "human_additions",
                "git_diff_deleted_lines",
                "git_diff_added_lines",
                "tool_model_pairs",
                "ai_additions",
                "ai_accepted",
                "commit_subject",
                "commit_body",
                "authorship_note",
                "hunks",
                "operation_kind",
                "original_commit_shas",
            ],
        ),
        (
            8,
            "daemon_ingest_anomaly",
            &[
                "trace_payloads_dropped_queue_full",
                "trace_connections_dropped",
                "telemetry_metric_batches_dropped",
                "checkpoints_dropped",
            ],
        ),
        (
            9,
            "token_usage",
            &[
                "bucket_ts",
                "input_tokens",
                "output_tokens",
                "cache_read_tokens",
                "cache_write_tokens",
                "total_tokens",
                "reasoning_output_tokens",
                "est_cost_micro_usd",
                "credits",
                "message_count",
                "emitted_seq",
                "speed",
                "speed_inferred",
                "cache_write_1h_tokens",
                "long_context_input_tokens",
                "long_context_output_tokens",
                "long_context_cache_read_tokens",
                "long_context_cache_write_tokens",
                "long_context_cache_write_1h_tokens",
                "transcript_cost_micro_usd",
            ],
        ),
    ];
    for (e, kind, fields) in table {
        // Session and trace ids are strings, not PosFields: give every position a string so they are all set.
        let v = if e == 5 || e == 6 {
            json!({"0": {"k": 1}, "1": "a", "2": "b", "3": "c"})
        } else {
            all_positions(40)
        };
        let values = decoded_values(json!({"t": 1, "e": e, "v": v, "a": all_positions(40)}));
        assert_eq!(values["kind"], kind, "e={e}");
        assert_eq!(names(&values["values"]), sorted(fields), "e={e}");
    }
    let decoded = decode_metrics_batch(&batch(json!({"t": 1, "e": 2, "a": all_positions(40)}))).unwrap();
    let attrs = Value::Object(decoded.events[0].attrs.clone());
    assert_eq!(
        names(&attrs),
        sorted(&[
            "git_ai_version",
            "repo_url",
            "author",
            "commit_sha",
            "base_commit_sha",
            "branch",
            "tool",
            "model",
            "prompt_id",
            "session_id",
            "trace_id",
            "parent_session_id",
            "external_session_id",
            "external_parent_session_id",
            "custom_attributes",
            "pricing_catalog",
        ])
    );
}
