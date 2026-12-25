/**
 * Pure domain types for `ak route` (ADR-0021).
 *
 * The code under `src/routing/` names no model and carries no price. That data
 * lives in `research/routing/registry.json`.
 */

export const ROUTING_TIERS = ["small", "mid", "frontier"] as const;

export type RoutingTier = (typeof ROUTING_TIERS)[number];

export interface ActiveModelEntry {
  id: string;
  label: string;
  provider: string;
  /** Opaque provider key matched against `quota-axi --json` rows. */
  runner: string;
  /** Model family id used for cross-family independence filtering. */
  family: string;
  tier: RoutingTier;
  status: "active";
  /** Whether tier placement is directly confirmed or inferred pending the full source artifact. */
  placementStatus: "confirmed" | "inferred";
  /** Relative provider cost multiplier when published. */
  costMultiplier?: number;
  notes?: string;
}

export interface InactiveModelEntry {
  id: string;
  label: string;
  provider: string;
  runner: string;
  family: string;
  status: "excluded" | "unavailable";
  reason: string;
}

export type ModelEntry = ActiveModelEntry | InactiveModelEntry;

export interface ScenarioRoute {
  scenario: string;
  tier: RoutingTier;
  fallbackTiers?: readonly RoutingTier[];
  preferredModels?: readonly string[];
  notes?: string;
  sourceStatus: "confirmed" | "provisional";
}

interface RoutingSourceMeta {
  document: string;
  completeness: "partial" | "complete";
  pending_sections: readonly string[];
}

export interface ModelRoutingTable {
  schema_version: 1;
  source: RoutingSourceMeta;
  models: readonly ModelEntry[];
  scenarios: readonly ScenarioRoute[];
}

export interface RouteRequest {
  scenario?: string;
  tier?: RoutingTier;
  excludeFamilies?: readonly string[];
  excludeModels?: readonly string[];
  /** Optional predicate returning true when a runner has spare quota. */
  hasSpareQuota?: (runner: string) => boolean;
}

export type SkipReason = "excluded" | "unavailable" | "family-excluded" | "model-excluded" | "no-spare-quota";

export interface SkippedCandidate {
  id: string;
  reason: SkipReason;
}

export type RouteDecision =
  | {
      ok: true;
      scenario: string | null;
      scenarioSourceStatus: "confirmed" | "provisional" | null;
      tableCompleteness: "partial" | "complete";
      requestedTier: RoutingTier;
      tier: RoutingTier;
      usedFallbackTier: boolean;
      selected: ActiveModelEntry;
      fallbacks: readonly ActiveModelEntry[];
      skipped: readonly SkippedCandidate[];
      quotaChecked: boolean;
    }
  | {
      ok: false;
      scenario: string | null;
      scenarioSourceStatus: "confirmed" | "provisional" | null;
      tableCompleteness: "partial" | "complete";
      requestedTier: RoutingTier | null;
      tier: null;
      usedFallbackTier: false;
      error: string;
      skipped: readonly SkippedCandidate[];
      quotaChecked: boolean;
    };

export interface TierSummary {
  source: RoutingSourceMeta;
  tiers: Record<RoutingTier, readonly ActiveModelEntry[]>;
  excluded: readonly InactiveModelEntry[];
  unavailable: readonly InactiveModelEntry[];
}
