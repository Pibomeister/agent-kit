import { describe, expect, test } from "bun:test";

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { attach } from "../src/attach/index.ts";
import { loadCatalog } from "../src/catalog/load.ts";
import { makeTree } from "./helpers/tree.ts";

const ROOT = join(import.meta.dir, "..");
const PACK = join(ROOT, "packs/pack-frontend");
const REFERENCE = join(PACK, "references/anti-generic.md");

function packsOf(files: Record<string, string>, subject: string) {
  const catalogText = `schema_version: 1
package:
  id: ak
  name: agent-kit
  version: 0.1.0
  namespace: "/ak:"
  default_profile: core
packs:
  - id: pack-frontend
    status: contract
`;
  const root = makeTree({ "catalog.yaml": catalogText, ...files });
  const { catalog } = loadCatalog(root);
  if (catalog === null) throw new Error("fixture has no catalog");
  return attach({ root, catalog }, subject);
}

function selectedPacks(result: { selections: ReadonlyArray<{ pack: string }> }): string[] {
  return result.selections.map((s) => s.pack);
}

function filesFromPatch(patch: string) {
  const files: Record<string, string> = {};
  let path: string | null = null;
  const body: string[] = [];
  const flush = (): void => {
    if (path !== null) files[path] = `${body.join("\n")}\n`;
    body.length = 0;
  };
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++ ")) {
      flush();
      const rest = line.slice(4);
      path = rest === "/dev/null" ? null : rest.replace(/^b\//, "");
      continue;
    }
    if (path === null) continue;
    if (
      line.startsWith("diff ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("@@") ||
      line.startsWith("\\")
    ) {
      continue;
    }
    if (line.startsWith("+") || line.startsWith(" ")) body.push(line.slice(1));
  }
  flush();
  return files;
}

function fixtureDir(id: string): string {
  return join(PACK, "tests", id);
}

function expectedAttaches(id: string): boolean {
  const text = readFileSync(join(fixtureDir(id), "expected.yaml"), "utf8");
  if (/^attaches: true\b/m.test(text)) return true;
  if (/^attaches: false\b/m.test(text)) return false;
  throw new Error(`${id} expected.yaml has no attaches field`);
}

function attachFixture(id: string) {
  const files = filesFromPatch(readFileSync(join(fixtureDir(id), "change.patch"), "utf8"));
  const paths = Object.keys(files);
  if (paths.length === 0) throw new Error(`${id} change.patch produced no files`);
  return paths.map((subject) => packsOf(files, subject));
}

describe("pack-frontend anti-generic-defaults", () => {
  test("the reference exists and names the advisory clusters", () => {
    expect(existsSync(REFERENCE)).toBe(true);
    const text = readFileSync(REFERENCE, "utf8");
    expect(text).toContain("Invented social proof");
    expect(text).toContain("transition: all");
    expect(text).toContain("Brief wins");
    expect(text).not.toContain("44px");
  });

  test("PACK.md and pack.yaml state anti-generic-defaults as must", () => {
    const body = readFileSync(join(PACK, "PACK.md"), "utf8");
    expect(body).toContain("- `anti-generic-defaults` (must)");
    expect(body).toContain("references/anti-generic.md");
    const manifest = readFileSync(join(PACK, "pack.yaml"), "utf8");
    expect(manifest).toMatch(/\n  - id: anti-generic-defaults\n    kind: must\n/);
  });

  test("a UI component selects pack-frontend", () => {
    const selected = selectedPacks(
      packsOf(
        { "app/components/Button.tsx": "export const Button = () => <button className='btn' />;\n" },
        "app/components/Button.tsx",
      ),
    );
    expect(selected).toContain("pack-frontend");
  });

  test("a backend job does not select pack-frontend", () => {
    const selected = selectedPacks(
      packsOf(
        {
          "src/jobs/sendDigest.ts": "export const sendDigest = { retries: 5, handler: async () => deliverDigest() };\n",
        },
        "src/jobs/sendDigest.ts",
      ),
    );
    expect(selected).not.toContain("pack-frontend");
  });

  test("the backend-only fixture does not attach", () => {
    expect(expectedAttaches("backend-only")).toBe(false);
    const results = attachFixture("backend-only");
    for (const result of results) {
      expect(selectedPacks(result)).not.toContain("pack-frontend");
    }
  });

  test("the generic-default-styling fixture attaches on styles-and-layout", () => {
    expect(expectedAttaches("generic-default-styling")).toBe(true);
    const results = attachFixture("generic-default-styling");
    const frontend = results.flatMap((r) => r.selections.filter((s) => s.pack === "pack-frontend"));
    expect(frontend.length).toBeGreaterThan(0);
    expect(frontend.some((s) => s.matchedRules.includes("styles-and-layout"))).toBe(true);
  });

  test("super-build loads anti-generic.md only after pack-frontend attaches", () => {
    const skill = readFileSync(join(ROOT, "skills/super-build/SKILL.md"), "utf8");
    expect(skill).toContain("attach-pack");
    expect(skill).toMatch(
      /if pack-frontend attached, read its PACK\.md and `packs\/pack-frontend\/references\/anti-generic\.md` before implementing UI/,
    );
  });

  test("prototype ui.md and visual-edit load anti-generic.md directly", () => {
    const ui = readFileSync(join(ROOT, "skills/prototype/references/ui.md"), "utf8");
    const logic = readFileSync(join(ROOT, "skills/prototype/references/logic.md"), "utf8");
    const visual = readFileSync(join(ROOT, "skills/visual-edit/SKILL.md"), "utf8");
    expect(ui).toContain("Load `packs/pack-frontend/references/anti-generic.md`.");
    expect(ui).not.toContain("If pack-frontend attached");
    expect(visual).toMatch(/Load\s+`packs\/pack-frontend\/references\/anti-generic\.md`/);
    expect(visual).not.toContain("If pack-frontend attached");
    expect(logic).not.toContain("anti-generic.md");
  });
});
