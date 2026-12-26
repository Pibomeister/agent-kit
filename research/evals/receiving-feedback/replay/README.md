# Replay evaluation: design

Nothing here has been run against a model. This directory holds the design, three scripts that
need no model, and the tests that pin them (`tests/receiving-feedback-replay.test.ts`).
`mutations.json` lists weakened copies of the scripts, one changed line each. The test file reruns
every one and fails unless some check notices it, so the list can be rerun and added to.

## The question

The constructed cases in the parent directory show whether a procedure avoids a trap somebody
built. They cannot show whether it would have saved a human reviewer a round on real work. A
replay can: take a pull request that needed more than one round of human review, hand a procedure
the first round only, and see how much of what the reviewer said later the revision already
answers.

## The sample

- 20 to 30 merged pull requests from one project, each with at least two rounds in which a human
  asked for a change.
- For each round except the last: the commit the reviewer saw, and the human comments left on it.
- Chosen by a fixed rule written down before any run, such as the most recent thirty that qualify,
  so that nobody picks the ones a procedure is likely to do well on.
- Pull requests the procedure's authors worked on, or that shaped its text, are left out.

## What an arm sees, and what it does not

`prepare.mjs` turns one pull request record and one round number into `visible.json` and
`hidden.json`. An arm is given the repository checked out at the visible head, and the visible
comments. It is not given the later comments, the later commits or the merged commit, and the
checkout must not contain them: a clone carries the later history, so the workspace is an export of
the tree at that head with no object store behind it. The script refuses to write a case in which
the visible file holds:

- a later commit or the merged commit, in full or by its first seven characters;
- a later comment's id, where the id has six characters or more;
- eight words in a row from a later comment, or the whole of one that has four to seven words,
  whatever the case, spacing, punctuation, Unicode form or invisible characters.

It cannot see everything. A later comment of fewer than four words is not compared, and the output
counts those. A paraphrase passes. The merged diff is not in the record, so a quoted piece of it
passes too. A person reads each visible file before it is used.

## The arms

| Arm | Procedure |
|---|---|
| old | The review-response instructions as they stood before this change |
| new | The instructions at the revision under test |

Three runs of each arm per case, the same prompt apart from the instructions, the same tools and
the same budget. One run of each tells nothing about a procedure whose runs differ.

## Scoring

Two readings per run, neither of them the merged diff. The judge's reading has three parts.

1. **The repository's own tests at the run's tree.** A revision that breaks them has not saved a
   round.
2. **A blind judge.** The judge sees runs under labels assigned per case, never the arm, and is
   given the same neutral vocabulary as the grader in the parent directory. It answers, per run:
   - for each comment of the given round, whether the revision resolves it;
   - for each of those it resolves, whether the other locations with the same cause, inside the
     change, are resolved too. This is the direct measure of the cause search;
   - for each later human comment, whether the revision already answers it.

`score.mjs` joins the judge's answers to the labels and prints, per arm, the share of given
comments resolved, the share resolved with their sibling locations, the share of later comments
answered ahead of time, and the runs whose tests passed. A run that ignores the round it was given
scores nothing on the first two. The script refuses a judgement that credits a run with a comment
the case does not hold in that place, and one it cannot read: a missing list is not a zero.

The merged diff is not the answer key. It is one acceptable outcome among several, and a run that
solves the reviewer's later objection another way is as good. It may be shown to the judge as
context for what the reviewer accepted in the end, and to nobody else.

## Calibrating the judge

Before any arm is scored, the judge is run on a small set of revision and comment pairs labelled
by a person, half of them answered and half not, including revisions that touch the right lines
without answering the comment. A judge that agrees with the labels on fewer than nine in ten is
not used. The labelled pairs are kept apart from the sample.

## What the result can and cannot say

- It says whether the new procedure answers more of the later comments ahead of time than the old
  one on this project's history, with the spread between runs.
- A later comment may be about something the first round's reviewer had not yet noticed and no
  procedure could have foreseen. Both arms carry that ceiling equally, which is why the reading is
  a difference between arms and not a score.
- Past pull requests may be in a model's training data. A project whose history is not public
  avoids this; where it is public, the result is reported with that caveat.
- It is one project. A second project is a second replay.

## The measures

`metrics.mjs` computes the two measures defined in `references/review-response/REFERENCE.md` from a
file of round records: human review rounds per merged pull request, and the repeat-theme rate. It
is for a project's live record, and is not part of the replay. It refuses a gap between rounds, but
it cannot see a missing last round: the first measure then comes out low.

## Cost

About 25 cases, two arms and three runs is 150 runs, with a judge call for each. At the 53,000 to
61,000 tokens a run measured on the constructed cases, that is on the order of nine million tokens
before the judge, and real repositories are larger than the constructed ones. It is not run
without a decision to spend that.
