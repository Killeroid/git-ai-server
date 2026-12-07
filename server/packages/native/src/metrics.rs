//! Metrics batch decoding (05 section 3; ING-001, ING-003, ING-008, ING-010). Positions are read only through
//! upstream `PosEncoded::from_sparse`; this module only maps each upstream public field to a JSON property.

use git_ai::metrics::events::DaemonIngestAnomalyValues;
use git_ai::metrics::pos_encoded::PosField;
use git_ai::metrics::types::SparseArray;
use git_ai::metrics::{
    AgentUsageValues, CheckpointValues, CommittedValues, EventAttributes, InstallHooksValues,
    OtelTraceValues, PosEncoded, RewriteCommittedValues, SessionEventValues, TokenUsageValues,
};
use serde_json::{Map, Number, Value, json};

use crate::canonical::event_hash;
use crate::{ErrorCode, NativeError};

/// One decoded event. `attrs` and `values` are already in the JavaScript shape (09 section 5.4).
#[derive(Debug, Clone, PartialEq)]
pub struct DecodedEvent {
    pub index: usize,
    pub event_id: u16,
    pub t: u32,
    pub attrs: Map<String, Value>,
    pub values: Value,
    /// The original event object, with integers outside the JavaScript safe range as decimal strings.
    pub raw: Value,
    pub event_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventError {
    pub index: usize,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DecodedBatch {
    pub events: Vec<DecodedEvent>,
    pub errors: Vec<EventError>,
}

/// How `DecodedBatch::to_json` writes an event's time: whole unix seconds for the addon (`ts_unix_s`, the
/// facade builds the `Date`), ISO-8601 with milliseconds for the golden `.decoded.json` files (`ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TsField {
    UnixSeconds,
    Iso8601,
}

impl DecodedBatch {
    pub fn to_json(&self, ts: TsField) -> Value {
        let events: Vec<Value> = self
            .events
            .iter()
            .map(|event| {
                let mut map = Map::new();
                map.insert("index".into(), json!(event.index));
                map.insert("event_id".into(), json!(event.event_id));
                match ts {
                    TsField::UnixSeconds => map.insert("ts_unix_s".into(), json!(event.t)),
                    TsField::Iso8601 => map.insert("ts".into(), Value::String(iso8601(event.t))),
                };
                map.insert("attrs".into(), Value::Object(event.attrs.clone()));
                map.insert("values".into(), event.values.clone());
                map.insert("raw".into(), event.raw.clone());
                map.insert("event_hash".into(), Value::String(event.event_hash.clone()));
                Value::Object(map)
            })
            .collect();
        let errors: Vec<Value> = self
            .errors
            .iter()
            .map(|err| json!({"index": err.index, "error": err.error}))
            .collect();
        json!({"events": events, "errors": errors})
    }
}

/// Decodes a metrics upload body. Throws `InvalidBatch` only for a structurally broken envelope; a broken event
/// becomes a per-event error and an unknown event id decodes as `unknown` (forward compatibility).
pub fn decode_metrics_batch(body: &[u8]) -> Result<DecodedBatch, NativeError> {
    let envelope = parse_envelope(body)?;
    let mut batch = DecodedBatch {
        events: Vec::new(),
        errors: Vec::new(),
    };
    for (index, element) in events_of(&envelope).iter().enumerate() {
        match decode_event(index, element) {
            Ok(event) => batch.events.push(event),
            Err(error) => batch.errors.push(EventError {
                index,
                error: error.to_string(),
            }),
        }
    }
    Ok(batch)
}

/// Sets position 0 (`raw_json`) of the listed SessionEvent and OtelTrace events to null and re-serialises the
/// envelope; every other value is kept (T16 prompt exclusion, 09 section 10 C1). Indices that do not name such an
/// event with a position 0 are left alone.
pub fn redact_session_events(body: &[u8], indices: &[u32]) -> Result<Vec<u8>, NativeError> {
    let mut envelope = parse_envelope(body)?;
    if let Some(events) = envelope.get_mut("events").and_then(Value::as_array_mut) {
        for &index in indices {
            let Some(event) = events.get_mut(index as usize).and_then(Value::as_object_mut) else {
                continue;
            };
            let is_session = matches!(event.get("e").and_then(Value::as_u64), Some(5) | Some(6));
            if let (true, Some(values)) = (is_session, event.get_mut("v").and_then(Value::as_object_mut))
                && values.contains_key("0")
            {
                values.insert("0".into(), Value::Null);
            }
        }
    }
    serde_json::to_vec(&envelope).map_err(|err| NativeError::new(ErrorCode::InvalidBatch, err.to_string()))
}

fn parse_envelope(body: &[u8]) -> Result<Value, NativeError> {
    let invalid = |message: String| NativeError::new(ErrorCode::InvalidBatch, message);
    let envelope: Value =
        serde_json::from_slice(body).map_err(|err| invalid(format!("body is not valid JSON: {err}")))?;
    let Some(object) = envelope.as_object() else {
        return Err(invalid("body is not a JSON object".into()));
    };
    if object.get("v").and_then(Value::as_u64) != Some(1) {
        return Err(invalid("envelope version v must be 1".into()));
    }
    if !object.get("events").is_some_and(Value::is_array) {
        return Err(invalid("events must be an array".into()));
    }
    Ok(envelope)
}

fn events_of(envelope: &Value) -> &[Value] {
    envelope
        .get("events")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
}

fn decode_event(index: usize, element: &Value) -> Result<DecodedEvent, &'static str> {
    let event = element.as_object().ok_or("event is not an object")?;
    let t = event
        .get("t")
        .and_then(Value::as_u64)
        .and_then(|t| u32::try_from(t).ok())
        .ok_or("t is missing or not a u32")?;
    let e = event
        .get("e")
        .and_then(Value::as_u64)
        .and_then(|e| u16::try_from(e).ok())
        .ok_or("e is missing or not a u16")?;
    let empty = Value::Object(Map::new());
    let v = sparse_object(event.get("v"), &empty).ok_or("v is not an object")?;
    let a = sparse_object(event.get("a"), &empty).ok_or("a is not an object")?;
    let v_sparse = to_sparse(v);
    let raw = js_safe(element);

    let values = match e {
        1 => tagged(
            "committed",
            committed(&<CommittedValues as PosEncoded>::from_sparse(&v_sparse)),
        ),
        2 => {
            let AgentUsageValues {} = <AgentUsageValues as PosEncoded>::from_sparse(&v_sparse);
            tagged("agent_usage", Map::new())
        }
        3 => tagged(
            "install_hooks",
            install_hooks(&<InstallHooksValues as PosEncoded>::from_sparse(&v_sparse)),
        ),
        4 => tagged(
            "checkpoint",
            checkpoint(&<CheckpointValues as PosEncoded>::from_sparse(&v_sparse)),
        ),
        5 => {
            let SessionEventValues {
                raw_json,
                external_event_id,
                external_parent_event_id,
                external_tool_use_id,
            } = <SessionEventValues as PosEncoded>::from_sparse(&v_sparse);
            tagged(
                "session_event",
                transcript(
                    &raw_json,
                    &external_event_id,
                    &external_parent_event_id,
                    &external_tool_use_id,
                ),
            )
        }
        6 => {
            let OtelTraceValues {
                raw_json,
                external_event_id,
                external_parent_event_id,
                external_tool_use_id,
            } = <OtelTraceValues as PosEncoded>::from_sparse(&v_sparse);
            tagged(
                "otel_trace",
                transcript(
                    &raw_json,
                    &external_event_id,
                    &external_parent_event_id,
                    &external_tool_use_id,
                ),
            )
        }
        7 => tagged(
            "rewrite_committed",
            rewrite_committed(&<RewriteCommittedValues as PosEncoded>::from_sparse(&v_sparse)),
        ),
        8 => tagged(
            "daemon_ingest_anomaly",
            daemon_ingest_anomaly(&<DaemonIngestAnomalyValues as PosEncoded>::from_sparse(&v_sparse)),
        ),
        9 => tagged(
            "token_usage",
            token_usage(&<TokenUsageValues as PosEncoded>::from_sparse(&v_sparse)),
        ),
        _ => json!({"kind": "unknown", "event_id": e, "raw": raw.clone()}),
    };

    Ok(DecodedEvent {
        index,
        event_id: e,
        t,
        attrs: attributes(&<EventAttributes as PosEncoded>::from_sparse(&to_sparse(a))),
        values,
        raw,
        event_hash: event_hash(u64::from(e), u64::from(t), v, a),
    })
}

/// Missing `v`/`a` decode as `{}`; present but not an object is a per-event error.
fn sparse_object<'a>(value: Option<&'a Value>, empty: &'a Value) -> Option<&'a Value> {
    match value {
        None => Some(empty),
        Some(object @ Value::Object(_)) => Some(object),
        Some(_) => None,
    }
}

fn to_sparse(object: &Value) -> SparseArray {
    object
        .as_object()
        .map(|map| map.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default()
}

fn tagged(kind: &str, values: Map<String, Value>) -> Value {
    json!({"kind": kind, "values": Value::Object(values)})
}

/// The JavaScript form of one upstream field value: `u64` as a decimal string, other numbers as numbers.
trait ToJs {
    fn to_js(&self) -> Value;
}

impl ToJs for u32 {
    fn to_js(&self) -> Value {
        json!(self)
    }
}

impl ToJs for u64 {
    fn to_js(&self) -> Value {
        Value::String(self.to_string())
    }
}

impl ToJs for f64 {
    fn to_js(&self) -> Value {
        Number::from_f64(*self).map_or(Value::Null, Value::Number)
    }
}

impl ToJs for String {
    fn to_js(&self) -> Value {
        Value::String(self.clone())
    }
}

impl<T: ToJs> ToJs for Vec<T> {
    fn to_js(&self) -> Value {
        Value::Array(self.iter().map(ToJs::to_js).collect())
    }
}

/// `PosField` three states: not set = absent, `Some(None)` = `null`, `Some(Some(v))` = the value.
fn put<T: ToJs>(map: &mut Map<String, Value>, name: &str, field: &PosField<T>) {
    match field {
        None => {}
        Some(None) => {
            map.insert(name.into(), Value::Null);
        }
        Some(Some(value)) => {
            map.insert(name.into(), value.to_js());
        }
    }
}

/// Maps the public fields of an upstream struct to properties of the same name. The struct is destructured
/// exhaustively (no `..`), so a field added upstream fails the build (T44's drift run; review note T06-R6).
macro_rules! pos_fields {
    ($fn_name:ident, $ty:ident, [$($field:ident),* $(,)?]) => {
        fn $fn_name(values: &$ty) -> Map<String, Value> {
            let $ty { $($field),* } = values;
            let mut map = Map::new();
            $(put(&mut map, stringify!($field), $field);)*
            map
        }
    };
}

pos_fields!(
    attributes,
    EventAttributes,
    [
        git_ai_version,
        repo_url,
        author,
        commit_sha,
        base_commit_sha,
        branch,
        tool,
        model,
        prompt_id,
        session_id,
        trace_id,
        parent_session_id,
        external_session_id,
        external_parent_session_id,
        custom_attributes,
        pricing_catalog,
    ]
);
pos_fields!(
    committed,
    CommittedValues,
    [
        human_additions,
        git_diff_deleted_lines,
        git_diff_added_lines,
        tool_model_pairs,
        ai_additions,
        ai_accepted,
        first_checkpoint_ts,
        commit_subject,
        commit_body,
        authorship_note,
        hunks,
        author_ts,
        commit_ts,
        patch_id,
        commit_source,
    ]
);
pos_fields!(install_hooks, InstallHooksValues, [tool_id, status, message]);
pos_fields!(
    checkpoint,
    CheckpointValues,
    [
        checkpoint_ts,
        kind,
        file_path,
        lines_added,
        lines_deleted,
        lines_added_sloc,
        lines_deleted_sloc,
        external_tool_use_id,
        edit_kind,
        checkpoint_type,
        attribution_recovery_metadata,
    ]
);
pos_fields!(
    rewrite_committed,
    RewriteCommittedValues,
    [
        human_additions,
        git_diff_deleted_lines,
        git_diff_added_lines,
        tool_model_pairs,
        ai_additions,
        ai_accepted,
        commit_subject,
        commit_body,
        authorship_note,
        hunks,
        operation_kind,
        original_commit_shas,
    ]
);
pos_fields!(
    daemon_ingest_anomaly,
    DaemonIngestAnomalyValues,
    [
        trace_payloads_dropped_queue_full,
        trace_connections_dropped,
        telemetry_metric_batches_dropped,
        checkpoints_dropped,
    ]
);
pos_fields!(
    token_usage,
    TokenUsageValues,
    [
        bucket_ts,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        total_tokens,
        reasoning_output_tokens,
        est_cost_micro_usd,
        credits,
        message_count,
        emitted_seq,
        speed,
        speed_inferred,
        cache_write_1h_tokens,
        long_context_input_tokens,
        long_context_output_tokens,
        long_context_cache_read_tokens,
        long_context_cache_write_tokens,
        long_context_cache_write_1h_tokens,
        transcript_cost_micro_usd,
    ]
);

/// SessionEvent and OtelTrace (upstream fields are not `PosField`s): `raw_json` is always present (`null` when
/// position 0 is missing, 09 section 5.4), the ids are present only when set.
fn transcript(
    raw_json: &Value,
    external_event_id: &Option<String>,
    external_parent_event_id: &Option<String>,
    external_tool_use_id: &Option<String>,
) -> Map<String, Value> {
    let mut map = Map::new();
    map.insert("raw_json".into(), js_safe(raw_json));
    for (name, id) in [
        ("external_event_id", external_event_id),
        ("external_parent_event_id", external_parent_event_id),
        ("external_tool_use_id", external_tool_use_id),
    ] {
        if let Some(id) = id {
            map.insert(name.into(), Value::String(id.clone()));
        }
    }
    map
}

/// Copies `value`, writing every integer outside the JavaScript safe range (2^53 - 1) as a decimal string.
fn js_safe(value: &Value) -> Value {
    const MAX_SAFE: u64 = (1 << 53) - 1;
    match value {
        Value::Number(n) => {
            let unsafe_int = n
                .as_u64()
                .map(|u| u > MAX_SAFE)
                .or_else(|| n.as_i64().map(|i| i.unsigned_abs() > MAX_SAFE));
            if unsafe_int == Some(true) {
                Value::String(n.to_string())
            } else {
                value.clone()
            }
        }
        Value::Array(items) => Value::Array(items.iter().map(js_safe).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), js_safe(v))).collect()),
        other => other.clone(),
    }
}

/// `YYYY-MM-DDTHH:MM:SS.000Z` for unix seconds (the form of JavaScript's `Date.toISOString`).
fn iso8601(t: u32) -> String {
    let secs = i64::from(t);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Civil date from days since 1970-01-01 (H. Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.000Z",
        rem / 3_600,
        rem % 3_600 / 60,
        rem % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso8601_matches_known_instants() {
        assert_eq!(iso8601(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso8601(1_730_000_000), "2024-10-27T03:33:20.000Z");
        assert_eq!(iso8601(951_782_400), "2000-02-29T00:00:00.000Z");
        assert_eq!(iso8601(u32::MAX), "2106-02-07T06:28:15.000Z");
    }

    // ING-001: integers beyond 2^53 - 1 inside raw values survive as exact decimal strings.
    #[test]
    fn js_safe_stringifies_only_unsafe_integers() {
        let value: Value =
            serde_json::from_str(r#"{"a":[9007199254740991,9007199254740992,-9007199254740993,1.5]}"#)
                .unwrap_or_default();
        assert_eq!(
            js_safe(&value),
            json!({"a": [9_007_199_254_740_991u64, "9007199254740992", "-9007199254740993", 1.5]})
        );
    }
}
