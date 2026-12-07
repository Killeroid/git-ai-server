# Metrics fixtures

Golden metrics batches written by the pinned upstream git-ai encoder (`git_ai::metrics`), so every
decoder test in `@gitai/compat` reads real wire data. Do not edit the `.json` files by hand.

Regenerate (from the repo root):

```sh
cd server/packages/native && cargo run --release --no-default-features --bin gen-metrics-fixtures -- --out ../../../tests/fixtures/metrics
```

`bad_events.json` is not encoder output: the generator writes it verbatim from a string constant.
The test `fixtures_up_to_date` fails when the generator output differs from these files, which is
how the weekly drift job (T44) notices a change in upstream's encoding. To run the decoder tests
against other fixtures: `FIXTURES_DIR=<dir> pnpm --filter @gitai/compat test -- -t decode` (the `--` is needed:
without it pnpm 9 drops `-t decode` and runs every test).

Next to each of the 8 batch files the generator also writes `<name>.decoded.json`: the expected `DecodedBatch`
for that file, produced by running the addon's own decode glue on the file's bytes (keys sorted, `ts` as an
ISO-8601 string with milliseconds, every `u64` as a decimal string, fields that were not set omitted). The
`@gitai/compat` decoder tests (named `decode*`) compare their result with it. These are generated too and never
edited by hand; `fixtures_up_to_date` checks all 16 files byte for byte.

| File | Content |
|---|---|
| `committed_basic.json` | one Committed event with an AI session note |
| `committed_human_only.json` | one Committed event with no AI lines |
| `checkpoint_ai.json` | two Checkpoint events, same session, different files |
| `session_event_claude.json` | three SessionEvent events (user, assistant, tool result) |
| `token_usage_reemit.json` | two TokenUsage events for one bucket, `emitted_seq` 1 then 2 |
| `all_event_ids.json` | one event of each id 1 to 9 |
| `rewrite_committed.json` | one RewriteCommitted event, `squash_merge`, three original SHAs |
| `bad_events.json` | one valid event, three structurally broken ones, one unknown id |
