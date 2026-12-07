//! Claude session key (05 section 0 F2, OTL-017).

/// Upstream `generate_session_id(uuid, "claude")`: `"s_" + sha256("claude:" + uuid)[0..14]`.
pub fn claude_session_key(external_uuid: &str) -> String {
    git_ai::authorship::authorship_log_serialization::generate_session_id(external_uuid, "claude")
}
