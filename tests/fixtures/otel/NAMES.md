# OTel fixture names (T18)

**Update (OTEL2): the real recording replaces these names.** `real/claude-code-2.1.331-{metrics,logs,traces}.jsonl` are scrubbed requests of two real Claude Code 2.1.331 sessions (findings: `docs/otel-recording-findings.md`). Where this file says UNCONFIRMED, the recording decides: the five metric names are confirmed, event names carry no prefix, `app.version` is the resource attribute `service.version`, and there is no `vcs.repository.url.full`. The synthetic files below are kept only for tests that need specific shapes (an `api_error`, two `accept`/`reject` decisions, content text).

**Status: the fixtures are synthetic.** T18 step 1 asks for a recording of a real Claude Code session. That needs a live Claude
Code session, a developer account and a collector listening on the machine; the build agent had none of them (and the stack has no
egress). The names below are the ones in the T18 task file ("Claude Code signals") and the Claude Code monitoring docs as the task
quotes them; every one marked UNCONFIRMED stays a warning until someone records a real payload (docs/questions/T18-q1.md). The e2e
tests and the materialized views are written to these names, so a wrong name fails loudly (no fact rows), not silently.

No personal data: the only emails are `dev1@example.com` and `dev2@example.com`; prompts, responses and tool inputs are the literal
strings `FAKE-...`. Timestamps are December 2026 placeholders; the e2e test moves them to now.

Files: `claude-code-session.jsonl` (metrics request, then logs request), `claude-code-with-content.jsonl` (logs with fake `prompt`,
`tool_input`, `response`, `tool_parameters` attributes and body text), `codex-cli-session.jsonl` (service `codex-cli`: one log record,
one metric). One OTLP-JSON request per line.

## Resource
| Key | Value | Status |
|---|---|---|
| `service.name` | `claude-code` | UNCONFIRMED (task context) |
| `host.arch` | `arm64` | synthetic, present only to prove non-allow-listed resource attributes are dropped |

## Metrics (all `sum`, delta, monotonic)
| Name | Attributes used | Status |
|---|---|---|
| `claude_code.session.count` | `session.id`, `user.email`, `app.version`, `terminal.type` | UNCONFIRMED |
| `claude_code.code_edit_tool.decision` | `tool_name`, `decision` (accept or reject), `source`, `language`, `vcs.repository.url.full` | UNCONFIRMED (`vcs.repository.url.full` is an assumption in the task) |
| `claude_code.cost.usage` | `model` (value in USD) | UNCONFIRMED |
| `claude_code.token.usage` | `model`, `type` = input, output, cacheRead, cacheCreation | UNCONFIRMED |
| `claude_code.active_time.total` | `type` = user or cli (value in seconds) | UNCONFIRMED |

## Log events
Event name is read from log attribute `event.name`; the fixture uses `api_error` (no prefix). The materialized view accepts both
`api_error` and `claude_code.api_error`, because the task says either may occur. The log body carries `claude_code.<event>` in the
fixture and is always emptied by the collector.

`api_error` attributes: `model`, `error`, `status_code`, `duration_ms`, `attempt`. `tool_result`: `tool_name`, `success`, `duration_ms`.
`api_request`: `model`, `cost_usd`.

## Every attribute key in the fixtures
Data point and log attributes: `session.id`, `user.email`, `app.version`, `terminal.type`, `tool_name`, `decision`, `source`,
`language`, `vcs.repository.url.full`, `model`, `type`, `error`, `status_code`, `duration_ms`, `attempt`, `success`, `cost_usd`,
`event.name`, `event.timestamp`; content-bearing (must never be stored for Claude Code): `prompt`, `prompt_length`, `tool_input`,
`response`, `tool_parameters`. Codex: `conversation.id`, `prompt`, `tool`.

## session.id (OTL-017)
Fixture value is a UUID (`0b9f4c2e-...`). **Whether it equals the Claude Code transcript's session UUID (git-ai `external_session_id`,
05 section 0 F2) is not established**: it can only be answered from a real session. Record the answer in 02 at integration (09 section 10 F5).
