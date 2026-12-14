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
  role now applies through a commit receipt and reports `commit failed at <stage>`. An accepted
  result whose commit failed is reconciled on the role's next turn without a judge call (M3, M13).

## 3. What is verified, and what is not

**Verified locally.** Every behavior in the table has a test, and each test has a control or a
killed mutation that shows it can fail.

| Area | Behavior |
|---|---|
| Work identity | One logical request per unchanged input |
| Holds | Typed holds by cause and scope, honouring reset times, never extended by suppression |
| Claims | Fenced claims with dead-owner takeover; coalescing without waiting |
| Reuse | Opt-in, keyed by fingerprint, gate version, rollback generation and independence |
| Application | Commit receipts, reconcile, sibling trailers, rollback retiring unapplied work |
| Telemetry | Accounting and a replay that self-checks |
| Delivery | Delivery receipt and cut marker |
| Health | Pending and unsettled alerts |
| Holdout | Persistent units and the cohort join, with missingness reported |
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
| Implementation verified | **Yes, at the revision in `receipts/13-final-gates.md`** | Verified at `ec85a4ae`. The full gate set ran on a clean worktree with `.donors/` copied in. The only test failures are the pre-existing grok case and a Cursor overlay comparison that fails only through the instrument's symlinked `node_modules` and passes with a real one. M1–M30 are all killed |
| Ready for canary | **Ready for the owner's stage A decision, not started** | The packet, rollback and runbook exist. Publication and deployment need the owner's go-ahead and the M4 no-mistakes run |
| Efficacy measured | **No** | The deployed runtime predates the work store and holdout. Its retained window has 8 attempts, all successful, so a replay there avoids nothing. No runner reports task outcomes. Efficacy needs canary stages A–C and a runner for stage D |

## 5. Publication bundle

The bundle file name, sha256 and verification transcript are in the handoff folder's `VERIFY.md`
beside the bundle; `receipts/13-final-gates.md` holds the gate results it was cut from. It carries `ak-eff/integration` from `origin/main` at `7fded111`, so it includes PR #329's and #330's
commits. Unbundle it on M4, check out the branch, and push through `git push no-mistakes
ak-eff/integration` only on the owner's go-ahead.
