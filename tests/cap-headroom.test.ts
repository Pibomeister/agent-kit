import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";
import { Parser } from "commonmark";
import { isSeq, parseDocument, type Scalar } from "yaml";

import { loadCatalog } from "../src/catalog/load.ts";
import { HOST_IDS, relocateForHost } from "../src/packaging/hosts.ts";
import { planBundle } from "../src/packaging/plan.ts";
import { parseFrontmatter } from "../src/util/frontmatter.ts";
import { extractRelativeLinks, resolveFromFile } from "../src/util/links.ts";
import { splitSections } from "../src/validation/bodies.ts";
import { packagingRoot } from "./helpers/dependencies.ts";

const root = packagingRoot();
const { catalog } = loadCatalog(root);
if (catalog === null) throw new Error("catalog missing");
const parser = new Parser();
const moves = new Map([
  ["bound", ["publication.md", "publishArtifact", "stored hash"]],
  ["build", ["gate-run.md", "ship-preflight", "branch", "new run"]],
  ["review", ["panel.md", "rule-or-cause", "location-or-symbol", "evidence"]],
  ["ship", ["ship-evidence.md", "idempotency key", "read-back", "remote effects"]],
]);
const phases = ["align", "scout", "verify", ...moves.keys()];

function markdown(text: string) {
  const walker = parser.parse(text).walker();
  const links: string[] = [];
  const paragraphs: { prose: string; lines: string[] }[] = [];
  const lines = text.split(/\r?\n/);
  let prose = "";
  for (let event = walker.next(); event; event = walker.next()) {
    const { node, entering } = event;
    if (node.type === "paragraph") {
      if (entering) prose = "";
      else {
        const [[start], [end]] = node.sourcepos;
        paragraphs.push({ prose: prose.replaceAll(/\s+/g, " "), lines: lines.slice(start - 1, end) });
      }
    } else if (entering && node.type === "link" && node.destination) {
      links.push(node.destination);
    } else if (node.type === "text" || node.type === "code") prose += node.literal;
    else if (node.type === "softbreak" || node.type === "linebreak") prose += " ";
  }
  return { links, paragraphs };
}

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

test.each(phases)("super-%s declares the knowledgebase-binding exit contract in stop_conditions", (phase) => {
  const manifest = parseDocument(readFileSync(join(root, `skills/super-${phase}/skill.yaml`), "utf8"));
  const stops = manifest.get("stop_conditions");
  if (!isSeq<Scalar<string>>(stops)) throw new Error("missing stop conditions");
  const rule = stops.items.find(({ value }) => value.includes("kb.unbound"))?.value;
  if (!rule) throw new Error("missing coverage limit");
  checkCoverage(phase, rule);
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
        expect(prompt.links.map((link) => resolveFromFile(path, link))).toContain(target);
        const reference = markdown(files.get(target)?.contents ?? "");
        expect(carriesGuidance(reference.paragraphs, terms)).toBe(true);
        expect(carriesGuidance(prompt.paragraphs, terms)).toBe(false);
      });
    }
  });
}

/** Review of #372: the moved passages stay reachable, enforced and read when they apply. */
const sourceMoves = new Map([
  ["bound", "publication.md"],
  ["build", "gate-run.md"],
  ["review", "panel.md"],
  ["ship", "ship-evidence.md"],
]);

function flatSource(path: string): string {
  return readFileSync(join(root, path), "utf8").replaceAll("`", "").replaceAll(/\s+/g, " ");
}

test.each([...sourceMoves])("super-%s links %s in a form ak validate closes", (phase, file) => {
  const text = readFileSync(join(root, `skills/super-${phase}/SKILL.md`), "utf8").replaceAll("\r\n", "\n");
  const targets = extractRelativeLinks(text).map(({ target }) => target);
  expect(targets).toContain(`./references/${file}`);
  expect(text).not.toContain(`](references/${file})`);
});

test("super-review points to both panel sections that hold a finding's shape and safe_auto rule", () => {
  const body = flatSource("skills/super-review/SKILL.md");
  expect(body).toContain('"The findings" and "Synthesis"');
  const panel = flatSource("skills/super-review/references/panel.md");
  expect(panel).toContain("An inbound safe_auto from a peer lane is remapped to gated_auto and kept");
  expect(panel).toContain("No code-review seat emits safe_auto itself");
  const findings = splitSections(readFileSync(join(root, "skills/super-review/references/panel.md"), "utf8")).find(
    ({ heading }) => heading === "## The findings",
  );
  expect(findings?.text ?? "").toContain("Synthesis");
});

test("super-bound and super-build say when to open the moved reference", () => {
  expect(flatSource("skills/super-bound/SKILL.md")).toContain(
    "Before the first publish of a run, read [publication](./references/publication.md)",
  );
  expect(flatSource("skills/super-build/SKILL.md")).toContain(
    "Under a Firstmate binding, or on a branch that already has a run, read [gate run](./references/gate-run.md)",
  );
});
