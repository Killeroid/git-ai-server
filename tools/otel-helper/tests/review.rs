//! Review fixes R1 to R3 for the helper: https only, no redirects, bounded bodies, only `invalid_grant` and 401 end the
//! sign-in, atomic private files. OTL-006.

use std::fs;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use gitai_otel_helper::api::{Api, Refresh};
use gitai_otel_helper::headers;
use gitai_otel_helper::store::{Credentials, OtelCache, Store};
use mockito::{Matcher, Server};
use serde_json::json;

const NOW: i64 = 1_900_000_000;

fn header_json(token: &str) -> String {
    json!({ "Authorization": format!("Bearer {token}") }).to_string()
}

#[test]
fn api_refuses_plain_http_except_loopback_and_localtest() {
    assert!(Api::new("http://evil.example", None).is_err());
    assert!(Api::new("http://localhost.evil.example", None).is_err());
    assert!(Api::new("http://127.0.0.1.evil.example", None).is_err());
    assert!(Api::new("ftp://x.example", None).is_err());
    assert!(Api::new("https://gitai.example.com", None).is_ok());
    assert!(Api::new("http://localhost:8080", None).is_ok());
    assert!(Api::new("http://127.0.0.1:1", None).is_ok());
    assert!(Api::new("http://gitai.localtest.me", None).is_ok());
}

#[test]
fn redirects_are_not_followed() {
    let mut target = Server::new();
    let leak = target.mock("POST", Matcher::Any).expect(0).create();
    let mut server = Server::new();
    let _redirect = server
        .mock("POST", "/worker/oauth/token")
        .with_status(307)
        .with_header("location", &format!("{}/steal", target.url()))
        .create();
    let api = Api::new(&server.url(), None).expect("api");
    assert!(matches!(api.refresh("refresh-1"), Refresh::Unavailable(_)));
    leak.assert();
}

#[test]
fn oversized_response_is_refused() {
    let mut server = Server::new();
    let _big = server
        .mock("POST", "/worker/oauth/token")
        .with_body(vec![b'x'; 1_100_000])
        .create();
    let api = Api::new(&server.url(), None).expect("api");
    assert!(matches!(api.refresh("r"), Refresh::Unavailable(_)));
}

#[test]
fn refresh_failures_other_than_invalid_grant_keep_the_credentials() {
    for (status, body, signed_out) in [
        (400, r#"{"error":"invalid_grant"}"#, true),
        (401, "", true),
        (400, r#"{"error":"invalid_request"}"#, false),
        (408, "", false),
        (429, "", false),
        (403, "", false),
        (500, "", false),
    ] {
        let mut server = Server::new();
        let _m = server
            .mock("POST", "/worker/oauth/token")
            .with_status(status)
            .with_body(body)
            .create();
        let dir = tempfile::tempdir().expect("tempdir");
        let store = Store::in_dirs(&dir.path().join("c"), &dir.path().join("k"));
        let base = server.url();
        store
            .save_credentials(&Credentials {
                base_url: base.clone(),
                access_token: "a".into(),
                access_expires_at: NOW - 10,
                refresh_token: "r".into(),
                refresh_expires_at: NOW + 86_400,
            })
            .expect("creds");
        store
            .save_cache(&OtelCache {
                base_url: base.clone(),
                token: "old.jwt.x".into(),
                expires_at: NOW + 100,
            })
            .expect("cache");
        let api = Api::new(&base, None).expect("api");
        let out = headers::run(&store, &api, &base, NOW);
        if signed_out {
            assert_eq!(out, "{}", "{status} {body}");
            assert_eq!(store.load_credentials(&base), None, "{status} {body}");
        } else {
            assert_eq!(out, header_json("old.jwt.x"), "{status} {body}");
            assert!(store.load_credentials(&base).is_some(), "{status} {body}");
        }
    }
}

#[test]
fn concurrent_reader_never_sees_a_partial_file() {
    let dir = tempfile::tempdir().expect("tempdir");
    let cache_dir = dir.path().join("k");
    let store = Arc::new(Store::in_dirs(&dir.path().join("c"), &cache_dir));
    let make = |n: usize| OtelCache {
        base_url: "https://a.example".into(),
        token: "t".repeat(n),
        expires_at: 1,
    };
    store.save_cache(&make(10)).expect("seed");
    let done = Arc::new(AtomicBool::new(false));
    let reader = {
        let (store, done) = (store.clone(), done.clone());
        std::thread::spawn(move || {
            let mut reads = 0u32;
            while !done.load(Ordering::SeqCst) {
                assert!(
                    store.load_cache("https://a.example").is_some(),
                    "file always present and complete"
                );
                reads += 1;
            }
            reads
        })
    };
    for i in 0..300 {
        store.save_cache(&make(10 + (i % 7) * 3000)).expect("write");
    }
    done.store(true, Ordering::SeqCst);
    assert!(reader.join().expect("reader") > 0);
    assert_eq!(
        fs::read_dir(&cache_dir).expect("ls").count(),
        1,
        "no temp files left"
    );
}

#[cfg(unix)]
#[test]
fn directories_are_private() {
    use std::os::unix::fs::PermissionsExt as _;
    let dir = tempfile::tempdir().expect("tempdir");
    let store = Store::in_dirs(&dir.path().join("c"), &dir.path().join("k"));
    store
        .save_cache(&OtelCache {
            base_url: "b".into(),
            token: "t".into(),
            expires_at: 1,
        })
        .expect("save");
    let mode = fs::metadata(dir.path().join("k"))
        .expect("meta")
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o700);
}
