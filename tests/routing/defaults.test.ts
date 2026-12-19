import { describe, expect, test } from "bun:test";

import { validateRoutingTable } from "../../src/routing/config.ts";
import { DEFAULT_ROUTING_TABLE, DISQUALIFIED_MODEL_IDS, ROUTING_REGISTRY_FILE } from "../../src/routing/defaults.ts";
import { resolveRoute, summarizeTiers } from "../../src/routing/resolve.ts";
import { ROUTING_TIERS } from "../../src/routing/types.ts";

describe("DEFAULT_ROUTING_TABLE confirmed model routing policy", () => {
  test("passes semantic validation with zero problems", () => {
    expect(ROUTING_REGISTRY_FILE).toBe("src/routing/defaults.ts");
    expect(validateRoutingTable(DEFAULT_ROUTING_TABLE)).toEqual([]);
  });

  test("places GLM-5.3-Flash in the small tier at 0.06x on Factory next to GPT-6 Luna (both confirmed)", () => {
    const summary = summarizeTiers(DEFAULT_ROUTING_TABLE);
    const glm = summary.tiers.small.find((entry) => entry.id === "factory/glm-5.3-flash");
    const luna = summary.tiers.small.find((entry) => entry.id === "openai-codex/gpt-6-luna");
    const haiku = summary.tiers.small.find((entry) => entry.id === "anthropic/haiku-5.5");

    expect(glm).toBeDefined();
    expect(glm?.provider).toBe("factory");
    expect(glm?.tier).toBe("small");
    expect(glm?.costMultiplier).toBe(0.06);
    expect(glm?.placementStatus).toBe("confirmed");

    expect(luna).toBeDefined();
    expect(luna?.tier).toBe("small");
    expect(luna?.placementStatus).toBe("confirmed");

    expect(haiku?.placementStatus).toBe("inferred");
  });

  test("places Kimi K3.1 Pro in the mid tier next to Sonnet 5.5 (both confirmed), not Opus 5.5", () => {
    const summary = summarizeTiers(DEFAULT_ROUTING_TABLE);
    const kimi = summary.tiers.mid.find((entry) => entry.id === "kimi-code/k3.1-pro");
    const sonnet = summary.tiers.mid.find((entry) => entry.id === "anthropic/sonnet-5.5");
    const opus = summary.tiers.frontier.find((entry) => entry.id === "anthropic/opus-5.5");

    expect(kimi?.placementStatus).toBe("confirmed");
    expect(sonnet?.placementStatus).toBe("confirmed");
    expect(opus?.placementStatus).toBe("inferred");
    expect(summary.tiers.frontier.some((entry) => entry.id === "kimi-code/k3.1-pro")).toBe(false);
  });

  test("permanently disqualifies MiniMax M3.1 Flash and M3 and marks MiniMax M4 unavailable", () => {
    expect([...DISQUALIFIED_MODEL_IDS].toSorted()).toEqual(["factory/minimax-m3", "factory/minimax-m3.1-flash"]);

    const summary = summarizeTiers(DEFAULT_ROUTING_TABLE);
    expect(summary.excluded.map((entry) => entry.id).toSorted()).toEqual([
      "factory/minimax-m3",
      "factory/minimax-m3.1-flash",
    ]);
    expect(summary.unavailable.map((entry) => entry.id)).toEqual(["factory/minimax-m4"]);

    const forbidden = new Set(["factory/minimax-m3", "factory/minimax-m3.1-flash", "factory/minimax-m4"]);
    for (const tier of ROUTING_TIERS) {
      const decision = resolveRoute(DEFAULT_ROUTING_TABLE, { tier });
      expect(decision.ok).toBe(true);
      if (decision.ok) {
        expect(forbidden.has(decision.selected.id)).toBe(false);
        expect(decision.fallbacks.some((entry) => forbidden.has(entry.id))).toBe(false);
      }
    }
    for (const route of DEFAULT_ROUTING_TABLE.scenarios) {
      const decision = resolveRoute(DEFAULT_ROUTING_TABLE, { scenario: route.scenario });
      expect(decision.ok).toBe(true);
      if (decision.ok) {
        expect(forbidden.has(decision.selected.id)).toBe(false);
        expect(decision.fallbacks.some((entry) => forbidden.has(entry.id))).toBe(false);
      }
    }
  });

  test("records partial completeness and pending artifact sections including inferred placements", () => {
    expect(DEFAULT_ROUTING_TABLE.source.completeness).toBe("partial");
    expect(DEFAULT_ROUTING_TABLE.source.pending_sections.some((line) => line.includes("Haiku 5.5"))).toBe(true);
    expect(DEFAULT_ROUTING_TABLE.source.pending_sections.some((line) => line.includes("Opus 5.5"))).toBe(true);
  });
});
