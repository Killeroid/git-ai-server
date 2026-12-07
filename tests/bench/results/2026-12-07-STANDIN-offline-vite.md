> Run on 2026-12-07 with `--offline` against a public mirror of vitejs/vite (10,002 commits, 3,026 files, 133 MiB pack; 50 pull requests from its `refs/pull`, invented review comments). It is NOT the largest repository of the deploying organisation and does not satisfy the T32 definition of done. Another heavy compile was running on the same Mac, load average 22 to 32 on 10 cores, so every time below is an upper bound.

# Benchmark: local/vite.git

> STAND-IN, offline, not the largest repo, invented comments; does not satisfy the T32 DoD

Mode: offline (pull requests from the mirror's `refs/pull`, review comments invented on random added lines).

Generated 2026-12-07T09:53:35.660Z, seed 42 (ATT-031, NFR-004).

## Repository

| commits (rev-list --count) | files (ls-tree) | pack size | commits benchmarked | commits with a synthetic note |
|---|---|---|---|---|
| 10002 | 3026 | 133.49 MiB | 1000 | 290 |

## Operations (seconds)

| operation | n | p50 | p95 | max | threshold (p95) | result |
|---|---|---|---|---|---|---|
| `landed_scan` (one push of up to 100 commits) | 10 | 0.922 | 1.251 | 1.251 | 60 | pass |
| `attribution_fact` (one commit) | 200 | 0.357 | 1.339 | 40.846 | 10 | pass |
| `pr_snapshot` (one PR) | 50 | 0.774 | 22.444 | 42.343 | 300 (hard gate) | pass |
| `comment_attribution` (one comment) | 200 | 0.153 | 0.176 | 0.292 | 15 | pass |

pr_snapshot p95 is 22.444 s against the 300 s gate: PASS (n = 50 of 50 requested)

landed_scan pushes measured: 10, first-parent commits per push: 100, 100, 100, 100, 100, 100, 100, 100, 100, 100.

| step | p50 (s) | p95 (s) | max (s) | share of snapshot time |
|---|---|---|---|---|
| `blame_ms` | 0.615 | 21.721 | 36.803 | 84% |
| `diff_ms` | 0.103 | 0.419 | 4.313 | 5% |
| `classify_ms` | 0.056 | 3.345 | 4.980 | 11% |

Inside `pr_snapshot`, dominant step: blame.

## Machine

| nproc | memory (GiB) | disk | node | platform |
|---|---|---|---|---|
| 10 | 16 | ssd | v22.23.5 | darwin arm64 (Apple M5) |

dataset fingerprint: 81255332eb5816dfd22c0f983f609e5e33eb3535c8fffc22b13d3054fa1cf9e6
