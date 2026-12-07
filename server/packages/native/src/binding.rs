//! napi-rs adapters (feature `addon`): each export converts its arguments, calls the napi-free glue behind
//! `guard` (a panic becomes a thrown error with code `Native`) and converts the result. No logic lives here.
//! The TypeScript types of the JSON results are declared in `dts-header.d.ts`.

use std::ptr;

use napi::bindgen_prelude::{AsyncTask, Buffer, Null, ToNapiValue, TypeName};
use napi::{Env, JsError, Status, Task, ValueType, sys};
use napi_derive::napi;
use serde_json::Value;

use crate::metrics::TsField;
use crate::{NativeError, canonical, guard, ignore, metrics, notes, repo, session};

/// Runs the glue for an export. Exports return `napi::Result<T, &'static str>` (spelled out: napi-derive only
/// recognises a return type named `Result`), thrown as a JavaScript `Error` whose `code` is the `ErrorCode`.
fn run<T>(f: impl FnOnce() -> Result<T, NativeError>) -> napi::Result<T, &'static str> {
    guard(f).map_err(|err| napi::Error::new(err.code.as_str(), err.message))
}

/// Rejects an async task with the same coded error: the error object is created on the JavaScript thread and
/// handed back by reference, which napi-rs rethrows unchanged.
fn reject(env: Env, err: NativeError) -> napi::Error {
    napi::Error::from(JsError::from(napi::Error::new(err.code.as_str(), err.message)).into_unknown(env))
}

fn parse_json(text: &str) -> Result<Value, NativeError> {
    serde_json::from_str(text)
        .map_err(|err| NativeError::new(crate::ErrorCode::InvalidBatch, err.to_string()))
}

/// The metrics API version of the pinned upstream crate (exposed to JavaScript as `metricsApiVersion`).
#[napi]
pub fn metrics_api_version() -> u32 {
    u32::from(git_ai::metrics::METRICS_API_VERSION)
}

#[napi(ts_return_type = "NativeParsedNote")]
pub fn parse_note(content: String) -> napi::Result<Json, &'static str> {
    run(|| notes::parse_note(&content)).map(Json)
}

#[napi(ts_return_type = "Promise<NativeDecodedBatch>")]
pub fn decode_metrics_batch(body: Buffer) -> AsyncTask<DecodeTask> {
    AsyncTask::new(DecodeTask { body })
}

#[napi(ts_return_type = "Promise<Buffer>")]
pub fn redact_session_events(body: Buffer, indices: Vec<u32>) -> AsyncTask<RedactTask> {
    AsyncTask::new(RedactTask { body, indices })
}

#[napi]
pub fn event_hash(e: u32, t: u32, v_json: String, a_json: String) -> napi::Result<String, &'static str> {
    run(|| {
        Ok(canonical::event_hash(
            u64::from(e),
            u64::from(t),
            &parse_json(&v_json)?,
            &parse_json(&a_json)?,
        ))
    })
}

#[napi]
pub fn canonical_json(json: String) -> napi::Result<String, &'static str> {
    run(|| Ok(canonical::canonical_json(&parse_json(&json)?)))
}

#[napi]
pub fn normalize_repo_url(raw: String) -> napi::Result<Option<String>, &'static str> {
    run(|| Ok(repo::normalize_repo_url(&raw)))
}

#[napi]
pub fn default_ignore_patterns() -> napi::Result<Vec<String>, &'static str> {
    run(|| Ok(ignore::default_ignore_patterns()))
}

#[napi]
pub fn claude_session_key(external_uuid: String) -> napi::Result<String, &'static str> {
    run(|| Ok(session::claude_session_key(&external_uuid)))
}

/// Holds upstream's compiled matcher: build once, check many paths (09 section 10 G54).
#[napi]
pub struct IgnoreMatcher {
    inner: ignore::IgnoreMatcher,
}

#[napi]
impl IgnoreMatcher {
    #[napi(constructor)]
    pub fn new(patterns: Vec<String>) -> napi::Result<Self, &'static str> {
        run(|| {
            Ok(Self {
                inner: ignore::ignore_matcher(&patterns),
            })
        })
    }

    #[napi]
    pub fn is_ignored(&self, path: String) -> napi::Result<bool, &'static str> {
        run(|| Ok(self.inner.is_ignored(&path)))
    }
}

pub struct DecodeTask {
    body: Buffer,
}

impl Task for DecodeTask {
    type Output = Result<Value, NativeError>;
    type JsValue = Json;

    /// Runs on the libuv threadpool (09 section 10.8 TS8).
    fn compute(&mut self) -> napi::Result<Self::Output> {
        Ok(guard(|| {
            metrics::decode_metrics_batch(&self.body).map(|batch| batch.to_json(TsField::UnixSeconds))
        }))
    }

    fn resolve(&mut self, env: Env, output: Self::Output) -> napi::Result<Json> {
        output.map(Json).map_err(|err| reject(env, err))
    }
}

pub struct RedactTask {
    body: Buffer,
    indices: Vec<u32>,
}

impl Task for RedactTask {
    type Output = Result<Vec<u8>, NativeError>;
    type JsValue = Buffer;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        Ok(guard(|| {
            metrics::redact_session_events(&self.body, &self.indices)
        }))
    }

    fn resolve(&mut self, env: Env, output: Self::Output) -> napi::Result<Buffer> {
        output.map(Buffer::from).map_err(|err| reject(env, err))
    }
}

/// Plain JavaScript data for a JSON value. Numbers become JavaScript numbers: the glue has already written
/// every integer beyond 2^53 - 1 as a decimal string (09 section 5.0).
pub struct Json(Value);

impl TypeName for Json {
    fn type_name() -> &'static str {
        "JsonValue"
    }

    fn value_type() -> ValueType {
        ValueType::Unknown
    }
}

impl ToNapiValue for Json {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> napi::Result<sys::napi_value> {
        // SAFETY: called by napi-rs on the JavaScript thread with a live `env`.
        unsafe { json_to_napi(env, &val.0) }
    }
}

fn check(status: sys::napi_status) -> napi::Result<()> {
    if status == sys::Status::napi_ok {
        Ok(())
    } else {
        Err(napi::Error::from_status(Status::from(status)))
    }
}

/// # Safety
/// `env` must be the live environment of the current JavaScript thread. Recursion depth is bounded by
/// `serde_json`'s parse recursion limit.
unsafe fn json_to_napi(env: sys::napi_env, value: &Value) -> napi::Result<sys::napi_value> {
    unsafe {
        match value {
            Value::Null => Null::to_napi_value(env, Null),
            Value::Bool(b) => bool::to_napi_value(env, *b),
            Value::Number(n) => f64::to_napi_value(env, n.as_f64().unwrap_or(f64::NAN)),
            Value::String(s) => <&str>::to_napi_value(env, s.as_str()),
            Value::Array(items) => {
                let mut array = ptr::null_mut();
                check(sys::napi_create_array_with_length(env, items.len(), &mut array))?;
                for (index, item) in (0u32..).zip(items) {
                    check(sys::napi_set_element(env, array, index, json_to_napi(env, item)?))?;
                }
                Ok(array)
            }
            Value::Object(map) => {
                let mut object = ptr::null_mut();
                check(sys::napi_create_object(env, &mut object))?;
                for (key, item) in map {
                    let key = <&str>::to_napi_value(env, key.as_str())?;
                    check(sys::napi_set_property(env, object, key, json_to_napi(env, item)?))?;
                }
                Ok(object)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // OPS-002 (T01): the addon links the pinned upstream crate.
    #[test]
    fn metrics_api_version_is_1() {
        assert_eq!(metrics_api_version(), 1);
    }
}
