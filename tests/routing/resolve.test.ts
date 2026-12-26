import { describe, expect, test } from "bun:test";

import { FIXTURE_DISQUALIFIED, FIXTURE_TABLE } from "./fixture.ts";
import { excludedIds, resolveRoute, summarizeTiers } from "../../src/routing/resolve.ts";
import {
  ROUTING_TIERS,
  type ActiveModelEntry,
  type InactiveModelEntry,
  type ModelRoutingTable,
  type RouteRequest,
  type SkipReason,
  type SkippedCandidate,
} from "../../src/routing/types.ts";

function route(table: ModelRoutingTable, request: RouteRequest) {
  return resolveRoute(table, request, FIXTURE_DISQUALIFIED);
}

test("summarizeTiers keeps fixture entries under their declared tiers when enumeration order reverses", () => {
  Array.prototype.reverse.call(ROUTING_TIERS);
  try {
    const { tiers } = summarizeTiers(FIXTURE_TABLE, FIXTURE_DISQUALIFIED);
    expect(tiers.small.map((entry) => entry.id)).toEqual(["north/small-a", "south/small-b", "west/small-c"]);
    expect(tiers.mid.map((entry) => entry.id)).toEqual(["west/mid-c", "east/mid-d"]);
    expect(tiers.frontier.map((entry) => entry.id)).toEqual(["west/frontier-c"]);
  } finally {
    Array.prototype.reverse.call(ROUTING_TIERS);
  }
});

describe("resolveRoute", () => {
  test("excludedIds returns the excluded entries and not the unavailable one", () => {
    expect(excludedIds(FIXTURE_TABLE)).toEqual(new Set(FIXTURE_DISQUALIFIED));
  });

  test("selects preferred small-tier model first for scout and reports provisional/partial provenance", () => {
    const decision = route(FIXTURE_TABLE, { scenario: "scout" });
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.requestedTier).toBe("small");
    expect(decision.tier).toBe("small");
    expect(decision.usedFallbackTier).toBe(false);
    expect(decision.scenarioSourceStatus).toBe("provisional");
    expect(decision.tableCompleteness).toBe("partial");
    expect(decision.selected.id).toBe("north/small-a");
    expect(decision.fallbacks.map((entry) => entry.id)).toEqual([
      "south/small-b",
      "west/small-c",
      "west/mid-c",
      "east/mid-d",
    ]);
  });

  test("honors cross-family exclusion for independent mid-tier review", () => {
    const decision = route(FIXTURE_TABLE, {
      scenario: "review",
      excludeFamilies: ["family-c"],
    });
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.selected.id).toBe("east/mid-d");
    expect(decision.tier).toBe("mid");
    expect(decision.usedFallbackTier).toBe(false);
    expect(decision.fallbacks).toEqual([]);
    const reasons: SkipReason[] = decision.skipped.map((item: SkippedCandidate) => item.reason);
    expect(reasons).toEqual(["family-excluded", "family-excluded"]);
  });

  test("fails closed on unknown exclude-family or exclude-model values (never breaks independence)", () => {
    // A runner name instead of its family must fail closed, not return that runner's entry.
    const wrongRunner = route(FIXTURE_TABLE, {
      scenario: "review",
      excludeFamilies: ["runner-c"],
    });
    expect(wrongRunner.ok).toBe(false);
    if (!wrongRunner.ok) expect(wrongRunner.error).toContain("unknown exclude-family 'runner-c'");

    // Case mismatch must also fail closed.
    const wrongCase = route(FIXTURE_TABLE, {
      scenario: "review",
      excludeFamilies: ["Family-C"],
    });
    expect(wrongCase.ok).toBe(false);
    if (!wrongCase.ok) expect(wrongCase.error).toContain("unknown exclude-family 'Family-C'");

    // Short model name without provider prefix must fail closed.
    const shortId = route(FIXTURE_TABLE, {
      scenario: "review",
      excludeModels: ["mid-c"],
    });
    expect(shortId.ok).toBe(false);
    if (!shortId.ok) expect(shortId.error).toContain("unknown exclude-model 'mid-c'");
  });

  test("falls back across tiers when primary tier candidates are excluded or out of quota", () => {
    const decision = route(FIXTURE_TABLE, {
      scenario: "plan",
      excludeFamilies: ["family-c"],
    });
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.requestedTier).toBe("frontier");
    expect(decision.tier).toBe("mid");
    expect(decision.usedFallbackTier).toBe(true);
    expect(decision.selected.id).toBe("east/mid-d");
  });

  test("direct tier lookup does not spill into another tier", () => {
    const decision = route(FIXTURE_TABLE, {
      tier: "frontier",
      excludeFamilies: ["family-c"],
    });
    expect(decision.ok).toBe(false);
    if (decision.ok) return;
    expect(decision.requestedTier).toBe("frontier");
    expect(decision.error).toContain("tier 'frontier'");
    expect(decision.skipped).toEqual([{ id: "west/frontier-c", reason: "family-excluded" }]);
  });

  test("filters by model exclusion and quota headroom, failing closed when none remain", () => {
    const withQuota = route(FIXTURE_TABLE, {
      scenario: "scout",
      excludeModels: ["north/small-a"],
      hasSpareQuota: (runner) => runner === "runner-c",
    });
    expect(withQuota.ok).toBe(true);
    if (withQuota.ok) {
      expect(withQuota.quotaChecked).toBe(true);
      expect(withQuota.selected.id).toBe("west/small-c");
      expect(withQuota.skipped).toContainEqual({ id: "north/small-a", reason: "model-excluded" });
      expect(withQuota.skipped).toContainEqual({ id: "south/small-b", reason: "no-spare-quota" });
    }

    const empty = route(FIXTURE_TABLE, {
      scenario: "scout",
      hasSpareQuota: () => false,
    });
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.quotaChecked).toBe(true);
      expect(empty.error).toContain("no eligible active model");
    }
  });

  test("never selects disqualified, excluded, or unavailable models even if marked active in an unvalidated table", () => {
    const active: ActiveModelEntry = {
      id: "west/small-c",
      label: "Entry west/small-c",
      provider: "west",
      runner: "runner-c",
      family: "family-c",
      tier: "small",
      status: "active",
      placementStatus: "inferred",
    };
    const reactivatedDisqualified: ActiveModelEntry = {
      id: "north/barred-2",
      label: "Barred 2",
      provider: "north",
      runner: "runner-a",
      family: "family-e",
      tier: "small",
      status: "active",
      placementStatus: "confirmed",
    };
    const unavailable: InactiveModelEntry = {
      id: "north/absent-3",
      label: "Absent 3",
      provider: "north",
      runner: "runner-a",
      family: "family-e",
      status: "unavailable",
      reason: "not listed",
    };
    const custom: ModelRoutingTable = {
      schema_version: 1,
      source: FIXTURE_TABLE.source,
      models: [reactivatedDisqualified, unavailable, active],
      scenarios: [
        {
          scenario: "helper",
          tier: "small",
          preferredModels: ["north/barred-2", "north/absent-3"],
          sourceStatus: "provisional",
        },
      ],
    };

    const decision = route(custom, { scenario: "helper" });
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.selected.id).toBe("west/small-c");
    expect(decision.skipped).toEqual([
      { id: "north/barred-2", reason: "excluded" },
      { id: "north/absent-3", reason: "unavailable" },
    ]);
    expect(summarizeTiers(custom, FIXTURE_DISQUALIFIED).excluded.map((e) => e.id)).toEqual(["north/barred-2"]);
    expect(summarizeTiers(custom, FIXTURE_DISQUALIFIED).unavailable.map((e) => e.id)).toEqual(["north/absent-3"]);
  });

  test("rejects ambiguous, empty, or unknown selectors", () => {
    expect(route(FIXTURE_TABLE, {}).ok).toBe(false);
    expect(route(FIXTURE_TABLE, { scenario: "scout", tier: "small" }).ok).toBe(false);
    const unknown = route(FIXTURE_TABLE, { scenario: "nonexistent" });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toContain("unknown scenario 'nonexistent'");
  });
});
