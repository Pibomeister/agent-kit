import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { loadCatalog } from "../src/catalog/load.ts";
import { HOST_IDS, relocateForHost } from "../src/packaging/hosts.ts";
import { planBundle } from "../src/packaging/plan.ts";
import { parseFrontmatter } from "../src/util/frontmatter.ts";
import { splitSections } from "../src/validation/bodies.ts";
import { packagingRoot } from "./helpers/dependencies.ts";
import { markdown } from "./helpers/markdown.ts";

const root = packagingRoot();
const { catalog } = loadCatalog(root);
if (catalog === null) throw new Error("catalog missing");
const moves = new Map([
  ["bound", ["publication.md", "publishArtifact", "stored hash"]],
  ["build", ["gate-run.md", "ship-preflight", "branch", "new run"]],
  ["review", ["panel.md", "rule-or-cause", "location-or-symbol", "evidence"]],
  ["ship", ["ship-evidence.md", "idempotency key", "read-back", "remote effects"]],
]);
const phases = ["align", "scout", "verify", ...moves.keys()];

function carriesGuidance(paragraphs: { prose: string }[], terms: string[]) {
  return paragraphs.some(({ prose }) => terms.every((term) => prose.includes(term)));
}

function checkCoverage(phase: string, rule: string) {
  expect(rule).toContain("knowledgebase coverage limit");
  expect(rule).toContain("ak kb check exit 3 (kb.unbound, kb.unregistered)");
  expect(rule).toContain("publish exit 3 (kb.read-only)");
  expect(rule).toContain("kb.in-repo-missing");
  expect(rule).toContain("missing or unknown ak kb command");
  expect(rule).toContain("never stops this phase under any policy");
  expect(rule).toContain("named in the result as not published");
  expect(rule).toContain("only exit 1 stops");
  if (phase === "review") {
    expect(rule).toContain("a lane whose only gap is that limit is covered, not unavailable");
    expect(rule).toContain(
      "the learnings lane, which activates only on a readable corpus with hits, is recorded skipped with the limit as its reason",
    );
  }
}

test.each([...moves.keys()])("super-%s retains headroom below the AUTHORING.md §1 cap", (phase) => {
  const text = readFileSync(join(root, `skills/super-${phase}/SKILL.md`), "utf8");
  expect(text.replace(/\n$/, "").split("\n").length).toBeLessThan(300);
});

for (const host of HOST_IDS) {
  const { files } = planBundle({ root, catalog }, host, { profile: "all" });
  describe(host, () => {
    test.each(phases)("super-%s delivers the knowledgebase-binding exit contract", (phase) => {
      const path = relocateForHost(host, `skills/super-${phase}/SKILL.md`);
      const body = parseFrontmatter(files.get(path)?.contents ?? "").body;
      const stops = splitSections(body).find((section) => section.heading === "## Stop conditions");
      const rule = markdown(stops?.text ?? "").paragraphs.find(({ prose }) => prose.includes("kb.unbound"));
      if (!rule) throw new Error(`missing coverage limit in ${path}`);
      checkCoverage(phase, rule.prose.replaceAll(".cursor/bin/ak", "ak"));
      if (moves.has(phase) && host === "claude-code") {
        expect(rule.lines.filter((line) => line.length > 100)).toEqual([]);
      }
    });

    for (const [phase, [file, ...terms]] of moves) {
      test(`AUTHORING.md §1 keeps super-${phase} guidance behind a working Markdown link`, () => {
        const path = relocateForHost(host, `skills/super-${phase}/SKILL.md`);
        const prompt = markdown(parseFrontmatter(files.get(path)?.contents ?? "").body);
        const target = relocateForHost(host, `skills/super-${phase}/references/${file}`);
        const linked = prompt.paragraphs.filter(({ links }) => links.includes(`./references/${file}`));
        expect(linked.length).toBeGreaterThan(0);
        const reference = markdown(files.get(target)?.contents ?? "");
        if (phase === "bound") {
          expect(linked.some(({ prose }) => /before.*first.*publish.*read\s/i.test(prose))).toBe(true);
        }
        if (phase === "build") {
          expect(linked.some(({ prose }) => /Firstmate.*binding.*\bor\b.*branch.*run.*read\s/i.test(prose))).toBe(true);
        }
        if (phase === "review") {
          expect(carriesGuidance(linked, ["The findings", "Synthesis"])).toBe(true);
          const findings = reference.paragraphs.filter(({ heading }) => heading === "The findings");
          expect(carriesGuidance(findings, terms)).toBe(true);
          expect(carriesGuidance(findings, ["Synthesis"])).toBe(true);
          const synthesis = reference.paragraphs.filter(({ heading }) => heading === "Synthesis");
          expect(synthesis.some(({ prose }) => /safe_auto.*peer.*remap.*gated_auto.*kept/i.test(prose))).toBe(true);
          expect(synthesis.some(({ prose }) => /no .*seat.*emit.*safe_auto/i.test(prose))).toBe(true);
        } else {
          expect(carriesGuidance(reference.paragraphs, terms)).toBe(true);
        }
        expect(carriesGuidance(prompt.paragraphs, terms)).toBe(false);
      });
    }
  });
}
