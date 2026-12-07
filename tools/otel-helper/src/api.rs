//! The server calls: the device flow and token grants of 05 section 2 (client_id `gitai-otel-helper`) and
//! `POST /v1/otel/token`. Blocking HTTP, every call limited to 3 s and to what is left of an overall deadline.

use std::time::{Duration, Instant};

use std::io::Read as _;

use reqwest::blocking::Client;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::CLIENT_ID;

const CALL_TIMEOUT: Duration = Duration::from_secs(3);
const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";

#[derive(Debug, Deserialize)]
pub struct DeviceCode {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub verification_uri_complete: Option<String>,
    pub expires_in: u64,
    pub interval: u64,
}

#[derive(Debug, Deserialize)]
pub struct TokenResponse {
    pub access_token: String,
    pub expires_in: u64,
    pub refresh_token: String,
    pub refresh_expires_in: u64,
}

/// One poll of the device grant (05 section 2.2).
#[derive(Debug)]
pub enum Poll {
    Tokens(TokenResponse),
    Pending,
    SlowDown,
    Denied,
    Expired,
    Failed(String),
}

#[derive(Debug)]
pub enum Refresh {
    Tokens(TokenResponse),
    /// The server refused the refresh token (any 4xx): the sign-in is over.
    Rejected,
    /// A network error or a 5xx: try again later.
    Unavailable(String),
}

#[derive(Debug)]
pub enum OtelOutcome {
    /// The token and its expiry in unix seconds.
    Token(String, i64),
    /// 401: the access token is not accepted.
    Unauthorized,
    Unavailable(String),
}

pub struct Api {
    client: Client,
    base: String,
    deadline: Option<Instant>,
}

const MAX_BODY_BYTES: u64 = 1024 * 1024;

/// `https` only; plain `http` just for localhost, 127.0.0.1 and `*.localtest.me` (development and tests).
fn check_base_url(base: &str) -> Result<(), String> {
    if base.starts_with("https://") {
        return Ok(());
    }
    let host = base
        .strip_prefix("http://")
        .and_then(|rest| rest.split(['/', ':', '?', '#']).next())
        .unwrap_or("");
    if host == "localhost" || host == "127.0.0.1" || host.ends_with(".localtest.me") {
        Ok(())
    } else {
        Err("the server URL must use https (http is allowed only for localhost, 127.0.0.1 and *.localtest.me)".to_owned())
    }
}

impl Api {
    pub fn new(base: &str, deadline: Option<Instant>) -> Result<Api, String> {
        check_base_url(base)?;
        // never follow a redirect: a 307 or 308 would re-send the refresh token to another host
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("cannot start the HTTP client: {e}"))?;
        Ok(Api {
            client,
            base: base.trim_end_matches('/').to_owned(),
            deadline,
        })
    }

    fn timeout(&self) -> Duration {
        let left = self.deadline.map_or(CALL_TIMEOUT, |d| {
            d.saturating_duration_since(Instant::now())
        });
        left.min(CALL_TIMEOUT).max(Duration::from_millis(1))
    }

    fn post(
        &self,
        path: &str,
        body: &Value,
        bearer: Option<&str>,
    ) -> Result<(u16, String), String> {
        let mut request = self
            .client
            .post(format!("{}{path}", self.base))
            .timeout(self.timeout())
            .json(body);
        if let Some(token) = bearer {
            request = request.bearer_auth(token);
        }
        let response = request.send().map_err(|e| e.without_url().to_string())?;
        let status = response.status().as_u16();
        let mut text = String::new();
        response
            .take(MAX_BODY_BYTES + 1)
            .read_to_string(&mut text)
            .map_err(|e| e.to_string())?;
        if text.len() as u64 > MAX_BODY_BYTES {
            return Err("the server's response is too large".to_owned());
        }
        Ok((status, text))
    }

    pub fn device_code(&self) -> Result<DeviceCode, String> {
        let (status, text) = self.post("/worker/oauth/device/code", &json!({}), None)?;
        if status != 200 {
            return Err(format!("Server error ({status}): {text}"));
        }
        serde_json::from_str(&text).map_err(|e| format!("unexpected device code response: {e}"))
    }

    pub fn poll(&self, device_code: &str) -> Poll {
        let body =
            json!({"grant_type": DEVICE_GRANT, "device_code": device_code, "client_id": CLIENT_ID});
        let (status, text) = match self.post("/worker/oauth/token", &body, None) {
            Ok(r) => r,
            Err(e) => return Poll::Failed(e),
        };
        if status == 200 {
            return match serde_json::from_str(&text) {
                Ok(tokens) => Poll::Tokens(tokens),
                Err(e) => Poll::Failed(format!("unexpected token response: {e}")),
            };
        }
        let error: Option<Value> = serde_json::from_str(&text).ok();
        let code = error
            .as_ref()
            .and_then(|v| v.get("error"))
            .and_then(Value::as_str);
        match code {
            Some("authorization_pending") => Poll::Pending,
            Some("slow_down") => Poll::SlowDown,
            Some("access_denied") => Poll::Denied,
            Some("expired_token") => Poll::Expired,
            Some(other) => {
                let description = error
                    .as_ref()
                    .and_then(|v| v.get("error_description"))
                    .and_then(Value::as_str);
                Poll::Failed(description.unwrap_or(other).to_owned())
            }
            None => Poll::Failed(format!("Server error ({status})")),
        }
    }

    pub fn refresh(&self, refresh_token: &str) -> Refresh {
        let body = json!({"grant_type": "refresh_token", "refresh_token": refresh_token, "client_id": CLIENT_ID});
        match self.post("/worker/oauth/token", &body, None) {
            Err(e) => Refresh::Unavailable(e),
            Ok((200, text)) => match serde_json::from_str(&text) {
                Ok(tokens) => Refresh::Tokens(tokens),
                Err(e) => Refresh::Unavailable(format!("unexpected token response: {e}")),
            },
            // only these end the sign-in; 408, 429, other 4xx and 5xx are temporary
            Ok((401, _)) => Refresh::Rejected,
            Ok((400, text))
                if serde_json::from_str::<Value>(&text)
                    .ok()
                    .and_then(|v| v.get("error")?.as_str().map(|e| e == "invalid_grant"))
                    == Some(true) =>
            {
                Refresh::Rejected
            }
            Ok((status, _)) => Refresh::Unavailable(format!("status {status}")),
        }
    }

    pub fn otel_token(&self, access_token: &str) -> OtelOutcome {
        match self.post("/v1/otel/token", &json!({}), Some(access_token)) {
            Err(e) => OtelOutcome::Unavailable(e),
            Ok((200, text)) => {
                let parsed: Option<(String, i64)> =
                    serde_json::from_str::<Value>(&text).ok().and_then(|v| {
                        let token = v.get("token")?.as_str()?.to_owned();
                        let at =
                            chrono::DateTime::parse_from_rfc3339(v.get("expires_at")?.as_str()?)
                                .ok()?;
                        Some((token, at.timestamp()))
                    });
                match parsed {
                    Some((token, at)) => OtelOutcome::Token(token, at),
                    None => OtelOutcome::Unavailable("unexpected token response".to_owned()),
                }
            }
            Ok((401, _)) => OtelOutcome::Unauthorized,
            Ok((status, _)) => OtelOutcome::Unavailable(format!("status {status}")),
        }
    }
}
