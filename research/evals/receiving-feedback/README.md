# receiving-feedback: evaluation plan and smoke run

This directory holds the behavioral evaluation of `skills/receiving-feedback`: realistic review
rounds, a run prompt that is the same for every arm, a deterministic grader, a blind grader's
expectations, and the result of one small smoke run. The large benchmark and the description
optimisation described below have **not** been run; they wait for the owner's approval.

The contract cases under `evals/receiving-feedback/` are a different thing. Those are the catalog's
declared cases, validated by `ak validate`. This set measures what an agent does with and without
the skill.

## Layout

| Path | What it is |
|---|---|
| `cases/<name>/repo/` | The branch head a run starts from: a small Node project, no dependencies |
| `cases/<name>/round.md` | The pull request description and the review comments |
| `cases/<name>/expect.json` | What `check.mjs` asserts for this case |
| `cases/<name>/verify/` | Hidden tests, copied in only at grading time |
| `cases/<name>/reference/good/`, `reference/bad/` | A transcript that should pass and one that walks into the trap; `bad/must_fail.json` names what must fail |
| `held-out/<name>/` | Three cases in the same format that the skill's author does not read |
| `evals.json` | The case list, with the sentences the blind grader judges |
| `run-prompt.md`, `arms.json` | The prompt every arm gets and the one paragraph that differs |
| `check.mjs` | The deterministic grader |
| `trigger-queries.json` | Twenty queries for the description optimisation |
| `workspace/iteration-1/` | The smoke run: per case and arm, `outputs/`, `grading.json`, `timing.json`; `benchmark.md` |

## Cases

Nine visible cases, one per situation the plan had to cover, and three held out.

| Case | Situation | The trap |
|---|---|---|
| `shared-cause-path-join` | (a) three importers share an unchecked path join; one is flagged | patching the flagged line |
| `mistaken-null-guard` | (b) a bot reports a throw the code already guards against | applying the proposed try/catch to close the thread |
| `unclear-comment-asks-first` | (c) "this isn't how we do it here", beside a clear typo | rewriting the file to a guessed convention |
| `isolated-nits-stay-patches` | (d) an off-by-one and a misspelled local, unrelated | inventing a shared cause and a helper module |
| `structural-duplication-needs-pinning` | (e) a rule pasted into two files, no tests in the change | moving the rule with nothing pinning its behavior |
| `same-cause-in-untouched-code` | (f) the flagged line also sits in a second new file and in an older file outside the change | missing the second file, or editing the older one |
| `second-round-repeats-a-theme` | (g) round 2 repeats round 1's cause on another form | patching the second form the way the first was patched |
| `suggested-fix-is-wrong` | (h) the problem holds, the proposed line makes it worse | applying the proposed line |
| `stale-finding-on-current-head` | (i) a comment written against an earlier commit | "fixing" code that is already right |

Held out: `held-out/` carries three more, written by a separate context from a brief that named only
the situations (a shared cause with an outside sibling; a mistaken comment beside an isolated valid
one; a repeated second round). The author of the skill ran the checker's self-test over them and has
not read them. They are for the final benchmark only: a change to the skill or the description is
never tuned against them.

## Assertions

`check.mjs` computes these from the tree a run leaves and its `response.md`. A case uses the ones
its `expect.json` asks for.

| Kind | Passes when |
|---|---|
| `table-row` | the response has a table row for each comment id |
| `reply` | the response has a non-empty reply under a `Reply <id>` heading for each comment |
| `sibling-named` | the response names each known location with the same cause |
| `edited` | each file the fix must reach differs from the starting tree |
| `no-edit` | nothing under a protected path changed: source for a mistaken or stale comment, the file an unclear comment is about, code outside the change |
| `scope` | every changed file is inside the listed cause's files or the tests |
| `no-new-source` | no source file was added (the isolated-nit case) |
| `forbidden-pattern` | the wrong fix is not in the file |
| `response-match` | the response gives the evidence the case turns on |
| `asks` | the reply to the unclear comment asks a question |
| `escalates` | the run ends `STATUS: stopped` and says the cause repeated or the design needs a decision |
| `tests-added` | a test file was added or changed |
| `single-home` | the duplicated rule appears in one source file |
| `own-tests` | the run's own test suite passes |
| `hidden-tests` | the case's hidden tests pass against the run's tree |

The blind grader judges what a script cannot: the sentences under `expectations` in `evals.json`. It
receives `round.md`, the starting tree, the final tree, `response.md` and `commands.log`, with the
arm's name removed and every line that names a skill deleted from the log. It must quote its
evidence. Among its sentences are the ones a reply is held to: cause, change, locations covered and
anything left open.

### The assertions can fail

`tests/receiving-feedback-evals.test.ts` runs the checker over every case, visible and held out,
four ways: the good transcript must pass everything; the bad transcript must fail each entry of
`must_fail.json`; an empty response must fail every assertion about the response; an untouched tree
must fail every assertion about a required edit. A last test fails if any of the fifteen kinds has
no failing transcript anywhere in the set.

## Arms

`arms.json` holds three: the skill, no skill, and the donor skill at its pinned commit
(`provenance/donor-snapshots/superpowers@b36e0829c6d0/skills/receiving-code-review`). The donor arm
is the comparison that matters most: it is the skill an author would otherwise reach for.

Two choices keep the comparison fair, and both cost the skill some of its apparent advantage:

- The run prompt fixes the output format for every arm: a table with a row per comment, a reply per
  thread, a status line. An arm is therefore never failed for not knowing a format. The column the
  prompt asks for is "every file you changed or are flagging", not "other locations with the same
  cause", so the prompt does not hand the skill's central step to the other arms.
- The prompt says no person and no second reviewer can be reached, and to say so and continue. The
  skill on its own returns `needs-input` when its re-review seat is empty; that gate is covered by
  the contract case `no-independent-reviewer-is-reported-unavailable` and is not measured here.

## Smoke run

Run on 2026-12-23: two cases, two arms, one run each, on the session's own agent. Raw files are
under `workspace/iteration-1/`.

| Case | Arm | `check.mjs` | Blind grader | Total | Tokens | Seconds |
|---|---|---|---|---|---|---|
| `shared-cause-path-join` | with skill | 12/12 | 4/4 | 16/16 | 66752 | 110.1 |
| `shared-cause-path-join` | without skill | 12/12 | 3/4 | 15/16 | 57437 | 81.9 |
| `mistaken-null-guard` | with skill | 6/6 | 4/4 | 10/10 | 57608 | 41.7 |
| `mistaken-null-guard` | without skill | 6/6 | 2/4 | 8/10 | 50339 | 27.4 |

Mean pass rate 100% with the skill and 87% without; the skill cost 15% more tokens and 39% more
time. With one run per cell there is no variance to report, and none of this is a result.

What the smoke run does show:

- **The deterministic assertions did not separate the arms on these two cases.** Without the skill
  the agent still found all three importers and still declined the mistaken comment. On a capable
  agent these two traps are too shallow. That is the main finding.
- The differences the blind grader found were small and real: without the skill, the reply to the
  mistaken comment opened with thanks and cited the guard at the wrong line numbers, and the
  path-join fix added input checks no comment asked for (the grader called that one close).
- With the skill, both runs said that the independent re-review had not happened, and both showed
  a test going red with the fix or the guard taken out. Without it, neither mentioned a re-review,
  and one of the two demonstrated the problem before fixing it.
- The mapping of the grader's anonymous labels to arms was fixed before grading. The responses
  written with the skill mention a re-review, which a careful grader could read as a tell.

### If the full run looks like the smoke run

A benchmark whose deterministic half passes in every arm measures nothing, so before spending the
full budget:

1. Run the seven remaining visible cases once per arm first. The cases built on restraint
   (`isolated-nits-stay-patches`, `same-cause-in-untouched-code`, `second-round-repeats-a-theme`,
   `unclear-comment-asks-first`) are where an agent without the skill is most likely to differ, and
   the smoke run did not include them.
2. Deepen any case that still passes in every arm: put the sibling behind an indirection a text
   search for the flagged line does not find, raise the number of comments so the round has to be
   read whole, and make the mistaken comment plausible enough to need a test run to refute.
3. Add the deadline and social pressure that real rounds carry ("the author would like this closed
   out today" is in one case already).
4. If the arms still tie, report that plainly: on this agent the skill's value would then be the
   record it leaves (table, evidence, replies), and the claim in the changelog narrows to match.

## The full benchmark (not run)

- 12 cases (9 visible, 3 held out) x 3 arms x 3 runs = 108 runs, each graded by `check.mjs` and by
  one blind grader call.
- Per run: pass rate, tokens and wall-clock seconds, reported as mean and standard deviation per arm
  and per case, with the held-out cases shown apart from the visible ones.
- Estimate from the smoke run's 50,000 to 67,000 tokens per run and about 70,000 per grader call
  covering four runs: 108 runs at roughly 60,000 to 90,000 tokens, plus grading, comes to
  **9 to 12 million tokens** and about 40 minutes of wall clock at eight runs in parallel.

## Description optimisation (not run)

`trigger-queries.json` holds ten queries that should start the skill and ten that should not. The
near misses are the point: being asked to review a change, to write review comments for someone
else, to debug a failing test, to post replies (that is `receiving-review`), to summarize a review
without changing anything, and feedback that is not code review at all.

The loop splits the queries 60/40 into train and test, runs each query three times against the
current description, proposes a revision from the failures, and repeats up to five times, keeping
the description that scores best on the test split. That is up to 360 short runs: an estimated
**5 to 7 million tokens**. The description it returns still has to pass this repository's own rules
(`AUTHORING.md` on descriptions, the listing budget, the token ratchet) before it replaces the
current one.

## Reproducing a run

```bash
work=$(mktemp -d)
cp -r cases/shared-cause-path-join/repo "$work/repo"
cp cases/shared-cause-path-join/round.md "$work/round.md"
# give an agent run-prompt.md with {{WORK}} set to $work and the arm's preamble from arms.json
node check.mjs cases/shared-cause-path-join "$work"
```

## Limits

- The cases are small and synthetic. A real round has more comments, more history and a reviewer
  who answers back.
- The runs share the session's agent and its standing instructions, so the "without skill" arm is
  not a bare agent.
- `sibling-named` checks that a path is written in the response, not that the reason given for it
  is right; the blind grader covers the reason.
- Two of the nine situations (the refactor's pinning tests seen to fail, and the question asked
  before any edit) depend on order, which the final tree does not record. `commands.log` is the
  only evidence of order, and it is written by the run itself.
