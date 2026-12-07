# Hand-offs

One file per task or checkpoint, `docs/handoffs/<ID>.md`, added in that task's pull request (09 §10 G42). It is how one agent's findings reach the next: before starting, every agent reads the hand-off files that mention its ID (`grep -l "T24" docs/handoffs/*.md`) and treats follow-ups addressed to it as part of its task. A checkpoint reads the hand-offs of every task it verifies.

Use these sections, in this order:

```markdown
# T14 hand-off

## Built
What exists now: files, routes, tables, jobs, commands.

## Tested how
The commands run and their result; anything not run, and why.

## Deviations
Each place the work differs from the task file or 09, and why.

## Contract gaps and questions
Questions raised, with the answer received and where it was recorded (an amendment, if any).

## Follow-ups
- T24: one line each, addressed to the task that must act.
- Integrator: things a checkpoint must verify or decide.

## Notes for the integrator
Anything else the next checkpoint needs.

## Review notes
- T14-R1 (for T14): a note on this PR's own files. Done: T14-R1
- T14-R2 (for T24): a note for a later task.
- T14-R3 (for contract): a note for the planning side.
```

**Review notes (09 §10 G52).** When a review approves a PR with notes, the orchestrator numbers them (`<ID>-R1`, `-R2`, …) with a target: the task itself, another task or checkpoint, or `contract`. The author copies every note line into `## Review notes` and, in the same PR, fixes or declines each note for itself, ending its line with `Done: <note ID>` or `Declined: <note ID> (reason)`. A note for a later task reaches it like a follow-up; that task records `Done:` or `Declined:` in its own hand-off, and its review checks it did. A note for a task that is already merged becomes a fix-up run of that task (`T06F1`), which records the result in the task's hand-off. `contract` notes are for the planning side, which closes them with an amendment or a decision. A note stays open until some hand-off on `main` says `Done:` or `Declined:` for its ID; `orchestrator/run.sh status` lists what's open.

The orchestrator adds a one-line run summary (attempts, CI fixes, review rounds, questions, time) to the squash commit and the PR.
