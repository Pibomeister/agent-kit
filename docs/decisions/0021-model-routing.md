# ADR-0021 — Runtime model routing registry (`ak route`)

**Status:** Accepted (partial: the source document has not been read in full, so some placements are inferred).
**Date:** 2026-12-19. **Amended:** 2026-12-24, when the registry moved to `research/routing/`.
**Authority:** Maintainer directive, 2026-12-19 ("Model routing for AgentKit and FirstMate"), and the
maintainer ruling on the registry's location: no denylist exception; move the registry into
`research/` or `provenance/`, or drop it.
**Prior art read:** `AGENTS.md` ("Model routing is stripped, and the stripping is enforced"),
`src/denylist.ts`, `src/validation/content.ts`, `src/council/quota.ts`,
`docs/decisions/0015-council-blind-veto.md`.

## Context

The catalog and the built bundles carry no model names, prices or effort ladders. Skills stay
portable across hosts and never tell an agent to pick a model by name.

Operators and orchestrators that run agent-kit from a checkout still need one shared, schema-checked
table and a command that answers which active model fills a tier or a scenario. The command must
enforce cross-family exclusions, respect `quota-axi` headroom and never select a disqualified model.

## Decision

1. **The registry is data under `research/routing/`.** `research/routing/registry.json` is the only
   committed file that holds the routing table. `research/routing/README.md` records what each
   placement rests on. Keep model names and prices out of this record, `src/routing/` and `tests/routing/`.
2. **The denylist gets no new exemption.** `DENYLIST_EXEMPT_PREFIXES` in `src/validation/content.ts`
   is unchanged. `research/` was already outside the scan, and nothing under it ships in a bundle.
   `tests/routing/registry.test.ts` runs the content validator on a temporary tree. It checks that
   the validator flags a denied name at the routing source paths, including the former defaults
   path, and at this record's path. The same name passes at the research registry path.
   The validator exempts `tests/`.
3. **`ak route` reads the registry at run time.** `readRoutingRegistry` in `src/routing/config.ts`
   reads the file by path. No source file imports it. A checkout without a valid registry makes every
   `ak route` subcommand that needs a table fail, with or without `--config`.
4. **`ak route` has four subcommands:** `select`, `tiers`, `scenarios` and `check`. It is a
   maintainer command in `src/cli.ts` and is not part of the packaged `ak`.
5. **Validation is strict.** `src/routing/config.ts` rejects a table with duplicate ids, a
   disqualified id marked active, a scenario that pins an excluded or unavailable entry, a scenario
   that pins an entry from another tier, or a scenario with no reachable active entry.
6. **Disqualification binds overrides.** The entries that the committed registry marks `excluded` are
   disqualified from every role. A `--config` table that marks one of them active is refused.
   `src/routing/resolve.ts` takes the same set as a required argument and skips those ids even in a
   table that was never validated.
7. **Resolution fails closed.** An unknown `--exclude-family` or `--exclude-model` value is an error,
   so a typo or a runner name in place of a family cannot seat the author's own family. Quota
   headroom uses `parseQuotaReport`, `readQuotaAxi` and `runnerHasSpareQuota` from
   `src/council/quota.ts`, and a failed or missing `quota-axi` stops the command.

## What is still open

The directive's source document needs a sign-in and was not read in full. The registry therefore sets
`source.completeness` to `partial` and lists the missing parts in `source.pending_sections`. A
placement that the directive did not state carries `placementStatus: "inferred"`, and a scenario row
that awaits the document carries `sourceStatus: "provisional"`. Every route decision reports both the
table's completeness and the scenario's status.

## Consequences

- Changing a placement is a data change in `research/routing/registry.json`. No code changes.
- Removing an `excluded` entry from the registry lifts its disqualification, so that
  deletion is a policy change.
- The bundles gain no routing content. Only their version changes.
