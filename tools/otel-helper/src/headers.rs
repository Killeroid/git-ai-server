//! The `headers` algorithm (T19 step 4): always a JSON object, never an error. The caller sets the overall 5 s budget
//! on the `Api`; every HTTP call is limited to 3 s.

use serde_json::json;

use crate::RENEW_MARGIN_SECS;
use crate::api::{Api, OtelOutcome, Refresh};
use crate::store::{Credentials, OtelCache, Store};

const NO_HEADERS: &str = "{}";

fn render(token: &str) -> String {
    json!({ "Authorization": format!("Bearer {token}") }).to_string()
}

/// Why no usable credentials came out of a renewal.
enum Renewal {
    /// The sign-in is over (credentials deleted).
    SignedOut,
    /// The server could not be asked right now.
    Unavailable,
}

fn renew(
    store: &Store,
    api: &Api,
    base_url: &str,
    creds: &Credentials,
    now: i64,
) -> Result<Credentials, Renewal> {
    let signed_out = |why: &str| {
        store.log(now, why);
        store.delete_credentials(base_url);
        store.delete_cache();
        Renewal::SignedOut
    };
    if creds.refresh_expires_at <= now {
        return Err(signed_out("sign-in expired; run gitai-otel-helper login"));
    }
    match api.refresh(&creds.refresh_token) {
        Refresh::Tokens(tokens) => {
            let renewed = Credentials {
                base_url: base_url.to_owned(),
                access_token: tokens.access_token,
                access_expires_at: now + i64::try_from(tokens.expires_in).unwrap_or(0),
                refresh_token: tokens.refresh_token,
                refresh_expires_at: now + i64::try_from(tokens.refresh_expires_in).unwrap_or(0),
            };
            if let Err(e) = store.save_credentials(&renewed) {
                store.log(now, &format!("cannot save the renewed sign-in: {e}"));
            }
            Ok(renewed)
        }
        Refresh::Rejected => Err(signed_out("sign-in expired; run gitai-otel-helper login")),
        Refresh::Unavailable(why) => {
            store.log(now, &format!("refresh failed: {why}"));
            Err(Renewal::Unavailable)
        }
    }
}

/// The text `headers` prints: `{"Authorization":"Bearer <OTel JWT>"}`, or `{}` when there is nothing usable.
pub fn run(store: &Store, api: &Api, base_url: &str, now: i64) -> String {
    let cached = store.load_cache(base_url);
    if let Some(c) = &cached
        && c.expires_at - now > RENEW_MARGIN_SECS
    {
        return render(&c.token);
    }
    // an OTel token that has not expired yet still beats nothing when the server cannot be reached
    let fallback = || {
        cached
            .as_ref()
            .filter(|c| c.expires_at > now)
            .map_or_else(|| NO_HEADERS.to_owned(), |c| render(&c.token))
    };
    let Some(mut creds) = store.load_credentials(base_url) else {
        store.log(now, "not signed in");
        return NO_HEADERS.to_owned();
    };
    let mut renewed = false;
    if creds.access_expires_at - now <= RENEW_MARGIN_SECS {
        match renew(store, api, base_url, &creds, now) {
            Ok(c) => creds = c,
            Err(Renewal::SignedOut) => return NO_HEADERS.to_owned(),
            Err(Renewal::Unavailable) => return fallback(),
        }
        renewed = true;
    }
    loop {
        match api.otel_token(&creds.access_token) {
            OtelOutcome::Token(token, expires_at) => {
                let cache = OtelCache {
                    base_url: base_url.to_owned(),
                    token,
                    expires_at,
                };
                if let Err(e) = store.save_cache(&cache) {
                    store.log(now, &format!("cannot cache the OTel token: {e}"));
                }
                return render(&cache.token);
            }
            // the access token was refused although it should be valid (revoked, or the clock is off): renew once
            OtelOutcome::Unauthorized if !renewed => match renew(store, api, base_url, &creds, now)
            {
                Ok(c) => {
                    creds = c;
                    renewed = true;
                }
                Err(Renewal::SignedOut) => return NO_HEADERS.to_owned(),
                Err(Renewal::Unavailable) => return fallback(),
            },
            OtelOutcome::Unauthorized => {
                store.log(
                    now,
                    "the server refused the renewed sign-in; run gitai-otel-helper login",
                );
                return fallback();
            }
            OtelOutcome::Unavailable(why) => {
                store.log(now, &format!("cannot get an OTel token: {why}"));
                return fallback();
            }
        }
    }
}
