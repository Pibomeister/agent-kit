# ADR-0019 — Learning judge: logical work, acceptance and application

**Status:** Accepted for implementation on branch `ak-eff/integration`; enforcement ships disabled
and is enabled per cohort by the canary packet.
**Date:** 2026-12-13.
**Authority:** the owner's mission brief "AgentKit Judge Efficiency and Learning Reliability" of
2026-12-13, dispatched as Orca task `task_1b0a1a40044b`. The brief orders implementation and local
verification only; publication, rollout and any paid judge call stay with the owner.
**Prior art read:** ruling `learning-judge-is-runner-bound`, ruling
`required-lane-failure-is-unavailable`, `src/learn/core/judge.ts`, `breaker.ts`, `ledger.ts`,
`proc.ts`, `trace.ts`, PR #329 and PR #330.

## Context

The learning runtime sends one judge process per trigger. A trigger that finds the same pending
input as the last one sends the same prompt again, so a prompt that failed fails again: the PR
authors report two prompt identities sent 596 and 584 times. PR #330 added a per-prompt breaker
that holds a failed prompt for six hours, but the breaker keys on the prompt alone, cannot tell an
expired login from a malformed reply, and answers a held call with the same `null` a failed call
returns. Nothing records whether a decision the judge returned was accepted, or whether the ledger
commit that should carry it happened: `Ledger.commit()` returns null both for "nothing to commit"
and for any git failure.

## Decision

### Identities

`src/learn/core/work.ts` fixes six identities: `invocation_id`, `logical_request_id`, `call_id`
(one per dispatched process, the existing trace id), `provider_request_id` (only when an adapter
reports one), `result_id` and `apply_id`. A logical request is found by its **work fingerprint**:
sha256 over the fingerprint version, the ledger scope, the role, the role's gate version, the
independence scope and the full prompt. The prompt already carries the role prose, the output
contract, the evidence and the prior memory it shows, so any change to them is a new fingerprint.
Account, binding, model revision and retry settings are not in the fingerprint; they are attempt
metadata and breaker keys. An experiment arm is not in it either: an arm that changes the prompt
changes the fingerprint through the prompt.

### Outcome axes

Scheduling, process, schema, gates, decision and application are separate fields. A request is
**fulfilled** only after an accepted decision and a confirmed application: a commit receipt with a
sha, or a verified no-change. A role's declared `unavailable` is an inability to judge and never a
no-op.

### Executor beside the legacy `JudgeFn`

`JudgeFn` keeps its object-or-null shape. The new executor returns a `JudgeExecution`: `candidate`,
`reused`, `deferred`, `unavailable` or `failed`. `legacyReply` maps it back to object-or-null
exactly as before: only a candidate or a reused reply is an object; a hold is null, never an object
a caller could mistake for a reply. `onProcessResult` fires only for a process that ran; a hold does
not call it, so an earlier auth or timeout cause stays where the caller recorded it.

### State ownership

Correctness state lives in one runtime-local SQLite database, `<runtimeDir>/work.sqlite`
(`work-store.ts`), with WAL journaling and `BEGIN IMMEDIATE` transactions. Telemetry is a separate
append-only stream, `<runtimeDir>/work-events.jsonl`, that the store never reads back. The database
is the coordination boundary: one runtime directory on one host's local filesystem. Two machines,
or two config dirs with different runtime directories, are separate scopes. Copying the file does
not make a coordinator.

### Ownership across a synchronous judge

`proc.ts` runs the judge with `spawnSync`, so no timer can renew a lease while the judge runs. The
claim therefore carries a deadline that covers the whole execution chain: every configured binding
times its retries, plus a fixed margin. Nothing extends it. A claim is taken over only after its
deadline passes, or when its owner process is proven gone: the pid is not alive, or on Linux its
start time differs from the one recorded. Each claim increments a fencing generation. A result is
accepted, and an application commits, only while the fence it was dispatched under is still
current. A late result from an older fence is recorded as stale and applies nothing. Every
migrated role accepts its result before it writes any ledger effect, so a refused acceptance leaves
the ledger and its input untouched.

A follower that finds a live claim returns a typed `deferred` with cause `coalesced` at once. It
never waits, so it never holds a ledger lock while waiting for another owner.

A judge that was dispatched and whose owner died leaves an **ambiguous** attempt: the provider may
have run and charged. Recovery records the ambiguity, counts it against the request's recovery
budget and does not promise exactly-once remote execution.

### Application

`Ledger.commitReceipt(message, applyId)` stages, checks staging, asks git whether the index differs
from HEAD, commits with an `Ak-Apply-Id:` trailer, and verifies that HEAD moved. It returns
`committed`, `no_change` (only after a verified clean index) or `failed` with the stage.
`Ledger.commit()` keeps its old return for unmigrated callers.

`apply_id` is sha256 over the result id, the ledger scope and the pre-state HEAD. Before applying,
the runtime looks for a commit carrying that trailer; if one exists the application is already
durable and only the receipt is written. That one lookup reconciles both crash orderings: a crash
after the git commit and before the receipt finds the trailer; a crash before the commit finds no
trailer and applies again from the accepted result, without a new judgment.

### Reuse

Accepted-result reuse is off by default and opt-in per role through an allowlist. Only a result
whose gates accepted and whose application receipt is known is cached. A cached result is reused
only for the same fingerprint, the same gate version, the same rollback generation of its ledger and
a `shared` independence scope. Every rollback through `ak learn` increments the ledger's rollback
generation, so no cached decision survives a revert. A cache hit carries no usage of its own and
records the source result id.

### Failure policy

Two breaker scopes replace the per-prompt breaker when the policy is `enforce`: binding
availability, keyed by binding and account scope, and request failure, keyed by the fingerprint.
Each cause has its own rule (`policy.ts`). A hold records `next_retry_at` or a dependency and never
moves the original failure time forward. With policy `legacy`, the default, the PR #330 breaker
runs exactly as before; with `shadow`, the new policy is computed and logged and dispatch follows
`legacy`. `enforce` disables the #330 breaker so the two never overlap.

## Consequences

Every judge call can be explained afterwards: which request it served, why it ran or did not, what
the role did with the reply and which commit carries it. The executor adds one SQLite transaction
before and after each dispatch. A store that cannot be opened in `enforce` mode defers managed
dispatch rather than writing through the legacy path. In `legacy` and `shadow` mode a store error
only loses telemetry.

## Amendments during implementation (same mission, 2026-12-13)

- **Reconcile before judging.** Each migrated role calls `reconcile(ledger)` before it builds a
  prompt. An accepted result whose application is unsettled is committed from the stored result,
  with no judge call: the trailer lookup above, run on the role's next turn.
- **One commit, several results.** A role that accepts several results in one run (the pattern
  maintainer's batches) applies them in one commit carrying one `Ak-Apply-Id:` trailer per result,
  and each result settles from that receipt.
- **Rollback retires unapplied work.** A rollback generation bump revokes cached results and also
  supersedes open requests whose application was prepared or failed; those applications become
  `rolled_back`, so no decision made against the old ledger state is applied after the revert.
- **Holdout units.** The holdout arm is recorded per unit and experiment
  (`<runtimeDir>/holdout-assignments.jsonl`), and the runner's task id is the unit when it is set.
  This keeps the arm out of the fingerprint as decided above, and makes a share change move new
  units only.
