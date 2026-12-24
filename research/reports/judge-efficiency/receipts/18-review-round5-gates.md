# Receipt: fifth independent review, round-5 tidy-up (docs and controls)

**Verified code revision:** `b1768403d1fa1e5e12c66f5863a0b0727f57e77d` on `ak-eff/integration`.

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
| `bun run test` | rc 1 in 1987 s. Ordinary lane: 6610 pass, 30 skip, 1 fail, 6641 tests in 207 files. The failure is the grok mediator case, which also fails on `7fded111`. All 15 isolated lanes pass: 1018 pass, 1 skip |
| `bun run ak validate` | rc 0: 0 errors, 43 warnings, 169 notes, 140 skill-style warnings, 0 checks skipped, 0 checks unavailable; default install |
| `bun run ak build` | rc 0 |
| `bun run lint` | rc 0: no new violations; 2630 recorded in the baseline |
| `bun run lint:growth` | rc 0: nothing beyond `7fded111` |
| `bun run fmt:check` | rc 0: 672 files |
| `bun run arch` | rc 0: 244 src files, 0 boundary or purity violations, 527 baselined unused exports |
| `tools/cursor/self-host.sh --check` | rc 0 |

## What `b1768403` changes

Tests, the mutation probe and the handover only; `src/` is byte-identical to `b524a665`, the head
the fifth review measured. The four new controls pass at `b1768403` and fail under their mutation:
M72 (the store migration outside its transaction), M73 (the replay reading a declared
`unavailable` as a failure), M74 (the self-check without its `unobserved` term) and M75 (the
legacy result-row refusal turned off).

## Mutations at `b1768403`

All 75 apply, and every one fails at least one targeted test:

```
M1 3, M2 1, M3 5, M4 1, M5 1, M6 2, M7 2, M8 1, M9 1, M10 1, M11 1, M12 1, M13 5, M14 1, M15 2,
M16 1, M17 2, M18 1, M19 1, M20 2, M21 1, M22 6, M23 4, M24 1, M25 1, M26 1, M27 1, M28 2, M29 1,
M30 1, M31 1, M32 1, M33 4, M34 3, M35 1, M36 1, M37 1, M38 1, M39 1, M40 2, M41 1, M42 1, M43 1,
M44 1, M45 3, M46 1, M47 2, M48 1, M49 1, M50 1, M51 1, M52 2, M53 2, M54 1, M55 1, M56 1, M57 1,
M58 1, M59 1, M60 1, M61 1, M62 2, M63 1, M64 1, M65 1, M66 1, M67 1, M68 1, M69 1, M70 1, M71 1,
M72 1, M73 1, M74 1, M75 1
```

The counts are failing tests per mutation.
