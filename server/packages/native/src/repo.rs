//! Repo URL normalization exactly as the CLI does it (05 section 0 F5, ING-017).

/// Upstream `git_ai::repo_url::normalize_repo_url`; `None` when the CLI could not normalize it either.
pub fn normalize_repo_url(raw: &str) -> Option<String> {
    git_ai::repo_url::normalize_repo_url(raw).ok()
}
