/**
 * Reads and validates model routing tables (ADR-0021).
 *
 * The committed registry is read by path at run time, so no model name enters
 * `src/`. The entries it marks `excluded` are the disqualified ids that every
 * `--config` override is checked against.
 *
 * Rejects duplicate ids, disqualified entries marked active, unknown preferred
 * entries, excluded/unavailable entries pinned into scenarios, cross-tier
 * preferred-entry mismatches, and scenarios with no reachable active entry.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import Ajv2020 from "ajv/dist/2020.js";

import { ROUTING_TIERS, type ModelEntry, type ModelRoutingTable, type RoutingTier } from "./types.ts";

/** The committed registry, relative to the repository root. */
export const ROUTING_REGISTRY_REL = "research/routing/registry.json";

const REPO_ROOT = join(import.meta.dir, "..", "..");

const ajv = new Ajv2020({ strict: false });
const nonEmpty = { type: "string", minLength: 1 } as const;
const tierEnum = { type: "string", enum: [...ROUTING_TIERS] } as const;

const activeEntrySchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "label", "provider", "runner", "family", "tier", "status", "placementStatus"],
  properties: {
    id: nonEmpty,
    label: nonEmpty,
    provider: nonEmpty,
    runner: nonEmpty,
    family: nonEmpty,
    tier: tierEnum,
    status: { const: "active" },
    placementStatus: { type: "string", enum: ["confirmed", "inferred"] },
    costMultiplier: { type: "number", exclusiveMinimum: 0 },
    notes: nonEmpty,
  },
} as const;

const inactiveEntrySchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "label", "provider", "runner", "family", "status", "reason"],
  properties: {
    id: nonEmpty,
    label: nonEmpty,
    provider: nonEmpty,
    runner: nonEmpty,
    family: nonEmpty,
    status: { type: "string", enum: ["excluded", "unavailable"] },
    reason: nonEmpty,
  },
} as const;

const scenarioSchema = {
  type: "object",
  additionalProperties: false,
  required: ["scenario", "tier", "sourceStatus"],
  properties: {
    scenario: { type: "string", pattern: "^[a-z0-9][a-z0-9-]*$" },
    tier: tierEnum,
    fallbackTiers: { type: "array", items: tierEnum },
    preferredModels: { type: "array", items: nonEmpty },
    notes: nonEmpty,
    sourceStatus: { type: "string", enum: ["confirmed", "provisional"] },
  },
} as const;

const isRoutingTable = ajv.compile<ModelRoutingTable>({
  type: "object",
  additionalProperties: false,
  required: ["schema_version", "source", "models", "scenarios"],
  properties: {
    schema_version: { const: 1 },
    source: {
      type: "object",
      additionalProperties: false,
      required: ["document", "completeness", "pending_sections"],
      properties: {
        document: nonEmpty,
        completeness: { type: "string", enum: ["partial", "complete"] },
        pending_sections: { type: "array", items: nonEmpty },
      },
    },
    models: {
      type: "array",
      minItems: 1,
      items: { oneOf: [activeEntrySchema, inactiveEntrySchema] },
    },
    scenarios: {
      type: "array",
      minItems: 1,
      items: scenarioSchema,
    },
  },
});

/** Semantic checks beyond JSON Schema shape. */
export function validateRoutingTable(table: ModelRoutingTable, disqualified: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  const byId = new Map<string, ModelEntry>();
  const activeByTier = new Map<RoutingTier, number>();

  for (const entry of table.models) {
    if (byId.has(entry.id)) {
      problems.push(`duplicate entry id '${entry.id}'`);
    } else {
      byId.set(entry.id, entry);
    }
    if (entry.status === "active" && disqualified.has(entry.id)) {
      problems.push(`entry '${entry.id}' is permanently excluded from all roles and cannot be marked active`);
      continue;
    }
    if (entry.status === "active") {
      activeByTier.set(entry.tier, (activeByTier.get(entry.tier) ?? 0) + 1);
      if (entry.costMultiplier !== undefined && (!Number.isFinite(entry.costMultiplier) || entry.costMultiplier <= 0)) {
        problems.push(`entry '${entry.id}' costMultiplier must be a positive finite number`);
      }
    }
  }

  if (table.scenarios.length === 0) {
    problems.push("routing table must declare at least one scenario");
  }

  const seenScenarios = new Set<string>();
  for (const route of table.scenarios) {
    if (seenScenarios.has(route.scenario)) {
      problems.push(`duplicate scenario '${route.scenario}'`);
    }
    seenScenarios.add(route.scenario);

    const seenFallbacks = new Set<string>();
    for (const fallback of route.fallbackTiers ?? []) {
      if (fallback === route.tier) {
        problems.push(`scenario '${route.scenario}' repeats primary tier '${route.tier}' in fallbackTiers`);
      }
      if (seenFallbacks.has(fallback)) {
        problems.push(`scenario '${route.scenario}' duplicates fallback tier '${fallback}'`);
      }
      seenFallbacks.add(fallback);
    }

    const reachableTiers: RoutingTier[] = [route.tier, ...(route.fallbackTiers ?? [])];
    const hasReachable = reachableTiers.some((tier) => (activeByTier.get(tier) ?? 0) > 0);
    if (!hasReachable) {
      problems.push(`scenario '${route.scenario}' has no active entry across tiers [${reachableTiers.join(", ")}]`);
    }

    const seenPreferred = new Set<string>();
    for (const id of route.preferredModels ?? []) {
      if (seenPreferred.has(id)) {
        problems.push(`scenario '${route.scenario}' duplicates preferred entry '${id}'`);
        continue;
      }
      seenPreferred.add(id);
      const entry = byId.get(id);
      if (entry === undefined) {
        problems.push(`scenario '${route.scenario}' references unknown entry '${id}'`);
        continue;
      }
      if (entry.status !== "active") {
        problems.push(`scenario '${route.scenario}' cannot route to ${entry.status} entry '${id}': ${entry.reason}`);
        continue;
      }
      if (entry.tier !== route.tier) {
        problems.push(`scenario '${route.scenario}' (tier ${route.tier}) pins entry '${id}' from tier '${entry.tier}'`);
      }
    }
  }

  return problems;
}

/** Reads and validates a model routing JSON file against the ids no table may activate. */
export function readRoutingConfig(path: string, disqualified: ReadonlySet<string>): ModelRoutingTable {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (cause) {
    throw new Error(`cannot read routing config '${path}': ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new Error(`invalid JSON in routing config '${path}'`, { cause });
  }
  if (!isRoutingTable(parsed)) {
    throw new Error(`invalid routing config '${path}': ${JSON.stringify(isRoutingTable.errors)}`);
  }
  const problems = validateRoutingTable(parsed, disqualified);
  if (problems.length > 0) {
    throw new Error(`invalid routing config '${path}': ${problems.join("; ")}`);
  }
  return parsed;
}

/** Reads the committed registry. A checkout without it is an error, never an empty table. */
export function readRoutingRegistry(root: string = REPO_ROOT): ModelRoutingTable {
  return readRoutingConfig(join(root, ROUTING_REGISTRY_REL), new Set());
}
