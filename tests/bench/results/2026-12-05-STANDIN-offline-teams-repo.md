# Benchmark: local/t32-standin

> STAND-IN, offline, not the largest repo, invented comments; does not satisfy the T32 DoD

Mode: offline (pull requests from the mirror's `refs/pull`, review comments invented on random added lines).

Generated 2026-12-05T03:33:27.709Z, seed 42 (ATT-031, NFR-004).

## Repository

| commits (rev-list --count) | files (ls-tree) | pack size | commits benchmarked | commits with a synthetic note |
|---|---|---|---|---|
| 188 | 658 | 8.08 MiB | 49 | 18 |

## Operations (seconds)

| operation | n | p50 | p95 | max | threshold (p95) | result |
|---|---|---|---|---|---|---|
| `landed_scan` (one push of up to 100 commits) | 1 | 0.798 | 0.798 | 0.798 | 60 | pass |
| `attribution_fact` (one commit) | 176 | 0.233 | 0.954 | 2.431 | 10 | pass |
| `pr_snapshot` (one PR) | 20 | 16.154 | 18.052 | 18.518 | 300 (hard gate) | pass |
| `comment_attribution` (one comment) | 50 | 0.168 | 0.231 | 0.248 | 15 | pass |

pr_snapshot p95 is 18.052 s against the 300 s gate: PASS (n = 20 of 20 requested)

landed_scan pushes measured: 1, first-parent commits per push: 49.

| step | p50 (s) | p95 (s) | max (s) | share of snapshot time |
|---|---|---|---|---|
| `blame_ms` | 14.478 | 15.963 | 16.203 | 89% |
| `diff_ms` | 0.120 | 0.159 | 0.189 | 1% |
| `classify_ms` | 1.533 | 2.119 | 2.216 | 11% |

Inside `pr_snapshot`, dominant step: blame.

## Machine

| nproc | memory (GiB) | disk | node | platform |
|---|---|---|---|---|
| 10 | 16 | ssd | v22.23.5 | darwin arm64 (Apple M5) |

dataset fingerprint: fc1643831b9ab55dd23137c3fe778ce503e55ad7b76ae4000abe89994b43f804
