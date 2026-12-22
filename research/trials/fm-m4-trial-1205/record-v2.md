# FM-M4-TRIAL-1205 record v2: host-format adapter for the ledger normalizer

Status: instrument change after the `record-v1.md` freeze. This file names exactly what
changed, as `record-v1.md` requires for a post-freeze change. `record-v1.md` is not
edited. `readout.sql` is not edited. This change does not recompute the Dec 13 readout
and does not change its numbers.

## Why

`readout-2026-12-13.md` mapped 4 decision rows out of hundreds. Each host ledger wrote
a different row shape, and the covered converter rules mapped only merged-PR rows plus
the few decisions already in canonical shape. Decision measures stayed NOT MEASURABLE.

## What changed

- New `adapt.ts` in this directory. It maps known host ledger shapes to the canonical
  schema of `record-v1.md` section 7 before validation:
  - decision-log style: no `event`, with `ts`/`asked_at`/`answered_at`/`latency_s`;
  - `type` style: `type=decision`, `type=merged_pr`, `id` aliases;
  - `merged_pr` style: `kind=merged_pr`, combined `pr` references, `pr_number`;
  - owner style: `human_ask`/`owner_ask`/`owner_answer` and `owner_*` fields,
    including an ask line and an answer line joined by (machine, decision_id);
  - council style: `council_verdict`/`verdict` outcomes (settled, split, veto,
    seat-unavailable, not-eligible).
- `normalize.ts` runs the adapter on each parsed line, then validates and loads as
  before. Canonical rows pass through unchanged. A non-canonical row adapts only with
  a supported discriminator or a decision marker (`latency_s`, owner or human
  endpoints, `owner_ask`, `owner_answer`, or `verdict`). Unknown `type` or `event`
  values produce a diagnostic. Merge references must agree with each other and
  merge envelopes must match the ledger roster.
- Timestamps require `Z` or a numeric offset. The adapter rejects numeric epochs
  and timestamps without a zone. `latency_s` derives a missing endpoint timestamp and is otherwise not
  stored, because the readout recomputes wait from `asked_at`/`answered_at`. `ts`
  supplies `answered_at` or `merged_at` only when the row itself proves the event
  settled or merged. Ids, timestamps that cannot be derived, and the chooser are never
  invented. Only descriptive fields the readout never measures take defaults:
  `kind` becomes `decision`, a missing question becomes `(not recorded)`, and
  `options`/`recommended`/`free_text` default empty.
- Human escalation times take precedence over generic endpoints. Paired answers
  retain their own rewrite times and input order. A generic outcome cannot supply
  a chooser. Legacy revert and reopen rows produce diagnostics.
- Every unmappable row is an explicit diagnostic by host label and line, and the run
  still exits 1 with no database committed. No row drops silently.

## What did not change

The canonical schema, the six-host roster, the trial window, the four measures,
deduplication (latest `ts` per event id, ties by import order, in `readout.sql`), and
`readout.sql` itself are unchanged. A future readout over adapted rows must cite this
record and mark any arm comparison as a deviation from the v1 freeze, per `record-v1.md`.

## Validation (synthetic data only)

```sh
bun test tests/trial-ledger-adapt.test.ts
sh research/trials/fm-m4-trial-1205/check.sh
```

The unit tests cover each host style above, missing `asked_at`/`latency_s` edges,
duplicate-event deduplication inputs, and unknown-row diagnostics. `check.sh` keeps the
v1 worked figures and runs `regressions.ts`, which now also exercises adapted rows end
to end through `normalize.ts` and `readout.sql`.
