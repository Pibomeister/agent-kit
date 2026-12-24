# Evidence-driven readiness plan

PR #309 landed the pack-test required-checks-ran constraint. Runtime admission
can consume that constraint. This branch leaves the pack as main has it.

## Protected verification

The ticket freezes the accepted check, required result IDs, criteria, command
and regression baseline. Keep the oracle in the private runner state. A
version-3 oracle maps every result ID to a distinct tracked path and an exact
UTF-8 value. The optional baseline value names the known incorrect content
for the reproduction ID.

```json
{
  "version": 3,
  "readbacks": {"setup": "data/format.txt", "reproduction": "data/result.txt", "neighbor": "data/neighbor.txt"},
  "expected": {"setup": "ready", "reproduction": "2", "neighbor": "5"},
  "baseline": "1"
}
```

Use paths whose contents independently demonstrate the acceptance criterion
under review. The supervisor reads regular files in private exact-commit
exports and computes the verdict itself. The sandbox command still needs to
complete successfully. Its stdout is available in native logs and has no role
in any verdict. An invented manifest can satisfy a poorly chosen check, and
an exact source readback can establish only the selected property of the
tracked bytes. For runtime behavior that cannot be established by those
readbacks, use a separate independently controlled test or service and leave
structured enforcement unavailable for that criterion.

All candidate commands recorded into a Runner store enrolled for structured evidence, including
ordinary Runner verification, unattended phase evidence and evidence lane
commands, use read-only committed exports in Bubblewrap. Protected services
decline generic verification commands that run against the live checkout.
The root-owned, non-setuid launcher must support the required Linux
namespaces. The sandbox receives only the export, its runtime and system
files under `/usr`, with no mounted runner state, host socket or credentials.
Networked or dependency-installing checks require a separately reviewed
executor. Trusted supervisor adapters must execute only supervisor-managed code.

Use dedicated Linux accounts for supervisor and worker. Runner state and its
socket, configuration and token stay inside a private supervisor-owned
directory. Verify a live worker launched with privilege gain disabled. The
protected paths recheck the worker PID's start time, kernel credentials and
privilege flags, checkout ownership, and private state layout without
accepting the charter's declaration as an operating-system check. Stop the
pilot if the enrolled process exits or the host cannot read its credentials.
The orchestrator must bind every worker for the pilot to this account and
launch profile. A probe of one process cannot establish the provenance of
unrelated processes on the host.

### Isolated ZFlow readiness probe

Use a disposable ZFlow checkout owned by the dedicated worker account and an
empty private supervisor state directory. Keep the existing installation and
credentials in place. Start one supervised worker in the disposable setup and
identify its Linux PID and the separate supervisor PID. A privileged host
operator runs the read-only probe on that Linux host.

```sh
sh tools/evidence/zflow_readiness_probe.sh "$checkout" "$state" "$supervisor_pid" "$worker_pid"
```

The probe evaluates live credentials, tests filesystem access using the
worker's UID and groups, and runs Bubblewrap under the supervisor identity.
Save the two-field stdout as `worker-process` in the new state directory
with mode 0600 and supervisor ownership. The probe does not start AgentKit or
change rollout policy. A failed probe keeps the pilot unavailable. Stop the
disposable processes and archive the scratch state to reverse the setup.

### Unattended child and local rollout

A newly opened protected Runner ticket with a structured obligation defaults
to enforcement when its authoritative project record omits
`review.behavior`. Runner start checks the private state, the enrolled worker
and the Bubblewrap namespaces before freezing that obligation. The child
inherits the parent freeze. An explicit `shadow` keeps observations apart
from ship admission. An explicit `off` keeps ordinary behavior for tickets
without mandatory obligations. Tickets that combine `off` with a mandatory
check require an authorized resolution. Existing frozen runs keep their
captured modes. Ordinary runs without structured obligations keep their
ordinary policy.

Keep the ordinary policy on hosts without verified isolation. An enrolled
protected run treats missing isolation or evidence as unavailable. Use a new
protected state directory and a supervisor-side relay on ZFlow. The relay
needs the approved parent and child endpoints, a worker launch that can be
verified on the Linux host, and an autonomy bundle that builds cleanly for
the selected host. Keep the live profile and credentials in place while
rehearsing this configuration.


The protected child uses `<runner-state>/evidence` and the registered
Firstmate binding for the parent ticket. Open it from the supervisor side
with `ak lifecycle open --binding <binding> --ticket <ticket> --dir <evidence>`.
Keep the supervisor declaration within private runner state. Record the phase
commands with an absolute supervisor-managed runtime. Run verification using
the supervisor token on the child-scoped endpoint. Worker-token requests
cannot run the oracle. The supervisor may retry deliberately. Readiness,
ship approval, push, PR open and completion all read the canonical current
branch child and revalidate its parent, ticket, supervisor stamp, phase
records and current receipt.

1. Build this version into a separate bundle with a new state directory,
   socket and enrolled worker. Use synthetic runs first.
2. Open new protected runs with `review.behavior: shadow`. Keep ordinary
   phase and verification evidence. Shadow results report would-be decisions
   without changing ordinary gate eligibility.
3. Compare shadow results on disposable ZFlow work against independent
   ground truth before reviewing any change to `on`. Older oracle
   attestations and unisolated phase records are historical. Replay with the
   version-3 config only after migrating to verified private state. Open a
   new protected run when the frozen ticket, worker boundary or policy changes.
4. Roll back by stopping the disposable endpoint and returning to the
   previous bundle, config and original store together. Archive the pilot
   store separately. Keep evidence from the two versions in their own stores.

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
frozen absolute interpreter and inline `-e` command on both exports. The supervisor reads the selected tracked files directly and compares them with its private expectations. The baseline and candidate must both execute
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

Run the protected fixture pilot from the repository root on Linux with
Python 3, Bun, Node, Git and locked dependencies. Its test supervisor needs
UID 0 so the fixtures can provision a disposable UID 65534 checkout. Set
`SUDO_UID=65534` and `AK_TEST_PROTECTED_WORKER_PID` to a live fixture process
launched as UID 65534 with `setpriv --no-new-privs`. Use a root-owned
disk-backed temporary directory and a Bun runtime readable by Bubblewrap.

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
repository. The export validates the envelope and labels the caller record
`unbound` and `unverified` in JSON, HTML and Markdown. The report separates
the caller's fixture correspondence claim from two model-only cases, the
round cap and receipts delivered across rounds. Admission uses lifecycle
evidence.


The bounded observe evaluation compares the good pair and failed-setup pair
under shadow and enforce. The fixtures declare expected outcomes before
verification. It reports false accepts, false blocks, inconclusive outcomes
and fixture timing in `observe_evaluation`. A representative evaluation on
real tasks remains open. Other deferred review items include ledger row
completeness, portable runtime and dependency provisioning, early baseline
validation at freeze, cancellation receipts, retry caps, and proof-envelope
binding. The remaining evaluation needs actual ZFlow work and independently established ground truth. Keep the default and any installation decisions
gated on independent review.

### Repeatable host proof check

To rerun the full Linux `root`/`bwrap` readiness probe, protected-isolation test
matrix, and formal admission pilot as one repeatable check with durable receipts
on another host, run `tools/evidence/zflow_host_proof.sh` from the repository
root as UID 0:

```sh
bash tools/evidence/zflow_host_proof.sh [--supervisor-uid <uid>] [--restricted-bun <path>] [--skip-pilot] /var/tmp/zflow-host-proof-run
```

Choose `<out>` outside `/usr` under root-owned, world-traversable, non-writable
(or sticky) ancestors on a disk-backed filesystem (for example `/var/tmp/...`,
not `/root/...` or a non-root checkout's `.work/`).

The runner:

1. Stages root-owned `0755` copies of `bun` and `node` inside
   `<out>/runtime/bin` so Bubblewrap can bind `/runtime` even when the host's
   toolchain lives under a `0750` home directory, without modifying host
   permissions. When a direct Bubblewrap bind probe fails on the caller's
   original `bun` (or when `--restricted-bun <path>` is passed), it also runs
   the restricted-runtime negative control and verifies every failing test emits
   `protected command unavailable: Bubblewrap isolation probe failed` with zero
   skipped tests.
2. Starts disposable UID `65534` (`NoNewPrivs=1` and non-`NoNewPrivs`) and
   supervisor fixture processes that block on `0600` FIFOs with parent control
   descriptors closed in all children, waits on `/proc/<pid>/status` until their
   credentials are live, and closes the FIFOs on `EXIT` for natural EOF teardown
   without sending process signals.
3. Runs `tools/evidence/zflow_readiness_probe.sh` for UID `0` (and optional
   `--supervisor-uid <uid>`), plus two negative controls (`0755` state directory
   and worker without `--no-new-privs`) verified against their exact refusal
   reasons.
4. Runs `tests/lifecycle/protected-command.test.ts`,
   `tests/lifecycle/behavior-policy.test.ts -t "protected structured obligation"`,
   and (unless `--skip-pilot` is set) `tools/evidence/admission_pilot.sh` using a
   disk-backed `TMPDIR` under `<out>/tmp`, verifying nonzero pass counts, zero
   failures, zero skips, and `proof.json` model/implementation agreement.
5. Retains all raw logs under `<out>/logs/`, writes machine-readable
   `<out>/summary.json`, and writes `<out>/receipts.sha256` covering
   `summary.json`, `logs/`, `probe/worker-process-*.txt`, and
   `admission-pilot/`. Verify saved receipts as root (since `probe/` enrollments
   and `admission-pilot/` outputs are `0600`/`0700`) with
   `(cd <out> && sha256sum -c receipts.sha256)`.
