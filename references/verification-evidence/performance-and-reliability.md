# Performance and reliability

Use the project's declared recipe and accepted criteria or invariants for each case.
Bind the ticket check to the recipe id and hash. Keep receipts tied to the revision,
diff, environment, evidence kind, artifact digests and eligible verifier. For credited
tests, derive the expected observable outcome from accepted behavior. Retain the passing
run and a known-bad or controlled wrong-result run that fails the intended assertion.
Setup failure, skips and interruptions leave the assertion inconclusive. For bug fixes,
check valid neighboring behavior too. Record missing facilities or observations and their
reasons alongside the available evidence.

## E21 - Performance optimization

**Bind the claim.** Pin baseline and candidate, measured metric, workload, input
distribution, resource limits, warmup, repetitions and accepted behavior.

**Gather.** Run paired measurements under comparable settings and retain raw samples
with run order, failures and exclusions. Use a holdout workload if the claim covers
inputs beyond the tuning set. Check output parity against accepted results. For
example, verify the parity test rejects a fixture with one omitted result.

**Present.** Show the metric distribution, sample counts and measured change. Link both
run receipts, raw sample CSV, parity outputs and any recorded profiles.

**Check the evidence.** Changed workload, noisy samples that cannot resolve the
claimed improvement, or missing parity evidence leaves the corresponding claim
inconclusive. Scope the result to the measured hardware, workload and range.

## E22 - Reliability or resilience change

**Bind the claim.** Name the supported fault, fault point, isolated environment,
expected observable degradation and recovery bounds. Identify durability invariants.

**Gather.** Start the declared service with synthetic data and record healthy behavior.
Confirm a synthetic record is durable before applying the recipe's supported fault.
Observe client outcomes, clear the fault, check readiness and independently read back
the same record by identity. Compare its contents or checksum to the expected pre-fault
state. Confirm a controlled fixture with a corrupt record fails that integrity assertion.

**Present.** Show the timeline from the observed fault to recovery. Link receipts for
client outcomes and readiness, with the pre-fault and post-recovery record read-backs
and the corrupt-record assertion failure.

**Check the evidence.** An unconfirmed fault or interrupted drill leaves recovery
inconclusive. Missing pre-fault durability evidence or post-recovery read-back leaves
durability inconclusive. A read-back that shows corruption fails the integrity check.
Report the services and fault modes exercised.

## E23 - Observability or alerting change

**Bind the claim.** Pin service version, telemetry configuration, sample event,
expected attributes or alert rule and approved observer or test route.

**Gather.** Emit a controlled synthetic event through the declared path. Follow its
trace or correlation ID from service to exporter and configured destination. For an
alert claim, verify the approved test receiver's delivery record. Check a benign
neighboring event when verifying a rule fix and retain evidence the check rejects a
controlled wrong route when crediting delivery tests.

**Present.** Link the trace permalink and retain the native trace export with its
digest in the receipt. Link the redacted log excerpt, bounded dashboard query and
delivery record as applicable. Cite the correlation IDs, sampling settings and
export or drop diagnostics. Record unavailable artifacts and incomplete capture with
their reasons.

**Check the evidence.** A local log without downstream evidence leaves delivery
unverified. An unsampled event, missing receiver record, lost correlation or incomplete
capture of a required segment leaves the affected claim inconclusive. Capture synthetic
or redacted attributes only.

## E24 - Incident investigation and remediation

**Bind the claim.** Record the impacted environment, revisions, scope, time zone,
impact window and recovery criteria. Identify the available authorized read-only
sources.

**Gather.** Align timestamped changes, symptoms, mitigation and recovery from logs,
traces and metrics. Compare a bounded recovery window with the accepted baseline and
record alternative explanations and clock or sampling gaps. Verify a repair separately
at its exact revision using its bound recipe.

**Present.** Link a postmortem timeline to bounded queries, trace or log captures and
observation receipts. Link the repair receipt separately, with its passing,
known-bad and neighboring-case outputs when a fix is credited to tests.

**Check the evidence.** Temporal correlation without corroboration leaves cause
uncertain. Missing baseline or incomplete recovery windows limit the recovery claim.
A healthy recovery window leaves long-term prevention to the repair evidence.

## E25 - Concurrent state machine or protocol

**Bind the claim.** Name the invariant, allowed transitions and observable implementation
state. Pin model or theorem and implementation revisions, the trace mapping and the
recipe used for each check.

**Gather.** With a declared checker, record properties, assumptions, bounds, search
completion and counterexamples, or proof obligations and their discharge. Exercise
selected interleavings in the implementation, with seeds or schedules and observed
states. Preserve a controlled wrong transition that fails the intended invariant
assertion. If an authorized, sanitized production trace is available, record its
source and map its event order to inputs for replay in the approved environment.

**Present.** Put checker completion status, configured bounds, explored scope and
open obligations beside the formal claim. Link the state diagram, model or theorem
source and checker receipt. Link the trace mapping, replay inputs and implementation
receipts with observed transitions or durable state read-backs. Identify any direct
runtime observations.

**Check the evidence.** An incomplete search leaves the formal claim inconclusive
even when it reports zero counterexamples. Undischarged obligations leave the affected
proof claim open. Credit a smaller search scope only when a checker run completes
at its explicitly configured bounds. A completed check covers its stated model
scope and assumptions.
Production trace replay covers mapped events under the replay conditions. Missing
trace lineage, unmapped events or absent read-back leaves implementation agreement
inconclusive. Production runtime behavior requires its own observations.
