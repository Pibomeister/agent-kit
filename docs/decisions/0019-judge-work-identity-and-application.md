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

`apply_id` is sha256 over the result id and the ledger scope; the pre-state HEAD is recorded with
the result instead (see the review amendments). Before applying, the runtime looks for a commit
carrying that trailer; if one exists the application is already durable and only the receipt is
written. A crash after the git commit and before the receipt is found that way. A crash before the
commit finds no trailer, and its effects are rolled back rather than committed (review amendments).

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

- **Reconcile before judging** (superseded by the review amendments below). Each migrated role calls `reconcile(ledger)` before it builds a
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

## Amendments after independent review (2026-12-14)

An independent review of PR #333 reproduced cases where the rules above certified work that had not
landed. These amendments replace the parts they name.

- **Effects are rolled back, never certified.** At acceptance the runtime records the ledger HEAD
  and a snapshot of the working tree as a commit would stage it (`Ledger.snapshot`, a git tree
  object written through a private index). A commit that fails, or an apply that is refused, puts
  every staged path back to that snapshot (`Ledger.restore`), so an uncommitted write never counts as
  done and never rides in a later commit. The raw logs that hooks and the secret gate append without
  the ledger lock (`UNLOCKED_APPENDS` in `src/learn/core/ledger.ts`) are left as found, so a row
  appended during the judge call survives the rollback. A role records the failure after the rollback. Rollback
  runs only while HEAD is still the accepted one; over a moved HEAD the snapshot would revert another
  writer's commit, so the effects are left as found and the receipt says so.
- **Reconcile settles only interrupted commits.** `reconcile` no longer commits the working tree.
  For an application recorded as `prepared` it looks for the trailer: found, the result is
  committed and the request fulfilled; not found, the effects are rolled back to the earliest
  acceptance's snapshot (when HEAD has not moved) and the request stays open. A `failed` application
  has already rolled back and waits for its role. The memory tick, reflect and backfill reconcile
  before they read what is due, like the other migrated roles.
- **Fencing covers the whole interval.** Acceptance is refused when the request is no longer open
  (superseded by changed evidence, fulfilled or returned), when the fence moved, when the ledger
  moved since the prompt's HEAD, and, with no fence, when another owner holds a live claim. An
  apply is refused, at stage `fence`, when any result in the commit was revoked, its rollback
  generation changed, its request closed, its claim was taken over, or the ledger moved since
  acceptance. A sibling batch prepares every result before its one commit, so an interrupted batch
  is reconciled per result from its trailers.
- **Reuse is keyed to the ledger HEAD.** A result is reused only for the role allowlist and a
  `shared` seat, checked first, and only at the HEAD it was accepted at. That covers the cache and
  a request's own failed result alike; outside the allowlist a failed application is judged again.
  Under coalescing a reuse takes the claim like a dispatch.
- **Policy transitions.** `legacy` and `shadow` defer, without dispatching or touching the request,
  while an `enforce` owner holds a live claim on the same fingerprint. `shadow` predicts `reused`
  and `coalesced` as well as holds. A request deferred by a binding hold records that hold's retry
  time and the dependency `binding-hold`.
- **Holdout assignments are durable.** A recorded unit keeps its arm at any share, 0 included; the
  lookup and append run under a lock file, and a start whose assignment cannot be locked or written
  is treated and outside the cohort. Treating every unit at once is a new experiment version with a
  holdout of 0.

## Amendments after the second independent review (2026-12-14)

A second review of PR #333, at `4f8cf144`, reproduced cases the first amendments left open. These
replace the parts they name.

- **Prepared from acceptance.** Acceptance records the application as `prepared`, before the role
  writes anything, so effects written before `apply` and left behind by a stopped process are
  rolled back by the next `reconcile` of that ledger. The memory tick reconciles before its
  episodes commit, and the locked memory commands (`mute`, `unmute`, `triage`, `rollback`) before
  their own commits. So does every other commit under a ledger's lock: the review commands, the
  nightly's review delivery and the weekly evidence compaction on the review ledger, the skills
  ledger's `uses`, `promote` and `reject`, and the doctor's run, decision and rewrite records.
- **Rollback over a moved HEAD.** A rollback restores the acceptance snapshot except for paths a
  commit since acceptance changed, which keep that commit's content (`Ledger.rollbackTarget`). A
  refused apply over a moved HEAD therefore takes its effects back without reverting the other
  writer's commit. This replaces "left as found". When git cannot compute or restore that tree, the
  receipt says the effects could not be rolled back.
- **An old trailer certifies nothing on its own.** Every refusal is checked before the trailer
  lookup. A commit carrying the apply id counts only when it is HEAD and sits directly on the
  accepted HEAD, and only for a result that is still owned, unrevoked and open.
- **Fence-less work honours live claims at apply.** An apply without a fence is refused while
  another owner holds a live claim on the fingerprint, as acceptance already was.
- **Reuse is keyed to the full ledger state and the bindings.** Besides the HEAD, a reused result
  needs the working-tree snapshot it was accepted at, and the same binding revision: every
  configured binding's command, declared revision and capability version. An application records
  the request it serves, so a reused result's interrupted commit fulfils the reusing request.
- **Review delivery follows a landed memory commit.** The nightly sends only queued review events
  that memory HEAD carries, and removes them from the queue only after a verified review commit. A
  failed review commit keeps the queue and reports nothing forwarded.
- **The rollback command is verified.** A rollback commit git rejects puts the restored paths back,
  exits non-zero and revokes nothing. Revocation follows only a verified rollback commit.
- **Holdout fails closed.** A start that cannot take the assignment lock, or cannot read an
  existing assignment log, is withheld (control) and outside the cohort, so an enrolled control is
  never exposed to treatment. With no holdout running and no log at all it is treated. A new
  assignment that cannot be written is still treated and outside the cohort: the read proved no record exists.

## Amendments after the third independent review (2026-12-14)

A third review of PR #333, at `4e2d9540`, found the review ledger's rollback unverified and two
records misreported. These replace the parts they name.

- **Both rollback commands are verified.** `review rollback --to` checks its commit receipt as
  `memory rollback` does: a commit git rejects puts the restored paths back to HEAD, exits
  non-zero and revokes nothing. `review rollback` of HEAD counts a revert only when git exits 0 and
  HEAD moved. Revocation, the generation bump and the supersession of pending work follow only a
  verified commit, on either ledger.
- **A reuse by another request applies under its own id.** The apply id of a result reused by a
  request other than the one that accepted it is derived from the result and the reusing request,
  so the source request's application record keeps its state and request. A request applying its
  own accepted result again keeps the result's apply id.
- **A request closed before dispatch is unavailable, not coalesced.** When the request was
  superseded, fulfilled or returned between its enqueue and its dispatch, nothing is sent and the
  execution is `unavailable` from `policy`, naming the request's state. No `coalesced` event is
  written, because no other owner holds it.

## Amendments after the fourth independent review (2026-12-14)

- **No acceptance without a prepared record.** A result whose result row or `prepared` application
  row cannot be written is refused in every mode, as `enforce` already did by throwing: `accept`
  returns null and the role writes nothing, so no effect exists that a reconcile could not find.
  Only a work store that cannot be opened at all keeps the unrecorded legacy path.
- **Review rollback of HEAD verifies its raw-row commit.** After a landed revert, the commit that
  keeps the append-only raw rows is checked. A rejected one puts the raw files back to HEAD and the
  command exits non-zero; the revert landed, so its revocation stands.
