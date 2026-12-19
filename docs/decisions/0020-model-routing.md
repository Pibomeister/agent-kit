# ADR-0020 — Runtime model routing registry (`ak route`)

**Status:** Accepted (partial; awaiting full sign-in-gated source artifact for remaining provider rows and scenario table).
**Date:** 2026-12-19.
**Authority:** Maintainer directive, 2026-12-19 ("Model routing for AgentKit and FirstMate", `https://claude.ai/artifact/GybKooJJFBJezTCE19qFJx`, covering Claude, Codex, Muse, Gemini, Kimi, Factory GLM-5.3-Flash, and MiniMax).
**Prior art read:** `AGENTS.md` ("Model routing is stripped, and the stripping is enforced"), `src/denylist.ts`, `src/validation/content.ts`, `src/council/quota.ts`, `docs/decisions/0015-council-blind-veto.md`.

## Context

`agent-kit` keeps shipped catalog content (`skills/`, `packs/`, `protocols/`, `roles/`, `references/`, `policies/`, `profiles/`, `adapters/`, `schemas/`, `templates/`, `catalog.yaml`, and built `dist/` bundles) free of hardcoded model names, pricing tables, and effort/tier ladders. That invariant remains essential: prompts and skills stay portable across hosts and never tell an agent to pick a model by name.

Operators and orchestrators running `agent-kit` (including FirstMate) still need one shared, schema-checked runtime routing table and CLI (`ak route`) that answers which active model fills a given tier or workflow scenario, enforces cross-family exclusions without failing open on unknown family or model names, respects `quota-axi` headroom, and permanently disqualifies underperforming models.

## Decision

1. **Add `ak route` (`src/routing/`) as a runtime CLI subcommand.**
   - `src/routing/types.ts`, `src/routing/defaults.ts`, and `src/routing/resolve.ts` are pure modules (registered in `tools/arch/check.ts` `PURE_MODULES`) with zero I/O, clock, or process access.
   - `src/routing/defaults.ts` (`ROUTING_REGISTRY_FILE`) is the single runtime source file holding the default routing table and `DISQUALIFIED_MODEL_IDS`.
   - `src/routing/config.ts` validates operator-supplied routing JSON files with Ajv (`--config <file>`) plus semantic invariants (no duplicate ids, no disqualified model marked active, no scenario pinning an excluded/unavailable model, no cross-tier scenario pinning, no scenario with zero reachable active entries).
   - `src/routing/resolve.ts` fails closed on unknown `--exclude-family` or `--exclude-model` values (so typos or runner/family mixups such as passing `claude` instead of `anthropic` cannot silently seat the author's family), and ignores any disqualified/excluded/unavailable entry even if handed an unvalidated table.
   - `src/routing/cli.ts` exposes `ak route select`, `ak route tiers`, `ak route scenarios`, and `ak route check`, reusing `parseQuotaReport`, `readQuotaAxi`, and `runnerHasSpareQuota` from `src/council/quota.ts` so quota headroom evaluation is never duplicated and always fails closed (including on missing or non-zero `quota-axi` runs).

2. **Directly confirmed model placements and exclusions (from maintainer directive, 2026-12-19):**
   - **Small tier (`small`, `placementStatus: "confirmed"`):**
     - `factory/glm-5.3-flash` (`GLM-5.3-Flash`, `0.06x` on Factory, `quota-axi` provider `droid`) next to `openai-codex/gpt-6-luna` (`GPT-6 Luna`, `quota-axi` provider `codex`).
   - **Mid tier (`mid`, `placementStatus: "confirmed"`):**
     - `anthropic/sonnet-5.5` (`Sonnet 5.5`) next to `kimi-code/k3.1-pro` (`Kimi K3.1 Pro`). Kimi K3.1 Pro is explicitly mid-tier next to Sonnet 5.5, never Opus 5.5 / frontier tier.
   - **Permanently excluded (`DISQUALIFIED_MODEL_IDS`, unused for any role):**
     - `factory/minimax-m3.1-flash` (`MiniMax M3.1 Flash`) and `factory/minimax-m3` (`MiniMax M3`): scored below Haiku 5.5 on an independent long-coding-session test; rejected by both `validateRoutingTable` (including `--config` overrides) and `resolveRoute` for every role.
   - **Unavailable in default table (`status: "unavailable"`):**
     - `factory/minimax-m4` (`MiniMax M4`): not on the Factory model list yet; tracked explicitly so default routing cannot select it until Factory lists it and an updated config/table promotes it.

3. **Inferred entries awaiting confirmation from the full source artifact (`placementStatus: "inferred"`):**
   - `anthropic/haiku-5.5` (`Haiku 5.5`) is placed in `small` as the referenced long-coding-session benchmark floor.
   - `anthropic/opus-5.5` (`Opus 5.5`) is placed in `frontier` by contrast with the confirmed mid-tier placement of Sonnet 5.5 and Kimi K3.1 Pro.
   - Both carry `placementStatus: "inferred"` so callers can distinguish them from directly confirmed rows until the full artifact is read.

4. **Narrow denylist boundary amendment (`src/validation/content.ts`).**
   - `DENYLIST_EXEMPT_PREFIXES` adds only two exact file paths: `src/routing/defaults.ts` (`ROUTING_REGISTRY_FILE`) and `docs/decisions/0020-model-routing.md` (`ROUTING_ADR_FILE`).
   - Every catalog directory, every root doc, every built `dist/` bundle, and every other `src/` file (including `src/routing/{types,resolve,config,cli}.ts`) stays strictly scanned by `content.denylist`.

## What awaits the full source artifact

The source artifact (`https://claude.ai/artifact/GybKooJJFBJezTCE19qFJx`, described by the directive as covering Claude, Codex, Muse, Gemini, Kimi, Factory GLM-5.3-Flash, and MiniMax) requires Claude sign-in and was not directly readable during initial implementation. Rather than guessing unverified model IDs or multipliers, `DEFAULT_ROUTING_TABLE.source.completeness` is set to `"partial"` and every `RouteDecision` carries `tableCompleteness` and `scenarioSourceStatus`:

- Haiku 5.5 and Opus 5.5 exact tier/role placements from the source artifact (currently `placementStatus: "inferred"`).
- Codex frontier tier placement and preferred roles.
- Muse tier placement and scenario assignments.
- Gemini tier placement and scenario assignments.
- Complete scenario-to-tier routing table from the artifact (current scenarios in `DEFAULT_ROUTING_TABLE` are tagged `sourceStatus: "provisional"` and can be overridden via `--config <file>`).

## Consequences

- `dist/` bundles and `catalog.yaml` do not change, preserving catalog purity and release-version invariance.
- `ak route select --scenario <id> --exclude-family <family> --quota` gives operators and FirstMate deterministic, fail-closed model selection with one shared `quota-axi` implementation.
- Once the full artifact text is supplied, updating `src/routing/defaults.ts` adds the remaining provider rows, flips confirmed placements/scenarios from `"inferred"`/`"provisional"` to `"confirmed"`, and sets `source.completeness` to `"complete"`.
