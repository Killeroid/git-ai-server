//! `gitai-otel-helper` command line (T19). `headers` prints exactly one JSON object on stdout and exits 0, always.

use std::path::PathBuf;
use std::process::{Command, ExitCode, Stdio};
use std::time::{Duration, Instant};

use clap::{Parser, Subcommand};
use gitai_otel_helper::api::Api;
use gitai_otel_helper::login::{self, Io};
use gitai_otel_helper::store::Store;
use gitai_otel_helper::{headers, jwt_claims, resolve_base_url};

const HEADERS_BUDGET: Duration = Duration::from_secs(5);

#[derive(Parser)]
#[command(
    name = "gitai-otel-helper",
    version,
    about = "OTel auth header helper for Claude Code (git-ai Teams)"
)]
struct Cli {
    /// The server, for example https://gitai.example.com (default: GITAI_OTEL_HELPER_BASE_URL, then api_base_url in ~/.git-ai/config.json)
    #[arg(long, global = true)]
    base_url: Option<String>,
    #[command(subcommand)]
    command: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Sign in once with the device flow
    Login,
    /// Print the Authorization header as a JSON object (for Claude Code's otelHeadersHelper)
    Headers,
    /// Show who is signed in; exit 1 when nobody is
    Status,
    /// Delete the stored credentials and the cached token
    Logout,
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

fn home() -> Option<PathBuf> {
    dirs::home_dir()
}

fn base_url(cli: &Cli) -> Result<String, String> {
    let env = std::env::var("GITAI_OTEL_HELPER_BASE_URL").ok();
    resolve_base_url(cli.base_url.as_deref(), env.as_deref(), home().as_deref())
}

fn headers_text(cli: &Cli, started: Instant) -> String {
    let Ok(base) = base_url(cli) else {
        return "{}".to_owned();
    };
    let (Ok(store), Ok(api)) = (
        Store::system(),
        Api::new(&base, Some(started + HEADERS_BUDGET)),
    ) else {
        return "{}".to_owned();
    };
    headers::run(&store, &api, &base, now())
}

fn browser(url: &str) {
    let opener = if cfg!(target_os = "macos") {
        Command::new("open")
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
    } else if cfg!(target_os = "windows") {
        Command::new("cmd")
            .args(["/c", "start", "", url])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
    } else {
        Command::new("xdg-open")
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
    };
    drop(opener); // a missing browser is not an error
}

fn do_login(cli: &Cli) -> Result<(), String> {
    let base = base_url(cli)?;
    let store = Store::system()?;
    let api = Api::new(&base, None)?;
    let mut say = |line: &str| eprintln!("{line}");
    login::login(
        &store,
        &api,
        &base,
        &now,
        &mut Io {
            sleep: &mut std::thread::sleep,
            say: &mut say,
            open: &mut browser,
        },
    )?;
    // prove it works: one run of the headers logic
    let started = Instant::now();
    let api = Api::new(&base, Some(started + HEADERS_BUDGET))?;
    let text = headers::run(&store, &api, &base, now());
    let token = serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|v| v.get("Authorization")?.as_str().map(str::to_owned))
        .and_then(|h| h.strip_prefix("Bearer ").map(str::to_owned));
    match token.as_deref().and_then(jwt_claims).and_then(|c| c.email) {
        Some(email) => {
            eprintln!("Signed in as {email}");
            Ok(())
        }
        None => Err(format!(
            "signed in, but the server did not give an OTel token; see {}",
            store.log_path().display()
        )),
    }
}

fn status(cli: &Cli) -> bool {
    let Ok(base) = base_url(cli) else {
        println!("not signed in (no server URL)");
        return false;
    };
    let Ok(store) = Store::system() else {
        println!("not signed in");
        return false;
    };
    let now = now();
    let signed_in = store
        .load_credentials(&base)
        .is_some_and(|c| c.refresh_expires_at > now);
    if !signed_in {
        println!("not signed in to {base}");
        return false;
    }
    let cached = store.load_cache(&base);
    let claims = cached.as_ref().and_then(|c| jwt_claims(&c.token));
    let email = claims
        .and_then(|c| c.email)
        .unwrap_or_else(|| "unknown until the next header request".to_owned());
    let expiry = cached.map_or_else(
        || "no OTel token cached yet".to_owned(),
        |c| {
            let at = chrono::DateTime::from_timestamp(c.expires_at, 0)
                .map_or_else(String::new, |t| t.to_rfc3339());
            format!("OTel token expires {at}")
        },
    );
    println!("signed in to {base} as {email}; {expiry}");
    true
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    match cli.command {
        Cmd::Headers => {
            let started = Instant::now();
            // whatever happens, stdout carries one JSON object and the exit code is 0
            let text = std::panic::catch_unwind(|| headers_text(&cli, started))
                .unwrap_or_else(|_| "{}".to_owned());
            println!("{text}");
            ExitCode::SUCCESS
        }
        Cmd::Login => match do_login(&cli) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("gitai-otel-helper: {e}");
                ExitCode::FAILURE
            }
        },
        Cmd::Status => {
            if status(&cli) {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            }
        }
        Cmd::Logout => {
            if let (Ok(base), Ok(store)) = (base_url(&cli), Store::system()) {
                store.delete_credentials(&base);
                store.delete_cache();
            }
            eprintln!("signed out");
            ExitCode::SUCCESS
        }
    }
}
