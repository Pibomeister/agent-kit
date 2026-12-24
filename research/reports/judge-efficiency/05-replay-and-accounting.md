# AK-EFF-01 and 05 — Replay packet and accounting report

Code: `src/learn/work-report.ts`. Verbs: `ak learn stats work`, `replay`, `replay-export`.
Tests: `tests/learn/work-report.test.ts`, mutations M17–M21 (`02-role-migration.md`).

## Instrument

- Replay runs the real executor in a temporary runtime, with an injected clock and jitter fixed at
  its midpoint.
- A dispatched trigger receives the outcomes its attempts recorded.
- A held trigger's success is counted as **forgone**, never as saved.
- The self-check replays the observed history under the observed policy and must reproduce it.
  Otherwise the verb exits 1.
- Usage avoided is reported only for buckets known on every attempt of both sides, and nothing is
  priced.

## Synthetic fixtures (mechanics only, not production rates)

| Fixture (sha256/16) | Policy | Dispatched | Held | Attempts | Replies | Avoided |
|---|---|---|---|---|---|---|
| `holds.json` (`6b387381de800ffb`): 12 triggers, 3 requests, auth and invalid-output failures | observed / legacy | 12 | 0 | 12 | 1 | — |
| | enforce | 5 | 7 | 5 | 1 | 7 of 12 (0.5833) |
| `fallback.json` (`98d119f556f00c74`): 2 requests, a quota failure with a configured fallback | observed / legacy | 2 | 0 | 4 | 2 | — |
| | enforce | 2 | 0 | 3 | 2 | 1 of 4 (0.25) |

Under enforce, no fixture loses a reply. The 0.5833 is a property of the fixture's failure mix, not
a forecast.

## Retained history of the deployed runtime (aggregates only)

The input was the deployed WSL runtime's judge trace. It was copied into a scratch configuration
directory first, so the deployed runtime was only read. The export was sanitized by
`replay-export` and replayed with the integration build. The export itself was not committed.

| Measure | Observed | Legacy | Enforce |
|---|---|---|---|
| attempts | 8 | 8 | 8 |
| logical requests | 8 | 8 | 8 |
| replies | 8 | 8 | 8 |
| held | 0 | 0 | 0 |

- Window: 2026-12-12T21:14Z to 2026-12-14T00:30Z.
- Input sha256/16: `61c772557e75eb45`.
- Self-check: passed.
- Attempts avoided under enforce: **0**.

**Finding.** Since activation, every attempt in the deployed window succeeded, and no prompt
repeated. Enforce has nothing to save there. The repeated-failure traffic the brief targets is the
PR authors' M4 aggregate (12,587 calls). That host is not readable from here, and its history has
not been replayed. Stage B of the canary (`10-canary-runbook.md`) is where a production replay
comes from.

## Accounting report

`ak learn stats work` reads the work store. The deployed runtime has none: the #329 build predates
it. So no production accounting exists yet. On such a runtime the report prints `pending: no work
store`, and each count it shows says it is over 0 events, with the window reaching past retention.

The mixed-cohort oracle in `work-report.test.ts` fixes what the report computes:

- requests;
- attempts per eligible and per fulfilled request;
- accepted decisions split into change and no-op, with rejected and unavailable counted as
  outcome events;
- usage buckets, where unknown stays unknown;
- fulfilment latency;
- pending work.

M17–M21 show that each figure can fail.

**Status.** The instrument is verified. Production efficiency is unmeasured: it needs stage A and
stage B data.
