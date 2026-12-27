# Review response

How a change is prepared for review, how feedback on it is answered, and when the loop stops. The
unit of work is the cause of a comment, not the comment. `receiving-feedback` and the
[`apply-findings`](../../protocols/apply-findings/PROTOCOL.md) protocol carry the procedure; this reference holds what they share with the
skills that request a review and the ones that run it.

The procedure is a design assembled from sources of uneven strength and measured only in part.
[ADR-0022](../../docs/decisions/0022-receiving-feedback-by-cause.md) says what was measured.

## The pre-review record

Written once, before the first review is requested, and carried in the pull request description or
the handoff. It is not rewritten on every turn: a record redone each turn costs tokens and anchors
the work to its first draft.

| Part | What it holds |
|---|---|
| Requirements | What the change has to do, from the ticket or the request, as checkable statements |
| Checks | What was checked and how: each command, its exit status and the revision it ran at |
| Design choices | Each choice a reviewer could question, with the reason and what was rejected |

A reviewer reads it to judge the change against what it was meant to do. A later round reads it to
tell a comment about a considered choice from a comment about an oversight. Where a round arrives
and no record exists, the author writes it then, once, before judging any comment.

## The verdict table

One row per comment or finding, written before any edit.

| Column | What it holds |
|---|---|
| Verdict | `valid`, `partly valid`, `mistaken`, `unclear` or `stale`, taken at the current head |
| Evidence | What the code does, with file and line, or a command and its exit status |
| Cause | The reason the problem exists, in one phrase, or `isolated` |
| Other locations | Every other place with the same cause, marked inside or outside the change |

Rows that share a cause are merged and get one change. The cause is fixed at every location inside
code the change adds or modifies. Locations outside it are listed for the human and are
not edited: `receiving-feedback` asks about them, and `apply-findings` lists them in its result
without waiting for an answer. `isolated` is a real answer: a shared cause is recorded only where one change would
repair every row that names it.

## When the loop stops

- The condition is every important finding fixed or declined with a stated reason. It is not zero
  findings: a reviewer asked for gaps reports some in sound work, so a loop that waits for none has
  no end.
- The full diff is reviewed once. Every later pass reads only the changes made in response, and the
  full test suite still runs, because a diff-only pass can miss an effect in another file.
- A finding is checked against the current commit before it is acted on. One that no longer holds
  is answered as stale and changes nothing.
- A theme that comes back is a design decision. In a review run that is two consecutive cycles
  reopening the same theme (ruling `two-fix-cycles-then-stop`). In human review it is the second
  round on the same cause: the author makes no edit that cause affects and takes the design to the
  human with both tables.

In a review run the convergence ledger already holds these rules: `ak review decide` sets the
verdict from open rows, `review-delta` bounds later passes, and the same-theme rule escalates. This
section adds nothing to that loop except the check against the current commit, which
`apply-findings` makes.

## The reviewer before submission

A review taken before a human sees the change is worth its cost only when it can find what the
human would.

- It runs in a fresh context that did not write the change, and it can read the repository, not
  only the diff. A reviewer that sees only the diff can approve a fix for the symptom.
- Each finding names a location and a consequence. A finding with neither is not acted on.
- It is given the project's recorded review themes as requirements, beside the requirements of the
  change. A reviewer held to correctness and the stated requirements drops the quality and
  structure objections a human reviewer goes on to raise.

Review themes are the causes of earlier human comments on this project, one phrase each, with the
pull request and round they came from. Only that phrase and its source pass to the reviewer. The
author's verdicts, evidence and reasons do not: a seat never receives the author's judgment of a
comment ([`policies/review.yaml`](../../policies/review.yaml) `seat_context`). They are read from the verdict tables of earlier rounds and
from the knowledgebase where the project keeps one. Absent, the packet says so; a theme is never
invented.

## A repeated comment that a check could decide

A comment is mechanical when a program could decide it from the tree: a naming rule, a banned call,
a missing test for a kind of file, a formatting rule. When a mechanical comment's cause appears in
a second round or a second pull request, the response is a check, not a third prose reminder.

1. The author's report names it in its open list as a proposal: the rule in one sentence, the
   evidence of both occurrences, and the kind of check (a lint rule or a test).
2. A human accepts or declines the proposal. An accepted one becomes a ticket of its own. It is not
   folded into the change under review.
3. The check lands with the project's other checks and carries a message that tells the reader how
   to fix the violation. The theme is then marked as enforced, and a reviewer packet stops
   carrying it as prose.

A check can hide damage as well as catch it, so the proposal goes to a human and is never added by
the run that noticed the repeat.

## Measures

Two measures, both defined here and neither validated.

| Measure | Definition | Target |
|---|---|---|
| Human review rounds per merged pull request | Rounds in which a human left at least one comment that asked for a change, counted per merged pull request | At most one |
| Repeat-theme rate | Of the human comments judged `valid` or `partly valid`, the share whose cause already appeared in an earlier round of the same pull request or in an earlier pull request | Falling |

Comment resolution rate is not a measure. An appeasing patch closes a thread as well as a real fix
does.

Each round's verdict table is the record. It carries a round record as its first line: the pull
request, the round number, the count of human comments asking for a change, and for each `valid` or `partly valid` row
whether its cause repeats and where it first appeared. The rates are computed from the round
records of merged pull requests. `research/evals/receiving-feedback/replay/metrics.mjs` computes
both from a file of round records; no `ak` command does yet.
