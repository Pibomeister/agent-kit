import type { ModelRoutingTable, RoutingTier, ActiveModelEntry } from "../../src/routing/types.ts";

/**
 * A synthetic routing table. Its ids, families and runners are invented, so the
 * routing tests name no real model; the real table is research/routing/registry.json.
 */

function active(
  id: string,
  letter: string,
  tier: RoutingTier,
  extra: Partial<ActiveModelEntry> = {},
): ActiveModelEntry {
  return {
    id,
    label: `Entry ${id}`,
    provider: id.slice(0, id.indexOf("/")),
    runner: `runner-${letter}`,
    family: `family-${letter}`,
    tier,
    status: "active",
    placementStatus: "confirmed",
    ...extra,
  };
}

const barred = { provider: "north", runner: "runner-a", family: "family-e" } as const;

export const FIXTURE_TABLE: ModelRoutingTable = {
  schema_version: 1,
  source: { document: "Synthetic routing table", completeness: "partial", pending_sections: ["Section left open"] },
  models: [
    active("north/small-a", "a", "small", { costMultiplier: 0.5 }),
    active("south/small-b", "b", "small"),
    active("west/small-c", "c", "small", { placementStatus: "inferred" }),
    active("west/mid-c", "c", "mid"),
    active("east/mid-d", "d", "mid"),
    active("west/frontier-c", "c", "frontier", { placementStatus: "inferred" }),
    { ...barred, id: "north/barred-1", label: "Barred 1", status: "excluded", reason: "Below the floor." },
    { ...barred, id: "north/barred-2", label: "Barred 2", status: "excluded", reason: "Below the floor." },
    { ...barred, id: "north/absent-3", label: "Absent 3", status: "unavailable", reason: "Not listed yet." },
  ],
  scenarios: [
    {
      scenario: "scout",
      tier: "small",
      fallbackTiers: ["mid"],
      preferredModels: ["north/small-a", "south/small-b", "west/small-c"],
      sourceStatus: "provisional",
    },
    {
      scenario: "review",
      tier: "mid",
      fallbackTiers: ["frontier"],
      preferredModels: ["west/mid-c", "east/mid-d"],
      sourceStatus: "provisional",
    },
    {
      scenario: "plan",
      tier: "frontier",
      fallbackTiers: ["mid"],
      preferredModels: ["west/frontier-c"],
      sourceStatus: "provisional",
    },
  ],
};

/** The ids FIXTURE_TABLE excludes, passed where production passes the registry's. */
export const FIXTURE_DISQUALIFIED: ReadonlySet<string> = new Set(["north/barred-1", "north/barred-2"]);
