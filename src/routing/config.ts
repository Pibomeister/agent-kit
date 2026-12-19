/**
 * Schema and semantic validation for model routing tables (ADR-0020).
 *
 * Rejects duplicate ids, unknown preferred entries, excluded/unavailable entries
 * pinned into scenarios, and cross-tier preferred-entry mismatches.
 */

import { readFileSync } from "node:fs";

import Ajv2020 from "ajv/dist/2020.js";

import { ROUTING_TIERS, type ModelEntry, type ModelRoutingTable } from "./types.ts";

const ajv = new Ajv2020({ strict: false });
const nonEmpty = { type: "string", minLength: 1 } as const;
const tierEnum = { type: "string", enum: [...ROUTING_TIERS] } as const;

const activeEntrySchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "label", "provider", "runner", "family", "tier", "status"],
  properties: {
    id: nonEmpty,
    label: nonEmpty,
    provider: nonEmpty,
    runner: nonEmpty,
    family: nonEmpty,
    tier: tierEnum,
    status: { const: "active" },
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
      required: ["document", "url", "completeness", "pending_sections"],
      properties: {
        document: nonEmpty,
        url: nonEmpty,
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
      items: scenarioSchema,
    },
  },
});

/** Semantic checks beyond JSON Schema shape. */
export function validateRoutingTable(table: ModelRoutingTable): string[] {
  const problems: string[] = [];
  const byId = new Map<string, ModelEntry>();

  for (const entry of table.models) {
    if (byId.has(entry.id)) {
      problems.push(`duplicate entry id '${entry.id}'`);
    } else {
      byId.set(entry.id, entry);
    }
    if (
      entry.status === "active" &&
      entry.costMultiplier !== undefined &&
      (!Number.isFinite(entry.costMultiplier) || entry.costMultiplier <= 0)
    ) {
      problems.push(`entry '${entry.id}' costMultiplier must be a positive finite number`);
    }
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

/** Reads and validates an operator-supplied model routing JSON file. */
export function readRoutingConfig(path: string): ModelRoutingTable {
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
  const problems = validateRoutingTable(parsed);
  if (problems.length > 0) {
    throw new Error(`invalid routing config '${path}': ${problems.join("; ")}`);
  }
  return parsed;
}
