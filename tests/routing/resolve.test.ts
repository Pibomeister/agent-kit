import { describe, expect, test } from "bun:test";

import { DEFAULT_ROUTING_TABLE } from "../../src/routing/defaults.ts";
import { resolveRoute, summarizeTiers } from "../../src/routing/resolve.ts";
import type {
  ActiveModelEntry,
  InactiveModelEntry,
  ModelRoutingTable,
  SkipReason,
  SkippedCandidate,
} from "../../src/routing/types.ts";

describe("resolveRoute", () => {
  test("selects preferred small-tier model first for scout and reports provisional/partial provenance", () => {
    const decision = resolveRoute(DEFAULT_ROUTING_TABLE, { scenario: "scout" });
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.requestedTier).toBe("small");
    expect(decision.tier).toBe("small");
    expect(decision.usedFallbackTier).toBe(false);
    expect(decision.scenarioSourceStatus).toBe("provisional");
    expect(decision.tableCompleteness).toBe("partial");
    expect(decision.selected.id).toBe("factory/glm-5.3-flash");
    expect(decision.fallbacks.map((entry) => entry.id)).toEqual([
      "openai-codex/gpt-6-luna",
      "anthropic/haiku-5.5",
      "anthropic/sonnet-5.5",
      "kimi-code/k3.1-pro",
    ]);
  });

  test("honors cross-family exclusion for independent mid-tier review", () => {
    const decision = resolveRoute(DEFAULT_ROUTING_TABLE, {
      scenario: "review",
      excludeFamilies: ["anthropic"],
    });
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.selected.id).toBe("kimi-code/k3.1-pro");
    expect(decision.tier).toBe("mid");
    expect(decision.usedFallbackTier).toBe(false);
    expect(decision.fallbacks).toEqual([]);
    const reasons: SkipReason[] = decision.skipped.map((item: SkippedCandidate) => item.reason);
    expect(reasons).toEqual(["family-excluded", "family-excluded"]);
  });

  test("fails closed on unknown exclude-family or exclude-model values (never breaks independence)", () => {
    // Runner name 'claude' instead of family 'anthropic' must fail closed, not return sonnet-5.5.
    const wrongRunner = resolveRoute(DEFAULT_ROUTING_TABLE, {
      scenario: "review",
      excludeFamilies: ["claude"],
    });
    expect(wrongRunner.ok).toBe(false);
    if (!wrongRunner.ok) expect(wrongRunner.error).toContain("unknown exclude-family 'claude'");

    // Case mismatch must also fail closed.
    const wrongCase = resolveRoute(DEFAULT_ROUTING_TABLE, {
      scenario: "review",
      excludeFamilies: ["Anthropic"],
    });
    expect(wrongCase.ok).toBe(false);
    if (!wrongCase.ok) expect(wrongCase.error).toContain("unknown exclude-family 'Anthropic'");

    // Short model name without provider prefix must fail closed.
    const shortId = resolveRoute(DEFAULT_ROUTING_TABLE, {
      scenario: "review",
      excludeModels: ["sonnet-5.5"],
    });
    expect(shortId.ok).toBe(false);
    if (!shortId.ok) expect(shortId.error).toContain("unknown exclude-model 'sonnet-5.5'");
  });

  test("falls back across tiers when primary tier candidates are excluded or out of quota", () => {
    const decision = resolveRoute(DEFAULT_ROUTING_TABLE, {
      scenario: "plan",
      excludeFamilies: ["anthropic"],
    });
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.requestedTier).toBe("frontier");
    expect(decision.tier).toBe("mid");
    expect(decision.usedFallbackTier).toBe(true);
    expect(decision.selected.id).toBe("kimi-code/k3.1-pro");
  });

  test("direct tier lookup does not spill into another tier", () => {
    const decision = resolveRoute(DEFAULT_ROUTING_TABLE, {
      tier: "frontier",
      excludeFamilies: ["anthropic"],
    });
    expect(decision.ok).toBe(false);
    if (decision.ok) return;
    expect(decision.requestedTier).toBe("frontier");
    expect(decision.error).toContain("tier 'frontier'");
    expect(decision.skipped).toEqual([{ id: "anthropic/opus-5.5", reason: "family-excluded" }]);
  });

  test("filters by model exclusion and quota headroom, failing closed when none remain", () => {
    const withQuota = resolveRoute(DEFAULT_ROUTING_TABLE, {
      scenario: "scout",
      excludeModels: ["factory/glm-5.3-flash"],
      hasSpareQuota: (runner) => runner === "claude",
    });
    expect(withQuota.ok).toBe(true);
    if (withQuota.ok) {
      expect(withQuota.quotaChecked).toBe(true);
      expect(withQuota.selected.id).toBe("anthropic/haiku-5.5");
      expect(withQuota.skipped).toContainEqual({ id: "factory/glm-5.3-flash", reason: "model-excluded" });
      expect(withQuota.skipped).toContainEqual({ id: "openai-codex/gpt-6-luna", reason: "no-spare-quota" });
    }

    const empty = resolveRoute(DEFAULT_ROUTING_TABLE, {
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
      id: "anthropic/haiku-5.5",
      label: "Haiku 5.5",
      provider: "anthropic",
      runner: "claude",
      family: "anthropic",
      tier: "small",
      status: "active",
      placementStatus: "inferred",
    };
    const reactivatedDisqualified: ActiveModelEntry = {
      id: "factory/minimax-m3",
      label: "MiniMax M3",
      provider: "factory",
      runner: "droid",
      family: "minimax",
      tier: "small",
      status: "active",
      placementStatus: "confirmed",
    };
    const unavailable: InactiveModelEntry = {
      id: "factory/minimax-m4",
      label: "MiniMax M4",
      provider: "factory",
      runner: "droid",
      family: "minimax",
      status: "unavailable",
      reason: "not listed",
    };
    const custom: ModelRoutingTable = {
      schema_version: 1,
      source: DEFAULT_ROUTING_TABLE.source,
      models: [reactivatedDisqualified, unavailable, active],
      scenarios: [
        {
          scenario: "helper",
          tier: "small",
          preferredModels: ["factory/minimax-m3", "factory/minimax-m4"],
          sourceStatus: "provisional",
        },
      ],
    };

    const decision = resolveRoute(custom, { scenario: "helper" });
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.selected.id).toBe("anthropic/haiku-5.5");
    expect(decision.skipped).toEqual([
      { id: "factory/minimax-m3", reason: "excluded" },
      { id: "factory/minimax-m4", reason: "unavailable" },
    ]);
    expect(summarizeTiers(custom).excluded.map((e) => e.id)).toEqual(["factory/minimax-m3"]);
    expect(summarizeTiers(custom).unavailable.map((e) => e.id)).toEqual(["factory/minimax-m4"]);
  });

  test("rejects ambiguous, empty, or unknown selectors", () => {
    expect(resolveRoute(DEFAULT_ROUTING_TABLE, {}).ok).toBe(false);
    expect(resolveRoute(DEFAULT_ROUTING_TABLE, { scenario: "scout", tier: "small" }).ok).toBe(false);
    const unknown = resolveRoute(DEFAULT_ROUTING_TABLE, { scenario: "nonexistent" });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toContain("unknown scenario 'nonexistent'");
  });
});
