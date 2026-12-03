import { describe, expect, test } from "bun:test";

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse as parseYaml } from "yaml";

import { parseJson, type JsonValue } from "./helpers/json.ts";

// AUTHORING.md §12.6: a finding cites a constraint id, so every
// constraints[].id in pack.yaml heads its own bullet under the body's
// `## Constraints` section, with its kind, where a reader holding the id can
// land on the sentence that states it.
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
    test(`${pack}: every constraint heads its own bullet under ## Constraints, with its kind`, () => {
      const bullets = constraintsSection(readFileSync(join(PACKS_DIR, pack, "PACK.md"), "utf8"))
        .split("\n")
        .filter((line) => line.startsWith("- `"));
      const constraints = constraintsOf(pack);
      expect(constraints.length).toBeGreaterThan(0);
      const unstated = constraints.filter(([id, kind]) => {
        const head = `- \`${JSON.stringify(id).slice(1, -1)}\``;
        // The kind closes its parenthesis or, for authorization-required, is followed by its action.
        const end = kind === "authorization-required" ? "," : ")";
        const tail = kind === null ? "" : ` (${JSON.stringify(kind).slice(1, -1)}${end}`;
        return id === null || !bullets.some((line) => line.startsWith(head + tail));
      });
      expect(unstated).toEqual([]);
    });
  }
});
