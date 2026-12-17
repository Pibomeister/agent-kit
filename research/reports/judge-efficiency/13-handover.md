# Judge efficiency and learning reliability — handover and completion declaration

Mission brief of 2026-12-13, Orca tasks `task_1b0a1a40044b` (stage 1) and `task_c3062c909b2e`
(stage 2), review fix rounds 1 to 4, and the owner-approved round-5 tidy-up (docs and controls only), the owner-approved G8 and G14 fixes, and the canary stage A packet (§10). Branch `ak-eff/integration`, published as draft PR #333
for review: not merged and not deployed. No paid or live judge call was made; every judge in the
tests is scripted or a local shell wrapper.

## 1. Artifact index

| # | Artifact | Where |
|---|---|---|
| 1 | Implementation map | §2 below |
| 2 | Baseline manifest | `00-baseline-manifest.md` |
| 3 | Architecture decision | `docs/decisions/0019-judge-work-identity-and-application.md`, with amendments |
| 4 | Verification receipts at the exact revision | `receipts/20-round6-docs-gates.md` (current: the round-6 commit it names); `receipts/19-merged-main-gates.md` pins `57e0f021` only; `receipts/18-review-round5-gates.md` pins `b1768403` only; `receipts/17-review-round4-gates.md` pins `d7812726` only, and the fifth review measured the gate commits after it at `b524a665`; `receipts/16-review-round3-gates.md` pins `574a3f59` only, and the fourth review measured the gate commits after it at `f02eea6b` (§9); `receipts/15-review-round2-gates.md` pins `5db7564f` only; earlier rounds in `receipts/14-review-round1-gates.md` and `receipts/13-final-gates.md`; stage-1 baseline in `receipts/00-baseline-gates.md` |
| 5 | Replay packet | `05-replay-and-accounting.md` |
| 6 | Accounting report | `05-replay-and-accounting.md` |
| 7 | Canary packet with rollback demonstration | `10-canary-runbook.md` |
| 8 | Operator runbook | `10-canary-runbook.md` |
| 9 | Outcome and experiment manifest | `07-outcome-experiment.md` |
| 10 | Completion declaration | §4 below |
| — | Role migration matrix | `02-role-migration.md` |
| — | Policy, ownership, reuse, delivery and health contracts | `03-policy-and-operations.md` |
| — | Runner contract and capability matrix | `09-runner-contract.md` |
| — | Mutation probe, M1–M86 | `research/probes/judge-efficiency-mutations.sh` |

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
| Review fixes, packaging | `ec85a4ae`, `627206f3` | `cohort.ts`; `.cursor/` re-vendored, because the bundled CLI and span schema had drifted since the executor landed |
| Gate fixes before review item 38 | `b1df49c8`, `f7b265cd`, `aee1321e`, `3e6714e2`, `06a4ebd6`, `6745a0c0` | `core/executor.ts`, `core/work-store.ts`, the migrated roles; `.cursor/`; version 0.1.159 |
| Review item 38, fix round 1 (§6) | `5f30dd8f`, `97784bef` | `core/executor.ts`, `core/work-store.ts`, `core/ledger.ts`, `memory/holdout.ts`, `core/usage.ts`, `memory/capped-block.ts` |
| Gate fixes after round 1 | `ddd16e63`, `26b32c3c`, `d6387afd`, `4f8cf144` | `core/ledger.ts`, `memory/consolidate.ts`, ADR-0019; `.cursor/` |
| Second review, fix round 2 (§7) | `5db7564f`, `acf0e4ff` (receipt 15) | `core/executor.ts`, `core/work-store.ts`, `core/ledger.ts`, `memory/tick.ts`, `memory/consolidate.ts`, `memory/cli.ts`, `memory/holdout.ts` |
| Gate fixes after round 2 | `659bb9c7`, `81e952fa`, `94fdac25`, `31c5b95d`, `af5feb21`, `4e2d9540` | reconcile before every locked commit (`review/cli.ts`, `skills/learn.ts`, `doctor/loop.ts`, `doctor/suggest.ts`, `memory/deep.ts`, `memory/consolidate.ts`), the dispatch guard, retry-after units, replay chains; `.cursor/` |
| Third review, fix round 3 (§8) | the round-3 code commit named in receipt 16, then that receipt's commit | `review/propose.ts`, `core/ledger.ts`, `core/executor.ts`; tests in `judge-work`, `review-guardrails`, `skills-learn`, `doctor-loop`, `memory-deep` |
| Gate fixes after round 3 | `118106a4`, `46676b8a`, `2ee9ceee`, `f9ab0064`, the commit that re-anchors M8, `00652904`, `be0ce745`, `f02eea6b` | CHANGELOG 0.1.159 defaults; claim release on the `unavailable` and returned paths and closed requests' failed applications out of the unsettled count (`core/executor.ts`, `core/work-store.ts`); stale clone mappings (`memory/registry.ts`); `doctor --help`; stage C runs with coalescing unset (`10-canary-runbook.md`); a Codex block with no lessons no longer reports lessons omitted (`memory/capped-block.ts`); attempts per request and fulfilment waits count only requests eligible in the window (`work-report.ts`); `.cursor/` |
| Fourth review, fix round 4 (§9) | the round-4 code commit named in receipt 17, then that receipt's commit | `core/executor.ts` (refused legacy accept), `review/propose.ts` and `review/cli.ts` (verified raw-row commit); tests in `judge-work`, `review-guardrails`, `work-report` |
| Gate fixes after round 4 | `fce08f3d`, `1a7b0921`, `9f383244` | a legacy accept whose result-row write throws is refused (`core/executor.ts`, ADR-0019); prune keeps a result an unsettled application refers to, and the store migration runs in one transaction (`core/work-store.ts`); a tick that throws records a failed tick in the health file (`memory/tick.ts`); session start re-identifies the recorded root and clears an identity it no longer has (`memory/registry.ts`); the auth class reads stderr and the host's own words, not a JSON reply's other fields (`core/judge.ts`); a Codex budget too small for the omission line falls back to `(omitted)` (`memory/capped-block.ts`); the replay stops on a declared `unavailable`, advances bindings only as history or the cause shows (not the live rule: §9, round-5 finding 1), and self-checks `unobserved` (`work-report.ts`); `ak learn review rollback` named correctly (`03-policy-and-operations.md`). Then `0044501b` (handover), `aed9dfb3` (lint) and `b524a665` (`.cursor/`). The auth class reads only stderr and the host's own words; `serviceUnavailable` still reads the whole reply (§9, round-5 finding 2) |
| Round-5 tidy-up (§9) | the round-5 commit named in receipt 18, then that receipt's commit | tests and mutations only (`judge-work`, `work-report`, M72–M75); handover §§1, 2, 4 and 9; no `src/` change |
| Merge with `main` (§9) | `0b177ca9` (gate merge), `132a8229`, then the handover commit named in receipt 19 and that receipt's commit, then `f8f140fd` (second merge, PR #317), then `ceb11bde` | `package.json`, `catalog.yaml`, `.cursor/` and `CHANGELOG.md` from `main`, branch at `0.1.163`; `src/` changes from `main` only, save `ceb11bde`'s `core/executor.ts` header comment; seven gate findings recorded for the owner, of which `ceb11bde` fixed G3 (tests in `judge-breaker`, `cohort`, `capped-block`) and G5 (that comment) |
| G8 fix (§9) | `e6924db4`, then the gate's `306b4dfc` (failed weekly run row), `fe7d5007` (handover) and `c541fad4` (`.cursor/`) | `memory/consolidate.ts` and `memory/deep.ts` record the nightly and weekly backoff when an accepted apply fails; tests in `memory-consolidate` and `memory-deep`; M80 and M81; `.cursor/` |
| G14 fix (§9) | the G14 commit after `fc442a40` | `core/executor.ts` closes an unmigrated caller's request on every outcome outside `enforce`; tests in `judge-work`; M82–M86 |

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
| Claims | Fenced claims with dead-owner takeover; coalescing without waiting. A request closed between enqueue and dispatch is sent nowhere and reported `unavailable`, never `coalesced` |
| Reuse | Opt-in, allowlist and independence first, keyed by fingerprint, gate version, rollback generation, the ledger HEAD and working tree it was accepted at, and the binding revision |
| Application | Commit receipts. Rollback of failed or refused effects, over a moved HEAD too, keeping later commits. Effects written between acceptance and apply rolled back by the next reconcile of the ledger. Fenced apply, live claims refusing fence-less work, no trailer shortcut past a refusal. Trailer reconcile fulfilling the request the application served. A reuse by another request recorded under an apply id of its own, leaving the source request's record intact. Sibling trailers. Rollback retiring unapplied work. Reconcile before every commit under a ledger's lock (ADR-0019, "Prepared from acceptance") |
| Policy transitions | Legacy and shadow defer under a live enforce claim; shadow predicts reuse and coalescing |
| Telemetry | Accounting and a replay that self-checks |
| Delivery | Delivery receipt and cut marker. Nightly review events sent only from a landed memory commit, and kept queued when the review commit fails |
| Health | Pending and unsettled alerts |
| Holdout | Persistent units that survive any share, locked assignment, fail-closed lock and reads, unwritten assignments outside the cohort, and the cohort join with missingness reported |
| Runner | Binding fixtures over real processes |
| Rollback | Policy rollback on one runtime. Rollback revoke is now verified for both memory and review rollback: `memory rollback`, `review rollback --to` and `review rollback` of HEAD revoke, bump the generation and supersede pending work only after a verified commit, and a rejected commit exits 1 with HEAD and the tree unchanged. `review rollback` of HEAD also verifies its raw-row commit: when git rejects it after a landed revert, the command exits 1, the raw files go back to HEAD and the revert's revocation stands |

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
| Implementation verified | **Yes, conditionally, by the fifth independent review at `b524a665`, for the scope this handover claims. Its conditions: findings recorded in §9 and controls for the three uncontrolled gate changes, both done in the round-5 tidy-up, which itself awaits the independent review of the final head** | The `ec85a4ae` declaration was withdrawn after the review of `6745a0c0` (§6). The re-review of round 1 at `4f8cf144` found nine further defects (§7). The third review, at `4e2d9540`, confirmed all nine fixed on their probed paths and found five more, one high (§8). The fourth review, at `f02eea6b`, confirmed those five fixed and gave the label with its findings as caveats (§9). The fifth review, at `b524a665`, confirmed round 4 and the gate's commits after it, and gave the label on two conditions (§9). Round 4 is gated in `receipts/17-review-round4-gates.md`: full gates and M1–M71 at the commit named there. Round 3 is gated in `receipts/16-review-round3-gates.md`: full gates and M1–M65 at the commit named there, with `.donors/` copied in. The pre-existing grok case is the only test failure. The round-2 and round-3 regression tests restate the reviewers' probes; each fails on the head its review read (`4f8cf144`, `4e2d9540`) and passes now. Five of the second review's 23 runtime probes and its nightly and rollback probes, run unchanged, still fail at `4e2d9540`, on expectations the round-2 design changed; the third reviewer's restated versions pass. §7, §8 and §9 list what is not covered |
| Ready for canary | **Code: yes for stages A, B and C with coalescing unset, by the fourth and fifth reviews. Stage A is not approved: the owner decides it** | The packet, rollback and runbook exist. Canary scope excludes reuse (allowlist empty). Stages A (legacy) and B (shadow) take no claim and serve no reuse. Stage C runs with `AK_LEARN_JUDGE_COALESCE` unset, as the runbook says; the fourth review saw no code reason to keep coalescing off once the gate's claim release had a test, which round 4 adds (M69, M70), and turning it on is the owner's decision. The legacy accept fix of §9 sits on stage A's default path. Publication and deployment need the owner's go-ahead |
| Efficacy measured | **No** | The deployed runtime predates the work store and holdout. Its retained window has 8 attempts, all successful, so a replay there avoids nothing. No runner reports task outcomes. Efficacy needs canary stages A–C and a runner for stage D |

## 5. Publication bundle

The bundle file name, sha256 and verification transcript are in the handoff folder's `VERIFY.md`
beside the bundle; `receipts/13-final-gates.md` holds the gate results it was cut from. It carries `ak-eff/integration` from `origin/main` at `7fded111`, so it includes PR #330's commits and
three of PR #329's six (§9, "Merge order with PR #329"). Unbundle it on M4, check out the branch, and push through `git push no-mistakes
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

- Round 2 was reviewed at `4e2d9540` (§8); round 3 has not been reviewed by anyone independent of the fix.
- Reconcile now runs before every commit under a ledger's lock (ADR-0019, "Prepared from
  acceptance"). The placements beyond the memory tick, the migrated roles and the locked memory
  commands came from the gate's review fixes after receipt 15 (`659bb9c7`, `81e952fa`). The third
  reviewer removed each in scratch at `4e2d9540`: the review verbs, skills `promote` and `reject`,
  the doctor's decision and run records and the nightly's review delivery each failed a test. Skills
  `uses`, the doctor's rewrite record and the weekly compaction failed none; round 3 adds a test and
  a mutation for each (M63, M64, M65). The first four have no line in the mutation probe.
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


## 8. Third independent review (fix round 3 of 4)

The review of round 2 at `4e2d9540` (outside this repository) confirmed the nine round-2 findings
fixed on their probed paths, the gates passing and M1–M59 killed, and reported five findings. It
declared implementation and canary readiness not verified and efficacy unmeasured. Each fix below
has a regression test that fails on `4e2d9540`'s `src/` and passes on round 3, and a mutation the
test kills. Finding 3 asked for controls rather than a fix: its tests pass on both heads, and their
mutations are the evidence.

| # | Finding at `4e2d9540` | Round 3 | Tests | Mutations |
|---|---|---|---|---|
| 1 | High. `review rollback --to` ignored its commit result: after git rejected the commit it printed `reverted`, exited 0, bumped the generation and superseded pending work | The commit receipt is checked. A rejected commit unstages and restores the paths to HEAD and reports `rollback to <rev> failed: commit …`; the command exits 1 and revokes nothing. `Ledger.revert` counts a revert only when git exits 0 and HEAD moved. Every revoke call site was audited: `memory rollback` (round 2) and `review rollback` (both forms) are the only two, and both now revoke only after a verified commit | `review-guardrails` "rollback --to whose commit git rejects…", its control "…with an accepting hook commits, revokes…", and "rollback of HEAD whose revert git refuses…" | M60 |
| 2 | A reuse overwrote the source result's application record | A reuse by another request records its application under an id derived from the result and the reusing request; the source row keeps its state and request | `judge-work` "a reuse by another request keeps the source request's application record intact", control "the request's own accepted result keeps one application record…" | M61 |
| 3 | No failing control for the skills `uses`, doctor rewrite and weekly compaction reconcile placements | Tests leave a prepared application with an uncommitted effect, run the step, and check that no commit on any ref carries the effect and that it is gone from the tree | `skills-learn` "the uses pass settles a pass left prepared…", `doctor-loop` "recording an opened pull request settles…", `memory-deep` "compaction settles a review judgment left prepared…" | M63, M64, M65 |
| 4 | A request closed between enqueue and dispatch was reported `coalesced`, and the role saw a deferral | Nothing is sent; the execution is `unavailable` from `policy` ("request superseded before dispatch"), and an `unavailable` event replaces the `coalesced` one | `judge-work` "a request superseded between its enqueue and its dispatch is reported unavailable…", with coalescing on and off, through the executor | M62 |
| 5 | The handover's receipts and implementation map trailed the head | §1 names receipt 16 and says receipt 15 pins `5db7564f` only; §2 lists every commit since `1802517c`; §4 states how the second review's unchanged probes fare. Receipt 15 carries the same pin note | — | — |

**What remains after round 3, stated rather than closed.**

- Round 3 has not been reviewed by anyone independent of the fix.
- Under `legacy`, a store error on the prepared-record write was swallowed. Fixed in round 4 (§9),
  with the result-row write closed in the same way by the round-4 gate review.
- This section said the HEAD check in `Ledger.revert` could not be controlled. That was wrong: a
  `post-commit` hook that drops the commit makes `git revert` exit 0 with HEAD unmoved. Round 4 adds
  that test and M66 (§9).
- The unchecked raw-row commit (`keepRaw`) after a review rollback of HEAD. Fixed in round 4 (§9).
- Applications recorded before round 3 keep their ids. A pending cross-request reuse prepared under
  the old shared id is reconciled from that row, as before.
- M23 now fails 4 targeted tests rather than 3.
- The gate's claim-release fix (`46676b8a`) rewrote the line M8 targets, so M8 stopped applying at
  `f9ab0064`. The commit after it re-anchors M8 and changes nothing else; M8 fails 1 test on
  `f9ab0064`'s source, and M1–M7 and M9–M65 fail at least one there.

## 9. Fourth independent review (fix round 4 of 4)

The review of round 3 and the gate's commits, at `f02eea6b` (outside this repository), confirmed
the five round-3 findings fixed, all gates passing and M1–M65 killed. It gave "implementation
verified" conditionally, with its findings as caveats, and found the code ready for canary stages A
to C with coalescing unset; efficacy is unmeasured. Each fix below has a test that fails on
`f02eea6b`'s `src/` and passes on round 4, and a mutation the test kills. Finding 3 asked for
controls: its tests pass on both heads, and their mutations are the evidence.

| # | Finding at `f02eea6b` | Round 4 | Tests | Mutations |
|---|---|---|---|---|
| 1 | Under `legacy`, an accept whose result-row or prepared-record write failed still returned a result id, so the role's effects escaped reconcile | A result whose result row or prepared record cannot be written is refused in every mode: `accept` returns null, and the role writes nothing. Only a store that cannot be opened keeps the unrecorded path | `judge-work` "a legacy accept whose prepared record cannot be written is refused…", "a legacy accept whose result row cannot be written is refused…", control "…with a working store the legacy accept proceeds…" | M45 (re-anchored), M67 |
| 2 | `review rollback` of HEAD exited 0 when git rejected its raw-row commit, and the next commit carried the rows | The raw-row commit is verified. A rejected one puts the raw files back to HEAD; the command reports `reverted '…'; keeping the raw rows failed: …` and exits 1. The revert landed, so its revocation stands | `review-guardrails` "a rejected raw-row commit after a landed revert exits 1…", control "…the raw rows are kept in a rollback commit…" | M68 |
| 3 | No failing test for the claim release on the `unavailable` and returned paths, the work-report eligibility change, or the `Ledger.revert` HEAD check | Tests adopted from the reviewer's probes C1, C2 and H1, and one for the work report | `judge-work` "an unmigrated reply … releases its claim…", "a role-unavailable judgment … releases its claim"; `work-report` "attempts and waits count only requests eligible in the window…"; `review-guardrails` "a revert git reports done but that leaves HEAD where it was…" | M66, M69, M70, M71 |
| 4 | The clone-mapping fix identifies the path with git on every session start and drops a mapping it cannot confirm | Not changed: an owner decision. The trade buys the fix for a cross-repository lesson leak with two to three git spawns per start in a mapped clone; a clone whose git calls fail on one start uses fresh ledgers for that start and is re-mapped on the next | — | — |
| 5 | Receipt 16 and the map trailed the head; §8 wrongly said the revert check could not be controlled; §3 overstated the review rollback | Receipt 17 at the round-4 code commit; §1, §2 (work report, round 4), §3, §4 and §8 corrected | — | — |

**What remains after round 4, stated rather than closed.**

- Round 4 was reviewed at `b524a665` (below). Finding 4 is the owner's decision.
- A refused legacy accept leaves its result row accepted with no application. The request stays open
  and is judged again, or, for a role on the reuse allowlist, reuses that result under a prepared row
  of its own.
- Commits that carry no judged effect stay unchecked (the fourth review lists them); a failure leaves
  their bytes for the next commit under that commit's message, with no false revoke or delivery.

### Fifth independent review and the round-5 tidy-up

The review at `b524a665` (outside this repository) confirmed the four round-4 code findings fixed,
all gates passing and M1–M71 killed. It gave "implementation verified" conditionally and found the
code ready for stages A–C with coalescing unset; efficacy is unmeasured. The owner approved one tidy-up,
docs and controls only, with no behaviour change, and has **not** approved canary stage A. Nothing in
`src/` changed in it.

**Controls added.** Each test passes on `b524a665` and fails under its mutation.

| Gate change without a failing test | Test | Mutation |
|---|---|---|
| The store migration runs in one transaction (`work-store.ts`) | `judge-work` "a migration that fails part way leaves the older store as it was…", control "…migrates whole when nothing fails" | M72 |
| The replay stops on a declared `unavailable` (`work-report.ts`) | `work-report` "a declared unavailable is replayed as the live judge returns it, so a retry 45 minutes on stays held" | M73 |
| The self-check compares `unobserved` (`work-report.ts`) | `work-report` "a history missing an attempt the live judge would have made fails the self-check" | M74 |
| The result-row refusal of round 4 had a test but no mutation | `judge-work` "a legacy accept whose result row cannot be written is refused…" | M75 |

**Findings recorded, not fixed (owner).** Each with its stage A–C impact.

| # | Finding at `b524a665` | Stages A–C impact |
|---|---|---|
| 1 | Low. The replay advances to the next binding when the recorded cause is `quota` or `transient` or the attempt timed out; the live judge advances only when `serviceUnavailable` matches. They disagree both ways: a silent exit 75 or "daily cap … reached" (cause `quota`) and "socket hang up" (`transient`) do not advance live; ENOENT does. `countHistory` reports observed `unobserved` as 0 by definition, so the self-check's `unobserved` term means "legacy needed no unobserved attempt", and a history with a silent exit 75 on a two-binding setup fails the self-check although legacy reproduced it | None live. Offline replay accuracy only: false self-check failures and an inflated `unobserved`, never an added reply or saving. Stage B's shadow events do not use the replay |
| 2 | Low. `serviceUnavailable` (`core/judge.ts`) tests all of stdout, so a JSON number such as `"duration_ms":503` or `input_tokens: 429` classes a reported failure `service` and moves the chain to a fallback. It also ignores exit 75, the runner contract's way to declare a binding temporarily unavailable, so the capped wrapper is retried once and the fallback is never reached | Only with a fallback binding configured. The deployed configuration has one binding, so advancing never applies; the visible effect is `error_class` reading `reported` rather than `service` for a daily cap. Any reply a fallback returns still passes the role's gates |
| 3 | Info. `stale()` (`core/executor.ts`) emits `rejected` with `cause: "unknown"`, `application: "stale"` for every refusal: a moved HEAD, a refused reuse, and since round 4 a failed result-row or prepared-record write. A SQLite error reads like a fence race | Telemetry only; the refusal itself is right. Under stage A (legacy) a store error on accept now refuses the judgment and is reported as stale; an operator reading the stream should treat repeated stale rejections without HEAD movement as store trouble |
| 4 | Low. Residual two-fault gap: when the rollback of a failed apply or of an interrupted application itself fails (a git error, rewritten history, a pruned snapshot tree), the row is recorded `failed` with "left as found", reconcile re-handles only `prepared` rows, and the next commit, made by the caller right after reconcile, carries the effects under its own message. Also unchecked on failure paths: `git reset` and `restorePaths` after a rejected `keepRaw` or `rollback --to` commit; a store error in `revoke` under legacy (no generation bump, harmless to reuse because the rollback moved HEAD); the queue removal after delivery (`consolidate.ts`, benign) | Needs a failed apply or reconcile and then a failed rollback. In stage A it would put a judged effect into an unrelated commit; the receipt says "could not be rolled back". Not a regression from the baseline, where every failure left effects for the next commit |
| 5 | Low. Session start now passes `identify(resolved)` for the recorded root, and a null identity clears the recorded `identity` and `root_commit`. `identify` returns null both for a root with no identity and when git fails, so one failed git call at session start erases the main root's identity until the next start, and a clone starting in that window does not map to it | Same trade as round-4 finding 4 (an owner decision). In stages A–C a clone may use fresh ledgers for one session; no lesson leaks across repositories |

**Owner questions, open.**

- **Version against PR #291.** Since the merge of `origin/main` at `1677bfb3` this branch carries
  `0.1.169` in `package.json`, `catalog.yaml` and `.cursor/catalog.yaml`, with its own `## 0.1.169`
  CHANGELOG entry (it carried `0.1.167` from `919d5e65`, `0.1.165` from `280e86fb`, and `0.1.163` from `0b177ca9` before that), so the earlier clash at `0.1.159`
  with PR #291 (`fm/ak-t4-rewrite-count-followup`, draft) is gone. If PR #291 or anything else
  reaches `main` at `0.1.169` or later first, this branch
  must take the next version and rename its CHANGELOG entry, or the publish gate refuses the bundle.
  PR #291 itself still claims `0.1.159`, older than `main`'s `0.1.161`, and needs its own bump before
  it can merge. When this branch took `0.1.163`, open PRs #329 and #317 claimed `0.1.161` and #314 and
  #301 claimed `0.1.162` (`gh pr list`, 2026-12-15). #317 has since reached `main` as `0.1.161`
  (`412df126`), merged here at `f8f140fd`. PR #301 has since reached `main` as `0.1.162`
  (`02537c2a`), so `main` is at `0.1.162` and this branch keeps `0.1.163`.
  PR #329 has since reached `main` as `0.1.163` (`ddd38a08`), so this branch moved to `0.1.165`
  and renamed its CHANGELOG entry `## 0.1.165`; `0.1.164` was then claimed by open PR #326.
  Main has since reached `0.1.166` (`919d5e65`): #319 as `0.1.164`, #314 as `0.1.165` and #326 as
  `0.1.166`. This branch moved to `0.1.167` and renamed its CHANGELOG entry `## 0.1.167`.
  PR #334 has since reached `main` as `0.1.168` (`1677bfb3`), so this branch moved to `0.1.169`
  and renamed its CHANGELOG entry `## 0.1.169`.
- **Merge order with PR #329.** PR #329 (`rsi/activate-1212`, head `459a3863`, not a draft) sets
  `0.1.161`, the version `main` now carries after #317, so it needs its own bump and CHANGELOG entry
  whatever the order. This branch already carries three of #329's six commits through its #330 base
  (`79e45108`, `4abc6a7f`, `00c49923`), and not `299eddfa`, `ddc2aeb7` or `459a3863`. If this PR
  merges first, those three land inside it and #329 shrinks to its last three. Which merges first
  was the owner's decision. Settled: #329 merged first, reaching `main` as `0.1.163` (`ddd38a08`).
- **`AK_LEARN_MEMORY_TOKENS` for Codex delivery.** With the Codex budget on, session start fits the
  raw `memory.md` and every shown lesson into `AK_LEARN_CODEX_CHARS` (9,000 characters by default);
  only guardrails still pass the token cap. With `AK_LEARN_MEMORY_TOKENS=500`, a Codex session can
  get several times the cap a Claude Code session gets. Either apply the token cap before the
  character fit, or document that the Codex budget replaces it.
- **Clone-mapping trade-off** (round-4 finding 4, widened by round-5 finding 5): keep re-identifying
  on every start and dropping an unconfirmed mapping, or keep the mapping and identity when git
  fails for a reason other than "no root commit".

### Merge with `main` and the gate review of the merged head

The gate merged `origin/main` (`0.1.160`) into this branch at `0b177ca9` with no force push: `main`'s
side for `package.json`, `catalog.yaml`, `.cursor/catalog.yaml`, `.cursor/bin/ak.js` and
`CHANGELOG.md`, then this branch's own entry as `## 0.1.163`. `src/` changes in that merge come from
`main` only. This branch's only `src/` change since `b524a665` is the `core/executor.ts` header
comment that `ceb11bde` corrected (G5); no `src/` behaviour changed. `132a8229` restated the PR #291 version question.
A second merge of `origin/main` at `f8f140fd` brought in PR #317 (`412df126`, `0.1.161`); this
branch keeps `0.1.163`.

The gate's review of the merged head then raised seven findings in code this branch had already
shipped and started to change `src/` behaviour for them. The coordinator cancelled that run before it
pushed (`01M9XTZZP36CPN5AD23XTRPS7E`), so none of those changes is in this PR: the independent reviews
so far examined the code without them. G1, G2, G4, G6 and G7 are open owner decisions; G3 and G5
are fixed. Lines are at `0b177ca9`; at the head, `core/executor.ts` lines sit one lower (G1 at
`:276` and `:279`).
The gate review of the second merge fixed G3 (the tests now have oracles that reject the wrong
behaviour) and G5 (the executor header); the others stay open.

| # | Finding | Where | Stages A–C impact |
|---|---|---|---|
| G1 | Warning. `recordHolds` clears the request hold whenever a reply comes back, before the role's gates see it. When the role then rejects that reply (`invalid-output`, a gate refusal), `openRequestHold` finds no hold and opens one with `failures` 1, so the backoff never grows to the 6-hour cap and each cycle overwrites `original_failure` and `failed_at`. A request whose reply always fails a gate costs one judge call about every hour | `src/learn/core/executor.ts:275`, `:278` | Enforce only, so stage C with request holds. Stages A and B do not hold requests. Bounded by the role's own cadence, never above the legacy call rate |
| G2 | Warning. Session start writes experiment state under `AK_LEARN_DRY_RUN=1`: `assignUnit` records a permanent assignment and `recordOutcome` appends to `<ledger>/raw/outcomes.jsonl`, while the other session-start writes honour dry run. A dry-run start fixes the unit's arm for later real starts, leaves a row the next ledger commit carries, and counts as an exposure in `stats cohort` | `src/learn/memory/holdout.ts:140`, `src/learn/memory/outcomes.ts:56`, `src/learn/hooks.ts:171`, `:187` | Only for operators who use dry run. Inflates exposure counts in the stage A–C outcome join; the arm itself stays stable, so no lesson is shown to a control unit |
| G3 | Warning, test oracle. "the breaker never changes which judge command runs" configures no fallback, so every row has `judge_index` 0 whatever the breaker does. Also weak: "the breaker state survives a new process" starts no new process; two `cohort` fail-closed controls run at `HOLDOUT_PERCENT=100`, where a normal draw also lands in control; two `capped-block` comparisons run the same default branch | `tests/learn/judge-breaker.test.ts:168`, `:116`; `tests/learn/cohort.test.ts:140`, `:213`; `tests/learn/capped-block.test.ts:197`, `:218` | **Fixed in `ceb11bde`** (tests only). Each rewritten oracle now has a mutation, M76–M79 below |
| G4 | Info. `memoryHome` takes the realpath of the runtime directory and goes up two levels without checking the `<home>/agent-kit/learn` layout. When `learn` itself is a symlink, new memory ledgers resolve under `/` and land at `/projects/<folder>/agent-kit/memory` or fail with `EACCES` | `src/learn/core/paths.ts:177` | Only with a symlinked `learn` directory, which the deployed hosts do not use. A start that fails writes nothing |
| G5 | Info. The executor header says that in `legacy` and `shadow` a store error only loses telemetry, but since round 4 a result-row write that throws (`SQLITE_BUSY` after the busy timeout) refuses the judgment through `stale()` in every mode, as ADR-0019's round-4 amendment says | `src/learn/core/executor.ts:16`, `:440` | **Fixed in `ceb11bde`** (comment only). Under stage A a busy store refuses that judgment, reported as stale (round-5 finding 3) |
| G6 | Info. In `sessionStartWithin` the final `hardCut` can cut guardrail bullets, but `guardrailsCapped` reports only the memory-token cut. The Grok carrier passes no fit, so `required_dropped` under-reports and no stderr warning is printed | `src/learn/memory/session-context.ts:316`, `:331` | Grok sessions only. Delivery telemetry under-reports a guardrail cut; the stage A–C delivery figures for Claude Code and Codex are unaffected |
| G7 | Info, test. The read-only ledger test uses `chmod 0o500` with no skip for uid 0, unlike the similar `cohort` test, so it fails when the suite runs as root | `tests/learn/holdout.test.ts:263` | None on behaviour. CI and the WSL gate do not run as root |

**G3 controls.** The rewritten oracles in `ceb11bde` are mutation-proven by M76–M79. Each mutation
alters `src/` only inside the probe's disposable extract, so no behaviour in this PR changed. M76,
M77 and M79 also pass the oracles these tests had before `ceb11bde`, which is the gap G3 named; M78
was already caught by one other `cohort` test, and the rewritten lock test adds a second failure.

| Mutation | What it breaks | Test that fails |
|---|---|---|
| M76 | An open breaker sends the call to the fallback commands instead of suppressing it (`core/judge.ts`) | `judge-breaker` "an open breaker suppresses the call instead of switching to a fallback command" |
| M77 | The breaker key includes the process id, so its state no longer carries to another process (`core/breaker.ts`) | `judge-breaker` "the breaker state survives a new process…" |
| M78 | A held assignment lock returns the drawn arm instead of withholding (`memory/holdout.ts`) | `cohort` "a held assignment lock fails closed…" and one other |
| M79 | A budget of 0 is fitted to the default 9,000 characters instead of left uncapped (`memory/session-context.ts`) | `capped-block` "a budget of 0 is the uncapped block byte for byte…" |

### Third merge with `main` and its gate review

The gate merged `origin/main` at `5fba235c` (PR #301, `02537c2a`, `0.1.162`), with `main`'s side for
the version and changelog files and this branch kept at `0.1.163`. Its review raised eight findings
and marked all eight auto-fix. The fix commit `ce88239e` changed `src/` behaviour for three of them,
so the run was cancelled before it pushed (`01M9YAWSHY5JEJ0V0TTHCX6H9C`). The commit after it puts
`core/identity.ts`, `core/ledger.ts`, `memory/consolidate.ts`, `memory/deep.ts` and the tests that
asserted the new behaviour (`memory-consolidate`, `memory-deep`, `memory-identity`) back to `3ecd7fff`.
It keeps `ce88239e`'s five test-oracle fixes, which pass against the unchanged `src/`. G9 and G10
are open owner decisions. The owner approved fixing G8, which is resolved ("G8 fix" below). Lines
are at `3ecd7fff`.

| # | Finding | Where | Stages A–C impact |
|---|---|---|---|
| G8 | **Resolved by the owner-approved G8 fix below.** Warning. Nightly writes `last_nightly` and clears `nightly_failures` before `judgment.apply`. When the apply fails, the rollback restores the earlier state, and the failure branch only logs: it never calls `nightlyFailed`, so no backoff or failure count is recorded. While the commit keeps failing (a stale `index.lock`, a full disk), `decide()` finds nightly due on every tick and makes a new judge call, and the consecutive-failure alert never fires. Weekly has the same gap; `review/maintain.ts:415-419` was reported by a delegated reviewer and not checked. `reflect.ts` already records the attempt. Before this PR a failed commit left `last_nightly` in the working tree, so nightly ran at most once a day | `src/learn/memory/consolidate.ts:793-797`, `:646`; `src/learn/memory/deep.ts:356-360`, `:327` | Every stage, legacy included, because rollback of a failed apply is not opt-in. Needs a commit failure that persists across ticks; each tick then makes one extra judge call, with no alert. This was a cost regression against the baseline, never a wrong lesson. Since the fix, the backoff holds in every stage |
| G9 | Info. The scp-to-ssh rewrite turns `git@host:/srv/repo.git` into `host//srv/repo`, while `ssh://git@host/srv/repo.git` gives `host/srv/repo`. Two clones of one self-hosted remote spelled the two ways get different network ids, and the registry treats them as separate repositories | `src/learn/core/identity.ts:28-32` | Only for self-hosted remotes with an absolute scp path. A clone then uses fresh ledgers; no lesson leaks across repositories, as with round-4 finding 4 |
| G10 | Info. `snapshot()`, the `pre_tree` reuse key, stages `UNLOCKED_APPENDS` such as `raw/outcomes.jsonl`, which `restore()` excludes. Any session start that appends an exposure row changes the snapshot, so `reusable()` and the `pre_tree` check in `accept` fail, and opt-in reuse for a memory role almost never fires | `src/learn/core/ledger.ts:33`, `:90`; `src/learn/core/work-store.ts:612-613` | Only with `AK_LEARN_JUDGE_REUSE` set, which stages A–C leave off. The effect is extra judge calls, never a wrong result |

Fixed in `ce88239e` and kept (tests only): the daily-cap test pins its clock instead of copying the
policy formula (`binding-fixtures`); a hold check asserts the exact list instead of a vacuous
`every`, the apply-id control performs a real retry, and the stub-only breaker test is renamed to the
null-shape check it makes (`judge-work`); `ledgerBytes` no longer skips the ledgers' `.gitignore`
(`helpers.ts`).

### G8 fix (owner-approved behaviour change)

The owner approved fixing G8 and nothing else; G1, G2, G4, G6, G7, G9 and G10 are unchanged. The
change is the smallest that records the backoff when an accepted apply fails:

- `src/learn/memory/consolidate.ts:795-796`: the nightly failure branch after `judgment.apply`
  calls `nightlyFailed` instead of only writing a log line. `nightlyFailed` already serves the
  judge-failure paths: it sets `last_nightly_attempt`, adds one to `nightly_failures`, appends a
  `failed` run and logs. The writes land after the rollback, so they survive it.
- `src/learn/memory/deep.ts:359-370`: when the weekly merge pass was judged and accepted
  (`judgment !== null && judgeFailure === null`) and its apply fails, it sets `last_weekly_attempt`
  and adds one to `weekly_failures`, as its judge-failure branch above already does, and appends a
  `failed` weekly run naming the commit stage, since the rollback removed the `ok` run. A weekly
  whose judge failed, or that had nothing to judge, is unchanged.

`decide()` then holds the job for 1 hour, doubling per consecutive failure up to 24 hours, as for any
failed nightly or weekly. With no new judge call, the request and its failed application are not
superseded, so the unsettled-application alert fires once the application has sat for an hour.

**Stage impact.** Every stage, legacy included, because rollback of a failed apply is not opt-in. A
commit failure that persists across ticks now costs one judge call per backoff window rather than
one per tick, and raises the consecutive-failure and unsettled-application alerts. A run whose
commit succeeds is unchanged. The backoff state is written to the working tree after the rollback
and is carried by the next commit, as `reflect.ts` already does with `markAttempt`.

**Controls.**

| Test | Old head | Fix |
|---|---|---|
| `memory-consolidate` "a commit that keeps failing holds nightly back instead of judging again every tick (G8)": a scheduler ticks every 15 minutes for 150 minutes under `decide()` with the ledger's `index.lock` held | 11 judge calls, one per tick; unsettled applications older than an hour: 0 | 2 judge calls (0 and 60 minutes); `nightly_failures` 2; unsettled applications older than an hour: 1 |
| `memory-deep` "an accepted merge pass whose commit fails backs off like a failed judge call (G8)" | `weekly_failures` undefined | `weekly_failures` 1; one `failed` weekly run; held at 30 minutes, due at 60 |

| Mutation | What it reverts | Test that fails |
|---|---|---|
| M80 | The nightly apply-failure branch logs instead of calling `nightlyFailed` | the `memory-consolidate` G8 test |
| M81 | The weekly apply-failure branch records no attempt | the `memory-deep` G8 test |

**Raised by the gate reviews of the G8 fix, declined and open (owner).**

| # | Finding | Where | Stages A–C impact |
|---|---|---|---|
| G11 | Warning. `registerSession` runs `identify(resolved)` on every foreground session start, and for a root registered under its own path it does so unconditionally. `repoIdentity` runs `git rev-list --max-parents=0 HEAD`, which walks the whole history, and on failure runs it again with `--all`, each with a 10 s timeout. Before this branch session start ran no history walk, so in a large repository without a commit-graph every start, resume and compaction waits on it before the context block prints. Narrower options the reviewer named: reuse the recorded identity while the origin URL is unchanged, or take the root commit only when there is no network origin. Either changes the re-identification the owner kept (round-5 finding 5, round-4 finding 4) | `src/learn/memory/registry.ts:296`; `src/learn/core/identity.ts:59-60` | Every stage, because registration runs at every session start. Latency only, bounded by the timeouts; no lesson is lost or crosses repositories |
| G12 | Info. `prune` deletes only `fulfilled` requests past retention and their results. Requests that end `returned` (every unmigrated judge call through `markReturned`) or `superseded` (a new fingerprint in a lineage, every rollback) are closed but never removed, nor are their results or `rolled_back` and `abandoned` applications, so `work.sqlite` grows by a few rows per judge call. The store is opened in every policy. A gate run auto-fixed this in `8b0e9a0c` and `22786c2a`; it was cancelled before it pushed, and the commit after them puts `core/work-store.ts`, `memory/health.ts` and `judge-work` back to `287c5329`, because the change is outside G8 | `src/learn/core/work-store.ts:849`, header line 8; `src/learn/memory/health.ts:236` | Every stage. Disk growth only, slow and unbounded; no wrong result and no extra judge call |

**Raised by the gate review after the merge of PR #334, declined and open (owner).** The run
(`01MA003RWQTY6YXBPAN1BD19PA`) was cancelled before its fix round committed anything; `92e3b305`
kept only its handover version-note fix. Two documentation findings were fixed by hand in the commit
after it: `07-outcome-experiment.md` now says control is held out of working memory and lessons, and
`03-policy-and-operations.md` §1 names the module that reads each knob. The rest are open. Lines are
at `92e3b305`.

| # | Finding | Where | Stages A–C impact |
|---|---|---|---|
| G13 | Warning. A policy-source `unavailable` (another owner closed the request before dispatch) reaches four roles as a non-null `{unavailable}` reply; they check only `reply !== null`, so they reject it as `invalid-output`, open a request hold, defer a closed request, emit a `rejected` event and log a schema failure that did not happen. `consolidate` also calls `nightlyFailed`. `reflect.ts:369` already guards with `execution.kind === "candidate"` | `src/learn/review/maintain.ts:362`, `src/learn/skills/learn.ts:446`, `src/learn/memory/consolidate.ts:709`, `src/learn/memory/deep.ts:293`; `src/learn/core/work.ts:216`, `src/learn/core/executor.ts:644-654` | Needs a request closed by another owner before dispatch, so coalescing or a fence race: stage C. Telemetry and one extra backoff, never a wrong lesson |
| G14 | **Resolved by the owner-approved G14 fix below.** Warning. Under `legacy`, a non-migrated caller's request is closed only when a reply comes back. A failure, a breaker suppression or a declared `unavailable` leaves it `deferred`, which nothing re-dispatches and `prune` never removes, so after `pendingAlertHours` every `health` and `doctor` run reports judge work pending | `src/learn/core/executor.ts:675-718`, `:735-757`; `src/learn/core/work-store.ts:830-849`; `src/learn/memory/health.ts:174` | Every stage, legacy included: one failed `memory tidy` or doctor judge call that is not rerun raises a permanent pending alert. No judge call and no wrong result |
| G15 | Warning. Under `legacy` the per-prompt breaker records every failure cause, `timeout`, `quota`, `transient` and `auth` included, so an identical prompt from the same role is suppressed for `AK_LEARN_JUDGE_BREAKER_HOURS` (default 6) even when the failure said nothing about the prompt. An interactive rerun of `memory tidy` after one timeout starts no judge for 6 hours | `src/learn/core/judge.ts:663`; `src/learn/core/breaker.ts` | Every stage, legacy included. Suppression is the breaker's purpose; which causes trip it, and whether interactive commands bypass it, is the decision |
| G16 | Info. Under `enforce` with coalescing, `closedBeforeDispatch` returns without `releaseClaim()`, unlike the other terminal paths, so new requests with that fingerprint defer as `coalesced` until the claim deadline (about 11 minutes) | `src/learn/core/executor.ts:644-654`, `:837` | Stage C with coalescing only, which the runbook leaves unset. Delay, no wrong result |
| G17 | Info. Under `AK_LEARN_DRY_RUN=1` the store writes (`enqueue`, `defer`, `recordHolds`) and `recordBreaker` still happen; `memory tidy` judges under dry run, so a failed dry run suppresses the real run for the breaker window. A sibling of G2 on a different path | `src/learn/core/executor.ts:216`; `src/learn/core/judge.ts:653-664`; `src/learn/memory/tidy.ts:597-602` | Only for operators who use dry run |
| G18 | Info. `carrierHook` records the arm only when it printed something, so a Grok or Kimi start that built an empty block (a control start with no guardrails and an empty roster) writes no outcome row, and `stats cohort` under-counts control | `src/learn/hooks.ts:290` | Grok and Kimi only; skews the stage A–C cohort counts toward treated. No lesson reaches control |
| G19 | Info. Without an install salt `exportReplay` maps every project to the digest `unsalted`, which `replayUnder` uses as the ledger scope, so two projects with the same prompt sha replay as one request and skew the enforce coalesce and reuse counts | `src/learn/stats.ts` (`exportReplay`) | Offline replay only, and only without a salt |
| G20 | Info. `exportReplay` does not catch a `writeFileSync` error, so a bad `--out` prints a stack trace rather than an error and exit 1 | `src/learn/stats.ts` (`exportReplay`) | Operator tooling only |
| G21 | Info, tooling. The mutation probe never removes its `mktemp` files and sets no trap, so an interrupted `bun test` leaves the mutated source in the disposable tree | `research/probes/judge-efficiency-mutations.sh:11` | None on behaviour: the probe runs only on a disposable extract |

### G14 fix (owner-approved behaviour change)

The owner approved fixing G14 and nothing else from G9–G21. Before the fix, under `legacy` and
`shadow`, a caller not migrated to `begin` (`ak learn memory tidy`, the doctor's judge call) had its
request closed only when a reply came back. A failure, a breaker suppression or a role-declared
`unavailable` left it `deferred`. Nothing re-dispatches such a request, so after
`AK_LEARN_PENDING_ALERT_HOURS` every `health` and `doctor` run reported "judge work pending" until
that same lineage happened to run again.

The change, all in `src/learn/core/executor.ts`:

- `:661-666` adds `closeUnmigrated`: when the caller is not migrated and the policy is not
  `enforce`, it calls the store's existing `markReturned`, the same close the reply path already uses.
- `:687` calls it after the role-declared `unavailable` defer.
- `:716` calls it after the failure defer.
- `:748` calls it after the legacy breaker-suppression defer.

Everything else stays as it was: the defer, its request hold and the binding hold are still
written first, the `failed`, `held` and `unavailable` events are unchanged, and the caller gets the
same `null`. Migrated roles keep their deferred request for their next run, and `enforce` is
untouched, so its holds and retries for an unmigrated caller behave as before.

**Stage impact.** Stages A and B (legacy, shadow): a failed tidy or doctor call no longer raises a
permanent pending alert. The failure still shows in the judge ok rate and in the events.
Stage C (enforce): no change.

**Controls.** In `judge-work`, "unmigrated callers outside enforce close every request (G14)":

| Test | Old head | Fix |
|---|---|---|
| one failed legacy call (`timeout`) | alert "judge work pending since 2026-12-13T12:00:00.000Z: 1 open, 1 holds, last fulfilled never" 25 hours later; one deferred request | no alert; nothing pending |
| a legacy breaker suppression | one deferred request | nothing pending |
| a role-declared `unavailable` in legacy | one deferred request | nothing pending |
| shadow, `transient` | one deferred request | nothing pending |
| control: enforce, unmigrated `timeout` | deferred; alert after 25 hours | unchanged |
| control: legacy, migrated role's `timeout` | deferred | unchanged |

| Mutation | What it reverts | Failing tests |
|---|---|---|
| M82 | the failure path leaves the request deferred | 2 |
| M83 | the breaker-suppression path leaves it deferred | 1 |
| M84 | the declared-`unavailable` path leaves it deferred | 1 |
| M85 | the close also applies under `enforce` | 1 (the enforce control) |
| M86 | the close also applies to migrated roles | 2 (the migrated control and one more) |

## 10. Canary stage A packet (owner-approved; nothing enabled)

The owner approved stage A with coalescing unset. Stage A needs this PR merged and published, so
nothing has been enabled. The owner confirms the cohort below at merge time. The stage is
compatibility-mode instrumentation and delivery repair: the legacy policy dispatches exactly as
#330 did, while the new build adds the work telemetry, the corrected session-start delivery and the
health signals. The round-9 review checked this packet against the live host and found six defects
in the earlier version: the holdout never reached the hooks, Codex wiring would escape the judge
cap, `setup schedule` was the wrong step, the rollback demo left the timer running, and two
verification checks could not discriminate. The round-10 review found that the replacement cohort
check read a field that stays 0 at holdout 0, that Windows Claude Code session starts reach the same
runtime and were left out of the cohort and the quiesce, and that three baselines (tick failures,
guardrails, the #329 `doctor`) could not discriminate on this host. This version fixes those.

**How the host runs it.** Three entry points reach the runtime, and all go through the symlink
`~/.local/share/ak-learn/runtime` (today → `runtime-00c49923`, PR #329's head):

- the tick: systemd user unit `dev.agent-kit.learn.service`, started every 15 minutes by
  `dev.agent-kit.learn.timer`. Its drop-in `dev.agent-kit.learn.service.d/10-rsi-activate-1212.conf`
  overrides `ExecStart` to `bun ~/.local/share/ak-learn/runtime/src/cli.ts learn memory tick` and
  supplies the judge environment;
- the WSL Claude Code hooks (session start and Stop): they call the wrapper
  `~/.local/share/ak-learn/ak`, whose one `export` line sets the worker homes, `AK_LEARN_JUDGE`,
  `AK_LEARN_JUDGE_DAILY_CAP=24` and `AK_LEARN_ALERT_AFTER=2`, then `exec`s
  `runtime/src/cli.ts`;
- the Windows Claude Code SessionStart hook (no Stop hook): `C:\Users\Administrator\.claude\settings.json`
  runs `wsl.exe -d Ubuntu -e /home/administrator/.local/share/ak-learn/ak learn hook session-start`,
  through the same wrapper. Most baseline `hook.session-start` spans come from here, including Orca
  workers that start without a human. The session-start hook makes no judge call and spawns
  nothing.

Switching the symlink therefore switches the tick and both sets of hooks together. The holdout is read by
the session-start hook process (`hooks.ts:171` → `holdout.ts:67`), not by the tick, so a setting
that lives only in the unit never reaches it.

**Cohort.**

| Item | In stage A |
|---|---|
| Host | The WSL Ubuntu host on the owner's Windows machine, as above (`00-baseline-manifest.md` §3). The M4 host is out until the owner confirms it is affected and readable: nothing about it is verified from here |
| Repositories | both registered on that host (`ak learn memory status` lists them) |
| Roles | all seven, in `legacy`. Migrated: `reflector`, `consolidator` (nightly), `lesson-merger` (weekly, idle-gated), `pattern-maintainer`, `skill-scout` (Stop pipeline). Unmigrated: `session-scorer`, `skill-doctor`. Plus the unmigrated judge calls of `memory tidy` (as `reflector`, `tidy.ts:599,631`) and `doctor run` (`doctor/json.ts:86`). On this host the unmigrated judge calls come only from those two manual commands: neither the tick nor the hooks run them |
| Runtimes receiving delivery | Claude Code session starts on both sides of this host, for the owner to confirm: WSL sessions (session start and Stop hooks) and Windows sessions, including unattended Orca workers (session start only, through `wsl.exe` and the same wrapper, so the holdout setting covers them and no judge call results). **Codex is out of stage A**: no `ak learn hook` is wired for Codex on this host (neither WSL `~/.codex` nor the Windows `.codex\hooks.json`), and `ak learn setup wire --host codex` is not run, because it writes `[bun, AK_ENTRY] learn hook …` commands that bypass the wrapper, and its Stop hook detaches `learn review run` and `learn skills run` with the session's environment, so those judge calls would fall outside the 24-call cap. Codex delivery (verification step 2 of the earlier packet, `03-policy-and-operations.md` §5) stays unverified until a later stage wires Codex through `~/.local/share/ak-learn/ak` and checks that a Codex Stop-triggered judge call increments `judge-cap.<date>`. The tick still reads Codex transcripts through `AK_LEARN_CODEX_HOMES`; those judge calls run inside the tick and count against the cap. Grok and Kimi carriers are out on the same terms |
| Bindings | one: the operator wrapper as deployed (`AK_LEARN_JUDGE`), its 24-call local-day cap (`AK_LEARN_JUDGE_DAILY_CAP=24`, exit 75 past it, counted in `~/.claude/agent-kit/learn/judge-cap.<date>`). No fallback (`AK_LEARN_JUDGE_FALLBACKS` unset). Every judge call in stage A starts from the tick or a WSL Claude Code Stop hook, and both carry the wrapper's cap |
| Runner integrations | none. Firstmate binds no learning judge; `AK_LEARN_TASK_ID` is unset and no `task-outcomes.jsonl` is written |

**Configuration, exactly.**

| Variable | Value |
|---|---|
| `AK_LEARN_JUDGE_POLICY` | unset (legacy) |
| `AK_LEARN_JUDGE_COALESCE` | unset |
| `AK_LEARN_JUDGE_REUSE` | unset (empty) |
| `AK_LEARN_HOLDOUT_PERCENT` | `0`, in the `ak` wrapper **and** the drop-in. The build defaults to 20, and the install salt is created on first use, so without it about one session in five would be assigned `control` permanently (`holdout.ts:16`) |
| `AK_LEARN_JUDGE_BREAKER_HOURS` | unset (6) |
| `AK_LEARN_CODEX_CHARS` | unset (9000; no Codex delivery in stage A) |
| `AK_LEARN_PENDING_ALERT_HOURS` | unset (24) |
| `AK_LEARN_ALERT_AFTER` | `2`, as deployed |
| `AK_LEARN_JUDGE`, `AK_LEARN_JUDGE_DAILY_CAP` | as deployed, unchanged |
| `AK_LEARN_DRY_RUN` | unset |

Applying it, with the timer disabled (rollback demonstration step 1):

1. Back up both files: `cp ~/.local/share/ak-learn/ak ~/.local/share/ak-learn/ak.pre-stage-a` and
   the drop-in to `~/.config/systemd/user/10-rsi-activate-1212.conf.pre-stage-a` (outside the
   `.d` directory, so systemd does not read it).
2. Append ` AK_LEARN_HOLDOUT_PERCENT=0` to the wrapper's `export` line, and add
   `Environment="AK_LEARN_HOLDOUT_PERCENT=0"` to the drop-in. In the wrapper, add one line before
   the `export`: `unset AK_LEARN_JUDGE_POLICY AK_LEARN_JUDGE_COALESCE AK_LEARN_JUDGE_REUSE
   AK_LEARN_DRY_RUN AK_LEARN_JUDGE_FALLBACKS AK_LEARN_TASK_ID`. The hooks inherit the environment
   of whatever launched them (a WSL session, or `wsl.exe` with `WSLENV` from Windows), and the
   wrapper otherwise overrides only the variables it exports.
3. `systemctl --user daemon-reload`.
4. Verify: `systemctl --user show -p Environment -p ExecStart dev.agent-kit.learn.service` shows
   `AK_LEARN_HOLDOUT_PERCENT=0` and the drop-in's `ExecStart` through `runtime/src/cli.ts`, and no
   `AK_LEARN_JUDGE_POLICY`, `AK_LEARN_JUDGE_COALESCE`, `AK_LEARN_JUDGE_REUSE` or
   `AK_LEARN_DRY_RUN`. `grep -c AK_LEARN_HOLDOUT_PERCENT=0 ~/.local/share/ak-learn/ak` prints 1,
   and `grep -c '^unset AK_LEARN_JUDGE_POLICY' ~/.local/share/ak-learn/ak` prints 1.

`ak learn setup schedule` is not part of stage A. Without `--load` it only writes the unit and
prints "not loaded", with no `daemon-reload` (`schedule.ts:286-288,309`), and it rewrites the base
unit with every `AK_LEARN_*` of the invoking shell baked in (`schedule.ts:95-107`). The drop-in
already overrides `ExecStart` and supplies the environment, so nothing in stage A needs it. The
#329 build has no holdout and ignores the variable, and the `unset` line clears only variables
stage A requires unset, so both are harmless after a runtime rollback; restoring the two backups
and reloading removes them.

**Installing the new build.** On the host, from a clone that has the merge commit:

```sh
R=~/.local/share/ak-learn/runtime-<sha8 of the merge commit>
mkdir "$R" && git -C <clone> -c core.autocrlf=false archive <merge sha> | tar -x -C "$R"
(cd "$R" && bun install --frozen-lockfile)
sed "s#/ak-learn/runtime/src/#/ak-learn/runtime-<sha8>/src/#" ~/.local/share/ak-learn/ak > /tmp/ak-stage-a
sh /tmp/ak-stage-a learn doctor
```

The sibling is a source extract run by bun, matching `runtime-00c49923`, which the drop-in runs as
`runtime/src/cli.ts`. The last line runs the new build's `doctor` with exactly the wrapper's
environment before the switch; on the new build `doctor` is the health verb
(`doctor/cli.ts:527-530`), reads through `assessHealth` and makes no judge call. The archive runs
with `core.autocrlf=false` so a Windows-configured clone cannot produce a CRLF extract. Keep
`runtime-00c49923` in place for rollback.

**Entry check, before the switch.** Record the #329 baseline:

- `ak learn stats --days 7 --json`. Its tick failure figure is not the baseline: it includes the
  `no-source` failures from before activation (on 2026-12-16, 281 of 588 ticks in the 7-day
  window). Every `memory.tick` span since `2026-12-12T21:14Z` reads `ok`, so the tick baseline is
  zero failures, and stage A requires none.
- the #329 health state from `~/.claude/agent-kit/learn/health.json`: `alert: false` and
  `consecutive_failures: 0`. The #329 build has no `doctor` health verb: `ak learn doctor` there
  prints the doctor usage and exits 2. `ak learn doctor` is the check only on the new build.
- the per-day judge-call counts in `judge-cap.<date>` for the previous 7 days (on 2026-12-16 the
  files for 2026-12-12 to 2026-12-15 exist and read 4, 4, 9 and 2). Write the largest down as the
  entry baseline.
- `outside_cohort` from the new build's `ak learn stats cohort --json` (run through
  `/tmp/ak-stage-a`): today every row is `unversioned`, written before units existed.
- the guardrail count of every `hook.session-start` span: on 2026-12-16 all 38 read `guardrails: 0`
  and 5 carry lessons. Guardrail delivery is therefore not exercised on this host (see delivery
  step 1).

After the switch and before the timer restarts: `ak learn doctor` shows no alert, and
`ak learn stats work --days 1` shows no unsettled application.

**Verifying the holdout, before the window.** With the new build live (rollback demonstration
step 5), start one WSL Claude Code session and one Windows Claude Code session. Each one's
`hook.session-start` span in
`~/.claude/agent-kit/learn/spans.jsonl` carries `arm: "treated"` and `arm_basis: "disabled"`, and
`~/.claude/agent-kit/learn/holdout-assignments.jsonl` gains no row (it does not exist today). The
check discriminates: with the holdout unset a Claude Code start, which has a session id, carries
`arm_basis: "host"` and writes a row. If it fails, disable the timer and roll back before any other
start, then move `holdout-assignments.jsonl` aside (or set a new `AK_LEARN_HOLDOUT_VERSION` in
both places) before retrying: a written row keeps its unit's arm for ever and would trip the abort
condition below on every later reading.

**Verifying corrected delivery.** Within the first day:

1. Start one WSL Claude Code session in each registered repository. Its `hook.session-start` span
   carries `required_dropped` absent or 0 (with no Codex budget the attribute is written only when
   the memory cap cut a guardrail, `hooks.ts:145-152`), and its `guardrails` attribute equals the
   number of guardrails in that repository's memory ledger. Both registered ledgers hold no
   guardrail today, so this reads 0 = 0 and the guardrail checks here and in the abort list cannot
   fire: guardrail delivery is recorded in the stage A receipt as not exercised. It becomes a real
   check only if the owner adds a guardrail to a ledger before the window, which is a ledger
   decision, not part of this packet.
2. `ak learn stats cohort --json` reports, against the entry reading: `outside_cohort.disabled`
   risen by exactly the number of new-build `hook.session-start` spans since the switch (each
   carries a `project_key`; a start that resolves no memory root writes no outcome row,
   `hooks.ts:191`), `outside_cohort.unversioned` unchanged, `unassigned_exposures` 0, and 0 units
   in both arms. At holdout 0 every start has no unit, so `cohortReport` counts it under
   `outside_cohort[sid_basis]` with `sid_basis` `disabled` (`cohort.ts:236-246`, pinned by
   `cohort.test.ts:302-313`); `unassigned_exposures` counts only rows that name a unit with no
   assignment (`cohort.ts:248`), so it stays 0 on a healthy run. The check fails if the holdout
   did not reach a start (its row is `host`, with a unit and an arm), if a start wrote no row, or
   if a row was written outside the new build. Each ledger's `raw/outcomes.jsonl` has one row per
   start with `guardrails_shown` equal to the span's `guardrails`.
3. Over the 7 days, against the #329 baseline: the share of session starts with lessons is no
   lower (5 of 38 at entry), and no `memory.tick` span reads anything but `ok`.
4. Over the 7 days, per role class, from `work-events.jsonl` and `ak learn stats work --days 7`:
   - migrated roles: each of the five that ran in the window has at least one `fulfilled`
     request. `lesson-merger` (weekly, idle-gated) and `skill-scout` (Stop pipeline) may not run
     in 7 days; a role that never ran is recorded as not exercised, not as a failure;
   - unmigrated roles (`session-scorer`, `skill-doctor`): their requests end `returned`, never
     `fulfilled`, on every outcome (`executor.ts:700`, and `:664` since G14). On this host they run
     only when the operator runs `memory tidy` or `doctor run` by hand, so this bullet reads "not
     exercised" unless one of those ran, and the receipt says which. Each that ran has at least
     one `returned` request with a reply: an `attempt` event and no `failed` event for that
     request. No request of either role stays `deferred` or pending. A failed manual run can
     leave an open request hold beside its closed request (the round-9 gate's info finding, an
     owner item); it raises `holds` in `doctor` and `stats work` but no alert, and is not an abort.

**Hard abort conditions.** Any one of these means rollback now, not at the end of the window:

- a `doctor` alert that lasts two ticks;
- an unsettled application that reconcile does not clear within an hour, or a receipt reading
  `effects could not be rolled back`;
- `required_dropped` above 0 on any session start, or a span whose `guardrails` is below its
  ledger's guardrail count (not exercised while the ledgers hold none, delivery step 1);
- any `holdout-assignments.jsonl` row, or a `hook.session-start` span whose `arm_basis` is not
  `disabled`;
- judge calls in a local day above the wrapper's 24-call cap, or more than 3 above the entry
  baseline (the largest daily `judge-cap.<date>` count of the 7 days before entry). `judge-cap.<date>`
  stops at 24 because refused calls are not counted, so a call that escapes the cap shows only in
  `judge-calls.jsonl`: bucket its `at` times (UTC) by local day, and abort when a day's count
  exceeds that day's `judge-cap.<date>`. The tolerance is
  absolute because B0-local is 7 calls in about a day, too small for a rate
  (`00-baseline-manifest.md` §4). Legacy here means #330's breaker, not #329's dispatch: the breaker
  can only lower calls, so more calls than the baseline means something other than the policy is
  dispatching. It can also lower fulfilments (G15), which criterion 4 records rather than aborts on;
- any attempt with `declared_route: metered`;
- `work.sqlite` that cannot be opened, or any `memory.tick` span that is not `ok`;
- any ledger content the owner disputes.

**Rollback demonstration.** Run once on the host before the window starts. If any step fails,
switch the symlink back to `runtime-00c49923`, re-enable the timer, and stage A does not start.

1. Quiesce:
   - pause Orca dispatch and close every Windows Claude Code session, so no Windows SessionStart
     hook runs;
   - close every WSL Claude Code session: `pgrep -af 'cli.ts learn|claude'` in WSL shows none (the
     pattern also catches a detached Stop pipeline still running);
   - `systemctl --user disable --now dev.agent-kit.learn.timer`. `stop` alone does not survive a
     WSL VM restart: the timer is enabled with `OnBootSec=2min`, and would come back and tick the
     new build mid-demo;
   - verify that `systemctl --user is-active dev.agent-kit.learn.timer dev.agent-kit.learn.service`
     prints `inactive` twice and `systemctl --user is-enabled dev.agent-kit.learn.timer` prints
     `disabled`.

   Apply the configuration above.
2. Switch forward: `ln -sfn runtime-<sha8> ~/.local/share/ak-learn/runtime`, then
   `~/.local/share/ak-learn/ak learn doctor` and `~/.local/share/ak-learn/ak learn stats work --days 1`.
   Neither makes a judge call. With the timer disabled, Orca dispatch paused and no Claude Code
   session open on either side, nothing else runs the new build. If the owner chooses not to
   pause Orca, a Windows session start during steps 2 to 5 runs the new build's session-start
   hook; that makes no judge call, and the demo's receipt records it as accepted.
3. Switch back: `ln -sfn runtime-00c49923 ~/.local/share/ak-learn/runtime`, then
   `systemctl --user start dev.agent-kit.learn.service`. The tick runs the #329 build exactly as
   production does today, so any judge call it makes is an ordinary baseline call under the cap.
   Confirm `systemctl --user show -p Result -p ExecMainStatus dev.agent-kit.learn.service` reads
   `Result=success` and `ExecMainStatus=0`, and that its span in `spans.jsonl` ends `ok`. The #329
   build ignores `work.sqlite`, `work-events.jsonl`, `holdout-assignments.jsonl` and the new
   outcome-row fields.
4. Run `git -C <ledger> fsck` and `git -C <ledger> status` on every memory and review ledger: each
   stays a valid repository, and commits made by the new build are ordinary commits with an
   `Ak-Apply-Id` trailer.
5. Switch forward for the window: `ln -sfn runtime-<sha8> ~/.local/share/ak-learn/runtime`, run
   the holdout check above, then `systemctl --user enable --now dev.agent-kit.learn.timer` and
   resume Orca dispatch. Verify that `systemctl --user is-active dev.agent-kit.learn.timer` prints
   `active`, `is-enabled` prints `enabled`, and `systemctl --user list-timers
   dev.agent-kit.learn.timer` shows a next run within 15 minutes.

Rolling back during the window is steps 1 and 3 followed by `enable --now` on the timer and
resuming Orca dispatch, which `is-active`, `is-enabled` and `list-timers` then verify as in step 5.

The policy-level rollback (enforce to legacy and back on one runtime) and the ledger rollback are
covered by tests, as `10-canary-runbook.md` describes. Stage A runs in legacy, so only the runtime
rollback applies here.
