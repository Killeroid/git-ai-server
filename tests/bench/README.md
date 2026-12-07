# Benchmark on the largest repository (T32)

`gitai-bench` runs the real git-heavy job code on a mirror of one repository and writes a p50, p95 and max report
(SPECS ATT-031, NFR-004). It measures:

| operation | one call is | p95 threshold |
|---|---|---|
| `landed_scan` | a push of 100 commits, fetch included, attribution jobs excluded | 60 s |
| `attribution_fact` | one commit (200 random landed commits) | 10 s |
| `pr_snapshot` | `snapshot()` for one PR at its final head, after one untimed warm-up | 300 s (hard gate) |
| `comment_attribution` | one review comment | 15 s |

Only the `pr_snapshot` threshold is a hard gate (exit status 1 when missed, or when no PR was snapshotted); the
others are reported and a miss goes in the hand-off notes. Inside `pr_snapshot` the report splits the time into
`diff_ms`, `blame_ms` and `classify_ms` from the pino line `pr snapshot computed` that T34's `snapshot` logs.

## Run it

Use the compiled output on a machine like the production worker (4 vCPU, 16 GB, SSD). Never `tsx` for a real run.

```sh
task stack:stores                      # or any Postgres, ClickHouse and Azurite reached by deploy/compose/.env
export GITHUB_BENCH_TOKEN=...          # read-only token, benchmark only, never printed or logged
export BENCH_DISK_TYPE=ssd             # recorded in the report
tests/bench/run.sh --repo-url https://github.com/<org>/<repo>.git \
  --repo-id "$(uuidgen | tr A-Z a-z)" --mirror-root /var/lib/gitai/bench-mirrors \
  --bench-org-id "$(uuidgen | tr A-Z a-z)" \
  --out tests/bench/results/$(date +%F)-<repo>.md
```

`run.sh` runs `pnpm --filter @gitai/worker build`, loads `deploy/compose/.env` (rewriting the compose host names to
localhost and honouring `STACK_ID`, as the Taskfile does) and prints the report path on stdout; progress goes to stderr.

Options: `--synthetic-note-ratio 0.3`, `--prs 50`, `--commits 1000`, `--comments 200`, `--seed 42`, `--offline`,
`--keep`. `--offline` reads PRs from the mirror's `refs/pull/*/head` and invents comments on random added lines (no
GitHub API; `--repo-url` may then be a local path). Without it the PRs are the largest merged ones of the last six
months and the comments are the PRs' real review comments.

## Picking the largest repository

List the org's repositories and take the three with the largest `size` (KB):

```sh
curl -sH "Authorization: Bearer $GITHUB_BENCH_TOKEN" \
  "https://api.github.com/orgs/<org>/repos?per_page=100&sort=full_name" | jq -r 'sort_by(-.size)[:3][] | "\(.size) \(.full_name)"'
```

Benchmark all three (one run each, one report each). The report records `rev-list --count`, the file count and
`size-pack`; the one with the most commits times files is the one the I4 checkpoint copies into `docs/02-decisions.md`.

## What it writes, and how it cleans up

Everything goes under the bench org given by `--bench-org-id`: a temporary `orgs` row (slug `bench-<first 8 hex>`),
a synthetic installation and repository (`external_id` `bench-<uuid>`), notes for the seeded 30% of commits, the PRs
and the comments. The script refuses to run (exit 2, `bench org id must not be an existing org`) when that id is in
`orgs`, which includes `ORG_ID`. At the end it deletes the bench org's rows in every Postgres and ClickHouse table,
the `person_emails` rows this run created, and the org, unless `--keep` is passed. Use a stack with no worker running
for the same database, or the worker may meet the bench org's rows while the script is running.

The same `--seed` gives the same dataset (the report prints a `dataset fingerprint`).

The gate line prints `n` against the requested `--prs`; with fewer than 20 PRs, or fewer than requested, it says `gate NOT VALID`
and the exit status is 1 in online mode (offline indicative runs print it and exit 0). The script also refuses `APP_ENV=prod`,
an existing repo id, and (without `--keep`) an existing mirror for the repo id.

`tests/bench/results/*STANDIN*` is an offline run on a stand-in repository, marked as such in the file. Integrators must not
copy it into `docs/02-decisions.md`: it does not satisfy the T32 definition of done.

Results are add-only files in `tests/bench/results/`. The integrator copies repo, date and p50 and p95 per operation
into 02 at checkpoint I4 (09 section 10 F5).
