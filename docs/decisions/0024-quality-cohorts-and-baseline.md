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
   another workspace enters a figure or a count, save the two counts of sessions that name no known task
   and the count of listed tasks whose id names no workspace.
2. **The denominator is the work inventory.** The inventory also says what a task is compared with: its
   repository, work class and risk, set before anyone knows how it ends. Outcomes and events never
   decide that a task exists. An unlisted task with activity in the window
   appears as a difference, contributes to no measure and makes completeness `unknown`.
3. **Silence is zero only when somebody says so.** A `coverage` line of `quality-events.jsonl` states that
   every outcome, merge, defect or return of a stretch of time was written. Without it, or while the
   inventory is incomplete, an empty day is `null`. A rate has a `lower_bound` only when the denominator
   is known and missing records can only raise the rate. Malformed or conflicting events void event
   coverage. An unreadable or malformed outcome log also voids outcome coverage.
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
AgentKit version, runtime, harness and model. The last four come from `run` events. Incomplete run coverage
leaves all four `unknown`. A label missing from any run is `unknown`. Different known values give `mixed`.
A task is in one cohort only. A risk class outside the definition is `unknown`.

## Measures

"In the window" means from the start of the first day up to the start of the day after the last, in
America/Mexico_City. Records hold UTC, to the microsecond; a line with a finer time is malformed. Only days over at `--as-of` count. The cutoff applies to recorded
event times, so a later write with an earlier timestamp can change a past report.

| Measure | Tasks it is about | Calculation |
|---|---|---|
| Verified volume | First accepted in the window | Tasks per day, zero days included. Acceptance is the first time the AK-10 reader says `verified`. A later check, reopening or pull request moves nothing. Tasks that repair a recorded defect are also counted apart |
| Integrated volume | Accepted, and merged in the window | Integration completes when all changes then required have merged, including when a remaining change is abandoned. A merge of a head the evidence is not for counts apart, as `unaccepted` |
| Backlog | Verified and not merged | Count, and age at `as_of` |
| Defect incidence | Integrated in the window, 14 days or more before `as_of` | Tasks with at least one confirmed, attributable defect that appeared from the merge up to 14 days after it, over all such tasks. An undecided defect leaves incidence unknown unless another confirmed defect already establishes it. Incidents, severities and production incidents are counts beside it. Younger tasks show as `immature` |
| First-pass acceptance | First submitted in the window | Passed over completed first evaluations. Missing evaluations are counted apart |
| Rework | First submitted in the window | Sent back to be corrected after submission, over submitted. An outcome line's `rework: true` counts too. Scope changes are counted apart |
| Evidence coverage | Eligible and started in the window | Tasks with every required field, over all of them. No value while completeness is `unknown` |
| Attention | Started in the window | Active human minutes of all of them, failures included, over those verified. Decisions and waiting are separate totals, each with its own `sample_size` and `missing` task count |
| Efficiency | Started in the window | Tokens, judge calls and measured cost of all of them, retries and failures included, over those verified |
| Latency | First accepted in the window | Nearest-rank median and p95 from assignment to acceptance. Work still owed shows with its age |

For decisions and waiting time, a task enters the sample if any attention record states the field.
It also counts as missing if any record omits it. A task with no attention records counts only as missing.
With known inventory completeness and at least one measurement, the report gives the sum as `value`
when nothing is missing and as `lower_bound`, rounded down, otherwise. Without either prerequisite, both are `null`.

Spend comes only from a measured `cost_usd`. The schema has no member for a share of a quota, and a line
that adds one is refused. Tokens come from dated `usage` events. Current session totals cannot establish usage at the reporting cutoff.

The report describes rates and latency with `numerator`, `denominator`, `value`, `lower_bound`, `unit`, `window`, `source`,
`sample_size` and `missing`.

### Evidence intervals

Coverage spans include their start and exclude their end. Adjacent spans for the same kind of quality
event combine. Inventory spans that meet or overlap combine too, and one combined span must cover the entire window. Coverage establishing a first event
must include its instant. Current state uses the report cutoff (`as_of`), even when the last day counted
ended earlier.

| Measure | Required evidence |
|---|---|
| Daily volume | Inventory for the entire window and outcomes for the whole day. Integrated volume also needs merges for the whole day. |
| First acceptance and latency | Continuous outcomes from task start through first acceptance. Latency also needs a valid assignment. Later reopenings leave the first date unchanged. |
| First integration | Both outcomes and merges from task start through completion. Each merged head must have a standing check at its merge and still match at completion. Gaps in either history can hide a merge, a required change or an abandonment. Of two merges of one change the first in order decides. A merge under a change name the outcomes never use leaves a task without an established merge unresolved, on its own day and on every later day on which it could have been the merge still missing. Mark every possible completion day unknown, even after an earlier uncertain completion. Count each unresolved task once per window. |
| Backlog and outstanding age | Outcomes from task start to the cutoff for present status. Backlog also needs a first acceptance before the window closes and merge coverage from task start to the cutoff to establish that work is still waiting. Outstanding work without an assignment ages from its start. |
| First pass | The first return or first record of a later attempt closes the initial attempt, whichever comes first. A new submission after feedback indicates a retry. Only submissions, outcome names and evaluations before that boundary establish initial changes. A later verdict counts only when it matches an initial submission. Match verdicts by submission time, attempt, change and revision. Every change needs a submission and a passing first evaluation. A named change without a submission leaves the result unknown unless its first verdict failed. A failure settles the result unless an ambiguous verdict that did not fail came before it. Otherwise a missing or ambiguous verdict leaves it unknown. |
| Rework and scope changes | A recorded return is evidence immediately. Absence needs returns from first submission to the cutoff. Rework also needs outcomes from task start to the cutoff because a later statement can correct the flag. |
| Evidence coverage | Current outcome through the cutoff, valid assignment and inventory labels, and run labels for every evidenced attempt and session. |
| Attention and efficiency | Count measured events through the cutoff for all starts in the window. Usage must account for every known run, session and attempt. The denominator needs first acceptance or uninterrupted outcome evidence from start to cutoff ruling it out. |
| Defect incidence and incidents | Use discovery time for the 14-day horizon and defect event coverage from integration to the cutoff for completeness. |

A later pass cannot settle an earlier evaluation whose identifiers could match the initial submission
but do not establish that match. An evaluation of a revision nobody submitted is one of those. A retry cannot
supply the first attempt’s submission record. Attempts count from 1, so a first record numbered 2 is a retry.
When the first listed or observed attempt has no submission record, count it as missing for first pass and
rework unless covered outcomes establish that it never submitted. Once the work went on to another attempt, no outcome does. Keep it out of the recorded
denominator without direct evidence of submission. Withhold the rework rate, its lower bound and
any claim of zero scope changes while submission evidence is missing.

## Defects

Resolve event IDs across installs after filtering by workspace and cutoff, before checking task
lifetimes. Different contents under one ID invalidate all copies. At the same instant, updates to
one defect combine the fields they state. Disagreement leaves that field unknown and counts as a
conflict. Without agreement on owner or discovery time the defect cannot be placed in a cohort.

A defect belongs to the task that caused it, whenever it is found. Lines that share a `defect_id` update
one defect, and an `event_id` counts once across files and installs. So a defect that appears on day 12
changes the cohort its task was already in, once, and the report links the tasks that repair it. Those
are listed work of their own. The latest discovery date determines whether the defect belongs to the
current task lifetime. A correction to before the task start removes the defect and its repair links.
A correction into the current lifetime carries no fields from the earlier lifetime.

A discovery (`found_at`) on day 12 still qualifies when first recorded or confirmed (`at`) on day 16.
A confirmed attributable defect settles whether a task was affected. Missing updates can still change
incident counts, severities, production status or repair links. Without coverage through the cutoff the
report withholds those totals and links for uncovered work, and cannot establish corrective volume.
Missing merge evidence withholds severity, production and left-out counts and corrective volume.
The report still shows observed positive counts of immature integrations and affected immature tasks,
but cannot establish zero for either.
Incomplete incidents block baseline use and comparison even when every task's incidence is known.

## Order

Every record of a task has one place in one order, and every rule here reads that order: submissions,
evaluations, retries, returns, outcomes, merges, acceptance, integration, present status and the measures.
It is `arrange` in `src/learn/quality/order.ts`. Records are ordered by:

1. **Time**, to the microsecond.
2. **Source**, at one instant: quality events other than merges, then task outcomes, then merges, then the
   attempts the inventory lists. So an outcome follows the work it judges, a merge the outcome it rests on,
   and a retry what led to it.
3. **Install**, within one source: by the first four bytes, as a big-endian number, of the HMAC-SHA-256 of
   `install:order` under the install's `.salt`. An install without a readable salt is refused, and installs that share
   one are ordered by the real paths of their runtime directories. Neither which install runs the report nor the order of `--installs` matters.
4. **Place in the file**, within one install: the line written first is first.

No record has a sequence number. Event ids order nothing. An event delivered more than once has the place
of its first copy, and submissions of one instant with the same attempt, change and revision are one submission.
A tie therefore reads as the same records a microsecond apart. Work verified and reopened at one instant was
accepted, and stands as its last line says. An evaluation written before its submission is of nothing, and
a return written after the resubmission does not explain it.

The order settles which record came first. It supplies no missing record, and these stay unknown or block: two
contents under one event id, disagreeing updates of one defect at one instant, listings that conflict, an
identifier that could mean two submissions, a head nobody submitted, and any time no coverage reaches. Inventory
lines do not say when they were written, so there a later line of one file corrects an earlier one, and installs
that disagree conflict. `stats tasks` and `stats cohort` read no workspace and keep the rules of ADR-0023.

## Reconciliation

Completeness is `known` when the inventory is readable and has no malformed line, it covers the window,
no relevant listings conflict, and no unlisted task has activity in the window. An assignment later than
the task start makes the inventory malformed. The task stays listed.
An undated exclusion against a reused id cannot identify which listing it describes, even when one
listing starts after the cutoff. The report keeps the in-scope work eligible and records a conflict on
the exclusion reason. Exclusion totals by kind and reason count only listings started in the window.
A listed task whose id names no workspace, such as one with a part missing, may belong to any of them. When
it was listed before the window ends, it is counted apart (`unassignable_tasks`) and completeness is `unknown`.
The report never guesses its workspace or prints its id. This holds for listed `FM_TASK_ID` ids too.
While completeness is `unknown`, outcome counts, also by stratum, and corrective volume are withheld.

The report counts
tasks, attempts and revisions on each side and lists every difference by kind (`src/learn/quality/reconcile.ts`).
An exclusion for a reason the definition does not admit is one of them, and the task stays in. Work with a
recorded attempt, review round or rework was not withdrawn before it began.

Submissions, evaluations, failed outcomes and merges are matched in both directions by task, attempt, change
and revision, whatever became of the task. Some differences can hide a failure or a merge. They block a
comparison (`evidence-not-reconciled`) and are a gap in a baseline:

- `first-submission-unknown`, `first-verdict-unknown`: the work was verified, failed, sent back for correction
  or retried, and its first submission or verdict is not established. Submitted work still awaiting its first
  verdict is only counted as missing.
- `return-not-recorded`: a change was resubmitted, or a later attempt submitted, after it failed, and nothing explains
  that resubmission. Each needs its own explanation: a return made between the submission that failed and the
  resubmission, or an outcome line with `rework: true`. Such a line speaks of the latest resubmission before it, or
  while there was none of the next one. A failure is of a submission that fits all it names. When no record does, the
  failure stands for it. A task with no return at all counts as missing from rework, which then has no certain rate.
- `attention-not-recorded`, `usage-not-recorded`: a task started in the window lacks attention records
  or usage covering its runs, sessions and attempts. This check applies after verification, failure or
  abandonment of attempted work.
- `submission-not-evaluated`: the submission no longer awaits a verdict, and no evaluation is established to be
  of it. A verdict on its change, a merge of it or a later submission of its change ends the wait. So does a
  corrective return, a later attempt or a first `rework: true`, at any attempt, unless something then outstanding
  had failed its evaluation: that accounts for it, once. A later return or attempt needs a failure of its own. Work awaiting its verdict is exempt.
- `evaluation-not-submitted`: no earlier submission is established to be the one evaluated.
- `accepted-revision-not-submitted`, `accepted-revision-not-evaluated`, `failed-revision-not-submitted`,
  `failed-revision-not-evaluated`: when the outcome was given for that change, its head had no submission, or the latest
  submission of that head had no evaluation with that verdict. Each change is judged by its own outcome. A
  failure that names no revision is held to the latest submission of its change.
- `integrated-revision-not-recorded`: a merge the integration rests on names no head, on whatever day it was made.
- `integration-not-matched`: the merge, even one after the task was integrated or on a day no figure is about,
  names a change no outcome had named by then, or a head nobody had by then submitted or stated for that change,
  or no head. A merge that names no change is of every change the outcomes then required, and each must have
  had that head. While they require none, it is of the submitted changes no outcome spoke of. Accepted work under no name
  counts beside the named or submitted changes unless one of them has its head, and integration is unknown until it has a merge.

Reconciliation, baseline gaps, comparison, rework and volume read these rules from one place
(`src/learn/quality/evidence.ts`), and these hold for all of them:

1. A record is held to what comes before it in the order above. A later record never supplies or
   takes back what it rests on. An evaluation may still arrive after the work was sent back.
2. A record that names a change is of that change alone. Each change needs its own evidence.
3. Whatever ends the wait for a verdict, at any attempt, leaves an evaluation or a difference.
4. Ambiguity is never evidence. What the order cannot settle is unknown.
5. Order holds to the microsecond, at boundaries too, and a printed time reads back as the same time.
6. A difference moves no volume, and no volume rests on a merge that is not matched to every change it is of.

`tests/learn/quality-orderings.test.ts` checks them over every order of retries, returns, merges and outcomes, and checks each kind of tie by hand.

A match is established when both records name the same revision, on the same change and attempt, in order
of time. An identifier both leave out is accepted only while no other submission of that revision could be
meant. A record that only could match shows ambiguity and never supplies evidence.

## Baseline

`ak learn stats baseline` derives its start: the first day on which an eligible task started and something
reported on it, and that the inventory covers from its beginning. No record means no start. `--start` can
select only a day that itself meets those conditions. Save the `--json` output to keep a snapshot.
`gaps` lists what keeps it from serving as a baseline, including a change of AgentKit version during it.

A baseline can be compared only after the window and its defect horizon have ended and `gaps` is empty.
For both reports, `quality-compare` checks the mix of listed, verified and integrated work separately,
regardless of `--by`. Each distance is half the sum of absolute differences in task shares across
repository, work class and risk combinations. The comparison uses the unrounded distances and evidence
coverage against the limits in the [frozen definition](../../src/learn/quality/baseline-v1.json).

## Reproducing a figure

1. Record the report's `as_of`. For every install read, preserve `work-inventory.jsonl`, `task-outcomes.jsonl`,
   `quality-events.jsonl`, `.salt` and `projects.json`. Keep each registered root's memory ledger
   `raw/outcomes.jsonl` under the same root mapping.
2. Run the same command with `--as-of` and the same days. The same files give the same report.
3. To check the arithmetic, `tests/learn/fixtures/quality-cohorts/README.md` works every measure out by
   hand from frozen records, and `bun test tests/learn/quality-cohorts.test.ts` recomputes them.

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
