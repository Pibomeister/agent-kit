import { describe, expect, test } from "bun:test";

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse as parseYaml } from "yaml";

import { attach } from "../src/attach/index.ts";
import { loadCatalog } from "../src/catalog/load.ts";
import { makeTree } from "./helpers/tree.ts";

const ROOT = join(import.meta.dir, "..");
const PACK = join(ROOT, "packs/pack-frontend");
const REFERENCE = join(PACK, "references/anti-generic.md");

function packsOf(files: Record<string, string>, subject: string): string[] {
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
  return attach({ root, catalog }, subject).selections.map((s) => s.pack);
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
    const selected = packsOf(
      { "app/components/Button.tsx": "export const Button = () => <button className='btn' />;\n" },
      "app/components/Button.tsx",
    );
    expect(selected).toContain("pack-frontend");
  });

  test("a backend job does not select pack-frontend", () => {
    const selected = packsOf(
      {
        "src/jobs/sendDigest.ts": "export const sendDigest = { retries: 5, handler: async () => deliverDigest() };\n",
      },
      "src/jobs/sendDigest.ts",
    );
    expect(selected).not.toContain("pack-frontend");
  });

  test("the backend-only fixture does not attach", () => {
    const expected: unknown = parseYaml(readFileSync(join(PACK, "tests/backend-only/expected.yaml"), "utf8"));
    expect(expected).toMatchObject({ attaches: false });
  });

  test("the generic-default-styling fixture attaches on styles-and-layout", () => {
    const expected: unknown = parseYaml(
      readFileSync(join(PACK, "tests/generic-default-styling/expected.yaml"), "utf8"),
    );
    expect(expected).toMatchObject({ attaches: true, matched_rules: ["styles-and-layout"] });
    const patch = readFileSync(join(PACK, "tests/generic-default-styling/change.patch"), "utf8");
    expect(patch).toContain("transition: all");
    expect(patch).toContain("10,000+ teams");
  });

  test("super-build loads anti-generic.md only after pack-frontend attaches", () => {
    const skill = readFileSync(join(ROOT, "skills/super-build/SKILL.md"), "utf8");
    expect(skill).toContain("attach-pack");
    expect(skill).toMatch(
      /if pack-frontend attached, read its PACK\.md and `packs\/pack-frontend\/references\/anti-generic\.md` before implementing UI/,
    );
  });

  test("prototype ui.md and visual-edit load the reference when pack-frontend attached", () => {
    const ui = readFileSync(join(ROOT, "skills/prototype/references/ui.md"), "utf8");
    const visual = readFileSync(join(ROOT, "skills/visual-edit/SKILL.md"), "utf8");
    expect(ui).toContain("If pack-frontend attached, load `packs/pack-frontend/references/anti-generic.md`.");
    expect(visual).toContain("If pack-frontend attached, load");
    expect(visual).toContain("packs/pack-frontend/references/anti-generic.md");
  });
});
