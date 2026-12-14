# Final receipt: gates and mutation controls at the verified revision

**Verified code revision:** `ec85a4aeba42a15ac2fee5b8de8f17c7d488a25b` on `ak-eff/integration`.

The commit that adds this receipt changes three files:

- this receipt;
- one status line in `13-handover.md`;
- two corrected lines in `research/probes/judge-efficiency-mutations.sh`.

None of them is in `src/` or `tests/`. The cheap gates
were re-run at that commit (see the end of this file).

## Instrument

- WSL Ubuntu, kernel 6.18.58.1-microsoft-standard-WSL2; bun 1.3.14, node v26.13.1, git 2.53.0.
- The revision was checked out as a clean git worktree at the exact commit; `git status` showed
  only the untracked `node_modules`.
- `.donors/` was copied in, never symlinked: 15 donors, full clones at their pins.
- There was no `ak.install.yaml`, so these are default-install figures.
- Gates ran in this order: test, validate, build, lint, lint:growth, fmt:check, arch.
- `node_modules` was a symlink to a sibling checkout's dependencies, as in `validate-figure.sh`. One
  test reads through that symlink (see the Cursor row below).

## Gates

| Gate | Result |
|---|---|
| `bun run test` | rc 1 in 1973 s: 6514 pass, 30 skip, 2 fail, 6546 tests in 206 files. Both failures explained below |
| `bun run ak validate` | rc 0: 0 errors, 43 warnings, 169 notes, 140 skill-style warnings, 0 checks skipped, 0 checks unavailable |
| `research/probes/validate-figure.sh ec85a4ae` | same figure: `.donors` copied, deps symlinked |
| `bun run ak build` | rc 0: 0 errors, 0 warnings, 1 note; wrote `dist/` for profile core |
| `bun run lint` | rc 0: no new violations; 2632 recorded, the same as the integration base |
| `bun run lint:growth` | rc 0: the baseline records nothing beyond `7fded111` |
| `bun run fmt:check` | rc 0 |
| `bun run arch` | rc 0: 244 src files, 0 boundary violations, 0 purity violations, 528 baselined unused exports |

Install clause: `no ak.install.yaml: default, all fail-closed adapters attached (runner-contract,
knowledgebase, firstmate, tracker); tracker: no backend, kb-write fallback (knowledgebase)`.

The token budget (`tests/token-budget.test.ts`) runs inside `bun run test` and passed.

### The two test failures

- **`grok > the mediator turns an assignment read chain into literal commands…`** is pre-existing.
  It fails on `origin/main` `7fded111` and on the integration base `4700c815`
  (`00-baseline-gates.md`), and this mission touches nothing under grok.
- **`Cursor generated bundle > the committed .cursor overlay matches a fresh default Cursor plan`**
  is an artifact of the instrument.
  - The only stale file is `.cursor/bin/ak.js`. With comment lines removed, the diff between it and
    the fresh bundle is 0 lines.
  - What differs are the bundler's source-path comments: `// ../ak-eff/node_modules/ajv/...` against
    `// node_modules/ajv/...`. Those come from the symlinked `node_modules`.
  - Re-run in the same worktree with `node_modules` as a hard-linked real directory, the test file
    passes: 9 pass, 0 fail.
  - The stage-1 baseline used a real dependency directory, which is why it did not show this.

The three timing-sensitive runner-guard cases from the baseline receipt passed in this run.

### Failures found and fixed on the way

The same gate set at `1802517c` failed two more tests. `ec85a4ae` fixes both:

- `src/learn names no canary and no .invalid host`: `cohort.ts` used `.invalid` as a property name.
  It is now `malformed`.
- Cursor overlay drift: the bundled CLI and span schema had changed since the executor work.
  `.cursor/` was re-vendored.

## Mutation controls, M1–M30

`research/probes/judge-efficiency-mutations.sh`, run against the same clean worktree. Each
mutation applies one substitution, runs the named tests and restores the file. The worktree was
clean afterwards.

| Mutations | Result |
|---|---|
| M2–M7, M9–M30 | all killed, each failing 1–3 tests |
| M1 (request hold off) | killed, 3 fail, after its pattern was updated |
| M8 (legacy reply served from cache) | killed, 1 fail, after its pattern was updated |

The first run of the probe reported M1 as `MUTATION DID NOT APPLY` and M8 as 0 fail. Both were
stale patterns, not gaps in the tests:

- M1's one-line pattern predates oxfmt wrapping the condition.
- M8's second substitution named a callback parameter (`store`) that a lint fix renamed to `w`. So
  only its first, behavior-neutral half applied.

The receipt commit carries the corrected patterns.

## Gates at the receipt commit

The receipt commit was checked by validate, lint and fmt:check after it was made. The results are
recorded in the handoff folder's `VERIFY.md` beside the bundle, because a file cannot quote the
figure of the commit that contains it.
