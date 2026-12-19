/**
 * Pure deterministic model route resolver (ADR-0020).
 *
 * Never selects an excluded or unavailable entry, never ignores caller family
 * or model exclusions, and fails closed when no eligible candidate remains.
 * Performs no I/O, clock reads, or process access.
 */

import {
  ROUTING_TIERS,
  type ActiveModelEntry,
  type InactiveModelEntry,
  type ModelEntry,
  type ModelRoutingTable,
  type RouteDecision,
  type RouteRequest,
  type RoutingTier,
  type ScenarioRoute,
  type SkippedCandidate,
  type TierSummary,
} from "./types.ts";

function buildModelIndex(entries: readonly ModelEntry[]): Map<string, ModelEntry> {
  const index = new Map<string, ModelEntry>();
  for (const entry of entries) index.set(entry.id, entry);
  return index;
}

function findScenario(scenarios: readonly ScenarioRoute[], name: string): ScenarioRoute | undefined {
  for (const item of scenarios) {
    if (item.scenario === name) return item;
  }
  return undefined;
}

function orderedTierCandidates(
  entries: readonly ModelEntry[],
  index: ReadonlyMap<string, ModelEntry>,
  tier: RoutingTier,
  preferredIds: readonly string[],
  skipped: SkippedCandidate[],
): ActiveModelEntry[] {
  const seen = new Set<string>();
  const ordered: ActiveModelEntry[] = [];

  for (const id of preferredIds) {
    if (seen.has(id)) continue;
    const found = index.get(id);
    if (found === undefined) continue;
    seen.add(id);
    if (found.status !== "active") {
      skipped.push({ id: found.id, reason: found.status });
      continue;
    }
    if (found.tier === tier) ordered.push(found);
  }

  for (const entry of entries) {
    if (entry.status !== "active") continue;
    if (entry.tier !== tier) continue;
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    ordered.push(entry);
  }

  return ordered;
}

function failClosed(
  scenario: string | null,
  requestedTier: RoutingTier | null,
  error: string,
  skipped: readonly SkippedCandidate[],
  quotaChecked: boolean,
): RouteDecision {
  return {
    ok: false,
    scenario,
    requestedTier,
    tier: null,
    usedFallbackTier: false,
    error,
    skipped,
    quotaChecked,
  };
}

/** Resolves one ordered candidate chain for a scenario or explicit tier. */
export function resolveRoute(table: ModelRoutingTable, request: RouteRequest): RouteDecision {
  const quotaChecked = request.hasSpareQuota !== undefined;
  if (request.scenario !== undefined && request.tier !== undefined) {
    return failClosed(request.scenario, request.tier, "specify either scenario or tier, not both", [], quotaChecked);
  }
  if (request.scenario === undefined && request.tier === undefined) {
    return failClosed(null, null, "specify either scenario or tier", [], quotaChecked);
  }

  let scenarioName: string | null = null;
  let primaryTier: RoutingTier;
  let searchTiers: readonly RoutingTier[];
  let preferredIds: readonly string[] = [];

  if (request.scenario !== undefined) {
    const route = findScenario(table.scenarios, request.scenario);
    if (route === undefined) {
      const known = table.scenarios.map((item) => item.scenario).join(", ");
      const hint = known.length > 0 ? ` (known: ${known})` : "";
      return failClosed(request.scenario, null, `unknown scenario '${request.scenario}'${hint}`, [], quotaChecked);
    }
    scenarioName = route.scenario;
    primaryTier = route.tier;
    searchTiers = route.fallbackTiers ? [route.tier, ...route.fallbackTiers] : [route.tier];
    preferredIds = route.preferredModels ?? [];
  } else {
    // request.tier is defined because both-undefined returned above.
    const requested = request.tier;
    if (requested === undefined) {
      return failClosed(null, null, "specify either scenario or tier", [], quotaChecked);
    }
    primaryTier = requested;
    searchTiers = [requested];
  }

  const excludedFamilies = new Set(request.excludeFamilies ?? []);
  const excludedModels = new Set(request.excludeModels ?? []);
  const index = buildModelIndex(table.models);
  const skipped: SkippedCandidate[] = [];
  const eligible: ActiveModelEntry[] = [];

  for (const currentTier of searchTiers) {
    const preferred = currentTier === primaryTier ? preferredIds : [];
    const candidates = orderedTierCandidates(table.models, index, currentTier, preferred, skipped);
    for (const candidate of candidates) {
      if (excludedModels.has(candidate.id)) {
        skipped.push({ id: candidate.id, reason: "model-excluded" });
        continue;
      }
      if (excludedFamilies.has(candidate.family)) {
        skipped.push({ id: candidate.id, reason: "family-excluded" });
        continue;
      }
      if (request.hasSpareQuota !== undefined && !request.hasSpareQuota(candidate.runner)) {
        skipped.push({ id: candidate.id, reason: "no-spare-quota" });
        continue;
      }
      eligible.push(candidate);
    }
  }

  const [selected, ...fallbacks] = eligible;
  if (selected === undefined) {
    const target = scenarioName !== null ? `scenario '${scenarioName}' (tier ${primaryTier})` : `tier '${primaryTier}'`;
    return failClosed(scenarioName, primaryTier, `no eligible active model for ${target}`, skipped, quotaChecked);
  }

  return {
    ok: true,
    scenario: scenarioName,
    requestedTier: primaryTier,
    tier: selected.tier,
    usedFallbackTier: selected.tier !== primaryTier,
    selected,
    fallbacks,
    skipped,
    quotaChecked,
  };
}

/** Groups active models by tier and separates excluded and unavailable entries. */
export function summarizeTiers(table: ModelRoutingTable): TierSummary {
  const buckets: Record<RoutingTier, ActiveModelEntry[]> = {
    small: [],
    mid: [],
    frontier: [],
  };
  const excluded: InactiveModelEntry[] = [];
  const unavailable: InactiveModelEntry[] = [];

  for (const entry of table.models) {
    if (entry.status === "active") {
      buckets[entry.tier].push(entry);
    } else if (entry.status === "excluded") {
      excluded.push(entry);
    } else {
      unavailable.push(entry);
    }
  }

  // Ensure every declared tier key exists in canonical order.
  const tiers: Record<RoutingTier, readonly ActiveModelEntry[]> = {
    small: buckets[ROUTING_TIERS[0]],
    mid: buckets[ROUTING_TIERS[1]],
    frontier: buckets[ROUTING_TIERS[2]],
  };

  return {
    source: table.source,
    tiers,
    excluded,
    unavailable,
  };
}
