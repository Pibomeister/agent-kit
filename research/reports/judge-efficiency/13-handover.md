# Judge efficiency and learning reliability — handover and completion declaration

Mission brief of 2026-12-13, Orca tasks `task_1b0a1a40044b` (stage 1) and `task_c3062c909b2e`
(stage 2). Branch `ak-eff/integration`, local only: nothing was pushed, opened as a PR, merged or
deployed. No paid or live judge call was made; every judge in the tests is scripted or a local
shell wrapper.

## 1. Artifact index

| # | Artifact | Where |
|---|---|---|
| 1 | Implementation map | §2 below |
| 2 | Baseline manifest | `00-baseline-manifest.md` |
| 3 | Architecture decision | `docs/decisions/0019-judge-work-identity-and-application.md`, with amendments |
| 4 | Verification receipts at the exact revision | `receipts/13-final-gates.md`; stage-1 baseline in `receipts/00-baseline-gates.md` |
| 5 | Replay packet | `05-replay-and-accounting.md` |
| 6 | Accounting report | `05-replay-and-accounting.md` |
| 7 | Canary packet with rollback demonstration | `10-canary-runbook.md` |
| 8 | Operator runbook | `10-canary-runbook.md` |
| 9 | Outcome and experiment manifest | `07-outcome-experiment.md` |
| 10 | Completion declaration | §4 below |
| — | Role migration matrix | `02-role-migration.md` |
| — | Policy, ownership, reuse, delivery and health contracts | `03-policy-and-operations.md` |
| — | Runner contract and capability matrix | `09-runner-contract.md` |
| — | Mutation probe, M1–M30 | `research/probes/judge-efficiency-mutations.sh` |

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
  rolls its effects back, so nothing uncommitted counts as done (M3, M33); reconcile settles only
  interrupted commits, from their trailers (M13, M34). This replaced the first design, in which
  reconcile committed the working tree on a result's behalf (review item 38, §6).

## 3. What is verified, and what is not

**Verified locally.** Every behavior in the table has a test, and each test has a control or a
killed mutation that shows it can fail.

| Area | Behavior |
|---|---|
| Work identity | One logical request per unchanged input |
| Holds | Typed holds by cause and scope, honouring reset times, never extended by suppression |
| Claims | Fenced claims with dead-owner takeover; coalescing without waiting |
| Reuse | Opt-in, allowlist and independence first, keyed by fingerprint, gate version, rollback generation and the ledger HEAD it was accepted at |
| Application | Commit receipts, rollback of failed or refused effects, fenced apply, trailer-only reconcile, sibling trailers, rollback retiring unapplied work |
| Policy transitions | Legacy and shadow defer under a live enforce claim; shadow predicts reuse and coalescing |
| Telemetry | Accounting and a replay that self-checks |
| Delivery | Delivery receipt and cut marker |
| Health | Pending and unsettled alerts |
| Holdout | Persistent units that survive any share, locked assignment, fail-closed writes, and the cohort join with missingness reported |
| Runner | Binding fixtures over real processes |
| Rollback | Policy rollback on one runtime |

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
| Implementation verified | **Locally, at `5f30dd8f`, pending an independent re-review** | The earlier `ec85a4ae` declaration was withdrawn: an independent review of `6745a0c0` reproduced nine correctness findings (§6). Fix round 1 is gated in `receipts/14-review-round1-gates.md`: full gates on a clean worktree with `.donors/` copied in, the pre-existing grok case the only test failure, M1–M44 all killed. The review's probes are regression tests that fail on the reviewed source and pass now. No reviewer independent of the fix has read round 1 yet, so this is the implementer's verification, not a closure |
| Ready for canary | **No. Not until round 1 is independently re-reviewed and the owner decides stage A** | The packet, rollback and runbook exist. Canary scope excludes reuse (allowlist empty) and coalescing (`AK_LEARN_JUDGE_COALESCE` unset) until a reviewer has confirmed findings 3, 4 and 6 closed. Stages A (legacy) and B (shadow) take no claim and serve no reuse. Stage C's `AK_LEARN_JUDGE_COALESCE=1` waits on that review. Publication and deployment need the owner's go-ahead |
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

| # | Finding | Status after round 1 | Mutations |
|---|---|---|---|
| 1 | A failed backfill or reflect commit left its ids screened | Fixed. The failed commit's effects, the ok row included, are rolled back, and a failed row is recorded | M33 |
| 2 | Reconcile certified missing, partial or unrelated effects | Fixed. Reconcile commits nothing. It settles a prepared application from its trailer, or rolls the effects back while HEAD is unchanged. A batch prepares every result, so each settles from the shared commit | M13, M34 |
| 3 | Superseded or revoked results could be accepted or applied | Fixed. Accept checks that the request is open, the fence current and the ledger HEAD unmoved. Apply also checks revocation, generation, claim and HEAD | M2, M31, M32, M40 |
| 4 | Legacy mutated enforce-owned requests; binding holds left no retry time; shadow never predicted reuse or coalescing | Fixed. Legacy and shadow defer under a live enforce claim, and a fence-less accept is refused under one. The request row carries `binding-hold` and the retry time. Shadow predicts `reused` and `coalesced` | M35, M38, M39 |
| 5 | A holdout assignment was lost on a share change to 0, unlocked, and failed open | Fixed. A recorded arm survives every share. Lookup and append run under a lock. An unlocked or unwritten start is treated, outside the cohort | M22, M42 |
| 6 | Reuse ignored the ledger HEAD, and failed-result reuse skipped the allowlist | Fixed. Allowlist and independence are checked first. Reuse needs the accepted HEAD, both at selection and at accept | M5, M36, M41 |
| 7 | Malformed per-model usage was dropped from the totals | Fixed. The entry stays with every bucket unknown | M43 |
| 8 | Guardrails cut by the memory cap were missing from the receipt | Fixed. They count in `required_dropped` and fire the warning, with or without a host budget | M44 |
| 9 | Controls that could not fail for what they named | Fixed. The long-synchronous test runs through the executor's deadline, with a takeover control. M8 names only the reply left pending. M14 tolerates CRLF. M3 and M22 follow the source | M8, M14, M37 |

**What remains, stated rather than closed.**

- Round 1 has not been reviewed by anyone independent of the fix.
- A rollback refuses to run over a HEAD that moved since acceptance, because it would revert the
  other writer's commit. The role's effects are then left in the working tree, and the receipt says
  `effects left as found`. This needs a writer outside the ledger lock.
- The rollback snapshot is an unreferenced git tree. `git gc` may prune it after two weeks. An
  application interrupted that long ago is then reported as not rolled back.
- Reconcile at the start of reflect, backfill and the tick is exercised only through the
  executor-level reconcile tests. No test kills its removal there.
- The `migrated` reuse gate is now an equivalent mutant: an unmigrated caller carries no HEAD.
- A holdout start waits up to 2 s for the assignment lock before failing closed.
- The nightly parks its review events in the memory ledger and delivers them only after the memory
  commit lands. Its knowledgebase proposals are still written before that commit, so a nightly whose
  memory commit fails may write a proposal that the re-judged run proposes again.

