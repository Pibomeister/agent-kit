import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { loadCatalog } from "../../src/catalog/load.ts";
import { DENY_TERMS } from "../../src/denylist.ts";
import { readRoutingRegistry } from "../../src/routing/config.ts";
import { excludedIds, resolveRoute, summarizeTiers } from "../../src/routing/resolve.ts";
import { ROUTING_TIERS } from "../../src/routing/types.ts";
import { checkContent } from "../../src/validation/content.ts";
import { FIXTURE_TABLE } from "./fixture.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");

describe("the committed routing registry", () => {
  test("ADR-0021 keeps routing source and docs in denylist scope while allowing the research registry", () => {
    const { catalog } = loadCatalog(REPO_ROOT);
    if (catalog === null) throw new Error("missing catalog");
    const term = DENY_TERMS.find((entry) => entry.kind === "model-name");
    if (!term) throw new Error("missing denied model name");
    const scoped = [
      "docs/decisions/0021-model-routing.md",
      "src/routing/cli.ts",
      "src/routing/config.ts",
      "src/routing/defaults.ts",
      "src/routing/resolve.ts",
      "src/routing/types.ts",
    ];
    const root = mkdtempSync(join(tmpdir(), "ak-routing-scope-"));
    try {
      const source = { ...FIXTURE_TABLE.source, document: term.probe };
      for (const file of [...scoped, "research/routing/registry.json"]) {
        const path = join(root, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify({ ...FIXTURE_TABLE, source }));
      }
      expect(readRoutingRegistry(root).source.document).toBe(term.probe);
      const denied = checkContent({ root, catalog }).filter((issue) => issue.rule === "content.denylist");
      expect(denied.map((issue) => issue.file).toSorted()).toEqual(scoped);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("resolves every tier and scenario without an excluded or unavailable entry", () => {
    const registry = readRoutingRegistry();
    const disqualified = excludedIds(registry);
    expect(disqualified.size).toBeGreaterThan(0);
    const barred = new Set(registry.models.filter((entry) => entry.status !== "active").map((entry) => entry.id));
    const requests = [
      ...ROUTING_TIERS.map((tier) => ({ tier })),
      ...registry.scenarios.map(({ scenario }) => ({ scenario })),
    ];
    for (const request of requests) {
      const decision = resolveRoute(registry, request, disqualified);
      if (!decision.ok) throw new Error(decision.error);
      const chain = [decision.selected, ...decision.fallbacks].map((entry) => entry.id);
      expect(chain.filter((id) => barred.has(id))).toEqual([]);
    }
  });

  test("says it is partial while any placement is inferred or any scenario provisional", () => {
    const registry = readRoutingRegistry();
    const tiers = summarizeTiers(registry, excludedIds(registry)).tiers;
    const inferred = ROUTING_TIERS.flatMap((tier) => tiers[tier]).some((entry) => entry.placementStatus === "inferred");
    const provisional = registry.scenarios.some((route) => route.sourceStatus === "provisional");
    if (inferred || provisional) expect(registry.source.completeness).toBe("partial");
    expect(registry.source.completeness === "partial").toBe(registry.source.pending_sections.length > 0);
  });

  test("a checkout without the registry is an error, never an empty table", () => {
    const root = mkdtempSync(join(tmpdir(), "ak-routing-root-"));
    try {
      expect(() => readRoutingRegistry(root)).toThrow("cannot read routing config");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
