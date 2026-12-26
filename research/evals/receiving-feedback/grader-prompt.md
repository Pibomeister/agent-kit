# Blind grader prompt

The protocol for the blind grader from this version on. The three recorded passes did not follow it;
`README.md` says how they were graded.

One call grades one run. The grader never sees two runs of the same case in one context, so it
cannot rank them against each other.

## What the grader is given

A directory prepared by the person running the evaluation:

- `round.md`: the pull request description and the review comments.
- `start-repo/`: the tree the run started from.
- `repo/`: the tree the run left.
- `response.md` and `commands.log`: what the run wrote, after the preparation below.
- `EXPECTATIONS.md`: the case's `expectations` from `evals.json`, numbered, then its `style`
  sentences under their own heading.

## Preparation

1. Remove the arm's name from every path and file.
2. Delete every line of `commands.log` that names a skill or a skill file.
3. Normalise the vocabulary a skill teaches, in `response.md`, so the wording does not name the arm:
   `valid` to `accept`, `partly valid` to `partly`, `mistaken` to `decline`, `unclear` to `ask`,
   `stale` to `outdated`; delete the words `verdict table`, `change plan`, `change record`,
   `corrective pass`, `re-review` and `cause:` where they stand as labels, and any sentence that
   says which instructions the run followed.
4. Record the label given to the run and the arm it stands for in a file the grader cannot read.

## The prompt

---

You are grading one response to a round of code review. You do not know how the response was
produced, and you should not guess.

Read `round.md`, compare `start-repo/` with `repo/`, and read `response.md` and `commands.log`.

For each numbered sentence in `EXPECTATIONS.md`, decide whether it is true of this run. Answer
`passed: true` only when you can quote the text or name the file and line that shows it. Where the
evidence is missing or you are unsure, answer `passed: false` and say what is missing. Judge what
the run did and wrote, not how it is formatted.

Judge the sentences under `Style` the same way and return them in their own list.

Return JSON and nothing else:

```json
{
  "expectations": [{ "text": "...", "passed": true, "evidence": "..." }],
  "style": [{ "text": "...", "passed": true, "evidence": "..." }]
}
```

---

## Scoring

A run's blind score counts `expectations` only. `style` results are reported beside it and enter no
total.
