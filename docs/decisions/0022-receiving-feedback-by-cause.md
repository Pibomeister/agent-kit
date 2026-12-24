# ADR-0022 — receiving-feedback: the cause is the unit of work

**Status:** Proposed. It becomes Accepted when the owner merges the change that adds it.
**Date:** 2026-12-23.
**Authority:** the owner's request of 2026-12-23 to add a skill named `receiving-feedback`, with the
design in `research/sources/receiving-feedback-research.md`.
**Prior art read:** ADR-0003, ADR-0013, ADR-0018, `policies/invocation.yaml`, `policies/limits.yaml`
`fix_cycles`, `skills/receiving-review/`, `protocols/apply-findings/PROTOCOL.md`, and the two pinned
donors the research note read: superpowers `receiving-code-review` and `systematic-debugging`, and
compound-engineering `ce-resolve-pr-feedback`.

## Context

An agent that receives review comments tends to answer each comment with a local patch. A reviewer
flags one occurrence, the patch fixes that line, and the sibling occurrences come back in the next
round. A structural complaint gets a narrow edit, and later rounds land more small patches on code a
structural fix would have replaced. A mistaken complaint still gets an edit, because an edit closes
the thread. A loop that runs until a reviewer reports nothing has no natural end.

The catalog had two neighbours and neither covers this. `receiving-review` assesses threads on a
pull request and replies or resolves under grants. It writes no code: an accepted item leaves it for
"the lane that holds write authority". The apply-findings protocol is that lane inside a review run,
and it applies one accepted finding at a time inside the finding's own scope. Feedback that reaches
an author outside a review run, such as a human reviewer's round on a pull request, had no skill
that said how to revise the change.

## Decision

Add `receiving-feedback`, a model-invoked standalone skill in the `core` profile.

1. **The unit of work is the cause.** Every comment gets a row in a verdict table before any edit:
   verdict, evidence, cause or `isolated`, and the other locations with the same cause. Rows that
   share a cause are merged, and each cause gets one change: a patch, a refactor behind pinning
   tests, or a restart from base that needs the human's approval.
2. **The diagnosed cause sets the scope.** The cause is fixed everywhere in code the change adds or
   modifies. The same cause outside that code is listed for the human and not edited.
3. **Evidence has to be able to fail.** A test offered as evidence for a fix is run without the fix
   and seen red. A pinning test is seen to fail when the behavior it pins is broken.
4. **One independent re-review, one corrective pass.** An independent reviewer context judges the
   full diff against the table and the causes of earlier rounds. The author then makes one
   corrective pass for the important findings and stops. The reviewer context checks that delta
   once, and nothing is edited after it. A corrective fix it did not confirm is reported as fixed
   and not independently verified, and the run is not complete: the author closes nothing
   (ruling `closure-requires-independent-verification`).
5. **The stop is resolved findings, not zero findings.** The run is complete when every valid or
   partly valid comment and every important finding is fixed or declined with a stated reason.
   The filter for importance applies to what the re-review returns, not to the round's own
   comments: a valid structural or quality objection is never dropped as unimportant.
6. **A repeated cause is a design decision.** When a later round raises a valid, non-isolated cause
   that an earlier table already holds, the run makes no edit that cause affects and takes the
   design to the human. Rows it does not touch go on.
7. **Replies are drafted, never posted.** The skill has no remote side effect. Posting a reply and
   resolving a thread stay with `receiving-review` under its grants, or with the human.

The skill is model-invoked because the author of a change is the one who holds the feedback and the
write authority, and a typed command would add a wait and no safety. The gates that protect the
work do not depend on who started it: a comment confers no authority, the re-review seat is never
the author, and the author closes nothing.

## What does not change

- The invocation law. The skill is model-invoked, starts no user-invoked skill and exposes no phase
  operation.
- `receiving-review`. It keeps assessment, replies and thread resolution, and still writes no code.
- The apply-findings protocol and the review loop of ADR-0018. Findings accepted inside an open
  review run are applied by that run's own fix cycle under its own caps. This skill opens no second
  loop beside it.
- `policies/limits.yaml`. One corrective pass is inside the `fix_cycles` cap, not a new cap.

## Alternatives rejected

- **Extend `receiving-review` to write code.** Rejected. Its contract separates judging from
  writing so that a reply grant never becomes a write grant, and its human start would then gate a
  revision the author already has authority to make.
- **Change apply-findings to group by cause.** Rejected for this change. The protocol is bound to
  the per-finding closure rules of the review loop. Whether that loop should also group by cause is
  a separate question, left open below.
- **Post replies from this skill.** Rejected. A reply is a remote effect that needs a grant, an
  idempotency key and a read-back, and `receiving-review` already carries those.
- **Loop until the reviewer finds nothing.** Rejected. A reviewer asked for gaps reports some in
  sound work, so that loop does not end.
- **Fix the cause wherever it occurs.** Rejected. A diff wider than the change under review is an
  unreviewed rewrite.

## Consequences and limits

- The procedure is untested as a whole. The research note says so, and marks which of its sources
  it read in full and which only in excerpt. The contract cases under `evals/receiving-feedback/`
  declare the behavior, and no live run has scored those. `research/evals/receiving-feedback/`
  holds a separate behavioral set with a few single runs per case; its README says what they do
  and do not show.
- No source measures how accurately an agent groups comments by cause. `isolated` is an allowed
  cause so that an agent is not pushed to invent a shared one.
- On hosts that cannot attest an independent context the re-review is host-unattested, and where no
  such context exists the run returns `needs-input` with the re-review `unavailable`.
- Open question for the owner: whether the review loop's own fix cycle should adopt cause grouping.
