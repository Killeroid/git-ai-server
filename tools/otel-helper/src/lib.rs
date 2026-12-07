//! `gitai-otel-helper` (T19): signs a developer in once with the server's OAuth device flow and prints the
//! `Authorization` header that Claude Code's `otelHeadersHelper` setting needs. The logic lives here so the tests can
//! drive it with a mock server, an injected clock and an injected sleep; `main.rs` is only the command line.

pub mod api;
pub mod headers;
pub mod login;
pub mod store;

use std::path::Path;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Deserialize;

/// The OAuth `client_id` the server accepts for this helper (09 section 10 B5).
pub const CLIENT_ID: &str = "gitai-otel-helper";

/// A token is renewed when it has this many seconds or fewer left (clock skew and slow starts, T19 "Rules").
pub const RENEW_MARGIN_SECS: i64 = 300;

/// What the helper reads from an OTel JWT it received from the server (it never verifies the signature: the server does).
#[derive(Debug, Deserialize)]
pub struct Claims {
    pub email: Option<String>,
    pub exp: Option<i64>,
}

/// The claims of a JWT, or `None` when the text is not one.
pub fn jwt_claims(token: &str) -> Option<Claims> {
    let payload = token.split('.').nth(1)?;
    let bytes = URL_SAFE_NO_PAD.decode(payload).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// The server's base URL, without a trailing slash: `--base-url`, else `GITAI_OTEL_HELPER_BASE_URL`, else `api_base_url`
/// in `<home>/.git-ai/config.json`, else an error.
pub fn resolve_base_url(
    flag: Option<&str>,
    env: Option<&str>,
    home: Option<&Path>,
) -> Result<String, String> {
    let from_config = home.and_then(|h| {
        let text = std::fs::read_to_string(h.join(".git-ai").join("config.json")).ok()?;
        let value: serde_json::Value = serde_json::from_str(&text).ok()?;
        value.get("api_base_url")?.as_str().map(str::to_owned)
    });
    flag.map(str::to_owned)
        .or_else(|| env.map(str::to_owned))
        .or(from_config)
        .map(|url| url.trim().trim_end_matches('/').to_owned())
        .filter(|url| !url.is_empty())
        .ok_or_else(|| {
            "no server URL: pass --base-url, set GITAI_OTEL_HELPER_BASE_URL, or set api_base_url in ~/.git-ai/config.json"
                .to_owned()
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_url_resolution_order() {
        let home = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir_all(home.path().join(".git-ai")).expect("mkdir");
        std::fs::write(
            home.path().join(".git-ai").join("config.json"),
            r#"{"api_base_url":"https://config.example/"}"#,
        )
        .expect("write");
        let h = Some(home.path());
        assert_eq!(
            resolve_base_url(
                Some("https://flag.example/"),
                Some("https://env.example"),
                h
            )
            .as_deref(),
            Ok("https://flag.example")
        );
        assert_eq!(
            resolve_base_url(None, Some("https://env.example"), h).as_deref(),
            Ok("https://env.example")
        );
        assert_eq!(
            resolve_base_url(None, None, h).as_deref(),
            Ok("https://config.example")
        );
        assert!(resolve_base_url(None, None, None).is_err());
    }

    #[test]
    fn claims_are_read_without_verifying() {
        let payload = URL_SAFE_NO_PAD.encode(r#"{"email":"a@b.test","exp":42}"#);
        let claims = jwt_claims(&format!("h.{payload}.s")).expect("claims");
        assert_eq!(claims.email.as_deref(), Some("a@b.test"));
        assert_eq!(claims.exp, Some(42));
        assert!(jwt_claims("not-a-jwt").is_none());
    }
}
