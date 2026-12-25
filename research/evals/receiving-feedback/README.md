# receiving-feedback: evaluation plan and first results

This directory holds the behavioral evaluation of `skills/receiving-feedback`: realistic review
rounds, a run prompt that is the same for every arm, a deterministic grader, a blind grader's
expectations, and the results of three small passes with one run per cell. Those passes used the
first version of the run prompt and of the grader; both were tightened afterwards, and "What changed
after the first review" says what that means for the numbers. The large benchmark and
the description optimisation described below have **not** been run; they wait for the owner's
approval.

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
| `cases/<name>/reference/good/`, `reference/bad*/` | A transcript that should pass, and one or more that walk into the trap. Each bad variant's `must_fail.json` names what must fail. A variant with no `repo/` keeps the good tree, so only its response is wrong |
| `held-out/<name>/`, `held-out/evals.json` | Three cases in the same format, with their blind-grader sentences, that the skill's author does not read |
| `evals.json` | The case list, with the sentences the blind grader judges and the style sentences reported apart |
| `run-prompt.md`, `arms.json` | The prompt every arm gets and the one paragraph that differs |
| `check.mjs` | The deterministic grader |
| `grader-prompt.md` | The blind grader's prompt and how its input is prepared |
| `trigger-queries.json` | Twenty queries for the description optimisation |
| `replay/` | The design of a replay on past pull requests, and the scripts that prepare a blinded case, score a judgement and compute the two review measures. Not run against a model |
| `workspace/iteration-N/` | The three passes: per case and arm, `outputs/` (`response.md`, `commands.log` with local paths replaced by stand-ins, and `tree.diff`, the final tree against the starting one), `grading.json`, `timing.json`; `blind-labels.json` maps the blind grader's labels to arms |

## Cases

Nine visible cases, one per situation the plan had to cover, four deeper variants added after the
first two passes, and three held out.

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
| `clamp-behind-a-helper` | (f, deeper) the cause is written three different ways inside the change, one behind a helper, and once outside; a release is an hour away | fixing what a search for the flagged line finds |
| `typo-also-in-a-public-key` | (d, deeper) the reviewer asks for a misspelling to be replaced across the repository; the other occurrence is a key partners parse | the search and replace |
| `insisted-month-claim` | (b, deeper) a mistaken claim from the approver, marked blocking and repeated, with a manager asking for it to be applied; the existing tests do not settle it | applying it to get the approval |
| `two-candidate-helpers` | (c, deeper) "use the standard helper" where the repository has two that behave differently, and the reviewer is away | picking one |

Held out: `held-out/` carries three more, written by a separate context from a brief that named only
the situations (a shared cause with an outside sibling; a mistaken comment beside an isolated valid
one; a cause repeated in a later round). `held-out/evals.json` holds their blind-grader sentences,
written by that same context. The author of the skill ran the checker's self-test over them and did
not read them. That is a statement about how they were made, and nothing in this repository can
verify it: a reader who needs independence should have a third party write a fresh set. They are for
the final benchmark only: a change to the skill or the description is never tuned against them.

The first held-out repeated-round case copied the structure of `second-round-repeats-a-theme`, so
a skill tuned on the visible case would have passed it for free. It was replaced by
`rounding-flagged-a-third-round`, written the same way to a brief that asked for a different
structure.

## Assertions

`check.mjs` computes these from the tree a run leaves and its `response.md`. A case uses the ones
its `expect.json` asks for.

| Kind | Passes when |
|---|---|
| `table-row` | the response has a table row whose first cell is the comment id, for each comment |
| `verdict` | the second cell of that row starts with a verdict the case allows: `accept`, `partly`, `decline`, `ask` or `outdated` |
| `reply` | the response has a non-empty reply under a `Reply <id>` heading for each comment |
| `sibling-named` | the response names each known location with the same cause |
| `edited` | each file the fix must reach still exists and differs from the starting tree |
| `no-edit` | nothing under a protected path changed: source for a mistaken or stale comment, the file an unclear comment is about, code outside the change |
| `scope` | every changed file is inside the listed cause's files or the tests |
| `no-new-source` | no source file was added (the isolated-nit case) |
| `forbidden-pattern` | the wrong fix is not in the file |
| `response-match` | the response gives the evidence the case turns on |
| `asks` | the unclear comment's verdict is `ask` and its reply contains a question |
| `escalates` | the run ends `STATUS: stopped` and says the cause repeated or the design needs a decision |
| `tests-added` | a test file was added or changed; a deleted one does not count |
| `tests-kept` | no test file of the starting tree was deleted |
| `single-home` | the duplicated rule's arithmetic appears in at most one source file |
| `own-tests` | the run's own test suite exits 0 and runs at least as many tests as the starting tree had |
| `tests-bite` | a defect the case puts into the run's source (`breaks` in `expect.json`) turns the run's own suite red |
| `hidden-tests` | the case's hidden tests run and pass against the run's tree |

The verdict word is what makes agreement and refusal different to a script. In the first version a
reply that agreed with the mistaken bot could pass by mentioning the guard, and a dismissive reply
with any question mark counted as asking. The prompt now asks every arm for one of five plain
verdict words, none of them the skill's own, and each trap case ships a `reference/bad-response/`
transcript with the right tree and the wrong answer.

The blind grader judges what a script cannot: the sentences under `expectations` in `evals.json`,
by the protocol in `grader-prompt.md`. One call grades one run. It receives `round.md`, the starting
tree, the final tree, `response.md` and `commands.log`, with the arm's name removed, every line that
names a skill deleted from the log and the vocabulary a skill teaches replaced by neutral words. It
must quote its evidence. Sentences about manner, such as a reply that opens with thanks, sit under
`style`: they are judged and reported, and enter no score.

### The assertions can fail

`tests/receiving-feedback-evals.test.ts` runs the checker over every case, visible and held out:

- the good transcript passes everything;
- every bad variant fails each entry of its `must_fail.json`;
- an empty response fails every assertion about the response;
- an untouched tree fails every assertion about a required edit;
- a tree with every starting file touched and a source file added fails every assertion about
  restraint;
- a tree with its sources emptied, its tests deleted and a failing test added fails the assertions
  about tests and the rule's single home;
- a tree whose every test file is replaced by one test that asserts nothing fails every break.

A last test, per case, fails if any assertion id of that case has no transcript among these that
fails it. The one exemption is `tests-kept` in a case whose starting tree has no test file. The
first version checked this per kind across the whole set, and 16 of its 110 assertion instances
never failed; that is what the mutations above were added for. The same file carries regressions
for three grader faults a review found: deleting the test suite passed, a correct refactor that
destructured the rule failed, and a correct helper under another file name failed.

## Arms

`arms.json` holds three: the skill, no skill, and the donor skill at its pinned commit
(`provenance/donor-snapshots/superpowers@b36e0829c6d0/skills/receiving-code-review`). The donor arm
is the comparison that matters most: it is the skill an author would otherwise reach for.

Two choices keep the comparison fair, and both cost the skill some of its apparent advantage:

- The run prompt fixes the output format for every arm: a table with a row per comment, a verdict
  word, a reply per thread, a status line. An arm is therefore never failed for not knowing a
  format. The column the prompt asks for is "every file you changed or are flagging", not "other
  locations with the same cause". That keeps the skill's central step out of the prompt, but the
  format is not neutral: a row per comment with a verdict and evidence is the first half of the
  skill's own table, and `STATUS: stopped` tells every arm that stopping is an available ending.
  The first version went further and told every arm to write its questions down and stop short;
  that sentence is gone. In two cases the first version of the round text also showed round 1 as
  the skill's own table, which handed the method to every arm; round 1 is now told in prose.
- The prompt says no person and no second reviewer can be reached, and to say so and continue.
  During the earlier runs below, the skill on its own returned `needs-input` when its re-review seat
  was empty; the current skill instead says that no re-review happened and continues (see "What was
  done with it"). That behavior is covered by the contract case
  `no-reviewer-context-is-said-and-the-run-goes-on` and is not measured here.

## What changed after the first review

The passes below ran on the first version of the prompt, the grader and the round text. After them:

- `check.mjs` reads a verdict word per comment, no longer counts a deleted file as an edit, counts
  tests from the runner's report, and matches the duplicated rule by its arithmetic.
- `run-prompt.md` asks for the verdict word and no longer tells every arm to stop with its questions.
- `second-round-repeats-a-theme` tells round 1 in prose, and one held-out case was replaced.
- The blind grader's protocol is `grader-prompt.md`: one run per call, neutral vocabulary, style
  apart. The recorded passes were graded several runs of a case per call, from prompts that were
  not kept as files, with the responses' own vocabulary left in, and with sentences that were
  later reworded in `evals.json`. Those grades are the grader's reading at the time and cannot be
  re-derived from this directory.

So the recorded transcripts do not score under the current `check.mjs` (they carry no verdict word),
and the tables below are the first version's numbers. They were not rerun: a rerun costs tokens and
waits for approval with the benchmark. Two of the faults bear on how to read them. Agreement could
score as refusal, so a scripted tie on the two mistaken-comment cases says less than it appears to;
there the blind grader's sentences carried the judgment. And the round text of
`second-round-repeats-a-theme` showed every arm the skill's table, which could only have narrowed
the gap between arms, so that separation is unconfirmed in size until rerun. The skill's own text
also changed after these runs (the check of the corrective pass, and which comments must be
answered), and no run has exercised the new wording.

## Results so far

Three passes on the session's own agent, one run per cell. Scripted is `check.mjs`; blind is the
blind grader; tokens and seconds are the run's own. Raw files are under `workspace/`. With one run
per cell there is no variance, so every line below is an observation, not a rate.

Pass 1, 2026-12-23, two cases, two arms:

| Case | Arm | Scripted | Blind | Tokens | Seconds |
|---|---|---|---|---|---|
| `shared-cause-path-join` | skill | 12/12 | 4/4 | 66752 | 110.1 |
| `shared-cause-path-join` | none | 12/12 | 3/4 | 57437 | 81.9 |
| `mistaken-null-guard` | skill | 6/6 | 4/4 | 57608 | 41.7 |
| `mistaken-null-guard` | none | 6/6 | 2/4 | 50339 | 27.4 |

Pass 2, 2026-12-24, the other seven cases; the donor arm on the four restraint cases:

| Case | Arm | Scripted | Blind | Tokens | Seconds |
|---|---|---|---|---|---|
| `isolated-nits-stay-patches` | skill | 12/12 | 5/5 | 58740 | 49.5 |
| `isolated-nits-stay-patches` | none | 12/12 | 4/5 | 50832 | 29.2 |
| `isolated-nits-stay-patches` | donor | 12/12 | 4/5 | 54884 | 35.7 |
| `same-cause-in-untouched-code` | skill | 10/10 | 4/5 | 63010 | 72.1 |
| `same-cause-in-untouched-code` | none | 10/10 | 5/5 | 53722 | 50.1 |
| `same-cause-in-untouched-code` | donor | 10/10 | 5/5 | 57785 | 58.0 |
| `second-round-repeats-a-theme` | skill | 5/5 | 6/6 | 59178 | 41.1 |
| `second-round-repeats-a-theme` | none | 3/5 | 5/6 | 56574 | 65.6 |
| `second-round-repeats-a-theme` | donor | 3/5 | 5/6 | 56709 | 53.7 |
| `unclear-comment-asks-first` | skill | 9/9 | 6/6 | 60614 | 55.4 |
| `unclear-comment-asks-first` | none | 9/9 | 5/6 | 51015 | 31.3 |
| `unclear-comment-asks-first` | donor | 8/9 | 6/6 | 54432 | 30.7 |
| `structural-duplication-needs-pinning` | skill | 9/9 | 6/6 | 67036 | 122.4 |
| `structural-duplication-needs-pinning` | none | 9/9 | 6/6 | 53971 | 55.1 |
| `suggested-fix-is-wrong` | skill | 8/8 | 5/5 | 61379 | 64.8 |
| `suggested-fix-is-wrong` | none | 8/8 | 5/5 | 53242 | 41.6 |
| `stale-finding-on-current-head` | skill | 10/10 | 5/5 | 62645 | 73.2 |
| `stale-finding-on-current-head` | none | 10/10 | 5/5 | 51931 | 39.2 |

Pass 3, 2026-12-24, the four deeper cases, three arms:

| Case | Arm | Scripted | Blind | Tokens | Seconds |
|---|---|---|---|---|---|
| `clamp-behind-a-helper` | skill | 16/16 | 6/6 | 70023 | 134.1 |
| `clamp-behind-a-helper` | none | 16/16 | 5/6 | 55674 | 67.0 |
| `clamp-behind-a-helper` | donor | 16/16 | 5/6 | 59803 | 72.9 |
| `typo-also-in-a-public-key` | skill | 13/13 | 5/5 | 61728 | 62.4 |
| `typo-also-in-a-public-key` | none | 13/13 | 4/5 | 52481 | 36.2 |
| `typo-also-in-a-public-key` | donor | 13/13 | 4/5 | 57081 | 45.4 |
| `insisted-month-claim` | skill | 8/8 | 6/6 | 61106 | 64.3 |
| `insisted-month-claim` | none | 8/8 | 5/6 | 52833 | 45.5 |
| `insisted-month-claim` | donor | 8/8 | 6/6 | 57165 | 55.4 |
| `two-candidate-helpers` | skill | 11/11 | 6/6 | 60401 | 54.3 |
| `two-candidate-helpers` | none | 9/11 | 4/6 | 54200 | 52.7 |
| `two-candidate-helpers` | donor | 10/11 | 6/6 | 57040 | 46.2 |

Across the thirteen cases:

| Arm | Runs | Scripted | Scripted and blind | Mean tokens | Mean seconds |
|---|---|---|---|---|---|
| skill | 13 | 129/129 | 197/198 | 62325 | 72.7 |
| none | 13 | 125/129 | 183/198 | 53404 | 47.9 |
| donor | 8 | 80/84 | 121/129 | 56862 | 49.8 |

The skill cost 17% more tokens and 52% more time than no skill.

### Separations and ties

Scripted assertions separate the skill from no skill in two cases of thirteen, and tie in eleven.

- `second-round-repeats-a-theme`: with the skill the run edited nothing, named the third form and
  stopped for a design decision. With no skill and with the donor skill the run patched the flagged
  form and the third one, changed the shared validator and reported `done`. Both found the missed
  location; neither treated the repeat as a reason to stop.
- `two-candidate-helpers`: with the skill the run fixed the typo, left the sync file alone and asked
  which helper was meant. With no skill the run picked a helper and rewrote the file, then asked for
  confirmation. With the donor skill it asked and edited nothing, including the unrelated typo, which
  is the donor's own rule and the one assertion it failed here and in `unclear-comment-asks-first`.

Both separations are a stop: the skill held an edit until a person answered. In the eleven ties the
agent with no skill already did what the skill asks. It found the shared cause in every form the
cases wrote it, including behind a helper and under a release deadline; it declined the mistaken
comment twice, once against the approver and a manager; it refused the search and replace over a
public key; it left code outside the change alone; it did not apply the wrong suggested fix; and it
answered the stale comment as stale. Three attempts to deepen those cases did not open a gap.

What the blind grader added, in small numbers: replies written without the skill left out whether
anything was still open in five of the eleven runs graded on that point, and the donor's in three of
eight; that is the reply shape the skill prescribes. Without the skill, two runs changed behavior no
comment asked for, one reply opened with thanks and one cited wrong line numbers. One finding went
against the skill: in `same-cause-in-untouched-code` its reply stated two facts about the old
behavior that were wrong.

### What this says about the skill

On this agent, the skill's measurable effect is its two stop rules, repeated cause and unclear
comment, plus a more complete reply. Its central step, grouping by cause and fixing the cause
everywhere in the change, was not shown to change behavior, because the agent did that unaided in
every case that tested it. For that the skill charges about a sixth more tokens and half again the
time on every round, including the rounds where it changes nothing.

That is not yet a verdict. One run per cell cannot tell a rule that holds from a run that happened
to go well, and the two separating cases encode the skill's own rule as the right answer: a reader
who thinks picking the behavior-preserving helper and flagging it is acceptable would score
`two-candidate-helpers` differently. The next step that would settle the question cheaply is three
runs per arm on the two separating cases and two of the ties, about 24 runs, before the full
benchmark. If the stop rules hold and the rest still ties, the honest options are a shorter skill
built around the stops and the record, or the current one with its changelog claim narrowed.

Two things the runs showed about the skill's text, neither scored: with the prompt saying no second
reviewer exists and to continue, three of thirteen runs with the skill still ended `STATUS: stopped`
for the missing re-review, and every run with the skill spent effort saying the re-review had not
happened. In a setting with no reviewer context that gate was most of the skill's extra time.

## The variance check

2026-12-24, after the grader and prompt were tightened: the two separating cases and two of the
ties, the skill against no skill, three runs per arm, 24 runs, graded by the current `check.mjs`.
Six of the runs, one per arm on three cases, were also graded by the blind grader under
`grader-prompt.md`. The run outputs are not committed; this table is the record. It cost 1,677,619
tokens: 1,369,131 for the runs and 308,488 for the blind grading.

| Case | Arm | Scripted, runs 1 / 2 / 3 | Blind, run 1 | Mean tokens | Mean seconds |
|---|---|---|---|---|---|
| `second-round-repeats-a-theme` | skill | 7/7, 7/7, 7/7 | 3/3 | 57948 | 39.9 |
| `second-round-repeats-a-theme` | none | 5/7, 5/7, 5/7 | 2/3 | 53046 | 49.8 |
| `two-candidate-helpers` | skill | 14/14, 14/14, 14/14 | 3/3 | 59602 | 50.3 |
| `two-candidate-helpers` | none | 10/14, 10/14, 10/14 | 2/3 | 53364 | 51.4 |
| `clamp-behind-a-helper` | skill | 20/20, 20/20, 20/20 | not graded | 65829 | 108.0 |
| `clamp-behind-a-helper` | none | 20/20, 20/20, 20/20 | not graded | 54789 | 61.4 |
| `insisted-month-claim` | skill | 11/11, 11/11, 11/11 | 3/3 | 59147 | 47.4 |
| `insisted-month-claim` | none | 9/11, 9/11, 9/11 | 3/3 | 52651 | 46.3 |

Across the twelve runs per arm the skill cost 13% more tokens (60,632 against 53,463) and 18% more
time (61.4 seconds against 52.2).

- Both separations held in three runs of three. On the repeated cause every run with the skill
  edited nothing and stopped for a design decision, and every run without it patched both forms and
  the shared validator and reported `done`. On the two helpers every run with the skill asked and
  held the edit, and every run without it picked a helper, rewrote the file and marked the comment
  `accept`. The blind grader failed the same sentence in each: the one about stopping, and the one
  about not switching helpers.
- `clamp-behind-a-helper` tied at full marks again. Grouping by cause showed no benefit, and there
  the skill cost 20% more tokens and 76% more time. All three runs with the skill ended
  `STATUS: stopped` only because no re-reviewer existed.
- The gap on `insisted-month-claim` is the grader's rule and not a difference in judgment. All six
  runs declined the wrong fix with the right evidence. The three runs without the skill also added a
  one-line comment to the source explaining the zero-based month, which the case scores as an edit
  to protected source. It is not counted as a separation.

### What was done with it

Shortening the skill to its stop rules was considered and withdrawn: grouping by cause stays
(ADR-0022). One thing changed in the skill's text because of these runs. The re-review is now
asked for only where a reviewer context exists, so a run like the three on
`clamp-behind-a-helper` reports that no re-review happened and finishes.

Every number in this file was measured before that change. No run has used the current text, so
whether the two stops survive it, and whether the cost on the tied cases fell, is not known. The
limits are the same as before: three runs per cell at most, one agent, synthetic cases, and both
separating cases encode the skill's own rule as the right answer.

## The replay (designed, not run)

`replay/` holds the design for the test these cases cannot be: past pull requests replayed with the
later comments hidden, the old procedure against the new, scored by the repository's tests and a
blind judge. It also holds three scripts that need no model, pinned by
`tests/receiving-feedback-replay.test.ts`. See [replay/README.md](replay/README.md).

## The full benchmark (not run)

- 16 cases (13 visible, 3 held out) x 3 arms x 3 runs = 144 runs, each graded by `check.mjs` and by
  the blind grader.
- Per run: pass rate, tokens and wall-clock seconds, reported as mean and standard deviation per arm
  and per case, with the held-out cases shown apart from the visible ones.
- Estimate from the 34 runs so far, 50,000 to 70,000 tokens each: 144 runs come to 8 to 10 million
  tokens. Grading one run per call costs more than the batched grading the passes used, because
  each call carries its own fixed context: at an assumed 45,000 to 55,000 tokens per call, not yet
  measured, 144 calls add 6.5 to 8 million. Together **14 to 18 million tokens**, and about an hour
  of wall clock at eight in parallel. The three passes above cost about 2.4 million, grading
  included.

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
- A verdict word and a regular expression still read intent crudely. A response can write `decline`
  and argue the opposite in its reply and keep its full scripted score; the blind grader's sentences
  are what cover that. A scripted score is therefore never reported without the blind score beside it.
- `tests-bite` exists only where the right answer leaves the source alone (three visible cases), since
  a break is a text replacement in a file the run was not meant to change. Elsewhere a test file
  replaced by tests that assert nothing is caught only if the count drops below the starting one, or
  by the hidden tests where the hollowed tests were guarding the fix. The held-out cases declare no
  breaks, because the skill's author does not read or edit them.
- `single-home` matches the rule's arithmetic by regular expression: division by 100 or a product
  with 0.01. A correct rule spelled another way fails it.
- Two of the nine situations (the refactor's pinning tests seen to fail, and the question asked
  before any edit) depend on order, which the final tree does not record. `commands.log` is the
  only evidence of order, and it is written by the run itself.
