//! git-ai's ignore patterns (ATT-015, 09 section 10 G54).

pub use git_ai::authorship::ignore::IgnoreMatcher;

/// Upstream `default_ignore_patterns`.
pub fn default_ignore_patterns() -> Vec<String> {
    git_ai::authorship::ignore::default_ignore_patterns()
}

/// Upstream `build_ignore_matcher`, compiled once; check paths with `IgnoreMatcher::is_ignored`.
pub fn ignore_matcher(patterns: &[String]) -> IgnoreMatcher {
    git_ai::authorship::ignore::build_ignore_matcher(patterns)
}
