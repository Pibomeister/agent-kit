# Changelog

## Unreleased

Protected lifecycle commands run in read-only Bubblewrap exports under a
verified Linux worker-account boundary. A supervisor-held version-3 oracle
checks tracked readbacks. Runner delivery follows the authorized unattended
child. Existing evidence requires replay under the new boundary.

## 0.1.217

On macOS the lifecycle gate, the runner and the knowledgebase reads no longer start Apple's launcher,
the shared file at `/usr/bin/git` that has started python3 in its place under load. They find the git
behind it in the directory `xcode-select` recorded, the Command Line Tools or Xcode, and call that file.
No variable but `PATH` is read to find it. The file, and every directory and link leading to it, must
belong to root, be closed to group and others, and carry no access list that lets an account change it;
`/bin/ls` reads those lists. The git must also start for this user. **With no such git the gate refuses
and says why**, and so does every `ak kb` command (`kb.git-unavailable`). Installing the Command Line
Tools (`xcode-select --install`) provides one. An Xcode in `/Applications` does not qualify while
administrators can write that directory. A Mac whose `PATH` finds another git first keeps that git.

On every system, a git that cannot be started is now a refusal when the gate reads the lifecycle policy
from the default branch. It was read as no policy before. Linux and Windows are otherwise unchanged.

## 0.1.216

`ak learn stats quality` reports one workspace's tasks as quality cohorts over America/Mexico_City days:
verified and integrated volume, defect incidence within 14 days of merge, first-pass acceptance, rework,
evidence coverage, attention, efficiency and latency. The report lists differences against the work
inventory by task, attempt and revision. `ak learn stats baseline` takes a snapshot and
`ak learn stats quality-compare` checks whether two saved reports can be compared. All three commands
are read only. See [ADR-0024](docs/decisions/0024-quality-cohorts-and-baseline.md).

A third local file feeds them, `quality-events.jsonl` (`schemas/quality-event.schema.json`), which nothing
in this package writes. A task line of `work-inventory.jsonl` may now state `assigned_at`, `repository`,
`work_class` and `risk`. **An older install counts such a line as malformed** and reports completeness as
`unknown`, so update every install before writing them.

## 0.1.215

`AK_LEARN_TASK_ID`, in the form `<workspace>:<source>:<native task id>`, now identifies a task on
every install. Its join key and holdout arm use no install salt, so its sessions on two hosts share one arm;
the reports print a key salted by the install that runs them.
Lifecycle and runner runs record it, and runner and council seats receive it. A value in another form, blank included,
is reported and ignored. `FM_TASK_ID` is still read when it is unset, with its arm unchanged. See
[ADR-0023](docs/decisions/0023-stable-task-identity-and-outcomes.md).

`ak learn stats tasks` and `stats cohort` read outcomes through one reader that needs no Firstmate.
`task-outcomes.jsonl` has a version 2 that requires a verifier, the exact revision, an acceptance
version and a receipt before a task counts as `verified`; a version 1 `completed` now reads as
`claimed`. Installs that disagree on a pull request at the same instant leave it unverified until a later
check. `work-inventory.jsonl` lists the work, and without it, or past its coverage, completeness is `unknown`. Sessions
with no task are left out of both arms, as is new work under a reused id until a session of it starts. The `--json` shape of both reports changed.
**`AK_LEARN_FLEET_LEDGER` alone no longer does anything:** pass `--legacy-fleet-ledger` to read it.

## 0.1.213

`super-review` loads less text for a first pass. Rules that only a `delta` or `readiness` run needs
moved from `SKILL.md` to `references/delta.md` and the new `references/readiness.md`, which those
runs read before any seat. A `delta` now also takes the `ak review scope` decision before it builds a
packet, so a carried or held review seats no one.

## 0.1.212

When a branch adds commits on top of the reviewed head and keeps the same merge base,
`ak review scope` now uses Git ancestry to rule out a rewrite. This prevents a small fix
from reopening review as a large rebase. Scope growth and conflict checks still run.

## 0.1.210

The pattern-maintainer prompt lists each existing pattern once, by id, status, title, problem and
fix. It no longer also carries `index.md`, whose rows repeated the listing and whose run history grew
by one row per run.

## 0.1.209

The default learning judge passes `--system-prompt` with one short line, so a call no longer carries
the host's coding-agent system prompt. `AK_LEARN_JUDGE` commands are unchanged. The judge command's
hash changes, so in `enforce` mode a binding hold recorded against the old default command no longer
applies. The default `legacy` policy and `shadow` key a hold by role and prompt, so an open one still
suppresses the same request until its window ends.

## 0.1.208

Final ship blocks Git transports when reading the attested head and default-branch
policy. The pre-push hook also blocks transports during both donor pin checks and
the build, even on older Git versions that ignore `GIT_NO_LAZY_FETCH`.

## 0.1.207

`ak kb bundle-intake` now makes the pending record visible only after the write finishes.
Retry the same command after an interruption. The command refuses to queue candidates
in the selected project's main or linked worktrees. `ak validate` now rejects external callers
other than the Firstmate adapter on `lesson.capture`.

## 0.1.205

Judge failure tracing no longer records redaction telemetry against `judge-breaker.jsonl` for
classification text that is never stored. A later valid error object after `:`, `,` or `[` is kept
in the stored summary when an earlier brace was not an open JSON reply. A missing judge executable
records the spawn failure in `stderr_tail` and `error_reason`. Opt-in `AK_LEARN_TRACE=full` stores a
usable reply, and for a failed attempt only the filtered reason. An `is_error` envelope whose
`result` is a fence, JSON reply or non-diagnostic prose is no longer copied into `error_reason`.

## 0.1.204

Follow-up to the review-response change in 0.1.197. The verification receipt has an optional
`edited_locations` field, which is where `apply-findings` lists every location a change edited for a
finding's cause; the protocol required the list and the schema refused it. `apply-findings` now states
the human-review rule beside the review-run rule: a human reviewer's second round on the same cause
goes to the human and is not applied. The replay leak check folds Unicode forms and drops invisible
characters, `metrics.mjs` states that it cannot see a missing last round, and twelve more weakened
copies of the replay scripts are committed and noticed.

## 0.1.203

Added `ak kb bundle-intake` and extended `compound` (`lesson.capture`) to accept a closeout
evidence bundle (`evidence-bundle-v1`) without adding a public entrypoint or a new start route.
`ak kb bundle-intake` is deterministic, starts no model and writes nothing to a knowledgebase or
the target project's work tree. It validates the bundle sha256, canonical JSON form, version `"1"`,
bundle shape, caller task record, landed proof result, every cited artifact hash (local unlinked
`<id>.json` files when `kb_ref` is `null`, or committed knowledgebase run records for published
refs) and all exclusion flags in order, then prints one line:
`compound result=<queued|no-lesson|refused> reason=<one line>`. Refusals exit 1 without writing; a
`null` candidate returns `no-lesson` with exit 0; a valid bundle with a candidate writes canonical
`compound-pending.json` beside the bundle outside the project work tree and exits 0.
`policies/invocation.yaml` keeps `lesson.capture` on `callable_by: [super-ship, autopilot]` and
records `external_callers: [firstmate]`; capture still never publishes. A later run started through
`/ak:compound`, `super-ship` or `autopilot` re-validates the pending bundle, applies the existing
compound judgment rules and drafts at most one `lesson-candidate.json` beside the bundle.

## 0.1.202

The test suite and bundle planner now run cleanly against a read-only sealed export: tests keep
their scratch writable and outside the source tree, write test bundles to temporary output
directories instead of an in-tree `dist/`, and avoid hard-coded repository `node_modules` paths,
while bundle planning builds its gate and maintenance bundles from temporary scratch and
canonicalizes inlined module paths.

## 0.1.199

`ak route` answers which active model fills a tier or a scenario, from a checkout. `select`, `tiers`,
`scenarios` and `check` read the table at `research/routing/registry.json`, or a `--config` file.
An unknown exclusion, a failed quota read or a missing registry stops the command, and an entry the
registry excludes stays excluded under `--config`. The code, its tests and its decision record name no
model, and the denylist has no new exemption. The packaged `ak` does not carry the command.
See [ADR-0021](docs/decisions/0021-model-routing.md).

## 0.1.197

Added `receiving-feedback`, a model-invoked skill for revising a change after a round of review
feedback. It works by cause, not by comment. Every comment gets a verdict with evidence before any
edit, comments that share a cause get one change, and the cause is fixed everywhere the change
touches. A test offered as evidence is first seen to fail without the fix. Where an independent
reviewer context exists, one re-review and one corrective pass follow, and the reviewer checks that
pass once: a corrective fix it did not confirm is reported as not independently verified and the
run is not complete. Where none exists the run says that no re-review happened. The run stops when
every valid comment and every important finding is fixed or declined with a reason. A cause
repeated from an earlier round goes to the human as a design decision. The
skill drafts one reply per thread and posts none: `receiving-review` still owns replies and thread
resolution. See [ADR-0022](docs/decisions/0022-receiving-feedback-by-cause.md). The procedure is
unproven. `research/evals/receiving-feedback/` holds sixteen review-round cases, a grader whose
assertions are each shown to fail, case by case, by a committed bad transcript or by a mutation its
test applies (one assertion, that no starting test file was deleted, cannot fail in a case that
starts with none), and one run per arm on thirteen of them. Those runs used an earlier, looser grader and prompt and were not rerun. On them
the skill changed the outcome in two cases, both by stopping for a person, at about a sixth more
tokens and half again the time; in the other eleven the agent did the same without it. A later
check of three runs per arm on four cases, with the current grader, kept both separations in three
runs of three at 13% more tokens and 18% more time, and showed no benefit on the cases that had
tied. The full benchmark has not been run.

The same research changes the rest of the review-response path. A new reference,
`references/review-response/`, states the pre-review record, the verdict table by cause, when a
review loop stops, what a reviewer before submission is given, how a repeated mechanical comment
becomes a proposed check, and two measures: human review rounds per merged pull request and the
repeat-theme rate. The pull request description `super-ship` writes carries the pre-review record.
The `super-review` panel reference gives a change bound for human review the project's recorded
review themes as requirements. The apply-findings protocol now checks each finding against the current head, records
its cause and other locations, and makes one change per cause inside the change under review;
closure and receipts stay per finding. `research/evals/receiving-feedback/replay/` holds the design
of a replay on past pull requests and three scripts for it, with tests. No replay has been run, and
no command computes the measures yet.

## 0.1.196

A judge wrapper that exits 75 (`EX_TEMPFAIL`) now declares its binding temporarily unavailable, so
a configured `AK_LEARN_JUDGE_FALLBACKS` entry is tried in the same call instead of the capped
binding being retried. The judge now checks diagnostics on both output streams and ignores
unrelated JSON fields such as usage counts when identifying availability failures. An error the
judge cannot parse, or whose shape it does not know, still counts toward the fallback decision.

## 0.1.195

`pack-frontend` carries an advisory `anti-generic-defaults` constraint and
`references/anti-generic.md`, folded from licensed frontend-taste donors.
`super-build` runs attach-pack and, when that pack attaches, reads the
reference before implementing UI. Backend-only changes still skip the pack.
No new skill and no ninth pack.

## 0.1.193

`ak learn` records corrections that arrive as machine text: an orchestrator's stall nag, its
reminder about an unanswered question, a supervisor's relayed hold or stop, and a review finding
raised again in a later round. Each is a review-ledger event with a class, a task when known and a
fingerprint, never the text, and none reaches the pattern maintainer. `ak learn setup wire` now
gives Claude a prompt hook, `ak learn hook prompt --machine-only`, which records only these machine
corrections and never a person's prompt. Claude needs `ak learn setup wire` again, and
`ak learn setup verify` reports it until then. Codex's prompt hook keeps its wiring and still records
a person's corrections, as a fingerprint without their text; it now records machine corrections as
well. The prompt hook's span names machine classes in `machine`, apart from a person's `detection`,
and `captured` means a person's correction only, so `ak learn stats tasks` counts each machine
correction once, under its class. A `--machine-only` span says no person's correction was looked for,
so Claude's tasks report corrections as missing rather than as C1 0. The detectors are scored on a
synthetic labeled set; measuring them on real traffic is a follow-up.

## 0.1.192

Four fleet lessons are now runnable checks rather than prose (issue #196). Two are enforced and two
are opt-in. `ak lifecycle stop-verify` reports a stop as verified only when every named pid is gone
and every named branch is still at the sha it had at the stop. A running pid, a moved or deleted
branch, or an unreadable remote exits 1. A lesson's `check` may now name the gate checks
`strict-final-verdict` and `exact-head-receipts`, which a gate calls, so those lessons are
enforced. It may also name the available checks `verified-stop` and `unpublished-commit-age`.
Nothing requires their commands yet, so `ak doctor` reports those lessons as available, not
enforced; wiring them into a gate is follow-up ak-lessons-wire-opt-in-checks. `ak doctor` probes
all four on every run against a synthetic failure case, which it must refuse, and a normal case,
which it must pass. `src/learn/fleet-lessons.json` records the four lessons for
`ak learn memory triage`.

## 0.1.190

Added cohort activation, verified rollback and Codex plugin cache drift reports.
See [ADR-0020](docs/decisions/0020-cohort-activation-and-rollback.md) for scope and recovery rules.

## 0.1.188

`ak learn stats tasks` prints one row per task: its arm, the ids its sessions were shown, its
corrections by class, its tokens with cache reads apart, and its outcome. It also reports the share
of a week's tasks whose row is complete. A session start records the salted key of its task, from
`AK_LEARN_TASK_ID` or Firstmate's `FM_TASK_ID`. The prompt hook's span names its session. An
episode row keeps its session key, which gives `Episode.shown` a reader. Captured worker sessions
keep a `token_split` when the host reports its cache counters, and the report gives tokens as ieq
too (null without a cache-write counter). Corrections from detectors other than the prompt hook are
counted by the `class` (C1-C7) of a review-ledger `correction` event. Outcomes are read in place from the Firstmate fleet ledger
that `AK_LEARN_FLEET_LEDGER` names. Without it, every outcome is reported as missing. A Claude Code
session reports tokens as missing until a Claude transcript source lands (agent-kit PR 336).
Corrections are measured only where the host has a prompt hook wired: Codex now, Claude Code once
PR 337 lands its hook, not yet Droid, Grok or Kimi, whose tasks report corrections as missing. The
holdout arm is drawn per session unless `AK_LEARN_TASK_ID` is set, so a multi-session Firstmate
task can read `mixed`; making the task the holdout unit is a follow-up decision.

## 0.1.185

A user correction recorded in the review ledger keeps a fingerprint of its text and the detector's
pattern names and confidence, never the text, whether it comes from the Codex prompt hook or
claude-reflect's queue. A prompt in a client-lane repository records nothing: no correction and no span. Client
lanes default to empty and are configured additively via `AK_LEARN_CLIENT_LANES` and
`<runtime>/client-lanes`. The pattern maintainer no longer sends corrections to its judge, so a correction no
longer creates or backs a pattern. Ledgers keep the text they already hold;
`docs/learn-correction-bodies.md` describes how to purge it.

## 0.1.184

The `ak learn` holdout arm is drawn per task when Firstmate names one: without
`AK_LEARN_TASK_ID`, `FM_TASK_ID` is the unit, so every session of one
Firstmate task shares an arm. A session already recorded under its own
session unit keeps that arm. `AK_LEARN_TASK_ID` still wins. The session-start
span and outcome row carry `unit_basis` (`task` or `session`).

## 0.1.177

`ak learn memory tick` captures Claude Code sessions from `~/.claude/projects` where claude-mem is absent.
`AK_LEARN_CLAUDE_HOMES` names several homes, such as the WSL and Windows ones. File lists now use relative paths
for Windows files inside the session's working directory. The secret gate redacts Windows home directories and the
folder names Claude Code makes from a home path too, and the next tick redacts them in the worker
turns already held by each project it runs, including turns from sessions whose host record is gone. A
distilled turn keeps its distilled text.

## 0.1.176

`ak learn setup wire` wires the Codex `UserPromptSubmit` hook as `ak learn hook prompt --source codex`,
so a correction typed in Codex is recorded as Codex's, not Claude's. `ak learn setup verify` fails a
Codex prompt hook wired without `--source codex`. An existing install needs `ak learn setup wire`, then
an operator re-trust of the changed hook in Codex `/hooks`. Rows already recorded keep their label.

## 0.1.175

Ship-preflight's command-evidence check and supervisor-name check now select
the review-delta that covers the head through one shared function, so the two
checks cannot read different records. A full review that is itself current at
the head does not consult a delta.

## 0.1.173

A partial amend of a terminal commit is counted by the lines that changed,
not as a rewrite of the whole commit. Range-diff pairs the reviewed work,
and a move still counts.

## 0.1.170

`ak learn doctor` no longer fails a session on writing style. Verbosity is still scored, but
only efficiency, code quality and procedure compliance can fail a session (Issue #253).

## 0.1.169

Learning-judge work has an explicit identity. A repeated trigger is one logical request, a held
request carries a typed reason, and an accepted decision counts as done only after its application
is confirmed (`docs/decisions/0019-judge-work-identity-and-application.md`).
`AK_LEARN_JUDGE_POLICY` defaults to `legacy`, so the judge executor is unchanged until an operator
opts in; reuse and coalescing are opt-in and off by default. A failed or refused application rolls
its effects back rather than leaving them for a later commit; reuse is keyed to the ledger HEAD; and
a recorded holdout arm survives every share, 0 included.

Other learning-runtime changes take effect on upgrade, without an opt-in:

- A memory holdout is on. `AK_LEARN_HOLDOUT_PERCENT` (default 20) of sessions are drawn into the
  control arm and start with no working memory or lessons. Set it to 0 to assign no new session to
  control; a session already drawn keeps its arm until `AK_LEARN_HOLDOUT_VERSION` names a new
  experiment.
- A per-prompt judge breaker is on. A role and prompt whose last call failed are not sent again for
  `AK_LEARN_JUDGE_BREAKER_HOURS` (default 6); 0 turns it off.
- Memory ledgers resolve under one memory home shared across config directories, and a second clone
  of the same repository, matched by repository identity, shares the registered root's ledgers.
- The Codex session-start block is fitted to `AK_LEARN_CODEX_CHARS` (default 9,000 characters);
  0 turns the fit off.
- `ak learn doctor` with no verb runs `health`.
- A nightly or weekly run whose accepted result cannot be committed backs off like a failed judge
  call, instead of judging again on every tick.
- Under `legacy` and `shadow`, a failed, suppressed or unavailable `memory tidy` or doctor judge call
  closes its request, so it no longer raises a judge-work-pending alert that never clears.

## 0.1.168

On macOS, lifecycle runs in shadow mode can open without OS isolation.
They record a `darwin-unisolated` observation. Enforced mode still requires isolation.

## 0.1.166

The review ledger records a merge-only trunk-sync event. An allowlisted trunk merge
advances `covered_head` and the base without a review round or an extension.

## 0.1.165

Nightly OrcaBot memory and goals upkeep (`ak learn memory tidy`) proposes
validated merge, retire and demote ops, writes one undoable history row, and
can post a Board message when the CLI and URL are set.

## 0.1.164

Runner wire responses, council rule outcomes, and review decisions are discriminated unions. A state that mixes success with an error, or a verdict with a seat it cannot carry, fails closed at runtime.

## 0.1.163

`ak learn` maps a Windows-spelled path onto the WSL mount, reads a Windows-made linked worktree when git cannot follow it, and records each tick in a health file.

## 0.1.162

Final ship refuses when the commits-after list cannot be read. A `git log` that exits non-zero is a refusal. An empty log is also a refusal when `git rev-list --count` fails or prints anything other than `0`.

## 0.1.160

`ak council run` reads quota-axi before it seats anyone. If it cannot assign three distinct families with spare quota to the three seats, it refuses before launch and names the missing seats.

## 0.1.158

At the review round cap, `ak review decide` approves when no row blocks and every deferred
row carries a follow-up reference. It no longer parks such a review for a captain hold.

## 0.1.157

Verification case playbooks E01 through E30 ship in `references/verification-evidence/`.
They cover product and interfaces, code and developer tooling, data and integrations,
delivery and operations, performance and reliability, and security and durable knowledge.

## 0.1.114

The semantic-lint Stop hook is opt-in. It no longer POSTs changed files just because
`~/.config/agent-kit/jev.env` exists.

To keep the check, export `AK_JEV_ENABLED=1` into the host process that runs the hook.
For a Firstmate worker, set it in the environment the worker pane launches with. Firstmate does not
pass the supervisor's current environment through, and with config/launch-env-allowlist the name must
be listed. Codex passing its
environment through to hook commands is not yet receipted. Unset, empty, `0`, and any
other value skip quietly before the hook reads the key file or the repository.

`AK_JEV_ENABLED=1` is explicit. Every skip then prints a host message (no-input, duplicate,
in-progress, and missing-key). A keyed user on the old default never saw those.

See `docs/semantic-lint.md`.
