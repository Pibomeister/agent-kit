# Receipt: review item 38, fix round 1

**Verified code revision:** `5f30dd8ff61aeafd23131be3e91e2aa473f7d021` on `ak-eff/integration`.

The commit that adds this receipt changes `tests/learn/judge-work.test.ts` (M2 and M5 controls),
`research/probes/judge-efficiency-mutations.sh` (M43, and `grep -a` for binary output) and
documents. It touches nothing under `src/`. Its test file and the M2, M5 and M43 mutations were
re-run (see the end of this file).

## Instrument

- WSL Ubuntu, kernel 6.18.58.1-microsoft-standard-WSL2; bun 1.3.14, node v26.13.1, git 2.53.0.
- A clean git worktree at the exact commit. `.donors/` was copied in, 15 donors. `node_modules` was
  hard-linked from a sibling checkout, never symlinked, so the Cursor overlay comparison reads real
  files. There was no `ak.install.yaml`: default-install figures.
- The mutations ran on a separate `git archive` extract of the same commit.

## Gates

| Gate | Result |
|---|---|
| `bun run test` | rc 1 in 2012 s: 6548 pass, 30 skip, 1 fail, 6579 tests in 207 files. The failure is the grok mediator case, which also fails on `origin/main` |
| `bun run ak validate` | rc 0: 0 errors, 43 warnings, 169 notes, 140 skill-style warnings, 0 checks skipped, 0 checks unavailable |
| `bun run ak build` | rc 0: 0 errors, 0 warnings, 1 note |
| `bun run lint` | rc 0: no new violations; 2632 recorded in the baseline |
| `bun run lint:growth` | rc 0: nothing beyond `7fded111` |
| `bun run fmt:check` | rc 0 |
| `bun run arch` | rc 0: 244 src files, 0 boundary or purity violations |

## Red before, green after

The new and changed tests were run against the source of `6745a0c0`, the reviewed head, with the
tests of `5f30dd8f`. 23 failed there and pass at `5f30dd8f`. The two long-synchronous tests pass on
both: the review faulted their instrument, not the behavior, and M37 is the mutation that shows they
can now fail.

## Mutations at `5f30dd8f`

```
M1-no-request-hold:  3 fail
M2-no-fence-check:  0 fail
M3-stage-fail-as-noop:  5 fail
M4-reuse-ignores-generation:  1 fail
M5-reuse-ignores-independence:  0 fail
M6-suppression-moves-retry:  2 fail
M7-claim-ignores-live-owner:  2 fail
M8-legacy-reply-left-pending:  1 fail
M9-nightly-schema-gate-off:  1 fail
M10-weekly-null-is-ok:  1 fail
M11-weekly-no-backoff:  1 fail
M12-one-trailer-per-commit:  1 fail
M13-reconcile-off:  2 fail
M14-rollback-keeps-unapplied:  1 fail
M15-cli-rollback-no-revoke:  1 fail
M16-discover-schema-as-failure:  1 fail
M17-unknown-usage-as-zero:  2 fail
M18-process-is-one-provider-request:  1 fail
M19-replay-ignores-eligibility:  1 fail
M20-held-success-counted-as-reply:  1 fail
M21-export-keeps-text:  1 fail
M22-recorded-arm-ignored:  4 fail
M23-task-not-unit:  2 fail
M24-pending-counted-missing:  1 fail
M25-unassigned-dropped:  1 fail
M26-pending-alert-off:  1 fail
M27-unsettled-alert-off:  1 fail
M28-cut-marker-removed:  2 fail
M29-dropped-guardrail-silent:  1 fail
M30-tempfail-not-quota:  1 fail
M31-accept-superseded:  1 fail
M32-apply-ignores-revocation:  1 fail
M33-failed-commit-keeps-effects:  3 fail
M34-reconcile-keeps-lost-effects:  1 fail
M35-legacy-ignores-enforce-claim:  1 fail
M36-reuse-ignores-head:  1 fail
M37-short-claim-deadline:  1 fail
M38-binding-dependency-dropped:  no failure count (compile error?)
M39-shadow-never-reuses:  1 fail
M40-apply-ignores-moved-ledger:  1 fail
M41-reuse-accept-ignores-head:  1 fail
M42-unwritten-assignment-in-cohort:  1 fail
M43-malformed-usage-dropped:  0 fail
M44-capped-guardrails-unreported:  1 fail
```

M2, M5 and M43 survived at `5f30dd8f`.

- M2 survived because the test's request row never existed, so the new closed-request check refused
  first. The test now enqueues the request.
- M5 survived because the executor checks independence before the store does. A store-level test now
  covers it.
- M43 was an equivalent mutant: `fromCamel({})` is already all-unknown. It now mutates back to
  dropping the entry.
- M38 printed no count because grep saw binary output. Run directly, it is 1 fail.

With the follow-up test and probe, M2, M5 and M43 are each 1 fail, and `judge-work.test.ts` passes
52 of 52. M1–M44 are all killed.
