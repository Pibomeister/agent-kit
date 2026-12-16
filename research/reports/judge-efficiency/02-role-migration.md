# AK-EFF-02: role migration matrix

Every learning role that calls the judge now goes through the work executor (ADR-0019). The table says
what each role treats as a schema rejection, how it settles each outcome, and which test pins that
behavior.

| Role | Entry point | Gate version | Schema rejection (`invalid-output`) | Gate rejection | Accepted decision | Application |
|---|---|---|---|---|---|---|
| reflector | `memory/reflect.ts` `reflect` | `reflector@1` | reply without `memory` text | provenance, redaction or size gate (`gate-rejected`) | `change` | one commit with an `Ak-Apply-Id` trailer; a failed commit returns `commit failed at <stage>` |
| reflector | `memory/reflect.ts` `backfill` | `reflector@1` | reply without `memory` text | screening gate | `noop` (screened ids are bookkeeping) | the same |
| consolidator | `memory/consolidate.ts` `consolidate` | `consolidator@1` | neither `lessons` nor `review_events` is a list | none beyond the evidence filter | `change` when the reply lists any lesson or review event, else `noop`; decided from the reply before the evidence filter, since acceptance precedes every write | the same; episodes are marked consolidated only after acceptance |
| lesson-merger | `memory/deep.ts` `deep` | `lesson-merger@1` | neither `merge` nor `contradict` is a list | none | `change` when the reply lists any merge or contradict pair, else `noop`; decided from the reply before the id filter, since acceptance precedes every write | the same |
| pattern-maintainer | `review/maintain.ts` `maintain` | `pattern-maintainer@1` | no `event_matches` list (per batch) | none (part rejections are logged) | `change` per accepted batch | one commit carrying every accepted batch's trailer |
| skill-scout | `skills/learn.ts` `discover` | `skill-scout@1` | no `candidates` list | candidate gate (drops candidates; not a rejection) | `change` when a candidate was kept, else `noop` | one commit with a trailer |
| session-scorer, skill-doctor | `doctor/json.ts` | none | not migrated | not migrated | not migrated | outside `enforce`, a reply, a failure, a breaker suppression or a declared `unavailable` marks the request `returned`; none enters the reuse allowlist |

## Behavior changed by the migration

- **The lesson-merger no longer records a failed judge call as ok.** This was a pre-existing defect:
  a null reply was treated as "no pairs" and the week was recorded `ok`. A null or wrong-schema reply
  now records a `failed` weekly run with its reason. `last_weekly` is not advanced, and the job
  backs off through `weekly_failures` and `last_weekly_attempt`, the way nightly already did. The
  deterministic steps, evidence compaction and staleness decay, are idempotent and still commit.
- **A consolidator reply with neither list no longer consumes episodes.** Before, `{}` produced a
  "+0 lessons" night and marked every shown episode consolidated. The spans end-to-end stub judge
  now answers with empty lists, because `{}` is exactly the wrong-schema case.
- **Commit results are no longer ignored.** This was a pre-existing defect in the reflector,
  consolidator, lesson-merger, skill-scout and pattern-maintainer. Each now reads a `CommitReceipt`,
  and a failed stage is returned and logged rather than reported as ok.
- **Accepted results that were never applied are reconciled before new work.** Each migrated job,
  and the memory tick, calls `reconcile(ledger)` first. A commit that failed has already rolled its
  effects back. An interrupted one is found by its trailer, or its effects are rolled back; reconcile
  never commits on a result's behalf (ADR-0019, review amendments).
- **A rollback revokes cached results.** `ak learn memory rollback` and `ak learn review rollback`
  bump the ledger's rollback generation. That generation also retires accepted results that were
  never applied, so a rollback cannot be undone by a later reconcile.

## Tests and mutation controls

| Behavior | Test | Mutation that turns it red |
|---|---|---|
| A wrong-schema nightly consumes nothing and backs off | `memory-consolidate.test.ts` "parseable JSON with neither list…" | M9: gate off (1 fail) |
| A null weekly reply is failed, not ok | `memory-deep.test.ts` "a failed judge call is a failed merge pass…" | M10: null treated as ok (1 fail) |
| The weekly backoff holds the job | the same test, through `decide` | M11: weekly backoff ignored (1 fail) |
| Two batches share one commit and two trailers | `review-maintain.test.ts` "two accepted batches land in one commit…" | M12: one trailer only (1 fail) |
| Reconcile settles an interrupted commit from its trailers, never by committing | `judge-work.test.ts` "an interrupted batch commit that landed…", "an interrupted commit that did not land…" | M13: reconcile reads nothing; M34: lost effects kept |
| A rollback retires unapplied results | `judge-work.test.ts` "a rollback before reconcile retires…" | M14: requests not superseded (1 fail) |
| The CLI rollback revokes the cache | `memory-cli.test.ts` "a rollback revokes cached judge results…" | M15: no revoke (1 fail) |
| A wrong-schema discover leaves sessions unmarked and says why | `skills-learn.test.ts` "parseable JSON without a candidates list…" | M16: treated as a failed call (1 fail) |

The script that runs M9 to M16 is `research/probes/judge-efficiency-mutations.sh`. Each mutation is a single substitution, shown in the third column.
