# AK-EFF-00 receipt: baseline gates on main and on the integration base

Each gate in AGENTS.md "Before you commit" ran once on each of two revisions, so that every later
failure can be sorted into pre-existing or introduced.

| Revision | What it is |
|---|---|
| `7fded111` | `origin/main` when the mission started |
| `4700c815` | `ak-eff/integration` base: the PR #330 head with `origin/main` merged in (no conflicts) |

## Instrument

- WSL Ubuntu, kernel 6.18.58.1-microsoft-standard-WSL2; bun 1.3.14, node v26.13.1, git 2.53.0.
- Each revision was a clean checkout at the exact commit: a clone for `4700c815` and a worktree for
  `7fded111`.
- `.donors/` was copied in, never symlinked. All 15 donors were full clones at their pins.
- There was no `ak.install.yaml`, so these are default-install figures.
- Gates ran in this order: test, validate, build, lint, lint:growth, fmt:check.
- `ak build` rewrites `provenance/adaptations.yaml`, so the three gates after it ran against a tree
  that differed from the commit in that one generated file.
- This is not `research/probes/validate-figure.sh`. The validate and build figures below are
  re-derivable with that script, which the final receipts use.

## Results

| Gate | `7fded111` (main) | `4700c815` (integration base) |
|---|---|---|
| `bun run test` | rc 1 in 2397 s: 6366 pass, 30 skip, failures listed below | rc 1 in 2427 s: 6432 pass, 30 skip, failures listed below |
| `ak validate` | rc 0: 0 errors, 43 warnings, 169 notes, 140 skill-style warnings, 0 skipped, 0 unavailable | identical |
| `ak build` | rc 0: 0 errors, 0 warnings, 1 note; wrote `dist/` for profile core | identical |
| `bun run lint` | rc 0: no new violations, 2634 recorded | rc 0: no new violations, 2632 recorded |
| `bun run lint:growth` | rc 0 | rc 0 |
| `bun run fmt:check` | rc 0 | rc 0 |

Install clause on both trees: `no ak.install.yaml: default, all fail-closed adapters attached
(runner-contract, knowledgebase, firstmate, tracker); tracker: no backend, kb-write fallback
(knowledgebase)`.

### Test failures, pre-existing on both trees

- `grok > the mediator turns an assignment read chain into literal commands the rules admit, and
  the session is valid`. Fails on both trees, in under 15 ms.
- `runner guards > a recovered event delivery resets the delivery outage window`. Fails on both trees.
- `runner guards > bundle drift after a successful probe spends the cap and stays autonomous when
  outage backoff is absent`. Fails on both trees.
- `runner guards > a clock jump then freeze still retries a pending event inside the window`.
  Fails on main only.

The three runner-guard cases each take about 15 to 25 s against wall-clock windows, and one of them
passed on the second tree. That points to timing sensitivity under this host's load rather than a
difference between the two trees. No integration work touches `grok` or the runner guards.

## Development checks on the branch

These ran in the same WSL instrument, on a snapshot of the working tree.

| Revision | Check | Result |
|---|---|---|
| `5c669856` | `bun test tests/learn` | 1708 pass, 1 fail (the grok case above) |
| `5c669856` | mutation controls (below) | 8 of 8 killed |
| `3844cf68` | `bun test tests/learn` | 1708 pass, 1 fail (the grok case) |
| `3844cf68` | `judge-work` reply-normalization cases with the executor fix reverted | both fail, as intended |
| `fee7c627` | `bun test tests/learn tests/typecheck.test.ts` | 1714 pass, 1 fail (the grok case) |
| `fee7c627` | `tsc --noEmit` | rc 0 |
| `fee7c627` | `bun run lint` | no new violations, 2632 recorded |
| `fee7c627` | `bun run arch` | ok: 0 boundary or purity violations, no unused export beyond the baseline |
| `fee7c627` | `oxfmt --check` | all matched files formatted |
| `13499483` | `ak validate` | rc 0: 0 errors, 43 warnings, 169 notes, 140 skill-style warnings. `fee7c627` had one `content.denylist` error from a `model:` field, renamed here |
| `13499483` | `tests/learn/usage.test.ts` with unknown read as zero | 4 of 9 cases fail, as intended |
| `13499483` | tsc, lint, arch, oxfmt | as for `fee7c627` |

### Mutation controls for `tests/learn/judge-work.test.ts`

Each mutation disables one guard in the executor or the store. Each one must turn at least one case
red, or that case could not fail.

| Mutation | Cases failed |
|---|---|
| M1: request holds never open | 3 |
| M2: accept ignores the claim fence | 1 |
| M3: a staging failure reads as a no-op | 1 |
| M4: reuse ignores the rollback generation | 1 |
| M5: reuse ignores independence | 1 |
| M6: suppression moves the retry time | 2 |
| M7: claim ignores a live owner | 2 |
| M8: a legacy caller's reply is cached | 1 |

## Not covered here

- The full suite was not re-run on the branch head. The section 13 receipts re-run every gate at
  the final revision with `validate-figure.sh`.
- No judge process ran anywhere in this receipt: every judge in these tests is scripted.
- No paid call was made and no account was touched.
