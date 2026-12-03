import { describe, expect, test } from "bun:test";

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse as parseYaml } from "yaml";

import { parseJson, type JsonValue } from "./helpers/json.ts";

// AUTHORING.md §12.6: a finding cites a constraint id, so every
// constraints[].id in pack.yaml is stated in backticks under the body's
// `## Constraints` section, where a reader holding the id can land on it.
const PACKS_DIR = join(import.meta.dir, "..", "packs");
const packIds = readdirSync(PACKS_DIR).filter((name) => existsSync(join(PACKS_DIR, name, "pack.yaml")));

/** Each constraint in a pack manifest, as `[id, kind]`; null where a member is absent. */
function constraintsOf(pack: string): Array<[JsonValue, JsonValue]> {
  const parsed: unknown = parseYaml(readFileSync(join(PACKS_DIR, pack, "pack.yaml"), "utf8"));
  const doc: JsonValue = parseJson(JSON.stringify(parsed));
  if (Array.isArray(doc) || !(doc instanceof Object) || !Array.isArray(doc["constraints"])) return [];
  return doc["constraints"].map((c) => {
    if (Array.isArray(c) || !(c instanceof Object)) return [null, null];
    return [c["id"] ?? null, c["kind"] ?? null];
  });
}

function constraintsSection(body: string): string {
  const start = body.indexOf("\n## Constraints\n");
  if (start === -1) return "";
  const next = body.indexOf("\n## ", start + 1);
  return body.slice(start, next === -1 ? undefined : next);
}

describe("pack constraint ids are stated in the body", () => {
  for (const pack of packIds) {
    test(`${pack}: every constraints[].id appears under ## Constraints`, () => {
      const section = constraintsSection(readFileSync(join(PACKS_DIR, pack, "PACK.md"), "utf8"));
      const ids = constraintsOf(pack).map(([id]) => id);
      expect(ids.length).toBeGreaterThan(0);
      expect(ids.filter((id) => id === null || !section.includes(`\`${JSON.stringify(id).slice(1, -1)}\``))).toEqual(
        [],
      );
    });
  }

  test("pack-test states required-checks-ran as evidence-required", () => {
    expect(constraintsOf("pack-test")).toContainEqual(["required-checks-ran", "evidence-required"]);
  });
});
