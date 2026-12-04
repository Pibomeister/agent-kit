# Evidence-driven readiness plan

PR #309 adds the pack-test required-checks-ran constraint. Runtime admission
can consume that constraint after it lands. This branch leaves the pack untouched.

The structured command slice opts in on a protected, behavior-enabled ticket
through `verification[].behavior.structured_command`. Set `argv` and
`required_results` there and use the same values in the supervisor runner
configuration. The check must be an implementation-layer command and name
accepted criteria. The existing lifecycle ship predicate requires a current
admitted verification receipt for it. Unattended runs also retain their existing
phase command requirements. A passing phase command alone cannot discharge the
structured obligation.

For protected Runner delivery, set the lifecycle verification config's
`evidence_dir` to the runner state directory's `evidence/` child. Run the
configured verification before recording readiness. The Runner rechecks these
receipts at readiness, ship, and delivery even if a separate Runner evidence
item says the command finished. Firstmate-bound structured runs also check
receipts at lifecycle preflight. Use the registered run and evidence directory
for checks and exports. A standalone legacy marker in a different directory
has no authority over the protected run.

Admission checks the frozen policy and check digests, run and receipt identities,
candidate snapshot, opened-run baseline, and the runner's recorded execution.
It recomputes the disposition using the stored native report. Attestations are
read from the supervisor runner state next to the lifecycle evidence store.
This provides the existing runner's filesystem and seat-lineage guarantees.
Deployments whose candidate process can write that state need stronger isolation
before they can treat those attestations as authenticated provenance.

## Local reviewer package

Run `ak lifecycle check --run <run-id> --reviewer-evidence <new-directory>`
with the same `--dir` and `--project` flags used for the ship check. For a source
checkout use `bun run ak lifecycle check` with those arguments. Open
`index.html` or read `summary.md`. The normal ship exit status still applies to
the exported decision. The package contains `evidence.json` and local native
artifact downloads, each indexed by digest and byte size. Use a new destination
for each export. An ignored or external destination keeps the export out of
subsequent candidate snapshots.

To execute the passing and blocked examples from this repository on a Unix
host with Bun, Node and Git, run these commands from the repository root.

```sh
mkdir -p .work/reviewer-demo
AK_REVIEWER_DEMO_OUTPUT="$PWD/.work/reviewer-demo" bun test tests/lifecycle/behavior-policy.test.ts -t 'protected structured obligation refuses (passed|failed) unless admitted'
```

Open `.work/reviewer-demo/passed/index.html` and
`.work/reviewer-demo/failed/index.html`. The fixture starts a protected AgentKit
run, executes the named verification through the runner, and runs the packaged
standalone gate against those records. Both reports contain the exact invoked
gate as a `gate-entrypoint` artifact and the candidate's snapshot. The blocked
case executes a command that exits zero and reports a failing required result.
The fixture phase markers stand in for human review. Deployment, screenshots,
and traces are unavailable in this CLI scenario. Export creates local files
and publication has a separate lifecycle.

## Paired regression witness

For a protected structured command, add a `regression` object with an exact
`baseline` commit and the three distinct outcome IDs `setup`, `reproduction`,
and `neighbor`. Include all three IDs in `required_results`. The baseline
must be a strict ancestor of the committed candidate. Use the absolute path to
a supervisor-controlled interpreter outside the repository with `-e` and the
inline oracle. The runner uses the same frozen argument vector in fresh exports
of both commits. The oracle should import the application, confirm prerequisite
setup, assert the regression, and assert a neighboring valid behavior. It
should report a behavioral failure only after successful setup and execution.

The baseline needs exit zero, a failed reproduction, and passing setup and
neighbor outcomes. The candidate needs exit zero and all required outcomes
passing. The ship check recomputes both verdicts from digest-bound reports.
Candidate code still runs under the runner's existing trust boundary, so the
supervisor owns interpreter integrity and must keep the oracle and its result
collection outside candidate control. An external source file masquerading as
the oracle is outside this slice's inline-program contract.

The ledger can record a source or rule closure by attaching a current-head
`reading` evidence item as `basis` on an addressed closure vote. An existing
owner order can record an `exception` with the closed review head, order digest,
and rationale. The ledger includes the event sequence and cited references in
its closure projection. Order authenticity depends on the ledger writer's
existing authority. Supply a supervisor-held ledger with `--reviewer-ledger`
when exporting an exact clean candidate. The pack retains the ledger and its
closure bases alongside the ship result. A ledger cannot discharge a paired
behavior obligation. The report also lists receipt references from earlier
snapshots without counting them at the current head.

```sh
mkdir -p .work/paired-regression-demo
AK_REVIEWER_DEMO_OUTPUT="$PWD/.work/paired-regression-demo" bun test tests/lifecycle/behavior-policy.test.ts -t paired
```

Open `.work/paired-regression-demo/paired-pass/index.html` and
`.work/paired-regression-demo/paired-setup-fail/index.html`. The first contains
an admitted baseline failure, a passing candidate, and example ledger closure
records. The second preserves the baseline's invalid setup alongside the
passing candidate and refused ship decision.

1. Add a supervised command result adapter. A supervisor can require named
   outcomes in JSON stdout through lifecycle runner configuration. Record stdout
   as a native report, process exit in the receipt and normalized disposition
   in the runner attestation. A report is candidate-produced data. Its digest
   identifies bytes. The current unsigned, same-user attestation provides
   runner lineage within the supervisor's stated boundary.
2. Freeze supported readiness obligations through protected open. Key each
   obligation on the accepted ticket and policy, criterion, risk, packs,
   check definition, candidate and applicable baseline. Resolve admission from
   supervisor-owned state. Require exact bindings and refuse absent trust or
   unsupported methods. Call the same predicate for interactive and unattended
   readiness, with legacy runs explicitly outside enforcement.
3. Serialize admitted observations and the decision to versioned JSON. Render
   HTML and Markdown from that record. Digest and size native artifacts, link
   scenario steps and criteria, record installation identity and unavailable
   observations, and keep publication state outside the observation. Exercise
   both outcomes through the real readiness command.
4. Add paired baseline-red and candidate-green witnesses with a neighboring
   valid behavior. Distinguish expected behavioral failure from harness failure.
   Record behavioral, source and exception closure bases and show evidence
   deltas. Reuse only exact compatible bindings.
5. On a dedicated admission model-checking branch, test policy self-authorization,
   stale and late results, duplicates, inconclusive evidence, subject or check
   invalidation, and round caps. Retain checker output, property IDs, bounds,
   assumptions, toolchain, negative controls and correspondence to production
   traces. Keep formal and empirical obligation types distinct.
6. Grow the deterministic adversarial cases into a paired evaluation with
   matched inputs and independent ground truth. Compare false accepts, false
   blocks, inconclusive rates and execution cost between existing and enforcing
   paths.

### Formal pilot scope

Model one run with two candidate revisions, two policy and check identities,
one pinned baseline, and a two-round cap. Use a bounded checker to enumerate
policy acceptance, receipt arrival, duplicate delivery, candidate advancement,
and round exhaustion. Compare each checked trace with the concrete predicate
and paired runner fixtures on this branch.

| Property | Negative control |
| --- | --- |
| accepted-policy-fixed | Replace the accepted policy with the candidate's policy on resume |
| exact-paired-subjects | Admit a baseline receipt from a different pin or reuse a prior candidate result |
| conclusive-pair | Treat a prerequisite skip, failed setup, or missing result as the expected regression |
| delivery-idempotent | Let a duplicate or late result replace an admitted current result |
| round-cap-stops | Permit another automated admission attempt after the cap |

Retain checker completion, bounds, tool version, assumptions, negative-control
counterexamples, and trace correspondence. The pilot covers the eligibility
predicate. The runner's filesystem isolation and an oracle's correctness remain
assumptions to test separately.

Run the pilot from the repository root in a Unix environment with Python 3,
Bun, Node, Git, and repository dependencies installed.

```sh
mkdir -p .work
sh tools/evidence/admission_pilot.sh .work/admission-pilot-run
```

The script writes `model.json` with the full bounded search result, reachability
witnesses, and each deliberate mutation's counterexample. It then runs the
production fixtures and writes `proof.json` with separate model and implementation
outcomes, replay traces, and source and toolchain identities. It exports a
passing and a blocked reviewer package under `reviewer/`. The passing package
includes a native copy of the supplied proof record and its digest.

The checker uses exhaustive breadth-first search with the Python standard
library. This keeps the checker reproducible without installing Java or a
separate solver. Completion covers every reachable state in the stated finite
model. It does not cover unmodeled concurrency, filesystem isolation, oracle
correctness, or arbitrary candidate revisions. The model's round cap and late
delivery across rounds have no corresponding production fixture in this pilot.
The cancellation fixture injects a failure at the runner spawn boundary.

The initial corpus compares the actual gate with a counterfactual
candidate-exit-zero rule on the same recorded attempts. Where no candidate ran,
the control is inconclusive. This is a deterministic fixture comparison
against model expectations. Estimates for a broader cohort remain open.

To include a completed record in a separate export, add
`--reviewer-proof /absolute/path/to/proof.json` to `ak lifecycle check
--reviewer-evidence <new-directory>`. Keep the record outside the candidate
repository. The export validates its envelope and labels the caller-supplied
record as bounded model evidence. The formal record has no role in ship admission.
