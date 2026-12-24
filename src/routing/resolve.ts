/**
 * Pure deterministic model route resolver (ADR-0021).
 *
 * Never selects a disqualified, excluded, or unavailable entry; fails closed on
 * unknown family/model exclusions (so typos or runner/family mixups cannot
 * break cross-family independence); and fails closed when no eligible candidate
 * remains. Performs no I/O, clock reads, or process access.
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

/** The ids a table marks `excluded`. Those of the committed registry bind every other table. */
export function excludedIds(table: ModelRoutingTable): Set<string> {
  return new Set(table.models.filter((entry) => entry.status === "excluded").map((entry) => entry.id));
}

function buildModelIndex(entries: readonly ModelEntry[]): Map<string, ModelEntry> {
  const index = new Map<string, ModelEntry>();
  for (const entry of entries) index.set(entry.id, entry);
  return index;
}

function knownFamilies(entries: readonly ModelEntry[]): Set<string> {
  const families = new Set<string>();
  for (const entry of entries) families.add(entry.family);
  return families;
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
  disqualified: ReadonlySet<string>,
): ActiveModelEntry[] {
  const seen = new Set<string>();
  const ordered: ActiveModelEntry[] = [];

  for (const id of preferredIds) {
    if (seen.has(id)) continue;
    const found = index.get(id);
    if (found === undefined) continue;
    seen.add(id);
    if (disqualified.has(found.id)) {
      skipped.push({ id: found.id, reason: "excluded" });
      continue;
    }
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
    if (disqualified.has(entry.id)) {
      skipped.push({ id: entry.id, reason: "excluded" });
      continue;
    }
    ordered.push(entry);
  }

  return ordered;
}

function failClosed(
  table: ModelRoutingTable,
  scenario: string | null,
  scenarioSourceStatus: "confirmed" | "provisional" | null,
  requestedTier: RoutingTier | null,
  error: string,
  skipped: readonly SkippedCandidate[],
  quotaChecked: boolean,
): RouteDecision {
  return {
    ok: false,
    scenario,
    scenarioSourceStatus,
    tableCompleteness: table.source.completeness,
    requestedTier,
    tier: null,
    usedFallbackTier: false,
    error,
    skipped,
    quotaChecked,
  };
}

/** Resolves one ordered candidate chain for a scenario or explicit tier. */
export function resolveRoute(
  table: ModelRoutingTable,
  request: RouteRequest,
  disqualified: ReadonlySet<string>,
): RouteDecision {
  const quotaChecked = request.hasSpareQuota !== undefined;
  if (request.scenario !== undefined && request.tier !== undefined) {
    return failClosed(
      table,
      request.scenario,
      null,
      request.tier,
      "specify either scenario or tier, not both",
      [],
      quotaChecked,
    );
  }
  if (request.scenario === undefined && request.tier === undefined) {
    return failClosed(table, null, null, null, "specify either scenario or tier", [], quotaChecked);
  }

  const index = buildModelIndex(table.models);
  const families = knownFamilies(table.models);

  for (const family of request.excludeFamilies ?? []) {
    if (!families.has(family)) {
      const valid = [...families].toSorted().join(", ");
      return failClosed(
        table,
        request.scenario ?? null,
        null,
        request.tier ?? null,
        `unknown exclude-family '${family}' (known families: ${valid})`,
        [],
        quotaChecked,
      );
    }
  }
  for (const id of request.excludeModels ?? []) {
    if (!index.has(id)) {
      const valid = [...index.keys()].toSorted().join(", ");
      return failClosed(
        table,
        request.scenario ?? null,
        null,
        request.tier ?? null,
        `unknown exclude-model '${id}' (known entries: ${valid})`,
        [],
        quotaChecked,
      );
    }
  }

  let scenarioName: string | null = null;
  let scenarioSourceStatus: "confirmed" | "provisional" | null = null;
  let primaryTier: RoutingTier;
  let searchTiers: readonly RoutingTier[];
  let preferredIds: readonly string[] = [];

  if (request.scenario !== undefined) {
    const route = findScenario(table.scenarios, request.scenario);
    if (route === undefined) {
      const known = table.scenarios.map((item) => item.scenario).join(", ");
      const hint = known.length > 0 ? ` (known: ${known})` : "";
      return failClosed(
        table,
        request.scenario,
        null,
        null,
        `unknown scenario '${request.scenario}'${hint}`,
        [],
        quotaChecked,
      );
    }
    scenarioName = route.scenario;
    scenarioSourceStatus = route.sourceStatus;
    primaryTier = route.tier;
    searchTiers = route.fallbackTiers ? [route.tier, ...route.fallbackTiers] : [route.tier];
    preferredIds = route.preferredModels ?? [];
  } else {
    const requested = request.tier;
    if (requested === undefined) {
      return failClosed(table, null, null, null, "specify either scenario or tier", [], quotaChecked);
    }
    primaryTier = requested;
    searchTiers = [requested];
  }

  const excludedFamilies = new Set(request.excludeFamilies ?? []);
  const excludedModels = new Set(request.excludeModels ?? []);
  const skipped: SkippedCandidate[] = [];
  const eligible: ActiveModelEntry[] = [];

  for (const currentTier of searchTiers) {
    const preferred = currentTier === primaryTier ? preferredIds : [];
    const candidates = orderedTierCandidates(table.models, index, currentTier, preferred, skipped, disqualified);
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
    return failClosed(
      table,
      scenarioName,
      scenarioSourceStatus,
      primaryTier,
      `no eligible active model for ${target}`,
      skipped,
      quotaChecked,
    );
  }

  return {
    ok: true,
    scenario: scenarioName,
    scenarioSourceStatus,
    tableCompleteness: table.source.completeness,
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
export function summarizeTiers(table: ModelRoutingTable, disqualified: ReadonlySet<string>): TierSummary {
  const buckets: Record<RoutingTier, ActiveModelEntry[]> = {
    small: [],
    mid: [],
    frontier: [],
  };
  const excluded: InactiveModelEntry[] = [];
  const unavailable: InactiveModelEntry[] = [];

  for (const entry of table.models) {
    if (entry.status === "active" && !disqualified.has(entry.id)) {
      buckets[entry.tier].push(entry);
    } else if (entry.status === "active") {
      excluded.push({
        id: entry.id,
        label: entry.label,
        provider: entry.provider,
        runner: entry.runner,
        family: entry.family,
        status: "excluded",
        reason: "Disqualified by the committed registry; unused for any role.",
      });
    } else if (entry.status === "excluded") {
      excluded.push(entry);
    } else {
      unavailable.push(entry);
    }
  }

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
