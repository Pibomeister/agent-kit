# ADR-0023 — A task has one id everywhere, and is verified only on evidence

**Status:** Proposed. It becomes Accepted when the owner merges the change that adds it.
**Date:** 2027-01-01.
**Authority:** the owner's ticket AK-10, which sets the join key, the `FM_TASK_ID` fallback and the
pilot repository (agent-os).

## Context

The holdout experiment compares tasks. Three things kept it from doing so.

- The arm was drawn with a salt each install makes for itself. One task worked on from two hosts
  could be control on one and treated on the other, and its keys did not join.
- `stats tasks` took outcomes from Firstmate's fleet ledger and `stats cohort` from
  `task-outcomes.jsonl`. The two could disagree, and the first needed Firstmate.
- `completed` in `task-outcomes.jsonl` was a claim. Nothing tied it to a revision or to a check.

## Decision

1. **The id is `<workspace>:<source>:<native task id>`, in `AK_LEARN_TASK_ID`.** Any other form names
   no task, because a bare `task-7` is a different task in every workspace. `FM_TASK_ID` is read only
   when `AK_LEARN_TASK_ID` is unset; a blank value is not unset. A runner child gets its run's task, or
   neither variable when the run has none.
2. **A stable id is keyed and drawn without the install salt.** The arm depends on the id, the
   experiment and the control share. An id from `FM_TASK_ID` keeps its salted key and draw. That key is
   for joining only: a report prints a key salted by the install that runs it.
3. **A session with no task is unknown.** It still gets an arm, and it is never compared.
4. **One reader serves both reports.** `verified` needs a verifier, the exact revision, an acceptance
   version and a receipt, at the latest head of every pull request. The report names what is missing.
   The evidence counts only from the `verified` line that carries it, and a failure or a reopening
   voids it. A blank value states nothing, so it clears no requirement. What several installs say at
   one instant is reconciled per pull request, and never by the order they are read in: different
   heads, different acceptance versions, or a failure or an incomplete check beside a check leave it
   unverified until a later check, and disputed versions also need a later line that states one.
   A claim that names no revision disputes no head and takes back no other install's failure. A failure
   every order of the lines preserves always counts, even when which pull request failed is uncertain.
   Acceptance versions reach every pull request they bind, whether or not a line was about it. Of
   different figures at one instant the highest counts, each on its own.
5. **Work is listed apart from outcomes.** Without an inventory that covers the window up to the latest
   task known to have started, completeness is unknown.
6. **The fleet ledger is history.** It is read only on `--legacy-fleet-ledger`, and its checked
   outcomes are `attested`, because it records no revision, acceptance version or receipt.

## Consequences

- In the local files the reports join, a stable task's key can be confirmed by someone who already has
  the id, and its arm can be computed from it. A shared salt would avoid both, and would have to be distributed to every host.
- Installs that set different shares or experiment versions can still disagree. The reports show such
  a task as `mixed` and compare it in neither arm.
- A task that moves from `FM_TASK_ID` to `AK_LEARN_TASK_ID` partway through becomes two tasks.
- An arm is persistent, so new work under a used id takes the earlier work's arm. It is compared only
  once a session of the new work has started.
- An inventory written less often than work starts reads as unknown until it is written again.
- Nothing here writes the two files. The reports stay empty of outcomes until the pilot does.
- The reader checks that evidence is present and current. It does not open the receipt or
  authenticate the verifier.
