# AK-EFF-07 — Holdout units, outcome joins and the experiment manifest

> Superseded in part by [ADR-0023](../../../docs/decisions/0023-stable-task-identity-and-outcomes.md):
> task ids, unsalted keys and draws for `AK_LEARN_TASK_ID`, the version 2 outcome row, the work
> inventory, and session units leaving the comparison. This page records the design before it.

Code: `src/learn/memory/holdout.ts` (`assignUnit`), `src/learn/cohort.ts`
(`ak learn stats cohort`). Tests: `tests/learn/cohort.test.ts`, `tests/learn/holdout.test.ts`.

## Unit and assignment

The **unit** is the task when one is named (`unitTask`): the runner's `AK_LEARN_TASK_ID`, else the
`FM_TASK_ID` Firstmate gives each worker. Otherwise it is the host session. A session already
recorded under its own session unit keeps that arm when only `FM_TASK_ID` names the task.

- Its key is salted: `sessionKey(config, "task:<id>")` for a task, or the session's own key. The raw
  task id is never written.
- The arm is drawn as before, from the install salt and the unit's id, so the first assignment of an
  existing session equals its #330 draw.
- The first start of a unit appends `{v, experiment, unit, unit_basis, arm, percent, assigned_at}`
  to `<runtimeDir>/holdout-assignments.jsonl`.
- Later starts read the recorded arm back, so a change of `AK_LEARN_HOLDOUT_PERCENT` moves only
  units not yet assigned. Tests: "a change of the control share moves new units only", with a
  control that empties the file and shows the same units flip; and M22, killed.
- Every session of one task shares the task's arm and its one assignment row. M23 killed.
- Starts outside the randomized cohort are never recorded:
  - no session id (fallback basis);
  - no install salt (unsalted);
  - a holdout of 0 (disabled).

  Their outcome rows carry `unit: null`, and the cohort report counts them under `outside_cohort`.
- A recorded arm survives every share, 0 included (review item 38, finding 5). A share of 0 stops
  new units from being assigned and leaves assigned units as they were. Treating every unit at once
  is a new experiment: set `AK_LEARN_HOLDOUT_VERSION` to a new value with a share of 0. The lookup
  and append run under a lock file. A start that cannot take the lock or read an existing log is
  withheld (control) and outside the cohort, so an enrolled control is never exposed to treatment;
  with no holdout and no log it is treated. A new assignment that cannot be written is treated and
  outside the cohort. M22, M42, M52 and M53 killed.
- The file grows by one line, about 200 bytes, per unit, and every session start reads it whole.
  At 10,000 units that is about 2 MB per start. If that cost matters, rotate the file at a new
  `AK_LEARN_HOLDOUT_VERSION`.
- Both arms get their guardrails; only working memory and lessons are held out. The cohort report asserts this per
  exposure (`exposures_with_guardrails`).

## Runner outcome rows

A runner appends to `<runtimeDir>/task-outcomes.jsonl`, one row per task state change:

```json
{"v":1,"task_id":"…","status":"completed|abandoned|pending","completed_at":"…","review_rounds":0,"rework":false,"human_interventions":0}
```

The latest valid row per task wins. Rows that fail the contract are counted as malformed. Rows for a
task that was never assigned are counted as unmatched. The `ak learn` runtime never writes this
file.

## Missingness, reported and never imputed

| Count | Meaning | Control |
|---|---|---|
| `censored` | a task unit whose latest row is `pending` | M24 killed |
| `missing` | a task unit with no outcome row | cohort test |
| `no_outcome_source` | a session unit: nothing names its task | cohort test |
| `outside_cohort` | starts outside the cohort, by basis; `unversioned` for rows written before units existed (#330), `other-experiment` for another `AK_LEARN_HOLDOUT_VERSION` | cohort test |
| `unassigned_exposures` | an exposure whose unit has no assignment row, i.e. a lost or edited assignments file | M25 killed |
| `percents` | every control share units were assigned under; more than one means the share changed mid-experiment | cohort verb test |

## Experiment manifest

| Field | Value |
|---|---|
| Experiment | `holdout@1` |
| Primary unit | task (`AK_LEARN_TASK_ID`, else `FM_TASK_ID`); session units are secondary and have no outcome source |
| Arms | `control` (guardrails and roster only) and `treated` (guardrails, roster and lessons) |
| Assignment | salted hash, persistent per unit; share set by `AK_LEARN_HOLDOUT_PERCENT` |
| Primary outcomes | completion vs abandonment; review rounds; rework; human interventions (runner-reported) |
| Exposure measures | starts per unit; lessons shown; delivery receipt (`03-policy-and-operations.md` §5) |
| Exclusions | fallback, unsalted and disabled starts; units whose only outcome rows are malformed (they count as missing) |
| Analysis | per-arm counts and means from `ak learn stats cohort --json`; censored units are reported, not dropped or counted as failures |

**Status: efficacy unmeasured.** No runner writes `task-outcomes.jsonl` yet (Firstmate binds no
learning judge; `09-runner-contract.md`), and the deployed runtime predates #330. A comparison
needs the canary's stage C (`10-canary-runbook.md`) plus a runner that names the task (`AK_LEARN_TASK_ID`, or
Firstmate's `FM_TASK_ID`) and writes outcomes under that id. Until both exist, the cohort report establishes the instrument, not an effect.
