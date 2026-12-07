//! `login` (T19 step 4): the device flow of 05 section 2.2, polled exactly as the git-ai CLI does: sleep `interval`
//! first, `slow_down` adds 5 s, stop at `expires_in`. Everything that touches the outside (sleep, printing, the
//! browser) goes through `Io`, so the tests run instantly.

use std::time::Duration;

use crate::api::{Api, Poll};
use crate::store::{Credentials, Store};

const SLOW_DOWN_STEP_SECS: u64 = 5;

pub struct Io<'a> {
    pub sleep: &'a mut dyn FnMut(Duration),
    /// A line for the user (stderr).
    pub say: &'a mut dyn FnMut(&str),
    /// Tries to open the URL in a browser; failures are ignored.
    pub open: &'a mut dyn FnMut(&str),
}

/// Signs in and stores the credentials. `clock` returns unix seconds.
pub fn login(
    store: &Store,
    api: &Api,
    base_url: &str,
    clock: &dyn Fn() -> i64,
    io: &mut Io,
) -> Result<Credentials, String> {
    let code = api.device_code()?;
    let url = code
        .verification_uri_complete
        .as_deref()
        .unwrap_or(&code.verification_uri);
    (io.say)(&format!("Open {url} and enter the code {}", code.user_code));
    (io.say)(&format!("GITAI_USER_CODE={}", code.user_code));
    (io.open)(url);
    let mut interval = code.interval;
    let mut waited = 0;
    while waited < code.expires_in {
        (io.sleep)(Duration::from_secs(interval));
        waited += interval;
        match api.poll(&code.device_code) {
            Poll::Tokens(tokens) => {
                let now = clock();
                let creds = Credentials {
                    base_url: base_url.to_owned(),
                    access_token: tokens.access_token,
                    access_expires_at: now + i64::try_from(tokens.expires_in).unwrap_or(0),
                    refresh_token: tokens.refresh_token,
                    refresh_expires_at: now + i64::try_from(tokens.refresh_expires_in).unwrap_or(0),
                };
                store.save_credentials(&creds)?;
                store.log(now, "signed in");
                return Ok(creds);
            }
            Poll::Pending => {}
            Poll::SlowDown => interval += SLOW_DOWN_STEP_SECS,
            Poll::Denied => return Err("Authorization was denied".to_owned()),
            Poll::Expired => return Err("Device code expired".to_owned()),
            Poll::Failed(why) => return Err(why),
        }
    }
    Err("Device code expired".to_owned())
}
