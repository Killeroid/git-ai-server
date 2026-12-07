//! T19 helper tests (docs/tasks/T19-otel-user-tokens.md tests 4 to 8) against a mockito server, with an injected clock
//! and an injected sleep. OTL-006 (the helper prints the header; renews before expiry; never prompts).

use std::time::Duration;

use gitai_otel_helper::api::Api;
use gitai_otel_helper::headers;
use gitai_otel_helper::login::{self, Io};
use gitai_otel_helper::store::{Credentials, OtelCache, Store};
use mockito::{Matcher, Server};
use serde_json::json;

const NOW: i64 = 1_900_000_000;

fn store(dir: &tempfile::TempDir) -> Store {
    Store::in_dirs(&dir.path().join("config"), &dir.path().join("cache"))
}

fn creds(base: &str, access_in: i64, refresh_in: i64) -> Credentials {
    Credentials {
        base_url: base.to_owned(),
        access_token: "access-1".into(),
        access_expires_at: NOW + access_in,
        refresh_token: "refresh-1".into(),
        refresh_expires_at: NOW + refresh_in,
    }
}

fn rfc3339(unix: i64) -> String {
    chrono::DateTime::from_timestamp(unix, 0)
        .expect("time")
        .to_rfc3339()
}

fn header_json(token: &str) -> String {
    json!({"Authorization": format!("Bearer {token}")}).to_string()
}

#[test]
fn headers_uses_cache() {
    let mut server = Server::new();
    let any = server.mock("POST", Matcher::Any).expect(0).create();
    let dir = tempfile::tempdir().expect("tempdir");
    let store = store(&dir);
    let base = server.url();
    store
        .save_cache(&OtelCache {
            base_url: base.clone(),
            token: "cached.jwt.x".into(),
            expires_at: NOW + 3600,
        })
        .expect("cache");
    let api = Api::new(&base, None).expect("api");
    assert_eq!(
        headers::run(&store, &api, &base, NOW),
        header_json("cached.jwt.x")
    );
    any.assert(); // zero HTTP calls
}

#[test]
fn headers_refreshes() {
    let mut server = Server::new();
    let refresh = server
        .mock("POST", "/worker/oauth/token")
        .match_body(Matcher::PartialJson(
            json!({"grant_type": "refresh_token", "refresh_token": "refresh-1", "client_id": "gitai-otel-helper"}),
        ))
        .with_body(
            json!({"access_token": "access-2", "token_type": "Bearer", "expires_in": 3600,
                   "refresh_token": "refresh-2", "refresh_expires_in": 7_776_000})
            .to_string(),
        )
        .expect(1)
        .create();
    let otel = server
        .mock("POST", "/v1/otel/token")
        .match_header("authorization", "Bearer access-2")
        .with_body(json!({"token": "fresh.jwt.x", "expires_at": rfc3339(NOW + 3600)}).to_string())
        .expect(1)
        .create();
    let dir = tempfile::tempdir().expect("tempdir");
    let store = store(&dir);
    let base = server.url();
    store
        .save_credentials(&creds(&base, -10, 86_400))
        .expect("creds"); // the access token has expired
    let api = Api::new(&base, None).expect("api");
    assert_eq!(
        headers::run(&store, &api, &base, NOW),
        header_json("fresh.jwt.x")
    );
    refresh.assert();
    otel.assert();
    let cache = store.load_cache(&base).expect("cache written");
    assert_eq!(
        (cache.token.as_str(), cache.expires_at),
        ("fresh.jwt.x", NOW + 3600)
    );
    let saved = store.load_credentials(&base).expect("credentials renewed");
    assert_eq!(
        (saved.access_token.as_str(), saved.refresh_token.as_str()),
        ("access-2", "refresh-2")
    );
    // run twice: the second call is served from the cache without any request (mockito counts stay at 1)
    assert_eq!(
        headers::run(&store, &api, &base, NOW + 1),
        header_json("fresh.jwt.x")
    );
    refresh.assert();
    otel.assert();
}

#[test]
fn headers_not_signed_in() {
    let mut server = Server::new();
    let any = server.mock("POST", Matcher::Any).expect(0).create();
    let dir = tempfile::tempdir().expect("tempdir");
    let store = store(&dir);
    let base = server.url();
    let api = Api::new(&base, None).expect("api");
    assert_eq!(headers::run(&store, &api, &base, NOW), "{}");
    any.assert();
    let log = std::fs::read_to_string(store.log_path()).expect("log");
    assert!(log.contains("not signed in"));
}

#[test]
fn headers_refresh_rejected() {
    let mut server = Server::new();
    let refresh = server
        .mock("POST", "/worker/oauth/token")
        .with_status(400)
        .with_body(r#"{"error":"invalid_grant"}"#)
        .expect(1)
        .create();
    let dir = tempfile::tempdir().expect("tempdir");
    let store = store(&dir);
    let base = server.url();
    store
        .save_credentials(&creds(&base, -10, 86_400))
        .expect("creds");
    let api = Api::new(&base, None).expect("api");
    assert_eq!(headers::run(&store, &api, &base, NOW), "{}");
    refresh.assert();
    assert_eq!(store.load_credentials(&base), None, "credentials deleted");
    let log = std::fs::read_to_string(store.log_path()).expect("log");
    assert!(log.contains("run gitai-otel-helper login"));
    assert!(!log.contains("refresh-1"), "tokens are never logged");
}

#[test]
fn headers_network_error_prints_old_token_or_nothing() {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = store(&dir);
    let base = "http://127.0.0.1:1".to_owned(); // nothing listens
    store
        .save_credentials(&creds(&base, -10, 86_400))
        .expect("creds");
    let api = Api::new(&base, None).expect("api");
    assert_eq!(headers::run(&store, &api, &base, NOW), "{}");
    // an OTel token that has not expired yet (but is inside the renewal margin) is still better than nothing
    store
        .save_cache(&OtelCache {
            base_url: base.clone(),
            token: "old.jwt.x".into(),
            expires_at: NOW + 100,
        })
        .expect("cache");
    assert_eq!(
        headers::run(&store, &api, &base, NOW),
        header_json("old.jwt.x")
    );
    assert!(
        store.load_credentials(&base).is_some(),
        "a network error keeps the credentials"
    );
}

#[test]
fn login_handles_slow_down() {
    let mut server = Server::new();
    let device = server
        .mock("POST", "/worker/oauth/device/code")
        .match_body(Matcher::JsonString("{}".to_owned()))
        .with_body(
            json!({"device_code": "dev-1", "user_code": "BCDF-GHJK", "verification_uri": "https://x.example/device",
                   "expires_in": 600, "interval": 5})
            .to_string(),
        )
        .create();
    let grant = Matcher::PartialJson(json!({
        "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
        "device_code": "dev-1",
        "client_id": "gitai-otel-helper"
    }));
    // mockito serves mocks in creation order and moves on once one has had its expected hits
    let slow = server
        .mock("POST", "/worker/oauth/token")
        .match_body(grant.clone())
        .with_status(400)
        .with_body(r#"{"error":"slow_down"}"#)
        .expect(1)
        .create();
    let granted = server
        .mock("POST", "/worker/oauth/token")
        .match_body(grant)
        .with_body(
            json!({"access_token": "access-1", "token_type": "Bearer", "expires_in": 3600,
                   "refresh_token": "refresh-1", "refresh_expires_in": 7_776_000})
            .to_string(),
        )
        .expect(1)
        .create();
    let dir = tempfile::tempdir().expect("tempdir");
    let store = store(&dir);
    let base = server.url();
    let api = Api::new(&base, None).expect("api");
    let mut slept: Vec<Duration> = Vec::new();
    let mut said: Vec<String> = Vec::new();
    let mut opened: Vec<String> = Vec::new();
    let result = login::login(
        &store,
        &api,
        &base,
        &|| NOW,
        &mut Io {
            sleep: &mut |d| slept.push(d),
            say: &mut |line| said.push(line.to_owned()),
            open: &mut |url| opened.push(url.to_owned()),
        },
    )
    .expect("login");
    device.assert();
    slow.assert();
    granted.assert();
    // sleep the interval first, then 5 s more after slow_down
    assert_eq!(slept, vec![Duration::from_secs(5), Duration::from_secs(10)]);
    assert!(said.iter().any(|l| l == "GITAI_USER_CODE=BCDF-GHJK"));
    assert_eq!(opened, vec!["https://x.example/device".to_owned()]);
    assert_eq!(result.access_token, "access-1");
    assert_eq!(result.access_expires_at, NOW + 3600);
    assert_eq!(store.load_credentials(&base), Some(result));
}

#[test]
fn login_stops_on_denied_and_expired() {
    for (code, text) in [("access_denied", "denied"), ("expired_token", "expired")] {
        let mut server = Server::new();
        let _device = server
            .mock("POST", "/worker/oauth/device/code")
            .with_body(
                json!({"device_code": "d", "user_code": "BCDF-GHJK", "verification_uri": "https://x.example/device",
                       "expires_in": 600, "interval": 1})
                .to_string(),
            )
            .create();
        let _token = server
            .mock("POST", "/worker/oauth/token")
            .with_status(400)
            .with_body(json!({"error": code}).to_string())
            .create();
        let dir = tempfile::tempdir().expect("tempdir");
        let store = store(&dir);
        let base = server.url();
        let api = Api::new(&base, None).expect("api");
        let err = login::login(
            &store,
            &api,
            &base,
            &|| NOW,
            &mut Io {
                sleep: &mut |_| (),
                say: &mut |_| (),
                open: &mut |_| (),
            },
        )
        .expect_err("login must fail");
        assert!(err.to_lowercase().contains(text), "{err}");
        assert_eq!(store.load_credentials(&base), None);
    }
}
