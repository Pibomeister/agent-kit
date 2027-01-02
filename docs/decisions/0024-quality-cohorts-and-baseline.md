# ADR-0024 — Quality is measured per task, against work listed by someone else

**Status:** Proposed. It becomes Accepted when the owner merges the change that adds it.
**Date:** 2027-01-02.
**Authority:** the owner's ticket AK-11, and sections 7 and 8 of the fleet coordination specification.
It builds on [ADR-0023](0023-stable-task-identity-and-outcomes.md).

## Context

A new AgentKit version should produce fewer defects at the same volume. Three errors would show that
when it is not so: counting pull requests or repeated checks as volume, reading silence as zero defects,
and measuring only the work that reported on itself. A candidate given easier tasks, or one whose
failures were never reported, would look better under each of them.

## Decision

1. **The unit is the task**, by its stable id, in one workspace. `--workspace` is required. Nothing of
   another workspace enters a figure or a count, save the two counts of sessions that name no known task,
   which name no workspace either.
2. **The denominator is the work inventory.** The inventory also says what a task is compared with: its
   repository, work class and risk, set before anyone knows how it ends. Outcomes and events never
   decide that a task exists. A task they mention that is not listed is a difference, is in no figure,
   and makes completeness `unknown`.
3. **Silence is zero only when somebody says so.** A `coverage` line of `quality-events.jsonl` states that
   every outcome, merge, defect or return of a stretch of time was written. Without it, or while the
   inventory is not whole, an empty day is `null`, and a rate that a missing record could raise has no `value`, only a `lower_bound`. A malformed
   or conflicting line voids these statements, because it may be the missing record.
4. **The definition is frozen in a file**, `src/learn/quality/baseline-v1.json`: who is eligible, which
   exclusions are admitted, the severity rubric, the risk classes, the required fields, the 28-day window,
   the 14-day horizon and the time zone. A report carries its version and digest. A change is a new file
   with a new version.
5. **A comparison can only be blocked here.** `quality-compare` names every reason against promotion, or
   says `evaluable`, which approves nothing. Experiments, arms, intervals and the decision are AK-12.

Each install's `projects.json` registry identifies the roots whose memory ledgers supply session starts
from `raw/outcomes.jsonl`. These starts affect session counts, whether a task was observed, whether it
could have been withdrawn before work began, and the baseline start.

## Cohorts

A cohort is the tasks that share the values of `--by`, by default all of repository, work class, risk,
AgentKit version, runtime, harness and model. The last four come from `run` events: with none the value
is `unknown`, and with sessions that differ it is `mixed`. A task is in one cohort only. A risk class
outside the definition is `unknown`.

## Measures

"In the window" means from the start of the first day up to the start of the day after the last, in
America/Mexico_City. Records hold UTC. Days that are not over at `--as-of` are not counted, and records
written after it are not read.

| Measure | Tasks it is about | Calculation |
|---|---|---|
| Verified volume | First accepted in the window | Tasks per day, zero days included. Acceptance is the first time the AK-10 reader says `verified`. A later check, reopening or pull request moves nothing. Tasks that repair a recorded defect are also counted apart |
| Integrated volume | Accepted, and merged in the window | A task is merged when the last of its pull requests is. A merge of a head the evidence is not for counts apart, as `unaccepted` |
| Backlog | Verified and not merged | Count, and age at `as_of` |
| Defect incidence | Integrated in the window, 14 days or more before `as_of` | Tasks with at least one confirmed, attributable defect that appeared from the merge up to 14 days after it, over all such tasks. A defect still to be confirmed or attributed leaves its task `missing`. Incidents, severities and production incidents are counts beside it. Younger tasks show as `immature` |
| First-pass acceptance | First submitted in the window | Passed over completed first evaluations. Missing evaluations are counted apart |
| Rework | First submitted in the window | Sent back to be corrected after submission, over submitted. An outcome line's `rework: true` counts too. Scope changes are counted apart |
| Evidence coverage | Eligible and started in the window | Tasks with every required field, over all of them. No value while completeness is `unknown` |
| Attention | Started in the window | Active human minutes of all of them, failures included, over those verified. Decisions and waiting are apart |
| Efficiency | Started in the window | Tokens, judge calls and measured cost of all of them, retries and failures included, over those verified |
| Latency | First accepted in the window | Nearest-rank median and p95 from assignment to acceptance. Work still owed shows with its age |

Spend comes only from a measured `cost_usd`. The schema has no member for a share of a quota, and a line
that adds one is refused. Tokens come from dated `usage` events. Current session totals cannot establish usage at the reporting cutoff.

Every figure has `numerator`, `denominator`, `value`, `lower_bound`, `unit`, `window`, `source`,
`sample_size` and `missing`.

## Defects

A defect belongs to the task that caused it, whenever it is found. Lines that share a `defect_id` update
one defect, and an `event_id` counts once across files and installs. So a defect that appears on day 12
changes the cohort its task was already in, once, and the report links the tasks that repair it. Those
are listed work of their own.

## Reconciliation

Completeness is `known` when the inventory is readable and has no malformed line, its coverage reaches
from the first day to the end of the window, and nothing reported on is unlisted. The report counts
tasks, attempts and revisions on each side and lists every difference by kind (`src/learn/quality/reconcile.ts`).
An exclusion for a reason the definition does not admit is one of them, and the task stays in.

## Baseline

`ak learn stats baseline` derives its start: the first day on which an eligible task started and something
reported on it, and that the inventory covers from its beginning. No record means no start. `--start` can
only move it later. Save the `--json` output to keep a snapshot. `gaps` lists what keeps it from serving
as a baseline, including a change of AgentKit version during it.

## Reproducing a figure

1. Record the report's `as_of`. For every install read, preserve `work-inventory.jsonl`, `task-outcomes.jsonl`,
   `quality-events.jsonl`, `.salt` and `projects.json`. Keep each registered root's memory ledger
   `raw/outcomes.jsonl` under the same root mapping.
2. Run the same command with `--as-of` and the same days. The same files give the same report.
3. To check the arithmetic, `tests/learn/fixtures/quality-cohorts/README.md` works every measure out by
   hand from frozen records, and `bun test tests/learn/quality-cohorts.test.ts` recomputes them.

A record added later with an earlier time changes a past report, which is how a late defect reaches it.

## Consequences

- Nothing in this package writes the inventory, the outcomes or the events. Until the pilot does, the
  baseline has not started, and the reports say so.
- Nobody authenticates a writer. An evaluation by the task's own author, or a false `coverage` line, is
  believed.
- Reports print keys salted by the install that runs them, for tasks, defects, revisions, repositories
  and the workspace. Two reports compare only when one install made both.
- Of an id used again for new work, only the latest work is measured.
- A revert is not recorded, so a reverted merge still counts as integrated.
- Production defects are a count. Nothing records deployments, so they have no rate.
- The `agent_os` member has the members of Agent OS's `quality/cohorts` response. Its counts follow the
  inventory and the evidence rules here, and `unlinkedSessions` covers every workspace of the installs.
