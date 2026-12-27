/**
 * skills/receiving-feedback: validator-backed body-shape, link-closure, and bundle-packaging checks.
 *
 * Public interfaces exercised: `runValidation` (`body-shapes`, `links-source`, `links-loader`,
 * `links-bundle`) and `planBundle`. Independent oracles: `SKILL_SECTIONS` and
 * `ANTI_RATIONALIZATION_HEADER` from the validator, plus `catalog.yaml` (`loadCatalog`) and
 * `skills/<id>/skill.yaml` (`loadSkillManifest`). Rejects missing or reordered body sections,
 * missing anti-rationalization tables, broken relative links, unlinked `loaded_by` references,
 * and omitted bundle outputs.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";

import { loadCatalog } from "../src/catalog/load.ts";
import { loadSkillManifest } from "../src/packaging/manifest.ts";
import { SHARED_ROOT, planBundle } from "../src/packaging/plan.ts";
import { extractRelativeLinks, resolveFromFile } from "../src/util/links.ts";
import { ANTI_RATIONALIZATION_HEADER, SKILL_SECTIONS } from "../src/validation/bodies.ts";
import { runValidation } from "../src/validation/run.ts";
import { compileSchemas } from "../src/validation/schemas.ts";
import { hasErrors, type Issue } from "../src/validation/types.ts";
import { packagingRoot } from "./helpers/dependencies.ts";
import { makeTree } from "./helpers/tree.ts";

const REPO = join(import.meta.dir, "..");
const SKILL_FILE = "skills/receiving-feedback/SKILL.md";
const TEMPLATES_FILE = "skills/receiving-feedback/references/templates.md";
const REVIEW_RESPONSE_FILE = "references/review-response/REFERENCE.md";

const read = (file: string): string => readFileSync(join(REPO, file), "utf8").replaceAll("\r\n", "\n");
const collapsed = (file: string): string => read(file).replaceAll(/\s+/g, " ");
const SKILL = read(SKILL_FILE);
const TEMPLATES = read(TEMPLATES_FILE);
const REVIEW_RESPONSE = read(REVIEW_RESPONSE_FILE);

const CATALOG = `schema_version: 1
package:
  id: ak
  name: agent-kit
  version: 0.1.0
  namespace: "/ak:"
  default_profile: core
skills:
  - id: receiving-feedback
    status: authored
    invocation: M
`;

const LINK_CATALOG = `${CATALOG}references:
  - id: review-response
    status: authored
    loaded_by: [receiving-feedback]
`;

/** The `body.*` errors the validator's body check raises on `skill` as this skill's canonical body. */
function bodyErrors(skill: string): Issue[] {
  const root = makeTree({ "catalog.yaml": CATALOG, [SKILL_FILE]: skill });
  return runValidation(root, { only: ["body-shapes"] }).issues.filter(
    (issue) => issue.severity === "error" && issue.file === SKILL_FILE && issue.rule.startsWith("body."),
  );
}

/** `text` without the `## heading` section: the heading line through the line before the next `## `. */
function withoutSection(text: string, heading: string): string {
  const lines = text.split("\n");
  const start = lines.indexOf(heading);
  if (start === -1) throw new Error(`no section ${heading}`);
  let end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  if (end === -1) end = lines.length;
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n");
}

function declaredReferences(skillId: string): string[] {
  const raw = loadSkillManifest(REPO, skillId).raw["references"];
  return Array.isArray(raw) ? raw.map(String) : [];
}

function resolvedLinkTargets(filePath: string, contents: string): string[] {
  const targets: string[] = [];
  for (const link of extractRelativeLinks(contents)) {
    const resolved = resolveFromFile(filePath, link.target);
    if (resolved !== null) targets.push(resolved);
  }
  return targets;
}

describe("receiving-feedback: the validator's required sections", () => {
  test("the shipped body raises no body error", () => {
    expect(bodyErrors(SKILL)).toEqual([]);
  });

  test.each([...SKILL_SECTIONS])("removing %s fails validation as a missing section", (heading) => {
    const issues = bodyErrors(withoutSection(SKILL, heading));
    expect(issues.some((issue) => issue.rule === "body.missing-section" && issue.message.includes(heading))).toBe(true);
  });

  test("removing the anti-rationalization table fails validation", () => {
    const lines = SKILL.split("\n");
    const start = lines.indexOf(ANTI_RATIONALIZATION_HEADER);
    expect(start).toBeGreaterThan(-1);
    let end = start;
    while (end < lines.length && lines[end]?.startsWith("|")) end += 1;
    const withoutTable = [...lines.slice(0, start), ...lines.slice(end)].join("\n");
    expect(bodyErrors(withoutTable).map((issue) => issue.rule)).toContain("body.missing-anti-rationalization-table");
  });

  test("moving a required section out of order fails validation", () => {
    const limits = "## Limits";
    const start = SKILL.indexOf(`\n${limits}\n`);
    expect(start).toBeGreaterThan(-1);
    const moved = SKILL.slice(0, start).replace("\n## Workflow\n", `${SKILL.slice(start)}\n## Workflow\n`);
    expect(bodyErrors(moved).length).toBeGreaterThan(0);
  });
});

describe("review response: the shared texts agree with each other and with the schemas", () => {
  const protocol = collapsed("protocols/apply-findings/PROTOCOL.md");

  test("the receipt field apply-findings requires exists in the receipt schema", () => {
    const named = /The receipt's `(\w+)` lists every location the change edited/.exec(protocol)?.[1];
    expect(named).toBe("edited_locations");
    const receipt: unknown = JSON.parse(read("tests/fixtures/verification-all-members.json"));
    expect(receipt).toHaveProperty("edited_locations");
    expect(compileSchemas(REPO).validatorFor("verification")?.(receipt)).toBe(true);
  });

  test("apply-findings stops at a human reviewer's second round on one cause, as the reference says", () => {
    expect(collapsed(REVIEW_RESPONSE_FILE)).toContain("In human review it is the second round on the same cause");
    expect(protocol).toContain("that an earlier round's table holds is not applied, and goes to the human");
    expect(protocol).toContain("a human reviewer raised the same cause in a second round");
  });

  test("the reference says which caller asks about outside locations and which only lists them", () => {
    expect(collapsed(REVIEW_RESPONSE_FILE)).toContain(
      "`receiving-feedback` asks about them, and `apply-findings` lists them in its result without waiting",
    );
    expect(protocol).toContain("listing them does not block the run");
  });
});

describe("receiving-feedback: link closure and bundle packaging", () => {
  test("catalog and skill manifests align and pass source and loader link closure", () => {
    const { catalog } = loadCatalog(REPO);
    if (catalog === null) throw new Error("repository has no catalog");

    const skillEntry = catalog.get("skills", "receiving-feedback");
    expect(skillEntry?.status).toBe("authored");
    expect(skillEntry?.profiles).toContain("core");

    const referenceEntry = catalog.get("references", "review-response");
    expect(referenceEntry?.status).toBe("authored");
    expect(referenceEntry?.loadedBy).toContain("receiving-feedback");
    expect(referenceEntry?.loadedBy).toContain("super-ship");

    for (const loaderId of referenceEntry?.loadedBy ?? []) {
      expect(declaredReferences(loaderId)).toContain("review-response");
    }

    const validation = runValidation(REPO, { only: ["links-source", "links-loader"] });
    expect(validation.ok).toBe(true);
    expect(hasErrors(validation.issues)).toBe(false);
  });

  test("runValidation rejects a broken reference link and an unlinked catalog-declared reference", () => {
    const missingReferenceRoot = makeTree({
      "catalog.yaml": CATALOG,
      [SKILL_FILE]: SKILL,
      [TEMPLATES_FILE]: TEMPLATES,
    });
    const brokenLinkRun = runValidation(missingReferenceRoot, { only: ["links-source", "links-loader"] });
    expect(brokenLinkRun.ok).toBe(false);
    for (const file of [SKILL_FILE, TEMPLATES_FILE]) {
      expect(
        brokenLinkRun.issues.some(
          (issue) =>
            issue.severity === "error" &&
            issue.rule === "links.broken-source" &&
            issue.file === file &&
            issue.message.includes(REVIEW_RESPONSE_FILE),
        ),
      ).toBe(true);
    }

    let withoutReferenceLink = SKILL;
    for (const link of extractRelativeLinks(SKILL)) {
      if (resolveFromFile(SKILL_FILE, link.target) === REVIEW_RESPONSE_FILE) {
        withoutReferenceLink = withoutReferenceLink.replaceAll(link.raw, "");
      }
    }
    expect(withoutReferenceLink).not.toBe(SKILL);

    const unlinkedRoot = makeTree({
      "catalog.yaml": LINK_CATALOG,
      [SKILL_FILE]: withoutReferenceLink,
      [TEMPLATES_FILE]: TEMPLATES,
      [REVIEW_RESPONSE_FILE]: REVIEW_RESPONSE,
    });
    const unlinkedRun = runValidation(unlinkedRoot, { only: ["links-source", "links-loader"] });
    expect(unlinkedRun.ok).toBe(false);
    expect(
      unlinkedRun.issues.some(
        (issue) =>
          issue.severity === "error" &&
          issue.rule === "catalog.loader-does-not-link-reference" &&
          issue.file === SKILL_FILE &&
          issue.message.includes("review-response"),
      ),
    ).toBe(true);
  });

  test("planBundle emits receiving-feedback, templates, and declared references with closed links", () => {
    const { catalog } = loadCatalog(REPO);
    if (catalog === null) throw new Error("repository has no catalog");

    const plan = planBundle({ root: packagingRoot(), catalog }, "claude-code", { profile: "core" });
    expect(hasErrors(plan.issues)).toBe(false);

    const emittedSkill = plan.files.get(SKILL_FILE)?.contents;
    const emittedTemplates = plan.files.get(TEMPLATES_FILE)?.contents;
    expect(emittedSkill).toBeDefined();
    expect(emittedTemplates).toBeDefined();

    const sharedReviewResponse = posix.join(SHARED_ROOT, REVIEW_RESPONSE_FILE);
    for (const refId of declaredReferences("receiving-feedback")) {
      const sharedPath = posix.join(SHARED_ROOT, "references", refId, "REFERENCE.md");
      expect(plan.files.has(sharedPath)).toBe(true);
    }
    expect(plan.files.has(sharedReviewResponse)).toBe(true);

    const skillTargets = resolvedLinkTargets(SKILL_FILE, emittedSkill ?? "");
    expect(skillTargets).toContain(sharedReviewResponse);
    for (const target of skillTargets) expect(plan.files.has(target)).toBe(true);

    const templateTargets = resolvedLinkTargets(TEMPLATES_FILE, emittedTemplates ?? "");
    expect(templateTargets).toContain(sharedReviewResponse);
    for (const target of templateTargets) expect(plan.files.has(target)).toBe(true);

    const referenceEntry = catalog.get("references", "review-response");
    for (const loaderId of referenceEntry?.loadedBy ?? []) {
      const loaderPath = posix.join("skills", loaderId, "SKILL.md");
      const emittedLoader = plan.files.get(loaderPath)?.contents;
      expect(emittedLoader).toBeDefined();
      expect(resolvedLinkTargets(loaderPath, emittedLoader ?? "")).toContain(sharedReviewResponse);
    }

    const bundleValidation = runValidation(packagingRoot(), {
      only: ["links-bundle"],
      build: { hosts: ["claude-code"] },
    });
    expect(bundleValidation.ok).toBe(true);
    expect(hasErrors(bundleValidation.issues)).toBe(false);
  }, 30_000);
});
