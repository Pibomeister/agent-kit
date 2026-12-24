# AK-EFF-00 — Baseline manifest, integration decision, caller inventory

Mission: "AgentKit Judge Efficiency and Learning Reliability" (owner brief, 2026-12-13), Orca task
`task_1b0a1a40044b`. Architecture decision: `docs/decisions/0019-judge-work-identity-and-application.md`.
Frozen contract: `src/learn/core/work.ts` (`WORK_CONTRACT_VERSION = 1`, `FINGERPRINT_VERSION = 1`).

## 1. Revisions, re-checked at execution time (2026-12-13)

| Surface | Revision | State |
|---|---|---|
| `origin/main` | `7fded1116f903eb8f749b1a1193d04c1263acb84` | includes #328; unchanged since the brief |
| PR #329 `rsi/activate-1212` | `00c4992349aea456c90d9cfb3fd1aa56492d1ab6` | open draft, base `a35808bf`, 3 commits |
| PR #330 `rsi/m4max-tier1-1212` | `c68db3f9b1dd8740f4043c2c2f69081d368ede98` | open draft, stacked on #329's head, 7 commits |

`a35808bf..7fded111` (main since #329's base) touches review, tests and the budget baseline: 29
files. Main merges into #330 without a conflict.

## 2. Integration decision

Integration base: **`ak-eff/integration` = merge of `origin/main` (`7fded111`) into PR #330's head
(`c68db3f9`)**, merge commit `4700c815c57820e3f511bf08231b8a3a0bbbaf95`. It contains #329's three
commits and #330's seven commits exactly once, unchanged. The mission's work is stacked on it as
small commits, one behavior each. No #329/#330 change is rewritten: the #330 breaker
(`core/breaker.ts`) stays the `legacy` policy, the new policy reads its state, and the
`enforce` policy turns it off so the two never overlap (ADR-0019).

The repository's `.no-mistakes.yaml` integrates a moved main with `git merge --no-ff`, so a merge
commit as the base matches the publication path. When #329 and #330 land first, the mission's
commits rebase onto the new main without change.

## 3. Deployed versions (only what this machine can read)

| Host | Runtime | Evidence |
|---|---|---|
| WSL Ubuntu on this Windows machine | `ak learn memory tick` every 15 min from `~/.local/share/ak-learn/runtime` → `runtime-00c49923` (PR #329's head). #330 is **not deployed**: no `breaker.ts`, no holdout | systemd user unit `dev.agent-kit.learn`, drop-in "Phase 0 activation ... rsi-1212" |
| same | judge = an operator wrapper with the default judge argv and a 24-call local-day cap; past the cap it exits 75 with "daily cap N reached" on stderr | drop-in `AK_LEARN_JUDGE`, `AK_LEARN_JUDGE_DAILY_CAP=24` |
| M4 host | not accessible from here; the PR authors' 12,587-call aggregate comes from there | PR #330 body |
| Firstmate (`Pibomeister/firstmate` at `abcdfd7d`) | binds **no** learning judge: no `AK_LEARN_*` and no `ak learn` reference in its tree | `git grep` on `origin/main` |

Feature configuration observed on the WSL unit: `AK_LEARN_JUDGE_BREAKER_HOURS`,
`AK_LEARN_CODEX_CHARS`, `AK_LEARN_HOLDOUT_PERCENT` unset (the deployed #329 build reads none of
them). Note for the canary: #330's `AK_LEARN_HOLDOUT_PERCENT` **defaults to 20**, so deploying #330
as-is withholds memory from a fifth of sessions. The corrected-delivery baseline cohort sets it to 0.

## 4. Baseline records

**B0 — historical broken-coverage observation.** The PR-reported aggregates (12,587 calls, 46%
failed, 5,685 exit-1 failures with empty stderr, two prompt identities at 596 and 584 sends, 214 of
655 starts with lessons, 0 of 51 Codex session files with lesson ids, 49% nightly failure). Source:
PR #329/#330 bodies. **Not collected here; interval, accounts and token totals unknown.** Kept for
diagnosis only, never as a quality-equivalent control.

**B0-local — this machine's retained window** (metadata only; no prompt or body read):

| Stream | Window (UTC) | Rows | What it shows |
|---|---|---|---|
| `spans.jsonl` | 2026-11-30T06:16 → 2026-12-14T00:15 | 978 | 732 `memory.tick` failed, 110 ok — the pre-#329 path defect, then recovery after activation on 2026-12-12 |
| `judge-calls.jsonl` | 2026-12-12T21:14 → 2026-12-14T00:15 | 7 | 4 reflector, 2 consolidator, 1 pattern-maintainer; all `ok` |
| `hook.session-start` spans | same as spans | 9 | 3 of 9 starts showed lessons; no `arm` attribute (pre-#330) |

Too small for any rate; it establishes the instruments and the deployed shape, not a frequency.

**B1 — corrected-delivery comparison baseline (to be collected; not yet available).** Definition:
the integration build in `legacy` policy with #329/#330 path, identity and delivery fixes, the
Codex cap at its #330 default, `AK_LEARN_HOLDOUT_PERCENT=0` (all treated) for the delivery
calibration cohort, the same judge argv, wrapper and daily cap as deployed, and the new work-event
telemetry recording. Model and binding policy are held fixed. Window: the first 7 local days after
canary stage A starts, scope: the WSL host above, both registered repositories. Until it runs,
**efficacy is unmeasured**.

## 5. Caller and role migration inventory

Every `ctx.judge` call site in the tree (the runner's `runner.judge` in `src/runner/cli.ts` is the
council seat-judgment command, not the learning judge, and is out of scope).

| Role | Caller | Job | What a valid no-op must still record | Failure today | Pre-existing defect found |
|---|---|---|---|---|---|
| reflector | `memory/reflect.ts` `reflect` | reflect | watermark `last_obs_id_reflected` (and worker watermark) | `markAttempt`, batch stays | commit result ignored: a failed commit still logs "reflect ok" |
| reflector | `memory/reflect.ts` `backfill` | backfill | screened `obs_ids` row | failed row, batch stays | commit result ignored |
| consolidator | `memory/consolidate.ts` `consolidate` | nightly | `markConsolidated` marks, `last_nightly` | failure counter | commit result ignored |
| lesson-merger | `memory/deep.ts` `deep` | weekly | `last_weekly` | **a null reply is treated as "no pairs" and the weekly run is recorded `ok`** | false success on judge failure |
| pattern-maintainer | `review/maintain.ts` `maintain` | maintain | `processed` map for every classified event | batch events stay unprocessed | commit result only forwarded to the span; a git failure is indistinguishable from no change |
| skill-scout | `skills/learn.ts` `discover` | discover | `last_discover`, `discover.jsonl` row | sessions left unmarked | commit result ignored |
| session-scorer | `doctor/score.ts` via `doctor/json.ts` | doctor score | score record | subscription-only; non-`claude` judge → unavailable | none found |
| skill-doctor | `doctor/rewrite.ts`, `doctor/suggest.ts` via `doctor/json.ts` | doctor rewrite/suggest | proposal record | subscription-only | `suggest.ts:540` maps a null commit to "uncommitted" without a cause |

Migration order (AK-EFF-02): reflector (reflect, backfill), pattern-maintainer, skill-scout,
consolidator, lesson-merger. Doctor roles stay in legacy/no-cache mode in this mission: they are
operator-started, subscription-only and not in the repeated-prompt evidence. Unmigrated roles are
listed as `legacy` in coverage reports and never enter the reuse allowlist.

Status at `3844cf68`: the reflector (reflect and backfill) runs through the executor. A failed
commit now returns `commit failed at <stage>` instead of ok. The other roles are still `legacy`.
Since AK-EFF-02 completed, all five learning roles run through the executor; only the two doctor roles stay `legacy`.
The migration matrix is in `02-role-migration.md`.

## 6. Checks run once on both trees to separate pre-existing failures

Instrument: WSL Ubuntu (kernel 6.18.58.1-microsoft-standard-WSL2), bun 1.3.14, node v26.13.1, git
2.53.0; `.donors/` copied in with all 15 donors present at their pins; no `ak.install.yaml`
(default install). Results: `receipts/00-baseline-gates.md`.

## 7. Measurement contract (initial)

- Denominators: eligible logical requests (distinct fingerprints that reached the executor) and
  fulfilled requests (accepted decision plus confirmed application). Attempts per eligible request
  and attempts per fulfilled request are both reported. Unfinished and deferred requests stay in the
  cohort.
- Process attempts come from `judge-calls.jsonl` rows, one per `call_id`; never from span totals
  (child totals roll into parents).
- Usage: the host's process-aggregate `usage` is authoritative; unknown stays unknown; prompt
  characters are reported apart as an estimate and never priced.
- Billing: declared route from the runner's binding descriptor; observed route unknown unless an
  adapter reports it. The deployed wrapper declares nothing, so every route is `unknown` until the
  runner supplies `AK_LEARN_JUDGE_BINDING`.
- Quality: accepted decisions per role, gate rejections, application failures, oldest pending age,
  time since last fulfilled request. Valid no-ops and changes are counted apart.
- The 23% attempt-reduction figure is a planning hypothesis and not a gate.
