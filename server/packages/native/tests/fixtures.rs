//! Golden fixture tests (T06): the generator reproduces the committed fixtures byte for byte.

use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use gitai_native::metrics::decode_metrics_batch;

const GENERATOR: &str = env!("CARGO_BIN_EXE_gen-metrics-fixtures");

fn committed_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../tests/fixtures/metrics")
}

/// The directory decoder tests read: `FIXTURES_DIR` when set (T44's drift job), else the committed fixtures.
fn fixtures_dir_from(env: Option<OsString>) -> PathBuf {
    env.map(PathBuf::from).unwrap_or_else(committed_dir)
}

fn generate_into(dir: &Path) {
    let status = Command::new(GENERATOR).arg("--out").arg(dir).status().unwrap();
    assert!(status.success(), "generator exited with {status}");
}

fn sorted_names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

// CMP-007, CMP-011: the generator output (upstream's own encoder plus the glue decoder) is byte-identical to
// the committed fixtures. Reads the committed directory, never FIXTURES_DIR.
#[test]
fn fixtures_up_to_date() {
    let out = tempfile::tempdir().unwrap();
    generate_into(out.path());
    let generated = sorted_names(out.path());
    let mut committed = sorted_names(&committed_dir());
    committed.retain(|name| name != "README.md");
    assert_eq!(generated, committed, "file lists differ");
    assert_eq!(generated.len(), 16, "8 batch files and 8 decoded goldens");
    for name in &generated {
        let want = fs::read(committed_dir().join(name)).unwrap();
        let got = fs::read(out.path().join(name)).unwrap();
        assert!(got == want, "{name} differs from the committed fixture");
    }
}

// CMP-011: the fixtures directory can be pointed elsewhere (T44's drift job).
#[test]
fn fixtures_dir_override() {
    let out = tempfile::tempdir().unwrap();
    generate_into(out.path());
    let dir = fixtures_dir_from(Some(OsString::from(out.path())));
    assert_eq!(dir, out.path());
    assert_eq!(fixtures_dir_from(None), committed_dir());
    let body = fs::read(dir.join("all_event_ids.json")).unwrap();
    let batch = decode_metrics_batch(&body).unwrap();
    assert_eq!(batch.events.len(), 9);
    assert!(batch.errors.is_empty());
}

// CMP-011: `--out` is required.
#[test]
fn generator_requires_out() {
    let output = Command::new(GENERATOR).output().unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("--out"), "usage message names --out: {stderr}");
}

// CMP-007: the addon builds against the pinned upstream commit.
#[test]
fn uses_pinned_upstream() {
    let manifest = fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml")).unwrap();
    let line = manifest
        .lines()
        .find(|line| line.starts_with("git-ai = "))
        .expect("git-ai dependency line");
    assert!(
        line.contains("git = \"https://github.com/git-ai-project/git-ai\""),
        "{line}"
    );
    assert!(
        line.contains("rev = \"cb36be43183841dfb378921eeb167469732667ce\""),
        "{line}"
    );
}
