# Receipt: fourth independent review, fix round 4

**Verified code revision:** `d7812726491af82d9d167891bfb3d5aec09798c8` on `ak-eff/integration`.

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
| `bun run test` | rc 1 in 1995 s. Ordinary lane: 6599 pass, 30 skip, 1 fail, 6630 tests in 207 files. The failure is the grok mediator case, which also fails on `7fded111`. All 15 isolated lanes pass: 1018 pass, 1 skip |
| `bun run ak validate` | rc 0: 0 errors, 43 warnings, 169 notes, 140 skill-style warnings, 0 checks skipped, 0 checks unavailable; default install |
| `bun run ak build` | rc 0 |
| `bun run lint` | rc 0: no new violations; 2630 recorded in the baseline |
| `bun run lint:growth` | rc 0: nothing beyond `7fded111` |
| `bun run fmt:check` | rc 0: 672 files |
| `bun run arch` | rc 0: 244 src files, 0 boundary or purity violations, 527 baselined unused exports |
| `tools/cursor/self-host.sh --check` | rc 0 |

## Red before, green after

The three changed test files of `d7812726` (`judge-work`, `review-guardrails`, `work-report`) were
run against the `src/` of `f02eea6b`, the re-reviewed head: 100 pass, 2 fail. The failures are the
refused legacy accept (finding 1) and the rejected raw-row commit (finding 2). Both pass at
`d7812726`. The finding-3 controls pass on both heads, because the behavior they guard is there on
both; M66, M69, M70 and M71 show each can fail.

## Mutations at `d7812726`

All 71 apply, and every one fails at least one targeted test:

```
M1 3, M2 1, M3 5, M4 1, M5 1, M6 2, M7 2, M8 1, M9 1, M10 1, M11 1, M12 1, M13 5, M14 1, M15 2,
M16 1, M17 2, M18 1, M19 1, M20 1, M21 1, M22 6, M23 4, M24 1, M25 1, M26 1, M27 1, M28 2, M29 1,
M30 1, M31 1, M32 1, M33 4, M34 3, M35 1, M36 1, M37 1, M38 1, M39 1, M40 2, M41 1, M42 1, M43 1,
M44 1, M45 3, M46 1, M47 2, M48 1, M49 1, M50 1, M51 1, M52 2, M53 2, M54 1, M55 1, M56 1, M57 1,
M58 1, M59 1, M60 1, M61 1, M62 2, M63 1, M64 1, M65 1, M66 1, M67 1, M68 1, M69 1, M70 1, M71 1
```

The counts are failing tests per mutation. M45 is re-anchored to the rewritten prepared write.
