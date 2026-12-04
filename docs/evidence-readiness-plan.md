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

Admission checks the frozen policy and check digests, run and receipt identities,
candidate snapshot, opened-run baseline, and the runner's recorded execution.
It recomputes the disposition using the stored native report. Attestations are
read from the supervisor runner state next to the lifecycle evidence store.
This provides the existing runner's filesystem and seat-lineage guarantees.
Deployments whose candidate process can write that state need stronger isolation
before they can treat those attestations as authenticated provenance.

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
