//! Canonical JSON and the metrics `event_hash` (T04 definition, ING-010).

use serde_json::Value;
use sha2::{Digest, Sha256};

/// Object keys sorted ascending by byte order at every level, arrays in order, numbers as `serde_json` prints
/// them, no whitespace. Does not rely on `serde_json`'s map ordering (feature unification may change it).
pub fn canonical_json(value: &Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));
            out.push('{');
            for (i, (key, item)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(key.clone()).to_string());
                out.push(':');
                write_canonical(item, out);
            }
            out.push('}');
        }
        scalar => out.push_str(&scalar.to_string()),
    }
}

/// Lowercase hex SHA-256 of `"{e}|{t}|{canonical(v)}|{canonical(a)}"`.
pub fn event_hash(e: u64, t: u64, v: &Value, a: &Value) -> String {
    let text = format!("{e}|{t}|{}|{}", canonical_json(v), canonical_json(a));
    hex::encode(Sha256::digest(text.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // ING-010
    #[test]
    fn sorts_keys_by_bytes_recursively() {
        let value = json!({"b": [{"z": 1, "a": null}], "13": true, "2": "x\"y"});
        assert_eq!(
            canonical_json(&value),
            r#"{"13":true,"2":"x\"y","b":[{"a":null,"z":1}]}"#
        );
    }
}
