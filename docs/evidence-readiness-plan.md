# Evidence-driven readiness plan

PR #309 adds the pack-test required-checks-ran constraint. Runtime admission
can consume that constraint after it lands. This branch leaves the pack untouched.

## Protected verification

The ticket freezes the check ID, command, named results, criteria and optional
regression baseline. The supervisor keeps the verifier configuration outside
the checkout, sets `environment.secrets_policy` to `none`, and provides an
`oracle` for each check. The oracle's version, expected strings and known
baseline value are independent of the candidate export.

```json
{
  "version": 2,
  "expected": {"setup": "ready", "reproduction": "2", "neighbor": "5"},
  "baseline": "1"
}
```

The frozen argv and results must match the supervisor's configuration. The
command emits a JSON object with string observations keyed by the required
result IDs. For a pair, the baseline must produce the configured baseline
reproduction value and both other expectations. A missing value, unexpected
baseline value, malformed output or failed setup cannot establish a baseline
reproduction. The candidate must produce every expected value.

The Runner independently compares observations and writes the verdicts and
attestation. Candidate stdout contains measured values. A candidate can still
special-case the selected inputs, so the supervisor must choose checks that
measure useful behavior. The tested setup uses Linux with user namespaces and a
root-owned, non-setuid `/usr/bin/bwrap`. A probe checks the required isolation
flags. The export and runtime are read-only, the network and process namespaces
are isolated, and the process receives no runner credentials or state mounts.
Checks that need dependencies or other services are outside this executor.
The host must also keep the state and runner configuration outside the reach of
any worker process running outside the sandbox. A charter's existing
`trusted-evidence` capability records that supervisor obligation. A host
running an unrestricted worker with the supervisor's OS identity cannot
provide it. The Linux supervisor account owns the runner state with mode 0700.

The structured run uses the runner state directory's `evidence/` child. An
unattended supervisor opens the lifecycle child with `ak lifecycle open
--binding <registered-firstmate-binding> --ticket <accepted-ticket> --dir
<runner-state>/evidence`. The ticket must match the protected parent's freeze.
The open records the resolved unattended policy and supervisor declaration.
Record the existing phase commands, including verify, then execute
`ak runner run-verify --run <child> --check <check>` against a lifecycle verifier
endpoint scoped to the child. Check readiness and run
`ak lifecycle record --gate ship-preflight` from the supervisor environment.
The verifier receipt supplements the existing phase command and seat evidence.
Runner-driven readiness, ship and delivery also check the same structured
predicate.

### Local rollout and rollback

1. Leave installed bundles, default policy and active evidence stores in their
   current locations. Keep a read-only snapshot of the original runner config
   and state. Build the candidate into a separate local worktree and run it
   with a new private state directory and socket. Use disposable tasks.
2. In a supervisor-controlled project record, set `review.behavior` to
   `shadow` and open new protected runs. For structured checks the existing
   shadow policy freezes obligations and retains observations separately from
   gate evidence. Keep recording ordinary verification evidence. Compare
   `observations` and phase results in the reviewer bundle against independent
   expected outcomes, including refusals and missing evidence.
3. After independent review and explicit rollout approval, use
   `review.behavior: on` on newly opened runs. A policy change does not
   reclassify existing runs. On an existing compatible enforcing run, keep
   its frozen ticket, configure the version-2 oracle, and replay verification
   at the current clean revision. Version-1 attestations remain historical
   evidence and cannot authorize a structured check. Reopen runs whose
   existing lifecycle policy or frozen command needs to change. Preserve
   completed evidence for audit.
4. To roll back, stop the experimental endpoint and return to the saved
   bundle, config and original store. Preserve the experimental store
   separately. The older release predates these semantics, so hold incomplete
   structured runs for the new verifier or open replacements from ticket and
   config versions supported by the older bundle. Avoid feeding new
   attestations, shadow bindings or structured ticket fields into an older
   binary's live store. This rollback requires no in-place file conversion.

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
and `neighbor`. Include all three IDs in `required_results`. The baseline must be an ancestor of the opened base (or equal to it) and a
strict ancestor of the candidate. The current paired contract uses the same
frozen absolute interpreter and inline `-e` command on both exports. The
observer collects behavior and the host-side oracle compares it with the
supervisor's expectations. The baseline and candidate must both execute
successfully. The supervisor's verdict records the known regression on the
baseline and passing required outcomes on the candidate. The gate verifies
the versioned provenance and recomputes both dispositions from the
digest-bound verdicts.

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

1. Run the frozen observation command under the isolated executor. Retain
   raw observations and a separate supervisor-computed verdict. The
   attestation identifies the versioned oracle and the exact run binding.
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


The bounded observe evaluation compares the good pair and failed-setup pair
under shadow and enforce. The fixtures declare expected outcomes before
verification. It reports false accepts, false blocks, inconclusive outcomes
and fixture timing in `observe_evaluation`. A representative evaluation on
real tasks remains open. Other deferred review items include ledger row
completeness, portable runtime and dependency provisioning, early baseline
validation at freeze, cancellation receipts, retry caps, and proof-envelope
binding. Candidate-input special-casing and an unrestricted same-user worker
are limits of the evidence. Keep the default and any installation decisions
gated on independent review.
