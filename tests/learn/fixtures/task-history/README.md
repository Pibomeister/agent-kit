# Task history, as two sources recorded it

Frozen input for the parity test in `tests/learn/task-outcomes.test.ts`. The ids, revisions and
receipts are invented: no operator's history was available to sanitize. `fleet-ledger.jsonl` follows
Firstmate's `docs/fleet-ledger.md`; the other files state the same history in the forms of
`schemas/task-outcome.schema.json` and `schemas/work-inventory.schema.json`. `sessions.jsonl` is
turned into session-start rows by the test, under the test install's keys.

`hist-retried` is one task in two attempts and two revisions: its first head passed a check, the worker
then failed it, and a second attempt was checked at a new head. `hist-reused` is the other case, an id
given to new work after the first was cleaned up.

## What reconciles, and what cannot

| Field | Fleet ledger | Outcome and inventory files |
|---|---|---|
| Task, kind, sessions, arm | same | same |
| Attempts | not reported; the test counts `task.dispatched` since the last clean-up | one `attempt` line each |
| Start of a retried task | its latest dispatch | its first attempt |
| State | the latest dispatch's word: `attested` at best | the latest change, held to its evidence |
| Tested revision, head | never recorded | on every line about a change |
| Acceptance version, receipt | never recorded | in the evidence |
| Outcome of an earlier attempt | dropped when the task is dispatched again | kept as an earlier line |
| Time an attempt ended | the worker's own report, if any | optional `ended_at` |

The fields a fleet ledger never recorded cannot be recovered from it. History imported from one keeps
`attested`, and nothing may fill in a revision, an acceptance version or a receipt for it.
