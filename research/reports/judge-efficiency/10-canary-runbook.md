# AK-EFF-10 — Canary packet and operator runbook

Nothing here has been executed against a deployed runtime. Every stage needs the owner's go-ahead:
publication through the no-mistakes gate on M4, then deployment. The stages and checks are written
so that an operator can run them without this mission's context.

## Canary packet

Scope: the WSL host in `00-baseline-manifest.md` §3. Its runtime is selected by the symlink
`~/.local/share/ak-learn/runtime`, which points at `runtime-00c49923` today. Both registered
repositories are in scope. The judge wrapper, its daily cap and the account stay as deployed in
every stage.

| Stage | Environment change | Duration | Purpose |
|---|---|---|---|
| A — corrected delivery baseline (B1) | new runtime; `AK_LEARN_JUDGE_POLICY` unset (legacy); `AK_LEARN_HOLDOUT_PERCENT=0` | 7 local days | Collect B1 with the work telemetry on; prove the build is no worse than #329 |
| B — shadow | `AK_LEARN_JUDGE_POLICY=shadow` | 7 local days | Record what enforce would have done; replay the exported history |
| C — enforce | `AK_LEARN_JUDGE_POLICY=enforce`, `AK_LEARN_JUDGE_COALESCE` unset (set to `1` only after the item-38 re-review below), `AK_LEARN_JUDGE_REUSE` empty | 7 local days, then standing | Fewer attempts per fulfilled request, with no loss of fulfilment |
| D — holdout (optional, needs a runner) | `AK_LEARN_HOLDOUT_PERCENT=20`, runner sets `AK_LEARN_TASK_ID` and writes `task-outcomes.jsonl` | until the owner's sample size | Efficacy (`07-outcome-experiment.md`) |

Stage C's coalescing stays out of scope, and stage C runs with `AK_LEARN_JUDGE_COALESCE` unset, until an
independent reviewer confirms that review item 38's fencing and policy-transition fixes are closed
(`13-handover.md` §§6–7). No stage starts before the round-2 fixes are re-reviewed, because its
application findings sit on stage A's default path. The reuse allowlist stays empty in every stage.

On the scoped host a drop-in overrides the unit's `ExecStart` and environment, and the hooks read
the `ak` wrapper's environment, so a change goes into both and is applied with
`systemctl --user daemon-reload`, not `ak learn setup schedule` (`13-handover.md` §10).

**Entry check for each stage.** All of these must hold:

- `ak learn doctor` shows no alert (before the first switch, on the #329 build, which has no
  `doctor` health verb: `health.json` reads `alert: false`, `13-handover.md` §10);
- `ak learn stats work --days 1` shows no unsettled application;
- the previous stage's exit criteria hold.

**Exit criteria.**

- **A → B.** Each of these holds over the window, against the deployed #329 window
  (`stats --days 7` before the switch):
  - no `memory.tick` span reads anything but `ok` (the 7-day `stats` figure includes the
    pre-activation `no-source` failures, and every tick since activation is `ok`, `13-handover.md`
    §10);
  - every migrated role that ran has at least one fulfilled request, and every unmigrated role
    that ran has a `returned` request with a reply and none left `deferred` (`13-handover.md` §10,
    criterion 4);
  - no `apply-failed` is left unreconciled;
  - the share of session starts with lessons is no lower.
- **B → C.**
  - Shadow `would` decisions are explained by the causes seen: no `deferred` without a recorded
    hold.
  - `ak learn stats replay --file <export>` passes its self-check.
  - The replay's enforce column shows fewer attempts without fewer replies.
- **C standing.**
  - Fulfilled requests per day are at least stage B's, within the daily cap.
  - Attempts per fulfilled request are lower than stage B's.
  - The oldest pending request never crosses `AK_LEARN_PENDING_ALERT_HOURS`.

The 23% attempt reduction is a planning hypothesis and not a criterion.

**Rollback triggers.** Any one of these is enough:

- a `doctor` alert lasting two ticks;
- a ledger commit failure that reconcile does not clear within an hour;
- fulfilled requests per day falling below stage B's;
- any attempt with `declared_route: metered` that the owner did not configure;
- any ledger content the owner disputes.

### Rollback demonstration

Policy rollback is covered by the test "enforce, legacy, enforce on one runtime" in
`tests/learn/judge-work.test.ts`. On one runtime directory:

1. Enforce opens an auth binding hold.
2. Re-enabling enforce reads the hold back and defers.
3. Legacy dispatches despite the open hold.
4. A healthy legacy call on that binding closes the hold, so enforce dispatches again.

Ledger rollback is covered by "a rollback before reconcile retires the unapplied result" and "a
rollback of the ledger revokes every cached result for it". After `ak learn memory rollback`, no
cached or unapplied decision is applied.

Runtime rollback disables the timer, swaps the symlink back to `runtime-00c49923` and re-enables
the timer; `13-handover.md` §10 gives the host steps and their checks:

- The #329 build ignores `work.sqlite`, `work-events.jsonl`, `holdout-assignments.jsonl` and the new
  outcome-row fields.
- The ledgers stay valid git repositories: every commit the new build made is an ordinary commit
  with an extra trailer.

This step was not executed here; it touches the deployed unit.

## Operator runbook

| Symptom (`ak learn doctor` / `stats work`) | Meaning | Action |
|---|---|---|
| `judge work pending since …` | a request has waited longer than `AK_LEARN_PENDING_ALERT_HOURS` | `stats work --json` `pending` gives only the open request count, the hold count and the oldest enqueue time. The cause and `next_retry_at` are on the request's latest `held` row in `<runtimeDir>/work-events.jsonl`, which the `hold cause` rows below read. Fix auth or quota at the runner; holds clear on the next healthy call or on a binding configuration change |
| `N accepted judge result(s) not applied for over an hour` | a commit failed after acceptance | Check the ledger with `git -C <ledger> status` (index lock, disk, permissions). The failed commit's effects were rolled back. The role's next run judges again, or reuses the result at the same HEAD if the role is on the reuse allowlist. A receipt reading `effects could not be rolled back` means git could not restore the snapshot: inspect the working tree before the next commit on that ledger |
| hold cause `auth` | the wrapper or host reported a login or permission problem, or the command is missing | Re-authenticate the runner's account; a configuration change clears the hold at once |
| hold cause `quota` | daily cap (exit 75) or a provider limit | Nothing; it probes at the reset time, never past 6 h |
| hold cause `invalid-output` / `gate-rejected` | the reply failed the role's schema or gates for that exact input | The request holds up to `AK_LEARN_JUDGE_BREAKER_HOURS`; new evidence makes a new request that is not held |
| `weekly merge pass failed N runs in a row` | lesson-merger failures, now recorded instead of reported as ok | Read the run rows' `reason`; the weekly pass backs off |
| stderr `N guardrail(s) did not fit` at session start | the Codex budget cannot hold the guardrails | Raise `AK_LEARN_CODEX_CHARS` or retire guardrails |
| store cannot open (enforce) | `work.sqlite` is unusable | Managed dispatch defers. Set the policy to legacy (`03-policy-and-operations.md` §2), then move the file aside |

Routine reports: `ak learn stats work --days 7`, `ak learn stats cohort`, and, weekly in stage B,
`ak learn stats replay-export --out <file>` followed by `ak learn stats replay --file <file>`.
Commit only aggregates from these. A replay export is sanitized, but it stays local unless the owner
decides otherwise.
