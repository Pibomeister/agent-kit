# The ship-evidence record

Loaded from `SKILL.md` "Outputs" when direct publication or `dry-run` emits `ship-evidence`
([`schemas/ship-evidence.schema.json`](../../../references/shared/schemas/ship-evidence.schema.json)). No-mistakes delivery emits none. The record has three parts.

The pull-request payload: title, description carrying the pre-review record written once (after the
disclosure where one is required), the linked ticket, the receipts and the review verdict it rests
on, and the branch it would be opened from. In `dry-run` the record holds this payload and the
pre-flight record, and no remote effect.

The pre-flight record: the sensitive-data scan, the dependency-audit triage and each project release
check, with its outcome against this head and a reason wherever it did not run.

The ship record: which remote effects were performed, the idempotency key each carried, and the
read-back result before and after.
