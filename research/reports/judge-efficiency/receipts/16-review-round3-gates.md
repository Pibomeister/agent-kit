# Receipt: third independent review, fix round 3

**Verified code revision:** `574a3f594d23b544b228e4f216c3c1b866bf3121` on `ak-eff/integration`.

The commit that adds this receipt adds this file only. It touches no code, test or probe. Commits
the no-mistakes gate and CI add after it are measured again at the final head, and the worker's
report gives those figures, because a file cannot name the commit that contains it.

## Instrument

- WSL Ubuntu, kernel 6.18.58.1-microsoft-standard-WSL2; bun 1.3.14, node v26.13.1, git 2.53.0.
- A clean git worktree at the exact commit. `.donors/` was copied in, 15 donors. `node_modules` was
  hard-linked from a sibling checkout, never symlinked. There was no `ak.install.yaml`: default-install figures.
- The mutations ran on a separate `git archive` extract of the same commit.

## Gates

| Gate | Result |
|---|---|
| `bun run test` | rc 1 in 1962 s. Ordinary lane: 6587 pass, 30 skip, 1 fail, 6618 tests in 207 files. The failure is the grok mediator case, which also fails on `7fded111`. All 15 isolated lanes pass: 1018 pass, 1 skip |
| `bun run ak validate` | rc 0: 0 errors, 43 warnings, 169 notes, 140 skill-style warnings, 0 checks skipped, 0 checks unavailable; default install |
| `bun run ak build` | rc 0 |
| `bun run lint` | rc 0: no new violations; 2630 recorded in the baseline |
| `bun run lint:growth` | rc 0: nothing beyond `7fded111` |
| `bun run fmt:check` | rc 0: 672 files |
| `bun run arch` | rc 0: 244 src files, 0 boundary or purity violations, 527 baselined unused exports |
| `tools/cursor/self-host.sh --check` | rc 0 |

## Red before, green after

The five changed test files of `574a3f59` (`judge-work`, `review-guardrails`, `skills-learn`,
`doctor-loop`, `memory-deep`) were run against the `src/` of `4e2d9540`, the re-reviewed head:
175 pass, 4 fail. The 4 failures are the round-3 fix tests: the rejected `review rollback --to`
(finding 1), the source application record under a cross-request reuse (finding 2), and the
request closed before dispatch with coalescing on and off (finding 4). All pass at `574a3f59`. The
three placement controls of finding 3 pass on both heads, because the placements exist on both;
mutations M63, M64 and M65 show each can fail.

## Mutations at `574a3f59`

All 65 apply, and every one fails at least one targeted test:

```
M1 3, M2 1, M3 5, M4 1, M5 1, M6 2, M7 2, M8 1, M9 1, M10 1, M11 1, M12 1, M13 4, M14 1, M15 2,
M16 1, M17 2, M18 1, M19 1, M20 1, M21 1, M22 6, M23 4, M24 1, M25 1, M26 1, M27 1, M28 2, M29 1,
M30 1, M31 1, M32 1, M33 4, M34 2, M35 1, M36 1, M37 1, M38 1, M39 1, M40 1, M41 1, M42 1, M43 1,
M44 1, M45 1, M46 1, M47 2, M48 1, M49 1, M50 1, M51 1, M52 2, M53 2, M54 1, M55 1, M56 1, M57 1,
M58 1, M59 1, M60 1, M61 1, M62 2, M63 1, M64 1, M65 1
```

The counts are failing tests per mutation.
