//! The binary itself (T19 definition of done: `gitai-otel-helper headers` with no credentials prints `{}` and exits 0).
//! OTL-006. A scratch HOME keeps it away from the real keychain files, and the server URL points at a closed port.

use std::process::{Command, Output};

fn run(home: &std::path::Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_gitai-otel-helper"))
        .args(args)
        .env_clear()
        .env("HOME", home)
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_CACHE_HOME", home.join("cache"))
        .output()
        .expect("run the helper")
}

#[test]
fn headers_without_credentials_prints_an_empty_object() {
    let home = tempfile::tempdir().expect("tempdir");
    let out = run(
        home.path(),
        &["headers", "--base-url", "http://127.0.0.1:1"],
    );
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(String::from_utf8_lossy(&out.stdout), "{}\n");
}

#[test]
fn headers_without_a_server_url_still_prints_an_empty_object() {
    let home = tempfile::tempdir().expect("tempdir");
    let out = run(home.path(), &["headers"]);
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(String::from_utf8_lossy(&out.stdout), "{}\n");
}

#[test]
fn status_exits_1_when_nobody_is_signed_in() {
    let home = tempfile::tempdir().expect("tempdir");
    let out = run(home.path(), &["status", "--base-url", "http://127.0.0.1:1"]);
    assert_eq!(out.status.code(), Some(1));
}

#[test]
fn logout_is_safe_when_signed_out() {
    let home = tempfile::tempdir().expect("tempdir");
    let out = run(home.path(), &["logout", "--base-url", "http://127.0.0.1:1"]);
    assert_eq!(out.status.code(), Some(0));
}
