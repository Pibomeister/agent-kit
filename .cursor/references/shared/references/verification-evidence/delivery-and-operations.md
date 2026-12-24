# Delivery and operations

Use these cases to gather evidence for an existing delivery or a drill covered by the
project's declared verification recipe. Bind each ticket check to the recipe id and hash.
Keep current receipts tied to the revision, diff, environment, evidence kind, artifact
digests and eligible verifier. For credited tests, derive the expected observable outcome
from accepted behavior. Keep a known-bad or controlled wrong-result run showing the
intended assertion fail alongside the passing run. Setup failure, skips and interrupted
runs leave the assertion inconclusive. For a bug fix, also check valid neighboring behavior.
Record unavailable facilities, links or captures with their reason in the evidence summary.

## E16 - New development or preview deployment

**Bind the claim.** Name the preview environment, user path and smoke criteria. Record the
candidate revision and expected build digest from the build run. Identify the canonical
deployment URL and list each review alias separately.

**Gather.** Read the deployment ID, environment and artifact identity from the authorized
deployment record. Use the declared readiness or version probe at the canonical URL and
each review alias. Keep a URL-specific serving-build read-back and match it to the deployment
and build records. Run the bound smoke checks on the verified review target and record its URL.
Capture the response or version log and a screenshot of
the selected path or a diagnostic trace, as required by the check. For a smoke assertion
about the version, retain its rejection of a controlled wrong version in the test fixture.

**Present.** Show the canonical URL and each presented alias with their own observed build
and expiry. Link the deploy run with its ID, the build and test run URLs, and the selected
screenshots or traces.
Link the supporting receipts that join those records by revision, digest, deployment ID
and environment. Preserve authorized captures and their digests for review after expiry.

**Check the evidence.** A missing read-back leaves the serving version unverified.
A mismatched build fails that URL's identity check even when the canonical URL is valid.
Remove a wrong-build alias from live review links and preserve its failed read-back.
If a URL has expired, mark live review
unavailable and date the retained evidence to its original run. A replacement preview
needs its own deployment identity, read-back and receipts.

## E17 - Production release or canary

**Bind the claim.** Identify the already authorized rollout, candidate digest, control
version, environment, traffic cohort, evaluation window and accepted thresholds.

**Gather.** Read the existing rollout history and version evidence for each stage. Use
authorized read-only records for smoke results, request volume, error counts and latency
for control and candidate over the agreed windows. Capture query scope and load
differences. Record the operator's promotion or rollback decision if available.

**Present.** Link the release record, timeline, exact artifact and bounded dashboard
views. Cite the smoke receipts and save the metric export or query result with the
observation receipt. Link the decision record separately.

**Check the evidence.** Insufficient traffic, mismatched versions, skipped smoke checks
or incomparable windows leave the corresponding promotion criterion inconclusive.
Report only the observed rollout scope. Promotion and rollback require their own
authority and are outside this gathering task.

## E18 - Build, packaging or CI workflow

**Bind the claim.** Name the accepted job matrix and required output. Pin source and
workflow revisions, runner or image identity, and toolchain for each selected path.

**Gather.** Inspect or run the declared build and checks in the authorized environment.
Record each named job's conclusion and download the versioned output to check its digest
and expected contents. For a required refusal path, use a controlled invalid package
fixture and confirm the named validation assertion rejects it after setup succeeds.

**Present.** Link actual CI jobs, test runs and the artifact where available. Attach a
job summary and package manifest or digest to the run evidence, with passing and
intended refusal output.

**Check the evidence.** A skipped required job leaves its matrix entry uncovered.
A successful build with a missing artifact digest leaves package identity unverified.
Keep local and hosted run claims scoped to the runners that executed them.

## E19 - Feature flag or configuration change

**Bind the claim.** Name the accepted on, off and default outcomes, the environment,
effective cohort, evaluation time and flag or ruleset version.

**Gather.** Read the approved before and after configuration and related audit events.
Use declared synthetic cohort inputs to evaluate on, off and default paths. Observe
the runtime result for each, such as the selected response variant. Capture the effective
runtime ruleset version for each trial or retain a digest-bound evaluation record that
identifies the ruleset used for that cohort. In the test fixture, confirm an incorrect
variant fails the assertion.

**Present.** Show a redacted config diff, audit-event link and expected versus observed
cohort outcomes. Link paired response captures, screenshots or traces and their receipts,
including each trial's effective version or evaluation record. Record rollout and reversal
observations separately when available.

**Check the evidence.** A ruleset diff alone leaves runtime behavior unverified.
A stale effective version fails the activation claim even when the variant matches.
Missing effective-version evidence, an unknown effective cohort or a missing default trial
leaves the affected claim inconclusive. Limit the result to the environment and evaluation time tested.

## E20 - Rollback, restore or recovery drill

**Bind the claim.** Name the approved drill target, initial and promised restored
version or snapshot, elapsed time limit and acceptable data loss, if applicable.

**Gather.** In the isolated environment named by the recipe, record the starting
version and fixture data watermark. Follow the approved runbook and time the steps to
verified readiness. Read back the restored version or watermark, run the health check
and compare sampled data with the expected record counts or checksums. For credited
integrity tests, preserve the assertion failure against a deliberately mismatched
fixture checksum.

**Present.** Link the runbook and drill receipt with timestamped execution logs,
pre/post identity and a reconciliation artifact. Report measured elapsed time and
data loss against their targets.

**Check the evidence.** A backup job, runbook or successful command without restored
service and integrity read-back leaves recovery unverified. Missing timing or
watermark evidence leaves its bound inconclusive. Results cover the exercised
environment and sample.
