import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DENY_TERMS, matchTerms } from "../../src/denylist.ts";
import { readRoutingRegistry, ROUTING_REGISTRY_REL } from "../../src/routing/config.ts";
import { excludedIds, resolveRoute, summarizeTiers } from "../../src/routing/resolve.ts";
import { ROUTING_TIERS } from "../../src/routing/types.ts";
import { DENYLIST_EXEMPT_PREFIXES } from "../../src/validation/content.ts";
import { readTextIfPresent, walkFiles } from "../../src/util/fs.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");

describe("the committed routing registry", () => {
  test("lives under research/, which needs no denylist exemption of its own", () => {
    expect(ROUTING_REGISTRY_REL.startsWith("research/")).toBe(true);
    expect(DENYLIST_EXEMPT_PREFIXES.filter((prefix) => prefix.includes("routing"))).toEqual([]);
  });

  test("the routing code, its tests and its decision record carry no denied term or registry id", () => {
    const registry = readRoutingRegistry();
    const names = registry.models.flatMap((entry) => [entry.id, entry.label]);
    const files = [
      ...walkFiles(REPO_ROOT, "src/routing"),
      ...walkFiles(REPO_ROOT, "tests/routing"),
      "docs/decisions/0021-model-routing.md",
    ];
    expect(files.length).toBeGreaterThan(5);
    const leaks: string[] = [];
    for (const file of files) {
      const text = readTextIfPresent(join(REPO_ROOT, file));
      if (text === null) throw new Error(`cannot read ${file}`);
      for (const hit of matchTerms(text, DENY_TERMS)) leaks.push(`${file}:${hit.line} ${hit.text}`);
      for (const name of names) if (text.includes(name)) leaks.push(`${file} ${name}`);
    }
    expect(leaks).toEqual([]);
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
