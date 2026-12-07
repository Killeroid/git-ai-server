# GitHub webhook fixtures (T22)

Payloads for the events the App receives (09 section 6.3), shaped like GitHub's documented examples and edited
to use org `acme`, repos `acme/alpha` (id 1001), `acme/beta` (1002), `acme/gamma` (1003), installation id 7001 and
users `alice` (501), `bob` (502), `carol` (503). The delivery id, event name and signature are not in the file:
the test helper (`github_webhook(event, payload_file, **overrides)` in the e2e harness) adds them.

SHAs are placeholders `{{sha:<name>}}`. The e2e helper replaces each with a real commit SHA from the bare remote
(the same name always gets the same SHA); integration tests may use any 40-hex stand-in.

| Fixture | Event header | Placeholders |
|---|---|---|
| `check_run/completed_failure.json` | `check_run` | `alpha_pr11_head` |
| `check_run/completed_success.json` | `check_run` | `alpha_pr11_head` |
| `check_run/rerequested.json` | `check_run` | `alpha_pr11_head` |
| `check_suite/completed.json` | `check_suite` | `alpha_pr11_head` |
| `deployment/created_production.json` | `deployment` | `alpha_main_after` |
| `deployment_status/failure_production.json` | `deployment_status` | `alpha_main_after` |
| `deployment_status/success_production.json` | `deployment_status` | `alpha_main_after` |
| `deployment_status/success_staging.json` | `deployment_status` | `alpha_main_after` |
| `installation/created.json` | `installation` | none |
| `installation/deleted.json` | `installation` | none |
| `installation_repositories/added.json` | `installation_repositories` | none |
| `installation_repositories/removed.json` | `installation_repositories` | none |
| `member/added.json` | `member` | none |
| `organization/member_added.json` | `organization` | none |
| `ping/default.json` | `ping` | none |
| `pull_request/closed_merged_alpha.json` | `pull_request` | `alpha_pr21_base`, `alpha_pr21_head`, `alpha_pr21_merge` |
| `pull_request/closed_merged_beta.json` | `pull_request` | `beta_pr22_base`, `beta_pr22_head`, `beta_pr22_merge` |
| `pull_request/closed_merged_gamma.json` | `pull_request` | `gamma_pr23_base`, `gamma_pr23_head`, `gamma_pr23_merge` |
| `pull_request/closed_unmerged.json` | `pull_request` | `alpha_pr12_base`, `alpha_pr12_head` |
| `pull_request/converted_to_draft.json` | `pull_request` | `alpha_pr11_base`, `alpha_pr11_head` |
| `pull_request/edited.json` | `pull_request` | `alpha_pr11_base`, `alpha_pr11_head` |
| `pull_request/labeled.json` | `pull_request` | `alpha_pr11_base`, `alpha_pr11_head` |
| `pull_request/opened.json` | `pull_request` | `alpha_pr11_base`, `alpha_pr11_head` |
| `pull_request/ready_for_review.json` | `pull_request` | `alpha_pr11_base`, `alpha_pr11_head` |
| `pull_request/reopened.json` | `pull_request` | `alpha_pr11_base`, `alpha_pr11_head` |
| `pull_request/review_requested.json` | `pull_request` | `alpha_pr11_base`, `alpha_pr11_head` |
| `pull_request/synchronize.json` | `pull_request` | `alpha_pr11_base`, `alpha_pr11_head`, `alpha_pr11_head_before` |
| `pull_request_review/approved.json` | `pull_request_review` | `alpha_pr11_base`, `alpha_pr11_head` |
| `pull_request_review/changes_requested.json` | `pull_request_review` | `alpha_pr11_base`, `alpha_pr11_head` |
| `pull_request_review/commented.json` | `pull_request_review` | `alpha_pr11_base`, `alpha_pr11_head` |
| `pull_request_review/dismissed.json` | `pull_request_review` | `alpha_pr11_base`, `alpha_pr11_head` |
| `pull_request_review_comment/created.json` | `pull_request_review_comment` | `alpha_pr11_base`, `alpha_pr11_head` |
| `pull_request_review_comment/edited.json` | `pull_request_review_comment` | `alpha_pr11_base`, `alpha_pr11_head` |
| `pull_request_review_comment/reply.json` | `pull_request_review_comment` | `alpha_pr11_base`, `alpha_pr11_head` |
| `pull_request_review_thread/resolved.json` | `pull_request_review_thread` | `alpha_pr11_base`, `alpha_pr11_head` |
| `pull_request_review_thread/unresolved.json` | `pull_request_review_thread` | `alpha_pr11_base`, `alpha_pr11_head` |
| `push/alpha_feature.json` | `push` | `alpha_feature_after`, `alpha_feature_c1`, `alpha_feature_c1_tree`, `alpha_feature_c2`, `alpha_feature_c2_tree` |
| `push/alpha_main.json` | `push` | `alpha_main_after`, `alpha_main_before`, `alpha_main_c1`, `alpha_main_c1_tree` |
| `push/alpha_main_forced.json` | `push` | `alpha_main_after`, `alpha_main_forced`, `alpha_main_forced_tree` |
| `push/alpha_tag_v1.json` | `push` | `alpha_main_after` |
| `repository/archived.json` | `repository` | none |
| `repository/renamed.json` | `repository` | none |
| `star/created.json` | `star` | none |
| `workflow_run/completed_attempt2.json` | `workflow_run` | `alpha_pr11_head` |

Naming: `<repo>_pr<number>_head` and `_base` are a PR's head and base commits, `_merge` its merge commit
(`merge_commit_sha`), `alpha_main_before` and `alpha_main_after` the two ends of a push to `main`.

`test-app-key.pem` is a throwaway RSA key made for tests (never a real App key). It is allow-listed in
`.gitleaks.toml` because it lives under `tests/fixtures/`.
