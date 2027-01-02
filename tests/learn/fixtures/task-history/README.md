# Task history, as two sources recorded it

Frozen input for the parity test in `tests/learn/task-outcomes.test.ts`. The ids, revisions and
receipts are invented: no operator's history was available to sanitize. `fleet-ledger.jsonl` follows
Firstmate's `docs/fleet-ledger.md`; the other files state the same history in the forms of
`schemas/task-outcome.schema.json` and `schemas/work-inventory.schema.json`. `sessions.jsonl` is
turned into session-start rows by the test, under the test install's keys.
