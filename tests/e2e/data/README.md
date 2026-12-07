# Harness data

`claude_transcript_template.jsonl` is a copy of upstream's `tests/fixtures/example-claude-code.jsonl` at the pinned commit
`cb36be43183841dfb378921eeb167469732667ce` (https://github.com/git-ai-project/git-ai, Apache-2.0). `lib/agent.py` seeds a fake
agent's Claude Code transcript from it, rewriting `sessionId`, `cwd`, every `uuid` and `parentUuid`, the assistant `message.model`
and the timestamps. Do not edit it by hand.
