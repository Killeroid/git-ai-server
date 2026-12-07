//! Where the helper keeps its state: credentials in the OS keychain (service `gitai-otel-helper`, account = base URL)
//! with a 0600 file as the fallback, the cached OTel token and a small log file. Tokens are never logged.

use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

pub const SERVICE: &str = "gitai-otel-helper";
const LOG_LIMIT_BYTES: u64 = 1_000_000;

/// The git-ai OAuth tokens (times are unix seconds).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Credentials {
    pub base_url: String,
    pub access_token: String,
    pub access_expires_at: i64,
    pub refresh_token: String,
    pub refresh_expires_at: i64,
}

/// The last OTel JWT the server gave us (`expires_at` in unix seconds).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OtelCache {
    pub base_url: String,
    pub token: String,
    pub expires_at: i64,
}

pub struct Store {
    config_dir: PathBuf,
    cache_dir: PathBuf,
    use_keyring: bool,
}

impl Store {
    /// The user's real directories and the OS keychain.
    pub fn system() -> Result<Store, String> {
        let config = dirs::config_dir().ok_or("no config directory for this user")?;
        let cache = dirs::cache_dir().ok_or("no cache directory for this user")?;
        Ok(Store {
            config_dir: config.join(SERVICE),
            cache_dir: cache.join(SERVICE),
            use_keyring: true,
        })
    }

    /// Files only, in the given directories (tests, and any machine without a keychain).
    pub fn in_dirs(config_dir: &Path, cache_dir: &Path) -> Store {
        Store {
            config_dir: config_dir.to_owned(),
            cache_dir: cache_dir.to_owned(),
            use_keyring: false,
        }
    }

    fn credentials_path(&self) -> PathBuf {
        self.config_dir.join("credentials.json")
    }

    fn cache_path(&self) -> PathBuf {
        self.cache_dir.join("otel-token.json")
    }

    pub fn log_path(&self) -> PathBuf {
        self.cache_dir.join("helper.log")
    }

    fn entry(&self, base_url: &str) -> Option<keyring::Entry> {
        if self.use_keyring {
            keyring::Entry::new(SERVICE, base_url).ok()
        } else {
            None
        }
    }

    pub fn load_credentials(&self, base_url: &str) -> Option<Credentials> {
        let from_keychain = self.entry(base_url).and_then(|e| e.get_password().ok());
        let text = from_keychain.or_else(|| fs::read_to_string(self.credentials_path()).ok())?;
        let creds: Credentials = serde_json::from_str(&text).ok()?;
        (creds.base_url == base_url).then_some(creds)
    }

    /// Keychain first; when that fails (no Secret Service, WSL, an SSH box) the 0600 file.
    pub fn save_credentials(&self, creds: &Credentials) -> Result<(), String> {
        let text = serde_json::to_string(creds).map_err(|e| e.to_string())?;
        if let Some(entry) = self.entry(&creds.base_url)
            && entry.set_password(&text).is_ok()
        {
            let _ = fs::remove_file(self.credentials_path());
            return Ok(());
        }
        write_private(&self.credentials_path(), text.as_bytes())
    }

    pub fn delete_credentials(&self, base_url: &str) {
        if let Some(entry) = self.entry(base_url) {
            let _ = entry.delete_credential();
        }
        let _ = fs::remove_file(self.credentials_path());
    }

    pub fn load_cache(&self, base_url: &str) -> Option<OtelCache> {
        let cache: OtelCache =
            serde_json::from_str(&fs::read_to_string(self.cache_path()).ok()?).ok()?;
        (cache.base_url == base_url).then_some(cache)
    }

    pub fn save_cache(&self, cache: &OtelCache) -> Result<(), String> {
        let text = serde_json::to_string(cache).map_err(|e| e.to_string())?;
        write_private(&self.cache_path(), text.as_bytes())
    }

    pub fn delete_cache(&self) {
        let _ = fs::remove_file(self.cache_path());
    }

    /// One line in `helper.log` (rotated at 1 MB). Messages never carry tokens; a failure to log is ignored.
    pub fn log(&self, now: i64, message: &str) {
        let path = self.log_path();
        let _ = fs::create_dir_all(&self.cache_dir);
        if fs::metadata(&path).is_ok_and(|m| m.len() > LOG_LIMIT_BYTES) {
            let _ = fs::rename(&path, path.with_extension("log.1"));
        }
        if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(&path) {
            let _ = writeln!(file, "{now} {message}");
        }
    }
}

/// Writes `bytes` to `path` readable by the owner only: a new temp file in the same directory (mode 0600, created
/// exclusively), fsync, then a rename over the target, so a parallel reader sees the old or the new file, never a part.
/// Directories are created with mode 0700 (on Windows the user profile ACL applies).
fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let dir = path.parent().ok_or("no directory for the file")?;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt as _;
        builder.mode(0o700);
    }
    builder
        .create(dir)
        .map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let temp = dir.join(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::SeqCst)
    ));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let written = options.open(&temp).and_then(|mut file| {
        file.write_all(bytes)?;
        file.sync_all()
    });
    let result = written.and_then(|()| fs::rename(&temp, path));
    if let Err(e) = result {
        let _ = fs::remove_file(&temp);
        return Err(format!("cannot write {}: {e}", path.display()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_round_trip_with_private_mode() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = Store::in_dirs(&dir.path().join("config"), &dir.path().join("cache"));
        let creds = Credentials {
            base_url: "https://a.example".into(),
            access_token: "a".into(),
            access_expires_at: 10,
            refresh_token: "r".into(),
            refresh_expires_at: 20,
        };
        store.save_credentials(&creds).expect("save");
        assert_eq!(store.load_credentials("https://a.example"), Some(creds));
        assert_eq!(store.load_credentials("https://other.example"), None);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = fs::metadata(store.credentials_path())
                .expect("meta")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        store.delete_credentials("https://a.example");
        assert_eq!(store.load_credentials("https://a.example"), None);
    }

    #[test]
    fn log_rotates_at_one_megabyte() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = Store::in_dirs(dir.path(), dir.path());
        fs::write(store.log_path(), vec![b'x'; 1_000_001]).expect("seed");
        store.log(1, "fresh");
        assert!(dir.path().join("helper.log.1").exists());
        assert_eq!(
            fs::read_to_string(store.log_path()).expect("read"),
            "1 fresh\n"
        );
    }
}
