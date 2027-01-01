# Maintainer checks: the reasons

`AGENTS.md` states the rules for committing, linting, budgets and receipts. This page holds the
reasoning and the measured cases behind them. Read it before changing a check, a baseline or a
quoted figure.

## Before you commit

The commands are listed in `AGENTS.md`, "Before you commit".

**The third line is `ak build`, not `ak build --check`, and restoring `--check` here would undo a
repair.** `dist/` is generated and never committed on `main` — the layout table in `AGENTS.md` says so — which means it does
not exist in a fresh clone. `--check` there reports `packaging.dist-missing` errors describing
the absence of a local build rather than anything about the commit. Run `ak build` first and
`--check` passes because you just built. Green for whoever has built, red for whoever has not, and
neither answer is about the repository: it is an instrument that returns the same reading under both
hypotheses, in the one position where the reader most needs it to discriminate.

`ak build` is the check this position wants. It validates first and refuses to write `dist/` while
errors stand, then runs the packager — which is where relative references are resolved a second time
after transitive dependencies are copied into `references/shared/`, a property of the source tree
that nothing else in this block reaches. `--check` has a real job in the release sequence, where
`dist/` has just been built on purpose and the question is whether it matches; that is where it
belongs.

These lines are a gate, not a report. The condition is that `ak build` exits 0 on a clean
`git archive` extract of the commit with `.donors/` copied in, writing `dist/claude-code` and
`dist/codex`; how many errors some tree reports today is a figure about that tree and not evidence
about the gate, so no count is kept here. `tools/hooks/pre-push` runs the same build against the
exact commit being published, so a red build is refused at the wire rather than caught in review.

## Lint and format

After editing code, run `bun run fmt`, then `bun run lint`. The lint output is one line per
violation with its rule, followed by the rule's fix instruction when it has one. `bun run lint`
needs Node 22.18 or later on the `PATH`: oxlint loads the vendored plugin's TypeScript through
Node's type stripping.

Fix the code. Don't add a cast, a `!`, or a disable comment just to quiet a rule; those are what
the rules exist to catch.

A rule `.oxlintrc.json` leaves on is an error. The violations that predate a rule are recorded per
file and rule in `tools/oxlint/baseline.json`, and that file only shrinks. A count above the
baseline fails. A count below it also fails until you record it with `bun run lint:baseline`,
because a slot left unrecorded would be spent by the next change. Growth is refused unless
`--allow-growth` is passed, and the baseline diff is what the reviewer reads. The flag has two
uses. Adopting a new rule: the diff adds that rule's counts and nothing else. Moving or renaming a
file that has recorded violations: the baseline is keyed by path, so the new path reads as growth
even though nothing grew, and `bun run lint:baseline -- --allow-growth` is how the entries follow
the file. The ratchet counts per
file and rule, so fixing one violation while adding another of the same rule in the same file
leaves the count unchanged and passes.

`bun run lint:growth` holds the "only shrinks" half that the ratchet cannot see: the ratchet
compares the tree with whatever baseline it finds, so a hand-edited or `--allow-growth` baseline
passes it. `tools/oxlint/growth.ts` compares the baseline with its copy at the merge base with
`origin/main`, and CI and the gate both run it. A renamed file may carry its old path's counts,
and no more. "Renamed" is what `git diff -M` pairs between the merge base and the tree, which takes
at least 50% similar content. A file rewritten past that in the same branch reads as new, so land
the move on main before the rewrite. Any other growth passes only for a rule the same branch
adopts in `.oxlintrc.json` for the affected path. The rule must be inactive for that path at the
merge base and active there now. For both revisions the check uses `oxlint --print-config` to
include rules enabled by category, then applies explicit settings and matching file overrides.
Reordering plugins, changing an active rule's severity or options, and editing
ignore patterns adopt nothing. The growth is printed either way. A Git read that fails stops the
check; a merge base counts as having no config only when its file listing shows none.

oxfmt owns whitespace, so anti-slop's `require-readable-spacing` is off. Markdown, YAML,
fixtures, donor material, recorded eval evidence and the eval inputs that receipts pin by sha256
(`tests/learn/evals/**/*.json`) are never formatted (`.oxfmtrc.json`
`ignorePatterns`). `tools/oxlint/anti-slop/` is vendored upstream code, updated as its `UPSTREAM.md`
describes.

## Maintainer rules held by a test

`tests/maintainer-rules.test.ts` checks the following rules. Cases that need the tracked file
list skip in an archive without `.git`.

- Every path the "Repository layout" table marks committed has a tracked file, and nothing it marks
  as never committed is tracked. Reviewers check the descriptions.
- No skill uses an id in the test's exclusion list or the name of a code or document review persona.
  Reviewers check for the same capability under another name.
- The vendored lint plugin matches the digest in its `UPSTREAM.md`.
- The reflect eval's input keeps the sha256 its recorded receipt pins. Other pinned inputs have no
  such case, so the rule against reformatting them stays in `AGENTS.md`.
- `.gitattributes` keeps LF in the vendored plugin and the pinned eval inputs when Git checks text
  out as CRLF.
- The lint directive inventory matches the recorded exception. The scan can also flag directives
  quoted inside strings.
- Every instruction file a host loads by name has a token-budget pin.

## Token budget

`tests/token-budget.test.ts` pins the size of every fixed text agent-kit hands an agent, in bytes
and in chars/4 estimated tokens: `AGENTS.md`, every file the bundle ships under `skills/` and
`references/`, role prompts, the learning hook's session-start block, the judge prompts and the
Firstmate brief texts. `tools/budget/surfaces.ts` lists them, and new agent-facing text belongs
there. Any change in size fails `bun test`, naming the file and the delta. `bun run
budget:baseline` lowers a pin after a shrink. Growth also needs `-- --allow-growth`, and the
`tools/budget/baseline.json` diff is where review sees it.

## Receipts name their instrument

A receipt that reports a check without naming what it ran the check *with* is not reproducible.
Measured on `origin/main` at `4e45481`: of the 9 commits whose message carries an `ak validate:`
figure, 7 say nothing about the tree that figure came from, `ae061b2` names the donor half only,
and `8798873` names its instrument outright — so the practice below is the exception becoming the
rule, not a new obligation. The first three commands behave differently depending on how the
tree was obtained, which is why the instrument is part of the result:

| Instrument | What it reports |
|---|---|
| The working tree | every check, against contents nobody else can reconstruct |
| `git archive <sha>` extracted bare | the right contents, but `1 check skipped: donor paths at pin` — provenance rows go unverified |
| That extract with `.donors/` **copied** in | the right contents *and* every check |

Only the third is a receipt, and **`research/probes/validate-figure.sh` is that instrument** — run
it rather than rebuilding it by hand. It extracts the revision, copies `.donors/` in, runs the
validator there and prints the figure with the provenance that makes it re-derivable.

Copy `.donors/`, never symlink it. A symlink measures the same thing and reports the same numbers,
and is still wrong for a quoted figure: the link points out of the extract, so the figure stops
being reproducible the moment anyone touches that path in the working tree. The script's two other
choices are load-bearing for the same reason and are easy to lose when rebuilding it by hand — it
symlinks `node_modules/` so the figure pins the revision's *source* rather than its dependency
tree, and it resolves its workspace with `cd "$(mktemp -d)" && pwd -P`, because on macOS a bare
`mktemp -d` returns a `/var` path whose second name silently empties the checked-file population in
`tests/typecheck.test.ts`. Both failures report as content findings rather than as broken
instruments.

So a receipt states the sha it measured and that `.donors/` was present. When comparing two runs,
note that the skipped check prints as a `provenance.donors-unavailable` NOTE *and* is counted in
the summary total, so a bare run reporting `40 notes, 1 skipped` and a copied run reporting
`39 notes, 0 skipped` are the same tree measured twice — the difference is the instrument, not a
change. Clone donors **without** `--depth`: a shallow clone is the common default and resolves
donor paths for the tip while failing at the pin, which the validator reports as missing paths
rather than as a broken instrument.

`bunfig.toml` makes `tests/` the canonical test root: `bun test` runs every test there and excludes the `evals/super-build/_fixtures/**/*.test.js` scaffolds (the eval runner exercises them) and the `dist/` copies, so its population does not depend on whether the tree has been built.
Its `[test] preload`, `tests/preload.ts`, keeps the operator's learn settings and config roots out of the test process; what it cannot reach, and the convention that covers it, is in its header.

The install configuration is part of the instrument too: a skill's packaged mode depends on which
adapters `ak.install.yaml` attaches and on whether it configures a tracker backend, so the summary
line of `ak validate` and `ak build` ends with an `install:` clause naming the file or the default and
the tracker's state, and a quoted figure keeps it. The pre-push gate and
`validate-figure.sh` measure the default install, with no such file in the extract (ruling
`fail-closed-adapter-lifts-ceiling`).
