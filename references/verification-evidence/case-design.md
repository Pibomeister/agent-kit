# Case design

Load this file when a change touches a decision, a state transition, an evidence
projection, or a repeated finding. Ordinary copy edits stay idle. Off mode
leaves this file unread.

The independent table owns expected outcomes. Do not reuse a production
normalizer, classifier or formatter to decide what is correct. Accepted intent
must resolve through semantic validation. A copied implementation rule, an
unapproved link, a proposed-only property and an unresolved reference cannot
satisfy it.

## Family

For each admitted property, generate a deterministic cross before any random
sample:

1. The reported example.
2. Meaning-preserving labels for the same referent.
3. A valid neighbor that must still succeed.
4. A recovery that names the valid target explicitly.
5. The same operation after the fixture changes to make the refused target legal.
6. Prohibited effects (writes, calls) on the refuse path.

Reject an empty or entirely filtered mandatory cell. A polished explanation
with no executable counterexample is incomplete. Use `src/semantic-cases/family.ts`
and the project's `fast-check` for shrinking. Shrink only while the
precondition and failure signature hold. Save the concrete input with the seed,
path, dependency version and fixture digest.

## Verification

Implementation tests use the public API. One paired regression uses the
existing protected runner: named `setup`, `reproduction` and `neighbor`
results, a supervisor-owned version-3 oracle, and distinct private readback
paths. A candidate printing success is not a trusted verdict. The runner reads
regular files in an isolated export. A transient API response or Vitest stdout
cannot become a version-3 observation.

Shadow mode records the family as a run artifact and does not change a closure
decision. It cannot satisfy a missing required check. On-mode safeguards and
frozen obligations stay with the existing policy. There is no project-wide
enablement in this file.

## Review packet

One packet per distinct violated rule and effect. Include property id, intent
status, surface, precondition, base and transformed inputs, expected and
observed outcomes, prior and candidate SHAs, novelty
(`new-regression`, `pre-existing-gap`, `disputed-requirement`, `faulty-oracle`,
`inconclusive-execution`), the exact replay command and evidence references.
Keep raw artifacts behind the summary.

Retain confirmed reusable patterns through `compound` under its own authority.
