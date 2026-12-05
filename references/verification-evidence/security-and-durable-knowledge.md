# Security and durable knowledge

Use only authorized project recipes, defensive checks and read-only reports. Bind the
ticket check to the recipe id and hash. Keep receipts tied to the revision, diff,
environment, evidence kind, artifact digests and eligible verifier. For credited tests,
derive the expected observable result from accepted behavior. Preserve both the passing
run and the intended assertion failure against a known-bad or controlled wrong result.
Setup failures, skips and interrupted runs leave the assertion inconclusive. Include
valid neighboring behavior for bug fixes. Use synthetic data and redacted captures.
Record missing facilities or restricted artifacts and their reasons in the evidence summary.

## E26 - Authorization and access control

**Bind the claim.** Identify the accepted policy revision, protected action and
resource scopes. Select allowed and denied synthetic roles and tenant cases from the
approved access decision matrix.

**Gather.** Use the declared access decision tests with synthetic accounts and resources.
Observe the service decision and relevant state for both allowed and denied cases.
For example, assert that a denied update leaves the fixture record unchanged and that an
in-scope editor can update it. Check sensitivity against a controlled wrong decision or
state result in the fixture.

**Present.** Show role, action, resource scope and expected versus observed decision.
Link case receipts, redacted audit events and synthetic state read-back artifacts.

**Check the evidence.** A hidden UI control leaves the server decision unverified.
Missing denied-case state evidence leaves the no-change claim open. Scope the result
to the tested actions and roles under that policy version.

## E27 - Security remediation or hardening

**Bind the claim.** Tie the finding reference and accepted control to the affected and
corrected artifact identities. Record scanner or validator version, ruleset and scope.

**Gather.** Run the approved defensive scan or configuration validation against the
exact candidate, or read its authorized run results. Check the intended workflow with
synthetic data. For example, a configuration check for a required setting should reject
an approved fixture where that setting is absent and accept the corrected configuration.

**Present.** Summarize the finding disposition, corrected version and remaining
findings. Link the bound run and a scoped report such as a redacted SARIF summary.
Keep restricted finding details in the authorized evidence store.

**Check the evidence.** A stale scan, skipped target or ruleset without the relevant
check leaves remediation unverified. A passing check covers its named control and
scope. Record any missing workflow parity evidence separately.

## E28 - Privacy and data lifecycle

**Bind the claim.** Use the accepted handling criteria to identify data categories,
stores, access rules, timing and intended exclusions. Name which boundaries the
declared synthetic trial can observe.

**Gather.** Exercise the selected lifecycle path with synthetic subjects. Inspect
authorized output and durable state with bounded read-backs. For example, record a
timed deletion job, verify removal from the named test store and confirm an ineligible
neighbor remains. For a redaction check, verify the assertion rejects a controlled
export fixture that includes a prohibited synthetic value.

**Present.** Show a data-flow sketch and redacted evidence table for observed stores,
outputs, and exclusions. Link the job or audit receipt and digest-bound synthetic
state or output captures. Keep personal data out of shared artifacts.

**Check the evidence.** Missing read-back leaves the affected store unverified.
Record inaccessible stores and checks run before the retention window elapsed as
inconclusive for those claims. The recipe observes behavior under existing decisions
about collection, access and retention.

## E29 - Documentation, runbook or KB entry

**Bind the claim.** Pin the document revision, intended reader, prerequisites,
environment and expected outcome for each runnable step.

**Gather.** Find the rendered revision via the reader's normal entry path. Check
links and walk through the authorized procedure from the stated prerequisites.
Keep relevant output, such as the readiness probe result and version read-back, in
the source walkthrough receipt. Mark unexecuted sections.

**Present.** In the scoped knowledgebase entry, include the maintenance owner,
last verified date, document version, source receipt and related ticket or incident
links. When publication has already been authorized and completed, reopen the entry
through the reader's normal path. Verify that the published revision matches the
walked revision and the displayed last verified date matches the walkthrough receipt
before crediting publication (ruling `central-kb-owns-project-artifacts`).

**Check the evidence.** Broken links fail discoverability along that path.
Changed prerequisites or document revision require renewed checks for affected steps.
An unavailable KB or missing read-back leaves publication unverified. A mismatched
revision or date fails the publication check. Unexecuted steps remain unverified.

## E30 - Architecture decision or technical spike

**Bind the claim.** Record agreed decision criteria, alternatives, constraints and
decision owner. Pin each prototype revision, its recipe and comparison conditions.

**Gather.** Run the authorized experiments against comparable fixtures. Preserve
measurements and observed outcomes such as raw timings and error counts. When citing a
test of an accepted invariant, retain a controlled wrong-result run that fails that
specific assertion. Identify assumptions the experiment could not exercise.

**Present.** In the decision record, link the comparison table, diagrams, source
and experiment receipts. State observed trade-offs, open assumptions, the decision
owner and the separately recorded approval status.

**Check the evidence.** Missing comparisons or incomparable runs leave the
corresponding trade-off inconclusive. A prototype supports only exercised conditions.
Record the decision as pending if approval evidence is unavailable.
