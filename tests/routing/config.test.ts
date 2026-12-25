import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { readRoutingConfig, validateRoutingTable } from "../../src/routing/config.ts";
import { FIXTURE_DISQUALIFIED, FIXTURE_TABLE } from "./fixture.ts";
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
        completeness: "complete",
        pending_sections: [],
      },
      models: [
        ...FIXTURE_TABLE.models,
        {
          id: "north/frontier-f",
          label: "Entry north/frontier-f",
          provider: "north",
          runner: "runner-f",
          family: "family-f",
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
          preferredModels: ["west/frontier-c", "north/frontier-f"],
          sourceStatus: "confirmed",
        },
      ],
    };
    const path = writeTemp("routing.json", JSON.stringify(custom, null, 2));
    const loaded = readRoutingConfig(path, FIXTURE_DISQUALIFIED);
    expect(loaded.source.completeness).toBe("complete");
    expect(loaded.models.length).toBe(FIXTURE_TABLE.models.length + 1);
  });

  test("rejects --config attempting to reactivate an entry the registry disqualifies", () => {
    const reactivated: ModelRoutingTable = {
      schema_version: 1,
      source: FIXTURE_TABLE.source,
      models: [
        {
          id: "north/barred-2",
          label: "Barred 2",
          provider: "north",
          runner: "runner-a",
          family: "family-e",
          tier: "small",
          status: "active",
          placementStatus: "confirmed",
        },
        {
          id: "north/barred-1",
          label: "Barred 1",
          provider: "north",
          runner: "runner-a",
          family: "family-e",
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
    const problems = validateRoutingTable(reactivated, FIXTURE_DISQUALIFIED);
    expect(problems.some((p) => p.includes("'north/barred-2' is permanently excluded"))).toBe(true);
    expect(problems.some((p) => p.includes("'north/barred-1' is permanently excluded"))).toBe(true);
    expect(problems.some((p) => p.includes("has no active entry across tiers [small]"))).toBe(true);

    const path = writeTemp("reactivated.json", JSON.stringify(reactivated));
    expect(() => readRoutingConfig(path, FIXTURE_DISQUALIFIED)).toThrow("permanently excluded");
  });

  test("rejects scenarios pinning excluded or unavailable models", () => {
    const withExcluded: ModelRoutingTable = {
      ...FIXTURE_TABLE,
      scenarios: [
        {
          scenario: "helper",
          tier: "small",
          preferredModels: ["north/barred-1"],
          sourceStatus: "provisional",
        },
        {
          scenario: "scout",
          tier: "small",
          preferredModels: ["north/absent-3"],
          sourceStatus: "provisional",
        },
      ],
    };
    const problems = validateRoutingTable(withExcluded, FIXTURE_DISQUALIFIED);
    expect(problems.some((p) => p.includes("excluded entry 'north/barred-1'"))).toBe(true);
    expect(problems.some((p) => p.includes("unavailable entry 'north/absent-3'"))).toBe(true);
  });

  test("rejects cross-tier preferred model pinning (a mid-tier entry in frontier)", () => {
    const misTiered: ModelRoutingTable = {
      ...FIXTURE_TABLE,
      scenarios: [
        {
          scenario: "plan",
          tier: "frontier",
          preferredModels: ["east/mid-d"],
          sourceStatus: "provisional",
        },
      ],
    };
    const problems = validateRoutingTable(misTiered, FIXTURE_DISQUALIFIED);
    expect(problems).toEqual(["scenario 'plan' (tier frontier) pins entry 'east/mid-d' from tier 'mid'"]);
  });

  test("rejects empty scenarios, duplicate ids/scenarios, and invalid fallback tiers", () => {
    const first = FIXTURE_TABLE.models[0];
    if (first === undefined) throw new Error("expected at least one model in FIXTURE_TABLE");
    const noScenarios: ModelRoutingTable = {
      ...FIXTURE_TABLE,
      scenarios: [],
    };
    expect(validateRoutingTable(noScenarios, FIXTURE_DISQUALIFIED)).toContain(
      "routing table must declare at least one scenario",
    );

    const broken: ModelRoutingTable = {
      ...FIXTURE_TABLE,
      models: [first, first],
      scenarios: [
        {
          scenario: "scout",
          tier: "small",
          fallbackTiers: ["small", "mid", "mid"],
          preferredModels: ["north/small-a", "north/small-a", "missing/id"],
          sourceStatus: "provisional",
        },
        {
          scenario: "scout",
          tier: "small",
          sourceStatus: "provisional",
        },
      ],
    };
    const problems = validateRoutingTable(broken, FIXTURE_DISQUALIFIED);
    expect(problems.some((p) => p.includes("duplicate entry id"))).toBe(true);
    expect(problems.some((p) => p.includes("duplicate scenario"))).toBe(true);
    expect(problems.some((p) => p.includes("repeats primary tier"))).toBe(true);
    expect(problems.some((p) => p.includes("duplicates fallback tier"))).toBe(true);
    expect(problems.some((p) => p.includes("duplicates preferred entry"))).toBe(true);
    expect(problems.some((p) => p.includes("unknown entry 'missing/id'"))).toBe(true);
  });

  test("throws on malformed JSON, missing file, or schema violation", () => {
    const badJson = writeTemp("bad.json", "{not-json");
    expect(() => readRoutingConfig(badJson, FIXTURE_DISQUALIFIED)).toThrow("invalid JSON");

    const badSchema = writeTemp("bad-schema.json", JSON.stringify({ schema_version: 2 }));
    expect(() => readRoutingConfig(badSchema, FIXTURE_DISQUALIFIED)).toThrow("invalid routing config");

    expect(() =>
      readRoutingConfig(join(tmpdir(), "ak-routing-does-not-exist-99999.json"), FIXTURE_DISQUALIFIED),
    ).toThrow("cannot read routing config");
  });
});
