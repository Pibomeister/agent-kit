# ADR-0022 — review response: the cause is the unit of work

**Status:** Proposed. It becomes Accepted when the owner merges the change that adds it.
**Date:** 2026-12-23.
**Authority:** the owner's request of 2026-12-23 to add a skill named `receiving-feedback`, with the
design in `research/sources/receiving-feedback-research.md`, and the owner's instruction of
2026-12-24 that the same note improve the review-response harness and not only add one skill, with
cause grouping kept.
**Prior art read:** ADR-0003, ADR-0013, ADR-0018, [`policies/invocation.yaml`](../../policies/invocation.yaml), [`policies/limits.yaml`](../../policies/limits.yaml)
`fix_cycles`, `skills/receiving-review/`, [`protocols/apply-findings/PROTOCOL.md`](../../protocols/apply-findings/PROTOCOL.md), and the two pinned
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
4. **One independent re-review where a reviewer context exists, one corrective pass.** An
   independent reviewer context judges the full diff against the table and the causes of earlier
   rounds. The author then makes one corrective pass for the important findings and stops. The
   reviewer context checks that delta once, and nothing is edited after it. A corrective fix it
   did not confirm is reported as fixed and not independently verified, and the run is not
   complete: the author closes nothing (ruling `closure-requires-independent-verification`). Where
   no reviewer context exists the run says that no re-review happened and finishes; the author's
   own re-read is never reported as one.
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

## The review-response harness

The same note changes five other places, so that the skill is not the only part of the catalog that
knows the cause is the unit. The shared text is one reference, `references/review-response/`, which
`receiving-feedback` and `super-ship` load and that `apply-findings` and the `super-review` panel
reference link.

1. **A pre-review record, written once.** Requirements, what was checked and how, and design
   choices with reasons. The pull request description that `super-ship` writes carries it, after the disclosure
   where the unattended policy requires one; that is where an agent requests human review, and `receiving-feedback` writes it only where it is
   absent. It is not rewritten every turn.
2. **The stop rule.** The reference states it for every review loop: every important finding fixed
   or declined with a stated reason, the full diff reviewed once and deltas after, findings checked
   against the current commit, and a theme that returns taken to the human. No text in the catalog
   said "until no findings remain"; the convergence ledger of ADR-0018 already stopped on a
   repeated theme and on the cycle cap. What was missing was the check against the current commit
   inside the review loop, and `apply-findings` now makes it.
3. **`apply-findings` groups by cause.** It records a cause and the other locations for each
   eligible finding, merges findings that share a cause, makes one change per cause inside code the
   change under review adds or modifies, and lists the locations outside it for the human. A
   finding's authorization covers its cause's locations inside the change, and its receipt lists
   them. The cap is unchanged: a cause reopened once is fixed in the second cycle, and one that
   both cycles reopened is named at the cap as the design question (ruling
   `two-fix-cycles-then-stop`). One verification receipt per finding and independent closure are
   unchanged.
4. **The reviewer before submission is given the project's recorded review themes as
   requirements.** `super-review` already convenes fresh contexts that read the repository and
   whose findings need a location and a consequence. Its panel reference now says that the packet
   for a change bound for human review also carries those themes. The skill body is locked to a
   reviewed golden and is not changed. Themes come from the project's record and are never invented.
5. **A repeated mechanical comment becomes a proposed check.** When a comment a program could
   decide repeats, the author's report proposes a lint rule or test to the human. An accepted one is
   a ticket of its own and lands with a message that says how to fix the violation. The run that
   noticed the repeat never adds it, because a check can hide damage as well as catch it.
6. **Two measures, and where they are recorded.** Human review rounds per merged pull request, with
   a target of at most one, and the repeat-theme rate. Each round's verdict table opens with a
   round record, and `research/evals/receiving-feedback/replay/metrics.mjs` computes both from
   those. Comment resolution rate is not used: an appeasing patch closes a thread too.
7. **A replay evaluation, designed and not run.** `research/evals/receiving-feedback/replay/`
   holds the design for replaying 20 to 30 past pull requests with later comments hidden, the old
   procedure against the new and a blind judge, and the scripts that prepare a blinded case and
   score a judgement. The score reads the given round, its sibling locations and the later comments.
   The scripts' tests rerun a committed list of 70 weakened copies and require each to be noticed.
   No replay has been paid for.

## What does not change

- The invocation law. The skill is model-invoked, starts no user-invoked skill and exposes no phase
  operation.
- `receiving-review`. It keeps assessment, replies and thread resolution, and still writes no code.
- The review loop of ADR-0018 and its caps. Findings accepted inside an open review run are still
  applied by that run's own fix cycle, and this skill opens no second loop beside it. The
  apply-findings protocol keeps its authorization, receipt and closure rules; what it gains is in
  the section above.
- [`policies/limits.yaml`](../../policies/limits.yaml). One corrective pass is inside the `fix_cycles` cap, not a new cap.

## Alternatives rejected

- **Extend `receiving-review` to write code.** Rejected. Its contract separates judging from
  writing so that a reply grant never becomes a write grant, and its human start would then gate a
  revision the author already has authority to make.
- **Leave apply-findings applying one finding at a time.** This was the first position of this
  record, with the question left open. The owner closed it on 2026-12-24: the protocol groups by
  cause. Closure stays per finding, so the review loop's rules are untouched.
- **Shorten the skill to its stop rules and drop cause grouping.** Considered after the variance
  check below, because the skill costs tokens on cases it does not change. Withdrawn by the owner:
  grouping is kept by the owner's decision. It has shown no measured benefit yet: both
  separations came from stopping for a person, and the one case built around grouping tied.
- **Require the re-review and return `needs-input` without it.** This was the first form of
  decision 4. Replaced: a host with no second context would never complete a round, and saying
  plainly that no re-review happened loses nothing a blocked run would have kept.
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
  holds a separate behavioral set; its README says what the runs do and do not show.
- A variance check ran three runs per arm on four of those cases. On the two cases where the skill
  had separated from no skill, it did so in three runs of three: 7 of 7 assertions against 5 of 7,
  and 14 of 14 against 10 of 14. On the two cases that had tied, the scripted result was 20 of 20
  for both arms on one and 11 of 11 against 9 of 11 on the other, where the difference was a
  one-line comment added to a protected file and is not counted as a separation. The skill cost
  13% more tokens and 18% more time over the four cases. That is twelve runs per arm on four
  constructed cases, measured on the skill text before the re-review became conditional; the
  text has not been measured since.
- The harness changes outside the skill are unmeasured. The replay is the test that would measure
  them, and it has not been run.
- No source measures how accurately an agent groups comments by cause. `isolated` is an allowed
  cause so that an agent is not pushed to invent a shared one.
- Where no independent reviewer context exists the report says that no re-review happened. The
  skill does not say how a host attests the context it does supply.
- No `ak` command computes the two measures, and nothing validates a round record. A project that
  wants the figures keeps its round records and runs the script.
- Nothing in the catalog writes the project's review themes. The reviewer is given them where the
  project's record holds them, and that record is filled by a human or by `compound`.
