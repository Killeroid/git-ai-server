# Instrumenting an in-house coding agent (OPS-023, 09 section 10 G40, D67)

Two independent signals, both optional but best together:

| Signal | Gives | Path |
|---|---|---|
| git-ai checkpoints from the agent's write hooks | Which lines the agent wrote: the commit note, so the commit is `tracked` and AI lines are attributed | the developer's git-ai, which uploads notes to the server |
| OpenTelemetry (OTLP) from the agent | Cost, tokens, sessions | `{BASE}/v1/otlp/v1/{metrics,logs,traces}` through the api's OTLP proxy, then source onboarding |

## 1. Checkpoints from the write hooks

The machine already has git-ai installed and signed in (the rollout kit and `verify`). The agent must tell git-ai about every file write:

1. Before it writes a file: `git-ai checkpoint <preset> --hook-input <json>` for the pre-write event.
2. Write the file.
3. After the write: the same command for the post-write event.
4. Commit as usual (`git commit`). git-ai's background service attaches the note to the commit and uploads it. `git-ai await --timeout 30` waits for it.

`git-ai help` lists the presets built into the pinned release (`claude`, `cline`, `codex`, `continue-cli`, `cursor`, `gemini`, `github-copilot`, `amp`,
`windsurf`, `opencode`, `pi`, `firebender`, ...; `mock_ai` is a test preset). The agent's name in blame and in the note comes from the preset and the transcript. T09's
fake agent (`tests/e2e/lib/agent.py`) shows the exact shape for the `claude` preset: a JSON hook input with `session_id`, `transcript_path`, `cwd`,
`hook_event_name` (`PreToolUse` or `PostToolUse`), `tool_name`, `tool_input.file_path` and `tool_use_id`, and a JSONL transcript in Claude Code's format (the model
is read from it). An in-house agent that can emit that shape works unchanged. An agent that cannot must be mapped to the nearest preset; a new preset is a
change to upstream git-ai, which this server never re-implements (D7): ask the git-ai project.

Human edits made while the agent is active are told apart with `git-ai checkpoint known_human --editor <name> -- <path>`.

Test of these steps (run by `tests/test_linux_install.sh`, part 3b): the fake agent writes `src/ai.py` through the two checkpoints, the commit is made, and the
server returns a note naming the agent's session key for that commit; `git-ai blame` names the agent. Limit: the test proves the note exists on the server.
That the commit then shows as `tracked` in a dashboard needs the repository to be known to the server through the GitHub App (T22 to T28).

## 2. OTel through the proxy, with source onboarding

1. Point the agent's OTLP exporter at `{BASE}/v1/otlp` (`http/protobuf`; delta temporality for metrics) and give it a bearer token. A developer machine uses the
   same helper as Claude Code: `gitai-otel-helper headers` prints the `Authorization` header. Per-person tokens identify the developer; the shared pilot
   token does not.
2. Set a distinctive `service.name` on the resource. Claude Code's is `claude-code`; everything else is treated as a new source.
3. Send some data. Nothing from an unknown source reaches the main tables: it is written unfiltered into the admin-only `otel_quarantine` database, and the
   discovery job lists the source as `pending` in `otel_sources` (OTL-013).
4. A platform superuser or operator reviews the attributes in quarantine and onboards the source:
   `POST /v1/platform/otel-sources/{service_name}/onboard` with the allow-list of attributes to keep, the attribute that names the person, and the cost source
   (`otel` or `gitai_token_usage`, one per agent, OTL-015). The server then replays the quarantined history into the main tables without the non-allow-listed
   attributes (OTL-014). The collector routing for a new source is a configuration change and a deploy (docs/04 section 3.4).
5. Never export prompts, responses, tool inputs or raw API bodies. The allow-list keeps content attributes out, and the managed settings keep Claude Code's
   content flags at `"0"`; apply the same rule to your agent's exporter.

Cost views group by repository through the session join (note session key to the commit's repository), so the agent should send the same session identifier in OTel
that it uses in its checkpoints (OTL-017); the OTel part is exercised by the T18 and T19 tests, not by the rollout kit's.
