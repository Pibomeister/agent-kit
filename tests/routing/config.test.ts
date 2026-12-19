import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { readRoutingConfig, validateRoutingTable } from "../../src/routing/config.ts";
import { DEFAULT_ROUTING_TABLE } from "../../src/routing/defaults.ts";
import type { ModelRoutingTable } from "../../src/routing/types.ts";

const dirs: string[] = [];

function writeTemp(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ak-routing-cfg-"));
  dirs.push(dir);
  const path = join(dir, name);
  writeFileSync(path, content, "utf8");
  return path;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("routing config validation", () => {
  test("reads a valid operator-extended routing table", () => {
    const custom: ModelRoutingTable = {
      schema_version: 1,
      source: {
        document: "Custom routing table",
        url: "https://example.invalid/routing",
        completeness: "complete",
        pending_sections: [],
      },
      models: [
        ...DEFAULT_ROUTING_TABLE.models,
        {
          id: "google/gemini-4-neon",
          label: "Gemini 4 Neon",
          provider: "google",
          runner: "agy",
          family: "gemini",
          tier: "frontier",
          status: "active",
          placementStatus: "confirmed",
        },
      ],
      scenarios: [
        {
          scenario: "plan",
          tier: "frontier",
          fallbackTiers: ["mid"],
          preferredModels: ["anthropic/opus-5.5", "google/gemini-4-neon"],
          sourceStatus: "confirmed",
        },
      ],
    };
    const path = writeTemp("routing.json", JSON.stringify(custom, null, 2));
    const loaded = readRoutingConfig(path);
    expect(loaded.source.completeness).toBe("complete");
    expect(loaded.models.length).toBe(DEFAULT_ROUTING_TABLE.models.length + 1);
  });

  test("rejects --config attempting to reactivate permanently disqualified MiniMax M3 or M3.1 Flash", () => {
    const reactivated: ModelRoutingTable = {
      schema_version: 1,
      source: DEFAULT_ROUTING_TABLE.source,
      models: [
        {
          id: "factory/minimax-m3",
          label: "MiniMax M3",
          provider: "factory",
          runner: "droid",
          family: "minimax",
          tier: "small",
          status: "active",
          placementStatus: "confirmed",
        },
        {
          id: "factory/minimax-m3.1-flash",
          label: "MiniMax M3.1 Flash",
          provider: "factory",
          runner: "droid",
          family: "minimax",
          tier: "small",
          status: "active",
          placementStatus: "confirmed",
        },
      ],
      scenarios: [
        {
          scenario: "helper",
          tier: "small",
          sourceStatus: "provisional",
        },
      ],
    };
    const problems = validateRoutingTable(reactivated);
    expect(problems.some((p) => p.includes("'factory/minimax-m3' is permanently excluded"))).toBe(true);
    expect(problems.some((p) => p.includes("'factory/minimax-m3.1-flash' is permanently excluded"))).toBe(true);
    expect(problems.some((p) => p.includes("has no active entry across tiers [small]"))).toBe(true);

    const path = writeTemp("reactivated.json", JSON.stringify(reactivated));
    expect(() => readRoutingConfig(path)).toThrow("permanently excluded");
  });

  test("rejects scenarios pinning excluded or unavailable models", () => {
    const withExcluded: ModelRoutingTable = {
      ...DEFAULT_ROUTING_TABLE,
      scenarios: [
        {
          scenario: "helper",
          tier: "small",
          preferredModels: ["factory/minimax-m3.1-flash"],
          sourceStatus: "provisional",
        },
        {
          scenario: "scout",
          tier: "small",
          preferredModels: ["factory/minimax-m4"],
          sourceStatus: "provisional",
        },
      ],
    };
    const problems = validateRoutingTable(withExcluded);
    expect(problems.some((p) => p.includes("excluded entry 'factory/minimax-m3.1-flash'"))).toBe(true);
    expect(problems.some((p) => p.includes("unavailable entry 'factory/minimax-m4'"))).toBe(true);
  });

  test("rejects cross-tier preferred model pinning (e.g. Kimi K3.1 Pro in frontier)", () => {
    const misTiered: ModelRoutingTable = {
      ...DEFAULT_ROUTING_TABLE,
      scenarios: [
        {
          scenario: "plan",
          tier: "frontier",
          preferredModels: ["kimi-code/k3.1-pro"],
          sourceStatus: "provisional",
        },
      ],
    };
    const problems = validateRoutingTable(misTiered);
    expect(problems).toEqual(["scenario 'plan' (tier frontier) pins entry 'kimi-code/k3.1-pro' from tier 'mid'"]);
  });

  test("rejects empty scenarios, duplicate ids/scenarios, and invalid fallback tiers", () => {
    const first = DEFAULT_ROUTING_TABLE.models[0];
    if (first === undefined) throw new Error("expected at least one model in DEFAULT_ROUTING_TABLE");
    const noScenarios: ModelRoutingTable = {
      ...DEFAULT_ROUTING_TABLE,
      scenarios: [],
    };
    expect(validateRoutingTable(noScenarios)).toContain("routing table must declare at least one scenario");

    const broken: ModelRoutingTable = {
      ...DEFAULT_ROUTING_TABLE,
      models: [first, first],
      scenarios: [
        {
          scenario: "scout",
          tier: "small",
          fallbackTiers: ["small", "mid", "mid"],
          preferredModels: ["factory/glm-5.3-flash", "factory/glm-5.3-flash", "missing/id"],
          sourceStatus: "provisional",
        },
        {
          scenario: "scout",
          tier: "small",
          sourceStatus: "provisional",
        },
      ],
    };
    const problems = validateRoutingTable(broken);
    expect(problems.some((p) => p.includes("duplicate entry id"))).toBe(true);
    expect(problems.some((p) => p.includes("duplicate scenario"))).toBe(true);
    expect(problems.some((p) => p.includes("repeats primary tier"))).toBe(true);
    expect(problems.some((p) => p.includes("duplicates fallback tier"))).toBe(true);
    expect(problems.some((p) => p.includes("duplicates preferred entry"))).toBe(true);
    expect(problems.some((p) => p.includes("unknown entry 'missing/id'"))).toBe(true);
  });

  test("throws on malformed JSON, missing file, or schema violation", () => {
    const badJson = writeTemp("bad.json", "{not-json");
    expect(() => readRoutingConfig(badJson)).toThrow("invalid JSON");

    const badSchema = writeTemp("bad-schema.json", JSON.stringify({ schema_version: 2 }));
    expect(() => readRoutingConfig(badSchema)).toThrow("invalid routing config");

    expect(() => readRoutingConfig(join(tmpdir(), "ak-routing-does-not-exist-99999.json"))).toThrow(
      "cannot read routing config",
    );
  });
});
