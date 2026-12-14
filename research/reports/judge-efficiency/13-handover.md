# Judge efficiency and learning reliability — handover and completion declaration

Mission brief of 2026-12-13, Orca tasks `task_1b0a1a40044b` (stage 1) and `task_c3062c909b2e`
(stage 2), and review fix rounds 1 and 2. Branch `ak-eff/integration`, published as draft PR #333
for review: not merged and not deployed. No paid or live judge call was made; every judge in the
tests is scripted or a local shell wrapper.

## 1. Artifact index

| # | Artifact | Where |
|---|---|---|
| 1 | Implementation map | §2 below |
| 2 | Baseline manifest | `00-baseline-manifest.md` |
| 3 | Architecture decision | `docs/decisions/0019-judge-work-identity-and-application.md`, with amendments |
| 4 | Verification receipts at the exact revision | `receipts/15-review-round2-gates.md` (current); earlier rounds in `receipts/14-review-round1-gates.md` and `receipts/13-final-gates.md`; stage-1 baseline in `receipts/00-baseline-gates.md` |
| 5 | Replay packet | `05-replay-and-accounting.md` |
| 6 | Accounting report | `05-replay-and-accounting.md` |
| 7 | Canary packet with rollback demonstration | `10-canary-runbook.md` |
| 8 | Operator runbook | `10-canary-runbook.md` |
| 9 | Outcome and experiment manifest | `07-outcome-experiment.md` |
| 10 | Completion declaration | §4 below |
| — | Role migration matrix | `02-role-migration.md` |
| — | Policy, ownership, reuse, delivery and health contracts | `03-policy-and-operations.md` |
| — | Runner contract and capability matrix | `09-runner-contract.md` |
| — | Mutation probe, M1–M59 | `research/probes/judge-efficiency-mutations.sh` |

## 2. Implementation map

Base: `4700c815`, which is PR #330's head with `origin/main` (`7fded111`) merged in.

| Lane | Commits | Main files |
|---|---|---|
| 00 baseline, contract | `e6420c86`, `3b4f4b2a` | `core/work.ts`, ADR-0019, `00-baseline-manifest.md` |
| 02 executor | `c79680a0`, `5c669856`, `fee7c627` | `core/executor.ts`, `core/work-store.ts`, `core/policy.ts`, `core/binding.ts`, `core/ledger.ts` |
| 02 role migration | `3844cf68`, `e1f8f2df` | `memory/reflect.ts`, `memory/consolidate.ts`, `memory/deep.ts`, `review/maintain.ts`, `skills/learn.ts`, `core/reply-schema.ts` |
| 01, 05 accounting and replay | `13499483`, `95fac977` | `core/usage.ts`, `work-report.ts`, `stats.ts` |
| 03, 04 breakers, coalescing, reuse | `c79680a0`, `e1f8f2df` | `core/policy.ts`, `core/work-store.ts`, `core/executor.ts` |
| 06 Codex delivery, 08 health | `389f4e03` | `memory/capped-block.ts`, `hooks.ts`, `memory/health.ts`, `doctor/health.ts` |
| 07 holdout and outcome joins | `be211342` and the follow-up | `memory/holdout.ts`, `cohort.ts` |
| 09 runner contract | `1802517c` | `tests/learn/binding-fixtures.test.ts`, `09-runner-contract.md` |
| 10 canary, rollback, runbook | `1802517c` | `tests/learn/judge-work.test.ts` (rollback), `10-canary-runbook.md` |
| Review fixes, packaging | the commit after `1802517c` | `cohort.ts`; `.cursor/` re-vendored, because the bundled CLI and span schema had drifted since the executor landed |

All paths under `src/learn/` unless they name `tests/` or `docs/`.

**Pre-existing defects fixed along the way.**

- The lesson-merger recorded a null judge reply as a successful weekly run. It now records the
  failure, backs off and alerts after 3 runs (M10, M11).
- Every migrated role ignored its ledger commit result, so a failed commit could log success. Each
  role now applies through a commit receipt and reports `commit failed at <stage>`. A failed commit
  rolls its effects back (M3, M33); reconcile settles only applications left prepared, from their
  trailers (M13, M34). This replaced the first design, in which reconcile committed the working tree
  on a result's behalf (review item 38, §6). Which commits are covered, and which are not, is in §7.

## 3. What is verified, and what is not

**Verified locally.** Every behavior in the table has a test, and each test has a control or a
killed mutation that shows it can fail. A row claims only the paths its tests exercise; §7 names the
paths that are not covered.

| Area | Behavior |
|---|---|
| Work identity | One logical request per unchanged input |
| Holds | Typed holds by cause and scope, honouring reset times, never extended by suppression |
| Claims | Fenced claims with dead-owner takeover; coalescing without waiting |
| Reuse | Opt-in, allowlist and independence first, keyed by fingerprint, gate version, rollback generation, the ledger HEAD and working tree it was accepted at, and the binding revision |
| Application | Commit receipts. Rollback of failed or refused effects, over a moved HEAD too, keeping later commits. Effects written between acceptance and apply rolled back by the next reconcile of the ledger. Fenced apply, live claims refusing fence-less work, no trailer shortcut past a refusal. Trailer reconcile fulfilling the request the application served. Sibling trailers. Rollback retiring unapplied work. Reconcile before every commit under a ledger's lock (ADR-0019, "Prepared from acceptance") |
| Policy transitions | Legacy and shadow defer under a live enforce claim; shadow predicts reuse and coalescing |
| Telemetry | Accounting and a replay that self-checks |
| Delivery | Delivery receipt and cut marker. Nightly review events sent only from a landed memory commit, and kept queued when the review commit fails |
| Health | Pending and unsettled alerts |
| Holdout | Persistent units that survive any share, locked assignment, fail-closed lock and reads, unwritten assignments outside the cohort, and the cohort join with missingness reported |
| Runner | Binding fixtures over real processes |
| Rollback | Policy rollback on one runtime. The rollback command revokes only after a verified commit |

**Not verified.**

- What Codex shows in its final transcript.
- Firstmate and M4 bindings: Firstmate binds no learning judge, and M4 is not readable from here.
- A runtime rollback of the deployed unit.
- Any production rate.

**Owner decisions.**

- Whether and when to publish: no-mistakes on M4, from the bundle in §5.
- The canary stages and their windows.
- The reuse allowlist: the recommendation is empty.
- `AK_LEARN_HOLDOUT_PERCENT` for stage D. #330's default of 20 withholds lessons from a fifth of
  sessions on deployment, so the packet sets 0 for stages A–C.
- Whether a runner writes task outcomes.

## 4. Completion declaration

| Claim | Status | Basis |
|---|---|---|
| Implementation verified | **No. Round 2 is verified locally by its implementer, pending an independent re-review** | The `ec85a4ae` declaration was withdrawn after the review of `6745a0c0` (§6). The re-review of round 1 at `4f8cf144` found nine further defects and declared implementation not verified (§7). Round 2 is gated in `receipts/15-review-round2-gates.md`: full gates and M1–M59 at the head named there, with `.donors/` copied in. The pre-existing grok case is the only test failure. The second review's probes are regression tests that fail on `4f8cf144` and pass now. That is the implementer's evidence, not a closure, and §7 lists what it does not cover |
| Ready for canary | **No. Not until round 2 is independently re-reviewed and the owner decides stage A** | The packet, rollback and runbook exist. Canary scope excludes reuse (allowlist empty) and coalescing (`AK_LEARN_JUDGE_COALESCE` unset) until a reviewer has confirmed the round-2 fixes. Stages A (legacy) and B (shadow) take no claim and serve no reuse. Stage C's `AK_LEARN_JUDGE_COALESCE=1` waits on that review. The application findings of §7 affect stage A's default path, so stage A waits on the re-review too. Publication and deployment need the owner's go-ahead |
| Efficacy measured | **No** | The deployed runtime predates the work store and holdout. Its retained window has 8 attempts, all successful, so a replay there avoids nothing. No runner reports task outcomes. Efficacy needs canary stages A–C and a runner for stage D |

## 5. Publication bundle

The bundle file name, sha256 and verification transcript are in the handoff folder's `VERIFY.md`
beside the bundle; `receipts/13-final-gates.md` holds the gate results it was cut from. It carries `ak-eff/integration` from `origin/main` at `7fded111`, so it includes PR #329's and #330's
commits. Unbundle it on M4, check out the branch, and push through `git push no-mistakes
ak-eff/integration` only on the owner's go-ahead.

## 6. Independent review, item 38 (fix round 1 of 4)

The review of `6745a0c0` (outside this repository) found nine defects. Round 1 is `5f30dd8f` and the
commit that follows it. Each fix has a red/green regression test, in `tests/learn/judge-work.test.ts` or
`tests/learn/judge-review-regressions.test.ts`, and a mutation in
`research/probes/judge-efficiency-mutations.sh`.

The re-review of round 1 (§7) found findings 1 to 6 only partly fixed: the round-1 tests covered
synchronous failures and prepared recovery with no commit in between. The statuses below are what
round 1 established; §7 records what round 2 added.

| # | Finding | Status after round 1 | Mutations |
|---|---|---|---|
| 1 | A failed backfill or reflect commit left its ids screened | Partly fixed (§7). The failed commit's effects, the ok row included, are rolled back, and a failed row is recorded | M33 |
| 2 | Reconcile certified missing, partial or unrelated effects | Partly fixed (§7). Reconcile commits nothing. It settles a prepared application from its trailer, or rolls the effects back while HEAD is unchanged. A batch prepares every result, so each settles from the shared commit | M13, M34 |
| 3 | Superseded or revoked results could be accepted or applied | Partly fixed (§7). Accept checks that the request is open, the fence current and the ledger HEAD unmoved. Apply also checks revocation, generation, claim and HEAD | M2, M31, M32, M40 |
| 4 | Legacy mutated enforce-owned requests; binding holds left no retry time; shadow never predicted reuse or coalescing | Partly fixed (§7). Legacy and shadow defer under a live enforce claim, and a fence-less accept is refused under one. The request row carries `binding-hold` and the retry time. Shadow predicts `reused` and `coalesced` | M35, M38, M39 |
| 5 | A holdout assignment was lost on a share change to 0, unlocked, and failed open | Partly fixed (§7). A recorded arm survives every share. Lookup and append run under a lock. An unlocked or unwritten start is treated, outside the cohort | M22, M42 |
| 6 | Reuse ignored the ledger HEAD, and failed-result reuse skipped the allowlist | Partly fixed (§7). Allowlist and independence are checked first. Reuse needs the accepted HEAD, both at selection and at accept | M5, M36, M41 |
| 7 | Malformed per-model usage was dropped from the totals | Fixed. The entry stays with every bucket unknown | M43 |
| 8 | Guardrails cut by the memory cap were missing from the receipt | Fixed. They count in `required_dropped` and fire the warning, with or without a host budget | M44 |
| 9 | Controls that could not fail for what they named | Fixed. The long-synchronous test runs through the executor's deadline, with a takeover control. M8 names only the reply left pending. M14 tolerates CRLF. M3 and M22 follow the source | M8, M14, M37 |

## 7. Second independent review (fix round 2 of 4)

The re-review of round 1 at `4f8cf144` (outside this repository) reported nine new findings and
declared implementation and canary readiness not verified. Each fix has a red/green regression test
built from the reviewer's probe, run on `4f8cf144` (red) and on the round-2 head (green), and a
mutation that the test kills.

| # | Finding at `4f8cf144` | Round 2 | Tests | Mutations |
|---|---|---|---|---|
| 1 | Effects written before `prepare` had no application row, so a restart reconciled nothing and a later commit recorded them. The tick committed episodes before reconciling, so a prepared application's effects rode in the episodes commit | Acceptance records the application as prepared; the next reconcile rolls back what no commit carries. The tick reconciles before anything commits, and so do the locked memory commands | `judge-work` "effects written before prepare…", `memory-tick` "a prepared application is reconciled before the episodes commit…", `memory-cli` "a locked command settles…" | M45, M46, M59 |
| 2 | A refused apply over a moved HEAD left its effects in the working tree, and the next ordinary `Ledger.commit` staged them | The rollback runs over a moved HEAD too, to the acceptance snapshot with every path a later commit changed kept at that commit's content. The refused bytes are gone before any later commit | `judge-work` "a ledger that moves between acceptance and apply…" (now follows the refusal through a later commit) | M47, M48 |
| 3 | The nightly's early drain delivered a queue written by a run that died before its memory commit | Delivery sends only the queued rows memory HEAD carries. The dead run's application is prepared from acceptance, so the restart rolls its outbox and consolidated marks back and judges again | `memory-consolidate` "a nightly that dies before apply…", and the parked-events case | M45, M49 |
| 4 | `memory rollback` printed success, exited 0 and bumped the generation after git rejected its commit | The commit is verified. A rejected one puts the paths back, prints `rollback failed`, exits 1 and revokes nothing | `memory-cli` "a rollback whose commit git rejects…" | M50 |
| 5 | A fence-less legacy result applied while an enforce owner claimed its request | Apply refuses fence-less work under another owner's live claim | `judge-work` "an accepted fence-less result is refused…" | M51 |
| 6 | An unreadable assignment log read as empty and accepted a contradictory arm; a lock timeout treated an enrolled control | A lock timeout or an unreadable existing log withholds the start (control) outside the cohort; with no holdout and no log it is treated | `cohort` "a held lock keeps an enrolled control withheld…", "an existing log that cannot be read…" (POSIX, not root), "an assignment log that cannot be read fails closed…" | M52, M53 |
| 7 | An older trailer certified a revoked result after a revert, before any check | Every refusal runs first; a trailer counts only as HEAD directly on the accepted HEAD | `judge-work` "a revoked result is refused even when an older commit carries its apply id…" | M54 |
| 8 | Reuse ignored the working tree and the binding capability version, and reconcile fulfilled the source result's request | Reuse needs the accepted working-tree snapshot and binding revision. An application records the request it serves | `judge-work` "an uncommitted ledger change…", "a changed binding capability version…", "a landed reused application…", "a moved HEAD misses reuse…" | M36, M55, M56, M57 |
| 9 | A failed review commit discarded the memory queue and reported delivery | A failed review commit keeps the queue and reports nothing forwarded; the retry counts what its commit adds | `memory-consolidate` "a review commit that fails keeps the memory queue…" | M58 |

Round 2 also re-anchors M34 and M40 to the rewritten code, and adds a reuse-revocation test so M32
still isolates its guard: acceptance now supersedes a revoked request by itself.

**What remains, stated rather than closed.**

- Round 2 has not been reviewed by anyone independent of the fix.
- Reconcile now runs before every commit under a ledger's lock (ADR-0019, "Prepared from
  acceptance"). The placements beyond the memory tick, the migrated roles and the locked memory
  commands came from the gate's review fixes after this receipt (`659bb9c7`, `81e952fa`) and have no
  mutation controls. Tests cover the nightly's review delivery, the review verbs, skills `reject`
  and the doctor's decision; the weekly compaction, skills `uses` and `promote`, and the doctor's
  run and rewrite records are covered by code reading only.
- A rollback covers the ledger's staged paths. Writes outside the ledger, such as knowledgebase
  proposals and runtime files, are not rolled back, so a nightly that stops after proposing may
  propose again when re-judged.
- A rollback over a moved HEAD keeps whatever the later commit carries. A writer outside the ledger
  lock that committed after the effects were written would already have committed them; nothing
  undoes a commit.
- When git cannot compute or restore the rollback tree, the receipt says so and the effects stay
  in the working tree, where a later commit can stage them.
- The rollback snapshot is an unreferenced git tree. `git gc` may prune it after two weeks; an
  application interrupted that long ago is then reported as not rolled back.
- Reconcile at the start of reflect and backfill is exercised only through the executor-level tests.
  The tick's and the memory commands' placements have mutations (M46, M59).
- The `migrated` reuse gate is an equivalent mutant: an unmigrated caller carries no HEAD.
- A holdout start waits up to 2 s for the assignment lock. A start that cannot take the lock or read
  the log is withheld, at any share, whenever an assignment log exists. The cohort report still
  reads an unreadable log as empty.
- The nightly's knowledgebase proposals are written before its memory commit.

