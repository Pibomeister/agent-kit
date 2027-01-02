# AK-EFF-09 — Runner contract for the learning judge

Ruling `learning-judge-is-runner-bound`. The runner owns judge selection, accounts, billing
policy and retries across accounts. This package commits no binding and no model name. The
contract below is what a runner supplies and what it gets back. Each row names its holder in code
and the test that holds it.

## What the runner supplies

| Input | Form | Required | Holder |
|---|---|---|---|
| `AK_LEARN_JUDGE` | command string; prompt on stdin, one JSON object (or host envelope) on stdout | yes, for any judge work | `core/config.ts`, `core/judge.ts` |
| `AK_LEARN_JUDGE_FALLBACKS` | JSON array of command strings, tried in order on quota or service failure | no | `core/config.ts` |
| `AK_LEARN_JUDGE_BINDING` | JSON object (primary) or array (primary, then fallbacks): `binding_id`, `account_scope`, `route` (`subscription`/`metered`), `config_revision`, `capability_version`; nonsecret strings ≤ 200 chars | no; without it every route is `unknown` | `core/binding.ts` |
| Exit status 75 (`EX_TEMPFAIL`) | the wrapper declares the binding temporarily unavailable (a cap or a lease) | no | `core/policy.ts` |
| `retry after N` with an optional unit (seconds by default; `s`, `min` or `h` and their spellings), `retry-after: N`, `reset at <ISO>`, `daily cap` on stderr or in the envelope | a trustworthy reset time; honoured up to the cause's cap | no | `core/policy.ts` |
| `AK_LEARN_TASK_ID` | `<workspace>:<source>:<native task id>`; makes the task the holdout unit on every install | no | `util/task-identity.ts` |
| `<runtimeDir>/task-outcomes.jsonl` | `schemas/task-outcome.schema.json` | no; without it efficacy cannot be measured | `sources/task-outcomes.ts` |
| `<runtimeDir>/work-inventory.jsonl` | `schemas/work-inventory.schema.json` | no; without it completeness is unknown | `sources/task-outcomes.ts` |

What the runtime **never** does with these:

- it never selects a binding the runner did not configure;
- it never adds a metered fallback;
- it never reads a secret from a declaration.

A declaration describes; it never changes which command runs. A held binding keeps another
configured binding eligible. With none configured, the request defers. The test "control: without a
fallback the held binding defers" holds this.

## What the runner gets back

- `ak learn stats work [--json]`: logical requests, attempts, decisions, usage and pending work,
  totalled across roles, with attempts counted by declared route. It has no per-role breakdown.
- `ak learn stats replay-export --out PATH`: a sanitized attempt history. Prompts are hashed,
  projects are digested, and hints are reduced to "daily cap reached" or "retry after N s".
  `ak learn stats replay --file PATH` replays it under each policy.
- `ak learn stats cohort [--json]`: holdout units joined with exposures and task outcomes.
- `ak learn doctor`: the judge work line and alerts.

## Binding fixtures harness

`tests/learn/binding-fixtures.test.ts` runs real wrapper processes through the command judge under
`enforce`. Each fixture counts its own runs, so a hold that dispatches anyway shows up.

| Fixture | Expected | Control |
|---|---|---|
| exit 75, "daily cap 24 reached" (the deployed wrapper's cap) | binding hold, cause `quota`, until the next local midnight or the 6 h quota cap, whichever is first; a different prompt defers without a run | — |
| exit 75, "lease busy" | binding hold, cause `quota`: the exit status alone declares the binding unavailable | M30 (exit 75 not read as quota) killed |
| exit 1, empty stderr | request hold, cause `unknown`; another prompt on the binding still runs | in-test control |
| host envelope "Please run /login" | binding hold, cause `auth` | — |
| declared binding | attempt carries `binding_id`, `account_scope`, `declared_route` | an undeclared binding stays `unknown` |

The file also runs green under a UTC+14 timezone, where local midnight is earlier than the cap.

## Capability matrix

| Runner or host | Binds the learning judge | Declares binding | Sets task id | Writes outcomes | Status |
|---|---|---|---|---|---|
| WSL scheduler unit (deployed, PR #329 build) | yes, via operator wrapper with a 24-call daily cap | no | no | no | **observed**, metadata only (`00-baseline-manifest.md` §3) |
| Synthetic fixtures above | yes | yes | n/a | n/a | **verified** locally |
| Firstmate (`Pibomeister/firstmate` at `abcdfd7d`) | no: no `AK_LEARN_*` and no `ak learn` reference | no | no | no | **unverified**: nothing to verify until it binds a judge |
| M4 host | not readable from this machine | unknown | unknown | unknown | **unverified** |
| Codex session-start delivery | n/a | n/a | n/a | n/a | synthetic payload verified; observed final transcript **unverified** (`03-policy-and-operations.md` §5) |

## Routing qualification packet (gated)

Before a runner moves any role to a different binding, the owner runs a qualification. It is gated
on the owner's go-ahead because it spends judge calls.

1. Export `replay-export` from the current binding for the same window and roles.
2. Run the candidate binding on synthetic or retained prompts only, with its own declaration
   (`binding_id`, `route`, `capability_version`).
3. Compare per role: gate acceptance, invalid-output rate, rejection causes and declared route.
   The work report totals across roles, so the comparison filters `work-events.jsonl` and
   `judge-calls.jsonl` by their `role` field. It never uses prompt text.
4. A binding qualifies for a role only when its acceptance is not lower and its route matches the
   owner's billing policy. A metered route is never selected automatically.

No step of this packet ran in this mission.
