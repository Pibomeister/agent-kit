# Receipt: second independent review, fix round 2

**Verified code revision:** `5db7564fe51b5c8ecf4e5a73024727f3cb516fba` on `ak-eff/integration`.

**Superseded as the current receipt.** This receipt covers `5db7564f` only. The gate's commits after
it (`659bb9c7`, `81e952fa`, `94fdac25`, `31c5b95d`, `af5feb21`, `4e2d9540`) change `src/` and tests,
and no figure here describes them. The third review measured `4e2d9540` outside this repository.
`receipts/16-review-round3-gates.md` is the receipt for round 3, which contains all of them.

The commit that adds this receipt adds this file only. It touches no code, test or probe. The same
gates and mutations were run again at that commit, and the worker's report gives those figures,
because a file cannot name the commit that contains it.

## Instrument

- WSL Ubuntu, kernel 6.18.58.1-microsoft-standard-WSL2; bun 1.3.14, node v26.13.1, git 2.53.0.
- A clean git worktree at the exact commit. `.donors/` was copied in, 15 donors. `node_modules` was
  hard-linked from a sibling checkout, never symlinked. There was no `ak.install.yaml`: default-install figures.
- The mutations ran on a separate `git archive` extract of the same commit.

## Gates

| Gate | Result |
|---|---|
| `bun run test` | rc 1 in 1974 s. Ordinary lane: 6567 pass, 30 skip, 1 fail, 6598 tests in 207 files. The failure is the grok mediator case, which also fails on `7fded111` (reproduced by the reviewer). All 15 isolated lanes pass, one test skipped there |
| `bun run ak validate` | rc 0: 0 errors, 43 warnings, 169 notes, 140 skill-style warnings, 0 checks skipped, 0 checks unavailable; default install |
| `bun run ak build` | rc 0 |
| `bun run lint` | rc 0: no new violations; 2630 recorded in the baseline (2 lowered this round) |
| `bun run lint:growth` | rc 0: nothing beyond `7fded111` |
| `bun run fmt:check` | rc 0: 672 files |
| `bun run arch` | rc 0: 244 src files, 0 boundary or purity violations, 527 baselined unused exports (1 removed) |
| `tools/cursor/self-host.sh --check` | rc 0 |

## Red before, green after

The round-2 tests of `5db7564f` were run against the `src/` of `4f8cf144`, the re-reviewed head:
145 pass, 18 fail. The 18 failures are 13 new round-2 tests and 5 changed tests. Four changed
tests now assert the rolled-back moved-HEAD effects, delivery only from a landed commit, the
fail-closed lock and the unreadable log. The fifth is the store-level reuse test, whose call
signature changed. All 18 pass at `5db7564f`. Three added tests pass on both heads, because they isolate guards that were
already correct: a revocation between reuse selection and acceptance (M32), an empty commit under a
reuse (M36, M41), and an assignment log that reads as missing but cannot be written (M42). Round 2 had shadowed those
guards with new checks, and these tests keep each mutation able to fail.

## Mutations at `5db7564f`

All 59 apply, and every one fails at least one targeted test:

```
M1 3, M2 1, M3 5, M4 1, M5 1, M6 2, M7 2, M8 1, M9 1, M10 1, M11 1, M12 1, M13 4, M14 1, M15 2,
M16 1, M17 2, M18 1, M19 1, M20 1, M21 1, M22 6, M23 3, M24 1, M25 1, M26 1, M27 1, M28 2, M29 1,
M30 1, M31 1, M32 1, M33 4, M34 2, M35 1, M36 1, M37 1, M38 1, M39 1, M40 1, M41 1, M42 1, M43 1,
M44 1, M45 1, M46 1, M47 2, M48 1, M49 1, M50 1, M51 1, M52 2, M53 2, M54 1, M55 1, M56 1, M57 1,
M58 1, M59 1
```

The counts are failing tests per mutation. On a first run at a pre-commit snapshot M32, M36, M41 and
M42 survived. The isolating tests above were added before this commit, and the run above is after them.
