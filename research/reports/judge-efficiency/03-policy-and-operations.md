# AK-EFF-03 to 06 and 08 — Policy, ownership, reuse, delivery and health contracts

Architecture: `docs/decisions/0019-judge-work-identity-and-application.md`. Code is authoritative
where this file and the code disagree; every row names the file that holds it.

## 1. Configuration contract

Each knob is read by the module in its Holder column: `loadConfig` (`src/learn/core/config.ts`) for
most, `core/policy.ts` for the judge policy knobs, and the environment directly where the holder is
`memory/holdout.ts`, `memory/capped-block.ts` or `hooks.ts`. An unset or malformed value falls back
to the default, so a typo can never switch enforcement on.

| Variable | Default | Values | Effect | Holder |
|---|---|---|---|---|
| `AK_LEARN_JUDGE_POLICY` | `legacy` | `legacy`, `shadow`, `enforce` | Which policy decides dispatch | `core/policy.ts` |
| `AK_LEARN_JUDGE_COALESCE` | off | `1` | In `enforce`, a trigger that finds a live claim defers at once as `coalesced` | `core/policy.ts` |
| `AK_LEARN_JUDGE_REUSE` | empty | comma-separated role names | In `enforce`, roles whose accepted, applied results may be reused | `core/policy.ts` |
| `AK_LEARN_JUDGE_BREAKER_HOURS` | 6 | integer ≥ 0 | `legacy`: the #330 breaker window, 0 disables it. `enforce`: the cap on a request hold, 0 disables request holds only | `core/breaker.ts`, `core/policy.ts` |
| `AK_LEARN_JUDGE_BINDING` | none | JSON object or array | The runner's nonsecret binding declarations (`09-runner-contract.md`) | `core/binding.ts` |
| `AK_LEARN_PENDING_ALERT_HOURS` | 24 | integer ≥ 0 | Health alert for pending judge work; 0 turns the alert off | `memory/health.ts` |
| `AK_LEARN_CODEX_CHARS` | 9000 | integer ≥ 0 | Codex session-start block budget; 0 uncapped | `memory/capped-block.ts` |
| `AK_LEARN_HOLDOUT_PERCENT` | 20 | 0–100 | Control share for **new** units; 0 assigns no new unit to control, and a recorded unit keeps its arm until a new `AK_LEARN_HOLDOUT_VERSION` | `memory/holdout.ts` |
| `AK_LEARN_HOLDOUT_VERSION` | 1 | `[A-Za-z0-9._-]{1,32}` | Names the experiment; a new value assigns afresh | `memory/holdout.ts` |
| `AK_LEARN_TASK_ID` | none | `<workspace>:<source>:<native task id>` | Makes the task the holdout unit; when unset, `FM_TASK_ID` does | `util/task-identity.ts` |

### Compatibility with PR #330's knobs

- `AK_LEARN_JUDGE_BREAKER_HOURS` keeps its #330 meaning under `legacy`, the default. Nothing about
  a #330 deployment changes until `AK_LEARN_JUDGE_POLICY` is set.
- Under `enforce`, the #330 breaker is not consulted. An open #330 failure for the same role and
  prompt is imported once as a request hold (test: "enforce imports an open #330 breaker failure").
  So switching on never forgets a known-bad prompt, and switching off never revives a hold the
  breaker did not open.
- `AK_LEARN_HOLDOUT_PERCENT` keeps its #330 default of 20. The canary sets it explicitly (`10-canary-runbook.md`).
- `AK_LEARN_CODEX_CHARS` keeps its #330 default and meaning. A cut lesson now ends with a marker
  naming `ak learn memory show`. A guardrail the budget drops is printed to stderr and counted
  in the delivery receipt as `required_dropped`.

## 2. Disable procedure

1. Unset `AK_LEARN_JUDGE_POLICY`, or set it to `legacy`, in the scheduler unit's environment. Then
   run `ak learn setup schedule` again, because the unit keeps the environment it was written with.
2. Nothing else is needed. In `legacy` mode the work store is written for telemetry only, and a store
   error loses telemetry and never a judge call. The rollback test
   ("enforce, legacy, enforce on one runtime") shows the following on one runtime directory:
   - legacy dispatches while an enforce binding hold is open;
   - re-enabling before any healthy call reads the hold back;
   - a healthy legacy call on the same binding closes it.
3. To discard the store as well, stop the scheduler and remove `<runtimeDir>/work.sqlite*`.
   `work-events.jsonl` is append-only telemetry and can stay. Removal loses pending-request history,
   not ledger content: every applied decision is a ledger commit with an `Ak-Apply-Id:` trailer.

## 3. Ownership protocol

`src/learn/core/work-store.ts` holds this protocol.

- **Database.** One SQLite file per runtime directory, opened in WAL mode with a busy timeout. Every
  state change runs in a `BEGIN IMMEDIATE` transaction.
  - The runtime directory must be on a local filesystem. WAL needs shared memory, which network
    filesystems do not provide reliably.
  - Two machines are two scopes. Copying the file does not create a coordinator.
- **Claims.** A claim names its owner: host, pid, the pid's start time from `/proc/<pid>/stat` on
  Linux, and a random nonce.
  - A claim is taken over only after its chain deadline passes, or when the owner is provably gone:
    same host, and the pid is dead or now names another process.
  - On hosts without `/proc`, only the deadline frees a claim.
- **Fences.** Every takeover increments the fence. A result from an older fence is recorded as stale
  and applies nothing. Roles accept before they write any ledger effect, so a refused acceptance
  writes nothing and leaves the input pending. A dispatched attempt whose owner died is recorded as ambiguous: the provider
  may have run and charged.
- **Coalescing.** With `AK_LEARN_JUDGE_COALESCE=1`, a follower returns `deferred/coalesced` at once
  and never waits while holding a ledger lock.

## 4. Reuse key and freshness

A cached result is served only when every one of these holds:

- the role is in `AK_LEARN_JUDGE_REUSE` and has migrated to the executor;
- it is the same work fingerprint, which covers the prompt, role, gate version, ledger scope and
  independence scope;
- the result's gates accepted it, and its application receipt is known;
- the ledger's rollback generation is the same as when the result was cached;
- the seat's independence scope is `shared`.

**Freshness is by identity, not by age.** Anything that changes the evidence changes the prompt and
so the fingerprint: new observations, a moved watermark, edited memory. Every `ak learn memory
rollback` and `ak learn review rollback` bumps the generation. A bump revokes the cached results and
retires accepted results that were never applied.

**Allowlist recommendation.** Keep it empty for the canary. Reuse saves a call only when an identical
prompt recurs after an accepted application. A successful application moves the watermark, so that
should be rare in steady state. With the allowlist empty, a failed application is judged again on
the role's next run: reconcile rolls effects back and never commits on a result's behalf, and only
an allowlisted role reuses its own failed result, at the same ledger HEAD. Measure `reused` events in shadow-era accounting before adding
any role. The doctor roles never enter the allowlist.

## 5. Codex delivery (AK-EFF-06)

Each session start now writes a delivery receipt on its `hook.session-start` span. The attributes
are:

| Attribute | Meaning |
|---|---|
| `payload_chars` | Serialized size of the payload |
| `rendered` | sha256/16 of the block |
| `shown_rev` | `<ledger>:ls-N@<sha8 of the line>` per lesson shown |
| `budget_chars` | The budget the block was fitted to |
| `cut` | Lessons cut to fit |
| `omitted` | Lessons left out |
| `required_dropped` | Guardrails that did not fit |

| Capability | Status | Evidence |
|---|---|---|
| Block fitted to the Codex budget, guardrails first | verified | `capped-block.test.ts` |
| Cut lessons carry a marker, never a silent clip | verified (mutation M28 killed) | `capped-block.test.ts` |
| A dropped guardrail warns on stderr | verified (M29 killed) | `hook-e2e.test.ts` |
| The receipt matches what the hook printed | verified, synthetic payload | `hook-e2e.test.ts` |
| The receipt matches what Codex put in its final transcript | **unverified** | needs a live Codex session; not run (no live calls in this mission) |

## 6. Health (AK-EFF-08)

`ak learn doctor` and the tick's health record read the work store when it exists. The work line
reports:

- open, deferred and blocked requests;
- the oldest pending request;
- the last fulfilled request;
- holds and suppressed attempts;
- unsettled applications.

| Alert | Condition | Control |
|---|---|---|
| Pending judge work | oldest pending ≥ `AK_LEARN_PENDING_ALERT_HOURS` | M26 killed |
| Unapplied accepted results | an accepted result unapplied for over an hour | M27 killed |
| Weekly merge pass | the lesson merger failed 3 runs in a row for a root | `learn-health.test.ts` |

The weekly alert exists because a lesson-merger null reply used to be recorded as `ok`. Each
failure is now recorded, and the weekly pass backs off.
