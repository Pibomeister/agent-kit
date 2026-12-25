# Diagnose review comments before editing code

Change the unit of work in the review-response loop from the comment to the cause. The agent should read the whole round before editing, record a verdict with evidence for each comment, search for the same cause elsewhere, and make one planned change per cause. After one corrective pass it stops and hands the remaining disagreements to the human. Agents often edit working code when a complaint is mistaken, and recording checks before criticism reduced this ([Thinking-in-Bets](https://arxiv.org/pdf/2610.34654), excerpt). Reviewers who see only the diff can approve a symptom fix that repository exploration exposes ([SWE-Review](https://arxiv.org/html/2607.06065), excerpt). Anthropic's Claude Code team found that its open-ended review-fix loop had no natural end point, and reports better numbers after bounding it ([Anthropic](https://claude.dev/blog/solving-code-review-at-anthropic/)). The change is one skill edit and a new stopping rule.

**No retrieved study measures how often agents answer a review comment with a local patch when the cause is systemic.** Your observation has adjacent support only. Most papers were seen only as abstracts or search excerpts, marked "excerpt", so their methods and limitations are unchecked. The Anthropic pages were read through a summarising fetch tool. The superpowers files were read directly.

## Procedure to paste into a skill

This is our design, assembled from the sources and untested as a whole.

```text
Responding to PR review feedback

0. Before requesting review, record in the PR: requirements, what was
   checked and how, and design choices with reasons.
1. Read every comment before editing. Write a table:
   comment | verdict (valid, partly valid, mistaken, unclear) | evidence |
   cause (or "isolated") | other locations with the same cause.
   Treat a suggested fix as evidence about the problem.
2. Ask about unclear comments before editing anything they affect.
3. Merge rows that share a cause. State one change per cause:
   - patch: the cause is isolated;
   - refactor: the cause is structural. First add tests that pin
     current behaviour;
   - restart from base: the approach is wrong. Get human approval and
     keep the table and tests as the spec.
4. Fix the cause everywhere in code this PR adds or modifies. List
   locations outside it and ask. Change nothing unrelated to a listed cause.
5. Run all checks. A fresh-context reviewer explores the repository and
   judges the full diff against the table. Each finding needs a location
   and a consequence.
6. Make one corrective pass for important findings. Rerun checks. Stop
   and report what remains.
7. If a later round repeats a theme from the table, stop editing and
   take the design to the human.
8. Reply per thread with cause, change, locations covered and anything
   left open. When declining, give the evidence and the tradeoff.
```

The "other locations" column gives the reviewer a list to check, which a local patch cannot satisfy. "Isolated" has to be an allowed cause, or the agent may invent a shared one for unrelated nits. No retrieved source tests whether models group review comments accurately.

## Superpowers has the root-cause rule but does not call it

At the [obra/superpowers](https://github.com/obra/superpowers) commit dated 2026-12-11, [receiving-code-review](https://github.com/obra/superpowers/blob/main/skills/receiving-code-review/SKILL.md) guards against blind agreement but has no root-cause step, no grouping of comments, no search for sibling defects and no stopping condition. It implements one item at a time, with simple fixes before complex ones. We infer that this lands small patches on code a later structural fix would replace.

[systematic-debugging](https://github.com/obra/superpowers/blob/main/skills/systematic-debugging/SKILL.md) requires root-cause investigation before a fix, and after three failed fixes it tells the agent to question the architecture with the human. Its trigger is a bug, test failure or unexpected behaviour, so a comment about duplication, naming or module structure does not match, and the review skill never refers to it. It also forbids bundled refactoring, which can block the right fix for a structural comment.

The smallest repair is to insert steps 1 to 4 between the review skill's evaluation and implementation stages and order work by cause. Check your installed copy first, since only the repository version was read. Lessons captured by compound engineering help later PRs, not the current fix.

## Stop on resolved findings instead of zero findings

One Claude Code PR went past fifty review-and-fix rounds overnight until its author stopped it. About 59% of what the reviewer kept flagging concerned code present since its first pass ([Anthropic](https://claude.dev/blog/solving-code-review-at-anthropic/)). That figure points to incomplete early reviews. It is not a rate of bugs caused by fixes. The team then added a step-back prompt after three rounds, limited later passes to the new diff, and had findings name the class of bug so that every instance gets fixed.

| Anthropic internal PRs | Before | After |
|---|---|---|
| Pass after one review-and-fix round | 65% | 78% |
| Need five or more rounds | 8.9% | 1.5% |
| Mean reviews to pass | 2.08 | 1.32 |

These figures are uncontrolled, bundle several changes, come from a vendor that sells the review product, and describe agent reviewers. They do not predict a human client's round count.

For your loops, replace "until no findings remain" with "until every important finding is fixed or declined with a stated reason". Review the full diff once, then only the changes made in response. Diff-only passes can miss effects in other files, so still run the full test suite. Anthropic's step-back comes at round three; for a client PR we would trigger it at the second human round on the same theme, given your one-round target.

Anthropic's guidance also warns that a reviewer asked to find gaps will usually report some in sound work, and that acting on all of them adds needless abstraction and defensive code ([Claude Code best practices](https://www.anthropic.com/engineering/claude-code-best-practices)). In a test with a 14B model starting from correct code, stale execution traces led to harm in 25.2% of branches, against 3.0% with current traces ([Looping Is Not Reliability](https://arxiv.org/html/2607.24604), excerpt). Revalidate findings against the current commit before acting on them.

Anthropic recommends limiting such a reviewer to correctness and stated requirements. A client who objects to the quality of working code will raise issues that this filter drops, so give the pre-submission reviewer the client's past comment themes as requirements. This is our inference, and it fits a replay benchmark in which 91.4% of runs passed tests but 46.5% of those passing runs still failed review ([GoodCodeBench](https://arxiv.org/pdf/2612.07307), excerpt).

## Let the diagnosed cause set the scope

Vendor prompts conflict on scope. OpenAI's Codex starter prompt tells the agent to "cover the root cause or core ask, not just a symptom" ([OpenAI](https://developers.openai.com/cookbook/examples/gpt-5/codex_prompting_guide.md), excerpt). Anthropic's scope prompt excludes refactors and abstractions beyond the task ([Claude docs](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-fable-5), excerpt). An agent given only the second can justify a narrow patch to any structural comment.

Our resolution is to define the request as removing the diagnosed cause. The diff may be as wide as that cause within code the PR adds or modifies. The same cause in untouched code is reported for the human to decide.

Agents are unreliable at behaviour-preserving change, hence the limit and the tests before any refactor. One benchmark reports a Codex agent succeeding on 39.4% of compound refactorings ([Beyond Passing Tests](https://arxiv.org/pdf/2610.38977), second-hand).

## What the evidence says about causes and remedies

**Repeated editing degrades agent code.** In SlopCodeBench, where agents extend their own work under changing specifications, structural erosion rose in 77% of trajectories and verbosity in 75.5% ([paper](https://arxiv.org/pdf/2603.24755), excerpt). Quality prompts improved the starting level without slowing the decline ([Beyond Passing Tests](https://arxiv.org/pdf/2610.38977), read in part). If this carries over to review rounds, which is untested, a "write clean code" instruction will not fix the loop.

**Agents edit under mistaken criticism.** In multi-turn repository work they changed source files after more than half of mistaken complaints, even without stating agreement ([Thinking-in-Bets](https://arxiv.org/pdf/2610.34654), excerpt). The test used Gemini models and simulated users, so transfer to Claude, Codex and a human client is unverified. The paper cautions that recording on every turn costs tokens and can anchor drafts too early, so step 0 happens once.

**Practitioners disagree about the source.** Dex Horthy attributes unmaintainable output to training on pass/fail rewards and wants human design steering restored ([third-party summary](https://finance.biggo.com/podcast/2a49159603eadab6), excerpt). Thomas Johnson attributes symptom fixes to poor diagnostic context ([LeadDev](https://leaddev.com/ai/pr-reviews-were-already-broken-ai-made-it-worse), excerpt). Neither excerpt offers data.

**Practitioners agree that a repeated mistake should change the harness.** Birgitta Böckeler treats a recurring issue as a signal to improve the controls around the agent, and prefers deterministic checks to LLM review ([martinfowler.com](https://martinfowler.com/articles/exploring-gen-ai/harness-engineering.html)). Mitchell Hashimoto gives each agent mistake an engineered fix, often one AGENTS.md line ([post](https://mitchellh.com/writing/my-ai-adoption-journey)), and stopped using an agent on one bug after about five failed sessions ([post](https://mitchellh.com/writing/non-trivial-vibing)). OpenAI's Ryan Lopopolo puts the remedy in custom lint messages ([OpenAI](https://openai.com/index/harness-engineering/)). Simon Willison argues that shipping worse code with agents is a choice, since agents are well suited to refactoring ([guide](https://simonwillison.net/guides/agentic-engineering-patterns/)). These come second-hand from a [collected list](https://github.com/LyraLanguage/lyra/issues/133), and none reports how often a comment recurs before and after a rule is added.

**Prose rules have limited force.** One second-hand result gives 88.3% compliance when AGENTS.md rules were compiled into external checks, against 67.0% when they stayed in the prompt ([Markdown Is Not a Firewall](https://arxiv.org/pdf/2611.27112), excerpt). Turn a repeated, mechanically decidable comment into a lint rule or test. Static checks can also hide damage: adding an analysis gate to repeated improvement rounds raised latent security degradation from 12.5% to 20.8% in one study ([Beyond Passing Tests](https://arxiv.org/pdf/2610.38977), second-hand).

**Restarting is a judgment call.** Anthropic advises clearing the context after more than two failed corrections on one issue ([best practices](https://www.anthropic.com/engineering/claude-code-best-practices)). No retrieved source compares restarting with patching, or shows that plan approval, self-review or smaller PRs reduce review rounds.

## Measure rounds and repeated themes

Track human review rounds per merged PR, with a target of at most one, and the repeat-theme rate: the share of human comments whose cause already appeared in an earlier round or PR. Both definitions are ours and unvalidated. Do not target comment resolution rate, because an appeasing patch also closes the thread.

Before rollout, replay 20 to 30 past PRs. Give the agent the commit the reviewer saw and that round's comments, and hide later comments and the merged diff. Run the old and new procedures several times each, scored with existing tests and a blind judge that checks whether each comment and its sibling locations were resolved, calibrated on cases you label. Then check whether the first response would have pre-empted the later comments. The merged diff is a poor answer key, since it may contain the same patchwork.

## Sources by how they were read

- **Read directly:** superpowers `receiving-code-review` (in full) and `systematic-debugging` (cited parts).
- **Fetched through a summarising tool:** Anthropic, "How the Claude Code team does code review" (15 Oct 2026); Anthropic, "Best practices for Claude Code" (stored copy, possibly older than the live page).
- **Read in part, through a summarising tool:** "Beyond Passing Tests" (arXiv 2610.38977, single-author preprint).
- **Abstract or search excerpt only:** Thinking-in-Bets (2610.34654); SWE-Review (2607.06065); SlopCodeBench (2603.24755, current version); GoodCodeBench (2612.07307, current version); Looping Is Not Reliability (2607.24604); Markdown Is Not a Firewall (2611.27112); OpenAI Codex Prompting Guide; Anthropic, "Prompting Claude Fable 5"; BigGo Finance on Dex Horthy; LeadDev.
- **Second-hand, through a GitHub issue that summarises them:** Böckeler, Hashimoto (two posts), Lopopolo, Willison.
