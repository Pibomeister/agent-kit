# FM-M4-TRIAL-1205: council + VISION trial, experiment record v1 (pre-registration)

Status: pre-registered 2026-12-05, frozen in the commit this file lands in, which precedes
trial start (2026-12-06T06:00:00Z). Owner of this record: M4 Main, mission 103; the trial is
tracked by M4 Supervisor item 107. This record covers the experiment design only: M4 Main and
the host operators own the separate treatment execution, the nightly reports, and the actual
trace copying. It follows the versioned-spec convention of `research/tp-life/` (`spec-v1.md`
superseded by an explicitly authorized `spec-v2.md`): v1 is the pre-registration and is not
edited after the freeze; the Dec 13 readout is filed beside it as `readout-2026-12-13.md`; any
design change after the freeze lands as `record-v2.md` naming exactly what changed. Dated
measurement records in `research/evals/` (for example `2026-09-25-isolation.md`) are the
second pattern this directory borrows: the record states its instrument and its numbers carry
the command that re-derives them.

Source: captain orders FM-M4-TRIAL-1205 and addenda 2 and 3, Eduardo, 2026-12-05. No donor
file: this record is original, origin conversation. Machine names and the council roster
appear in this directory (research documentation) and nowhere else in this repository; the
catalog, skills and bundles never name them.

## 1. Hypothesis

Routing owner-eligible questions through a two-seat council with the repository's VISION.md
(or its current draft) and the decision ledger as context, instead of asking Eduardo directly,
cuts **human asks and human-wait hours per merged PR** on the treatment hosts, **without raising
reverts or owner overturns**. The comparison is descriptive across six fixed hosts (section 10);
with three hosts per arm, no claim of statistical significance is available or attempted.

## 2. Arms and host assignments (fixed for the whole trial)

| Machine | Arm | Council operation |
|---|---|---|
| M4 Max | treatment | M4 Main runs the council |
| M4 Pro | treatment | M4 Main runs the council |
| ZFlow | treatment | ZFlow runs the same roster on its own machine, or sends questions to M4 Main if it lacks a seat |
| Beelink | control | none; asks Eduardo as today |
| M3 Max | control | none; asks Eduardo as today |
| Mac Studio | control | none; asks Eduardo as today |

Assignments are fixed for the entire trial; no crossover is planned. If a host changed arm
mid-trial, that would be recorded in `record-v2.md` as a protocol deviation and would surface
in the readout's `arm_mismatch_rows` integrity counter (section 9).

## 3. Window, readout, nightly counts

Trial window, exact: **Sun 2026-12-06 00:00:00 CST through Sat 2026-12-12 23:59:59 CST**, a
half-open UTC interval of **[2026-12-06T06:00:00Z, 2026-12-13T06:00:00Z)** (CST = UTC-6, standard
time in December). Readout: **2026-12-13 (CST)**, by M4 Main, from the six ledgers, using
`normalize.ts` and `readout.sql` in this directory (section 8).

Nightly count: each evening at **22:00 CST, Dec 6 through Dec 12** (seven evenings), each host
sends M4 Supervisor (item 107) one line: `asks, council decisions, human-wait hours, merged PRs`.
Each line covers the time since the previous 22:00 CST, clipped to the trial bounds
`[2026-12-06T06:00:00Z, 2026-12-13T06:00:00Z)`. The first line covers
`[2026-12-06T06:00:00Z, 2026-12-07T04:00:00Z)`; subsequent lines cover
`[previous 04:00Z, this 04:00Z)`. The final Dec 12 line ends at `2026-12-13T04:00:00Z`.
The trailing Dec 12 22:00–24:00 CST interval, `[2026-12-13T04:00:00Z, 2026-12-13T06:00:00Z)`,
is reported in the Dec 13 readout. Definitions for each nightly line:

- **asks**: decision rows with `chooser=human` whose `asked_at`, the time Eduardo was
  actually asked, falls in the day's window;
- **council decisions**: decision rows with `chooser=council` whose `answered_at` falls in it;
- **human-wait hours**: the human-ask-to-answer latency of each human ask answered in the window,
  excluding any earlier council discussion, attributed entirely at answer time (an ask still
  unanswered contributes 0 to nightly numbers until answered; M2 truncates at the readout bound);
- **merged PRs**: `pr_merged` rows whose `merged_at` falls in it.

The nightly line is informational. The ledger and the Dec 13 readout are authoritative; a
nightly figure that disagrees with the readout is a finding to explain, not a tie to break.

## 4. Treatment arm: eligible questions and the council

**Eligible-question rule.** On the treatment hosts, when a lane or the agent would ask Eduardo
a question, the question goes to the council **if and only if it is not a human-only gate**
(section 6). Human-only gates always go to Eduardo, unchanged, in both arms.

**Council roster** (identical for all treatment hosts): **Fable** and **Gemini Carbon** as two
independent seats; **GPT Astra** as the blind veto seat; **Muse Wonder** as the spare. Council
context: the repository's VISION.md (or its current draft) and the decision ledger.

**Decision rule.** Unanimous independent seats and no veto: act on it, post it on the item as
`Council decided: <choice>`, and log it with `chooser=council`. Split or veto: ask Eduardo on
the normal owner route and log `chooser=human` with `council_outcome` recording why (section 7).

**Operational responsibility, as the orders state it.** M4 Main runs the council for M4 Max and
M4 Pro. ZFlow uses the same roster on its own machine, or sends questions to M4 Main if it lacks
a local seat. If a required seat is then unavailable on M4 Main, the question remains explicitly
pending under normal authority as an unanswered council-routed row; it is not a human ask. Only a
split or veto routes an eligible question to Eduardo. Those runs belong to the hosts and M4 Main;
this record fixes only what is measured.

## 5. Control arm

Beelink, M3 Max and Mac Studio change nothing in how they decide. They ask Eduardo as they do
today; they do not use the council for owner questions during the trial. In-flight VISION drafts
may finish but are **not** used as decision context. Gates and caps are unchanged in both arms.

## 6. Human-only gates (unchanged, both arms)

The following are always Eduardo's, in both arms, for the whole trial:

1. spend;
2. credentials and sign-ins;
3. destructive actions;
4. production deploys;
5. merge outside merge-when-green;
6. review rounds past the cap of 2.

## 7. Ledger: each home's `memory/decisions/ledger.jsonl`

Both arms log **every decision** in their own home's `memory/decisions/ledger.jsonl` (a logical
per-home path; each host knows its own home root) as append-only JSON Lines. Three fields keep
an **ask**, an **answer** and a **chooser** distinct: `asked_at` is when the question entered the
row's route (to Eduardo for a human row, to the council for a council row, or to policy evaluation
for an unattended-policy row), `answered_at` is when a settled answer landed (null while
unanswered), and `chooser` records the settled decision's attribution or the pending route
(`human | council | unattended-policy`). On a split or veto, `council_asked_at` preserves the
earlier council-entry time while `asked_at` records the later human escalation. A decision made
under the standing unattended lifecycle policy with no question asked of anyone logs
`chooser=unattended-policy` and is neither an ask nor a council decision.

**Common envelope** on every line: `ts` (ISO 8601, UTC, `Z`), `machine`, `arm`. The envelope
plus an `event` kind selects the row shape:

| Event | Fields beyond the envelope |
|---|---|
| `decision` | `decision_id`, `asked_at`, `council_asked_at`, `answered_at`, `chooser`, `kind`, `question`, `options`, `recommended`, `answer`, `picked_recommended`, `free_text`, `council_outcome` (treatment context, below) |
| `pr_merged` | `repo`, `number`, `merged_at` |
| `revert` | `revert_id`, `repo`, `number`, `reverted_at`, `reverts_pr_id`, `free_text` |
| `reopen` | `reopen_id`, `reopens_decision_id`, `asked_at`, `answered_at`, `chooser`, `changed_outcome`, `free_text` |

Every timestamp field is ISO 8601 UTC (`Z`), with no fraction or any number of fractional
second digits. Normalization preserves every significant fractional digit. The `decision`
fields are the ones the orders name: `ts` (ISO), `asked_at`, `answered_at`,
`machine`, `arm`, `chooser` (`human|council|unattended-policy`), `kind`, `question`, `options`
(array of strings), `recommended`, `answer`, `picked_recommended` (boolean; null while
unanswered), `free_text`.

**Additional readout IDs and semantics this record adds beyond the orders, disclosed.**
`event` distinguishes the four row shapes; `decision_id` is the stable identity of one question
(a machine-local unique id, stable across re-writes of the same decision). `council_outcome` on a
human treatment row is `split`, `veto` or `not-eligible`; split and veto require
`council_asked_at`. On an unanswered council-routed row, `council_outcome=seat-unavailable`
marks the M4 Main seat wait as pending, with `chooser=council` and `answered_at=null`; it creates
no human ask or human-wait hours. `council_asked_at` is otherwise null or omitted. `revert_id`
identifies a revert event and `reverts_pr_id` names the merged PR it undoes (`repo#number`);
`reopen_id` identifies a reopened decision, `reopens_decision_id` names the original decision,
and `changed_outcome` is true when the reopened decision settled differently from the original.
`pr_merged` rows need no added id: `repo#number` is naturally unique and `normalize.ts` derives
`pr_id` from it. An **owner overturn** is a `reopen` row with `changed_outcome=1` settled by
`chooser=human` — Eduardo reversing a previously settled decision (council, unattended, or an
earlier human answer).

**One decision is one row.** A treatment question that goes to the council, splits, and is then
asked of Eduardo is a single `decision` row with `chooser=human`, `council_outcome=split`, the
council entry in `council_asked_at` and the human escalation in `asked_at`; the failed council
round is not a second decision. A ledger row may be re-written (appended again with the same
`decision_id` when the answer lands): the readout keeps the latest row per id. A question genuinely
re-asked after a reopen gets a new `decision_id`, linked to the original by the `reopen` event.
Retries, re-writes and multiple ledger events for one decision therefore cannot multiply the counts
(section 9, deduplication).

Both arms also log **each merged PR** (`pr_merged`: `repo`, `number`, `merged_at`) and **any
revert or reopened decision** (`revert`, `reopen` rows). A synthetic example row (invented; real
ledger rows never enter Git):

```json
{"event":"decision","decision_id":"m4max-d1","ts":"2026-12-06T12:05:00Z","machine":"M4 Max","arm":"treatment","asked_at":"2026-12-06T10:00:00Z","answered_at":"2026-12-06T12:00:00Z","chooser":"human","kind":"prod-deploy-window","question":"Deploy Friday or Monday?","options":["deploy-friday","deploy-monday"],"recommended":"deploy-friday","answer":"deploy-friday","picked_recommended":true,"council_outcome":"not-eligible","free_text":"production deploy timing; human-only gate"}
```

## 8. Normalized readout input and the fixed query

The readout runs over a SQLite database built from the per-home `ledger.jsonl` exports,
one per enrolled home, passed to `normalize.ts` by path. Repeating `--db` or assigning more than
one `--ledger` to the same host is an error, so one export cannot silently replace another.
`normalize.ts` carries the six fixed
assignments of section 2 as its only roster source and writes them into `hosts`; there is no
alternate roster input. The roster drives every output row: an enrolled host with no events, or
with no ledger export at all, still appears with zero counts. The export inventory distinguishes
an empty export (`present=1`) from a missing export (`present=0`).

`normalize.ts` in this directory is the canonical schema for that database (`hosts`,
`ledger_exports`, `decisions`, `pr_merges`, `reverts`, `reopens`) and the loader: it stores every
valid row, records which exports were present, and **fails closed** — a line that is not valid
JSON, fails its event schema or contradicts its council route is reported by host label and line and
makes the run exit 1, so the readout never proceeds over silently dropped rows. Each event validates
field types, UTC timestamps with arbitrary fractional precision, arm and chooser enums,
string-array options, booleans and positive integer PR numbers before insertion. Diagnostics
JSON-serialize diagnostic messages so all export values keep control characters escaped.
`answered_at`, `answer` and `picked_recommended` must be all null while pending, or all non-null
when settled, including on seat-unavailable rows;
`council_outcome` and `council_asked_at` are optional and follow the route combinations in section
7; split and veto additionally require full-precision `council_asked_at <= asked_at`. An omitted
ledger or ENOENT read error is recorded as `present=0`, because an enrolled host with no export
must remain visible in the readout rather than vanish. Any other read error fails normalization.

`readout.sql` is the fixed readout. Its window literals are frozen at the values of section 3.
It prints four result sets: per-host measures (all six hosts, always), the per-arm rollup, an
integrity block, and the export inventory (`machine`, `rows_imported`, `present`). The database
contains private ledger text and stays outside the repository in a restricted, gitignored directory.
Use a fresh database path for each import; the loader creates tables and fails if its schema
already exists in that database.
The command (operators run this separately from the versioned record task):

```sh
umask 077
trial_private="$HOME/.fm-m4-trial-1205-private"
mkdir -p "$trial_private"
chmod 700 "$trial_private"
printf '*\n' > "$trial_private/.gitignore"
bun research/trials/fm-m4-trial-1205/normalize.ts --db "$trial_private/trial.db" \
  --ledger 'M4 Max=<export path>' … --ledger 'Mac Studio=<export path>'
sqlite3 -header -column "$trial_private/trial.db" < research/trials/fm-m4-trial-1205/readout.sql
```

**Membership rules** (window `[2026-12-06T06:00:00Z, 2026-12-13T06:00:00Z)`): decisions by
`asked_at`, merges by `merged_at`, reverts by `reverted_at`, reopens by `answered_at`. Settled
council context counts require non-null `answered_at` but still use
`asked_at` for membership. A settled decision or reopen with `answered_at < asked_at` is excluded
from every measure and counted in `negative_latency_rows`. Wait hours truncate at the window end
for asks still unanswered there. Stored timestamps have a fraction with trailing zeros removed
(or `.0` for whole seconds). SQL compares those normalized strings without the final `Z`, so
ordering and membership preserve all fractional digits. Wait arithmetic subtracts whole seconds
and fractional seconds separately, then sums hours without rounding until output.

## 9. Primary measures

Four primary measures, with exact numerators and denominators. All populations are
deduplicated first (one row per event id: latest `ts`, ties by later import order) and
roster-matched (row's `machine` on the roster and row's `arm` equal to the roster's arm).

- **M1, human asks per merged PR.** Numerator: decision rows with `chooser=human`, `asked_at`
  (the actual human escalation) in the window. Denominator: `pr_merged` rows with `merged_at` in
  the window.
- **M2, human-wait hours per merged PR.** Numerator: the sum over M1's rows of
  `min(answered_at, window_end) − asked_at`, in hours, starting at human escalation rather than
  any earlier `council_asked_at` — an unanswered ask truncates at the bound and is also reported
  as `unresolved_asks_at_bound`. Answers at or after the bound are also unresolved at that bound.
  Denominator: as M1.
- **M3, reverts.** Raw count of `revert` rows with `reverted_at` in the window, plus the same
  per-merged-PR rate.
- **M4, owner overturns.** Raw count of `reopen` rows with `changed_outcome=1`,
  `chooser=human`, `answered_at` in the window, plus the per-merged-PR rate.

Reported alongside, as context: `council_decisions` (settled council rows, in window).
The ledger retains `unattended-policy` as a chooser without an additional aggregation.

**Deduplication.** Stable by construction: identities are `(machine, decision_id)`,
`pr_id` (`repo#number`, global), `(machine, revert_id)`, `(machine, reopen_id)`; re-writes replace,
they never add. Latest `ts` uses full-precision normalized instants; ties use later import order.
Multiple events or attempts for one decision cannot multiply the counts (section 7).

**Zero-PR behavior.** A host with zero merged PRs keeps its raw counts and shows NULL rates —
never 0, never a division by zero — and stays in every table.

**Open and missing data.** An unanswered human ask still counts in M1 and contributes truncated
wait in M2, and appears in `unresolved_asks_at_bound`. A host with no ledger export at all
appears with zero counts and `present=0` in the export inventory: enrolled hosts are never
dropped for being quiet or missing. Integrity counters name every exclusion: duplicate rows
collapsed, `arm_mismatch_rows`, `unknown_machine_rows`, `outside_window_rows` (valid rows whose
event time falls outside the window, e.g. an ask from Dec 5), `negative_latency_rows`,
`unresolved_reopen_rows`, `bad_timestamp_rows`.

**Attribution and crossover.** Every event counts toward the `machine` named on the row, under
the arm the roster assigns. No crossover is planned (section 2); an arm disagreement between a
row and the roster drops the row from measures and surfaces it in `arm_mismatch_rows`.

**Time zones.** All ledger timestamps are ISO 8601 UTC. Local statements (CST) convert at
UTC-6; the half-open UTC bounds in section 3 are the ones the query uses, frozen as literals.

## 10. Comparison

Descriptive, across the six fixed hosts: per-host rows first, then per-arm rollups of summed
numerators over summed denominators. Wait hours remain unrounded through aggregation and round
only in the printed per-host and per-arm outputs. Three hosts per arm cannot support an inferential claim,
and none is made. The readout also prints the integrity block and the export inventory; a
figure quoted without a clean integrity block is not a result.

## 11. Synthetic validation

Command, run from the repository root, synthetic data only (no fleet data is read anywhere in
this change):

```sh
sh research/trials/fm-m4-trial-1205/check.sh
```

Measurement context for this review round: base HEAD
`fe4fda06d78ce2f6f9b52a11049a1ac1f84ec1f0`, dirty working tree with this record,
`normalize.ts`, `readout.sql`, `check.sh` and `regressions.ts` modified. `check.sh` prints the
measured HEAD, dirty paths and SHA-256 of its four executable inputs beside the figures, so
the outer run can retain the exact receipt. The worked expected result is exit 0,
`check: all assertions passed`, ten PASS lines: the fixture invents five ledger exports and one
omitted export across both arms, a re-written decision row and a duplicate merge row
(deduplication), an unanswered human ask at the bound (wait truncation: 2h answered + 10h truncated
= 12.0h), and a split route with two council hours followed by one human hour (1.0 human-wait hour).
It also holds a ZFlow question pending for an unavailable M4 Main seat (no human ask or wait), a
zero-merge host (NULL rates, host still listed), a host with no ledger export at all (zeros,
`present=0`), an arm-mismatch row and an unknown-machine row (integrity only), a pre-window ask
(`outside_window_rows=1`), and a council decision, an unattended-policy decision and an owner
overturn via reopen. Key asserted rows:

| Host | merged_prs | human_asks | asks/PR | wait_hours | wait/PR | reverts | overturns | council | unresolved |
|---|---|---|---|---|---|---|---|---|---|
| M4 Max | 1 | 2 | 2.0 | 12.0 | 12.0 | 1 | 1 | 1 | 1 |
| M4 Pro | 0 | 1 | NULL | 1.0 | NULL | 0 | 0 | 1 | 0 |
| ZFlow | 1 | 0 | 0.0 | 0.0 | 0.0 | 0 | 0 | 0 | 0 |
| Beelink | 1 | 2 | 2.0 | 8.0 | 8.0 | 0 | 0 | 0 | 0 |
| M3 Max | 0 | 1 | NULL | 4.0 | NULL | 0 | 0 | 0 | 0 |
| Mac Studio | 0 | 0 | NULL | 0.0 | NULL | 0 | 0 | 0 | 0 |

Arm rollups asserted: treatment `2 merges, 3 asks, 1.5 asks/PR, 13.0 wait hours, 6.5 wait/PR,
1 revert, 1 overturn`; control `1 merge, 3 asks, 3.0 asks/PR, 12.0 wait hours, 12.0 wait/PR,
0 reverts, 0 overturns`. Integrity asserted: `duplicate_decision_rows=1, duplicate_merge_rows=1,
arm_mismatch_rows=1, unknown_machine_rows=1, outside_window_rows=1`, zero for the malformed and
unresolved reopen counters. The regressions exercise the fail-closed contract in section 8,
including invalid JSON and a decision row missing `decision_id`.
`check.sh` also runs `regressions.ts`: machine-local
identities, fractional timestamp ordering and window membership, settled council-count membership,
boundary-state counts, negative decision and reopen exclusion, unrounded arm wait sums, duplicate
option rejection, omitted exports, split-route timing, pending seat unavailability, the fixed
six-host path-free inventory, arbitrary-precision rewrite ordering and canonicalization,
sub-millisecond negative latencies, full-precision bounds and wait rounding, terminal-safe
diagnostics, non-ENOENT read failures, consistent pending and settled answer states, and rejection
of malformed fields and routes across all four event schemas. These checks execute the
normalizer and SQL readout. Their oracle is the ledger contract above and worked UTC bounds; they
reject cross-host event loss, text ordering, silent coercion, council-time misattribution and
missing inventory rows.

## 12. Trace preservation and export plan (captain addenda 2 and 3)

**What each machine keeps, both arms, all six hosts.** Every knowledge trace, session log and
Firstmate snapshot from Dec 6 to Dec 12 stays on its host: no pruning, rotation or cleanup of
the categories below during the trial week. Paths are logical per-home paths; a host records
its own concrete locations in its manifest.

| Category | Logical location | Notes |
|---|---|---|
| Decision ledger | `<home>/memory/decisions/ledger.jsonl` | the trial's primary instrument (section 7) |
| Knowledge traces | `<home>/memory/` besides the ledger | the home's knowledge store, in full |
| Home state and steering records | `<home>/state/` and `<home>/data/` | status lines, steering inbox and handled records, task material |
| Firstmate snapshots | host-declared | the snapshot artifacts each home's supervisor keeps; the exact location is unconfirmed at v1 and each host declares it in its manifest |
| Session transcripts | host-declared | each host CLI's own session logs, e.g. Claude Code's per-project transcript directories under the host account's `~/.claude/projects` (30-day retention); the other hosts' equivalents are host-declared |
| Lane logs tied to worktrees | host-declared | any log an authorized worktree cleanup could remove; copied first (below) |

**Copy before cleanup.** Authorized worktree cleanup may continue during the trial week, but a
lane's logs are copied into that host's trial staging area before any cleanup that would remove
them. Nothing in the categories above is otherwise pruned, rotated or cleaned in the interval
**[2026-12-06T06:00:00Z, 2026-12-13T06:00:00Z)**.

**Common export format.** Each host stages its export under
`<home>/fm-m4-trial-1205/staging/` (suggested default, outside the retained `<home>/memory/`,
`<home>/state/` and `<home>/data/` trees). Each host must confirm that staging is outside every
retained source tree and every authorized worktree cleanup or rotation domain, or declare another
path that meets those requirements. The host records the path in its manifest and retains staging
until the manifest-bound central copy has been verified. Staging and its in-progress archives
never enter source exports or source size snapshots. A host's bundle is one `manifest.json` plus one artifact
file or archive per category, with every artifact carrying: `type` (a category above), `source` (the
logical per-home path or host-declared location it came from), `files` (count), `bytes` (sum of
file sizes at copy time), `sha256` (of the artifact), `status` (`copied | partial | unavailable`),
`status_detail`, and `retention` (e.g. `ages-out-about-2027-01-05` for Claude Code transcripts,
`retained-through-analysis` otherwise). The manifest carries `trial`, `host`, `arm`,
`bundle_format: 1`, `generated_at`, and the trial `bounds`. A host that cannot produce a
category marks it `partial` or `unavailable` with detail; it never silently omits it.

**Where the week's bundle lands.** The destination is the **FM-M4-TRIAL-1205 restricted
analysis bundle**, held by **M4 Main for M4 Supervisor item 107**, with one manifest-bound intake
per assigned machine, `<host>/`. M4 Main owns recording the concrete restricted path and
confirming approved access before any transfer. The path mapping, credentials and private traces
stay outside Git. This task does not provision an endpoint or move traces. No transcript, snapshot,
ledger row or private host path from the bundle is ever committed to this repository.

**Deadlines, separated.** The **Dec 13 (CST) metric readout** needs only the six ledgers
(sections 7–9); traces are not required for it. The **Dec 20 (CST, end of day) trace-copy
deadline** is when every machine's Dec 6–12 traces must be copied into the central analysis
bundle with complete manifests — every artifact `copied`, or explicitly `partial`/`unavailable`
with detail. A host that cannot finish by Dec 20 escalates to M4 Main before that date; a missed
copy is reported, never silently skipped, because the next boundary is lossy: Claude Code's
reported 30-day transcript retention starts deleting Dec 6 transcripts **about Jan 5, 2027**
(Dec 6 + 30 days; Dec 12 transcripts age out about Jan 11). The Dec 20 deadline leaves at
least 16 days of margin before the earliest loss. After the readout, the bundle is used to study
usage patterns and to build simulated personas and a distilled decision process, per the
captain's addendum.

**Size method.** Each host records file and byte counts per artifact at copy time; the first
staging snapshot, taken with the Dec 6 nightly, is the day-0 baseline, and growth is read off
the per-night snapshots thereafter. This record deliberately contains no size or growth
figures: none have been measured, and none are invented. The hosts' operational reply to
addendum 2 — where their logs live and how big they are expected to get — is their own answer to
M4 Supervisor; this record supplies the method, not the numbers.

## 13. Scope of this change

One bounded documentation change: this record, the fixed `readout.sql`, the canonical
`normalize.ts`, and `check.sh` with `regressions.ts`, whose synthetic fixture is invented data. No learning jobs,
live evaluations, rollout, watcher changes, export, retention changes, model spending, host
settings, branch protection, secret access or configuration changes are part of it. No test
runs against actual fleet data. Execution of the trial itself — treatment, nightly reports,
trace copying — belongs to M4 Main, the host operators and the hosts, not to this record.
