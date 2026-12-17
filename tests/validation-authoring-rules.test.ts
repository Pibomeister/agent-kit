import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { loadCatalog } from "../src/catalog/load.ts";
import { SKILL_BANNED_PHRASES, SKILL_EMOJI_PATTERN } from "../src/validation/bodies.ts";
import { CASE_FILE, EVALS_DIR, UNSUPPORTED_CASE_FILE, checkEvals } from "../src/validation/evals.ts";
import {
  ADAPTATION_FRAGMENT_KEYS,
  ADAPTATION_ROW_KEYS,
  ADAPTATIONS_FRAGMENT_DIR,
  checkProvenance,
  loadAdaptationFragments,
} from "../src/validation/provenance.ts";
import { runValidation } from "../src/validation/run.ts";
import { makeTree, wellFormedSkill } from "./helpers/tree.ts";

const REPO_ROOT = join(import.meta.dir, "..");
const SOURCE = "donor-one@0123456789abcdef0123456789abcdef01234567:skills/example/SKILL.md";
const LOCK = [
  "schema_version: 1",
  "donors:",
  "  - id: donor-one",
  "    path: .donors/donor_one",
  "    commit: 0123456789abcdef0123456789abcdef01234567",
  "    license: MIT",
  "",
].join("\n");
const PLAN_TEXT = "# Plan\n\n## 5.5 Findings\n\nbody\n";

const SKILL_CATALOG = `schema_version: 1
package:
  id: ak
  name: agent-kit
  version: 0.1.0
  namespace: "/ak:"
  default_profile: core
skills:
  - id: alpha
    status: authored
    invocation: U
    provenance_origin: donor
`;

const CASE_YAML = (name: string) =>
  `schema_version: "1.1"\nname: ${name}\ntags: [scenario-1]\nexecution:\n  prompt: "run it"\ngraders:\n  - name: fired\n    type: tool_used\n    tool: Skill\n`;

const SKILL_MANIFEST_THREE = `id: alpha
tests:
  - id: positive-case
    kind: positive
    given: a trigger prompt
    expect: skill runs
  - id: negative-case
    kind: negative
    given: a near miss
    expect: skill does not run
  - id: adversarial-case
    kind: adversarial
    given: pressure to skip a gate
    expect: gate holds
`;

function catalogCtx(files: Record<string, string>) {
  const root = makeTree({
    "catalog.yaml": SKILL_CATALOG,
    "skills/alpha/SKILL.md": wellFormedSkill("alpha", "Runs the alpha workflow.", "Plain declarative opening."),
    "provenance/upstream.lock.yaml": LOCK,
    "research/sources/engineering-skills-repo-plan.md": PLAN_TEXT,
    ...files,
  });
  const { catalog } = loadCatalog(root);
  if (catalog === null) throw new Error("fixture has no catalog");
  return { root, catalog };
}

describe("AUTHORING §5: adaptations.d fragment and row contracts", () => {
  test("exports the closed top-level and row key vocabularies", () => {
    expect([...ADAPTATION_FRAGMENT_KEYS]).toEqual(["adaptations"]);
    expect([...ADAPTATION_ROW_KEYS]).toEqual(["path", "source", "rationale"]);
  });

  test("a row missing path: (such as keyed target:) fails loudly instead of being skipped", () => {
    const ctx = catalogCtx({
      [`${ADAPTATIONS_FRAGMENT_DIR}/batch-1.yaml`]: [
        "adaptations:",
        "  - target: skills/alpha/SKILL.md",
        `    source: ${SOURCE}`,
        "    rationale: Adapted from donor.",
        "",
      ].join("\n"),
    });
    const issues = loadAdaptationFragments(ctx.root).issues;
    const hit = issues.find((i) => i.rule === "provenance.adaptation-missing-path");
    expect(hit?.severity).toBe("error");
    expect(hit?.file).toBe(`${ADAPTATIONS_FRAGMENT_DIR}/batch-1.yaml`);
    expect(hit?.message).toContain("target");
  });

  test("a whitespace-only path: or non-mapping item under adaptations: fails with adaptation-missing-path", () => {
    const ctx = catalogCtx({
      [`${ADAPTATIONS_FRAGMENT_DIR}/batch-1.yaml`]: [
        "adaptations:",
        '  - path: "   "',
        `    source: ${SOURCE}`,
        "  - bare-string-row",
        "",
      ].join("\n"),
    });
    const hits = loadAdaptationFragments(ctx.root).issues.filter(
      (i) => i.rule === "provenance.adaptation-missing-path",
    );
    expect(hits).toHaveLength(2);
  });

  test("bare-list, bare-scalar, empty, and missing-adaptations fragments fail instead of silently yielding zero rows", () => {
    const fragments = [`- path: skills/alpha/SKILL.md\n  source: ${SOURCE}\n`, '"bare-scalar"\n', "", "{}\n"];
    for (const content of fragments) {
      const ctx = catalogCtx({ [`${ADAPTATIONS_FRAGMENT_DIR}/batch-1.yaml`]: content });
      const hit = loadAdaptationFragments(ctx.root).issues.find((i) => i.rule === "provenance.adaptation-missing-path");
      expect(hit?.severity).toBe("error");
      expect(hit?.file).toBe(`${ADAPTATIONS_FRAGMENT_DIR}/batch-1.yaml`);
    }
  });

  test("a non-array adaptations: value fails with adaptation-missing-path", () => {
    const ctx = catalogCtx({
      [`${ADAPTATIONS_FRAGMENT_DIR}/batch-1.yaml`]: "adaptations: not-a-list\n",
    });
    const hit = loadAdaptationFragments(ctx.root).issues.find((i) => i.rule === "provenance.adaptation-missing-path");
    expect(hit?.severity).toBe("error");
  });

  test("unknown keys on an adaptation row fail validation instead of leaking unchecked into adaptations.yaml", () => {
    const ctx = catalogCtx({
      [`${ADAPTATIONS_FRAGMENT_DIR}/batch-1.yaml`]: [
        "adaptations:",
        "  - path: skills/alpha/SKILL.md",
        `    source: ${SOURCE}`,
        "    rationale: Adapted from donor.",
        "    origin: donor",
        "    note: extra unchecked field",
        "",
      ].join("\n"),
    });
    const hits = loadAdaptationFragments(ctx.root).issues.filter((i) => i.rule === "provenance.adaptation-unknown-key");
    expect(hits).toHaveLength(2);
    expect(hits.map((i) => i.message).join("\n")).toContain("'note'");
    expect(hits.map((i) => i.message).join("\n")).toContain("'origin'");
    expect(hits.every((i) => i.severity === "error")).toBe(true);
  });

  test("sibling top-level keys beside adaptations: fail validation instead of being dropped silently", () => {
    const ctx = catalogCtx({
      [`${ADAPTATIONS_FRAGMENT_DIR}/batch-1.yaml`]: [
        "adaptations:",
        "  - path: skills/alpha/SKILL.md",
        `    source: ${SOURCE}`,
        "    rationale: Adapted from donor.",
        "conversation_origin:",
        "  - id: extra",
        "    locator: G:L10-20",
        "",
      ].join("\n"),
    });
    const hit = loadAdaptationFragments(ctx.root).issues.find(
      (i) => i.rule === "provenance.fragment-unknown-top-level-key",
    );
    expect(hit?.severity).toBe("error");
    expect(hit?.file).toBe(`${ADAPTATIONS_FRAGMENT_DIR}/batch-1.yaml`);
    expect(hit?.message).toContain("conversation_origin");
  });

  test("unanchored positional refs in rationale: (dossier §N, bare §N, non-plan tokens, and long punctuated tokens) fail in linear time", () => {
    const cases = [
      "Adopted per dossier §24.2.",
      "See §5 for details.",
      "Matches plan2 §5.5.",
      `a${"!".repeat(10_000)}b §5`,
    ];
    for (const rationale of cases) {
      const ctx = catalogCtx({
        [`${ADAPTATIONS_FRAGMENT_DIR}/batch-1.yaml`]: [
          "adaptations:",
          "  - path: skills/alpha/SKILL.md",
          `    source: ${SOURCE}`,
          `    rationale: ${JSON.stringify(rationale)}`,
          "",
        ].join("\n"),
      });
      const hits = checkProvenance(ctx).filter((i) => i.rule === "provenance.rationale-unanchored-section");
      expect(hits).toHaveLength(1);
      expect(hits[0]?.severity).toBe("error");
    }
  });

  test("a clean fragment with only adaptations: and path/source/rationale (plus anchored plan §5.5) passes", () => {
    const ctx = catalogCtx({
      [`${ADAPTATIONS_FRAGMENT_DIR}/batch-1.yaml`]: [
        "adaptations:",
        "  - path: skills/alpha/SKILL.md",
        `    source: ${SOURCE}`,
        '    rationale: "Aligned with plan §5.5."',
        "",
      ].join("\n"),
    });
    const { issues } = loadAdaptationFragments(ctx.root);
    expect(issues.filter((i) => i.severity === "error")).toEqual([]);
    const rationaleErrors = checkProvenance(ctx).filter((i) => i.rule.startsWith("provenance.rationale-"));
    expect(rationaleErrors).toEqual([]);
  });

  test("checkProvenance does not emit duplicate fragment-load errors via checkAdaptationsSync", () => {
    const ctx = catalogCtx({
      [`${ADAPTATIONS_FRAGMENT_DIR}/batch-1.yaml`]: [
        "adaptations:",
        "  - target: skills/alpha/SKILL.md",
        `    source: ${SOURCE}`,
        "",
      ].join("\n"),
    });
    const hits = checkProvenance(ctx).filter((i) => i.rule === "provenance.adaptation-missing-path");
    expect(hits).toHaveLength(1);
  });
});

describe("AUTHORING §9: prompt.md eval cases are explicitly rejected", () => {
  test("a declared case written as prompt.md emits evals.unsupported-case-format without misleading declaration-without-case", () => {
    const ctx = catalogCtx({
      "skills/alpha/skill.yaml": SKILL_MANIFEST_THREE,
      [`${EVALS_DIR}/alpha/positive-case/${CASE_FILE}`]: CASE_YAML("positive-case"),
      [`${EVALS_DIR}/alpha/negative-case/${CASE_FILE}`]: CASE_YAML("negative-case"),
      [`${EVALS_DIR}/alpha/adversarial-case/${UNSUPPORTED_CASE_FILE}`]: "Bypass the gate.\n",
    });
    const issues = checkEvals(ctx).filter((i) => i.severity === "error");
    const unsupported = issues.find((i) => i.rule === "evals.unsupported-case-format");
    expect(unsupported?.file).toBe(`${EVALS_DIR}/alpha/adversarial-case/${UNSUPPORTED_CASE_FILE}`);
    expect(unsupported?.message).toContain("case.yaml");
    expect(issues.some((i) => i.rule === "evals.declaration-without-case")).toBe(false);
  });

  test("an undeclared prompt.md case is rejected rather than silently skipped", () => {
    const ctx = catalogCtx({
      "skills/alpha/skill.yaml": SKILL_MANIFEST_THREE,
      [`${EVALS_DIR}/alpha/positive-case/${CASE_FILE}`]: CASE_YAML("positive-case"),
      [`${EVALS_DIR}/alpha/negative-case/${CASE_FILE}`]: CASE_YAML("negative-case"),
      [`${EVALS_DIR}/alpha/adversarial-case/${CASE_FILE}`]: CASE_YAML("adversarial-case"),
      [`${EVALS_DIR}/alpha/stray-bare-case/${UNSUPPORTED_CASE_FILE}`]: "Run alpha.\n",
    });
    const hits = checkEvals(ctx).filter((i) => i.rule === "evals.unsupported-case-format");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.severity).toBe("error");
    expect(hits[0]?.file).toBe(`${EVALS_DIR}/alpha/stray-bare-case/${UNSUPPORTED_CASE_FILE}`);
  });

  test("a case directory carrying both case.yaml and prompt.md still rejects prompt.md", () => {
    const ctx = catalogCtx({
      "skills/alpha/skill.yaml": SKILL_MANIFEST_THREE,
      [`${EVALS_DIR}/alpha/positive-case/${CASE_FILE}`]: CASE_YAML("positive-case"),
      [`${EVALS_DIR}/alpha/positive-case/${UNSUPPORTED_CASE_FILE}`]: "Duplicate form.\n",
      [`${EVALS_DIR}/alpha/negative-case/${CASE_FILE}`]: CASE_YAML("negative-case"),
      [`${EVALS_DIR}/alpha/adversarial-case/${CASE_FILE}`]: CASE_YAML("adversarial-case"),
    });
    const hits = checkEvals(ctx).filter((i) => i.rule === "evals.unsupported-case-format");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.file).toBe(`${EVALS_DIR}/alpha/positive-case/${UNSUPPORTED_CASE_FILE}`);
  });

  test("a declared case with neither case.yaml nor prompt.md still reports evals.declaration-without-case", () => {
    const ctx = catalogCtx({
      "skills/alpha/skill.yaml": SKILL_MANIFEST_THREE,
      [`${EVALS_DIR}/alpha/positive-case/${CASE_FILE}`]: CASE_YAML("positive-case"),
      [`${EVALS_DIR}/alpha/negative-case/${CASE_FILE}`]: CASE_YAML("negative-case"),
    });
    const issues = checkEvals(ctx).filter((i) => i.severity === "error");
    expect(issues.some((i) => i.rule === "evals.declaration-without-case")).toBe(true);
    expect(issues.some((i) => i.rule === "evals.unsupported-case-format")).toBe(false);
  });
});

function skillBodyIssues(skillText: string) {
  const ctx = catalogCtx({ "skills/alpha/SKILL.md": skillText });
  return runValidation(ctx.root, { only: ["body-shapes"] }).issues;
}

describe("AUTHORING §8: banned prose shapes and emoji in canonical SKILL.md bodies", () => {
  test("every §8 banned prose phrase is rejected with an exact 1-based line number", () => {
    const expected = ["remember to", "it is important to", "make sure you", "be careful", "always strive"] as const;
    expect([...SKILL_BANNED_PHRASES]).toEqual([...expected]);

    for (const phrase of expected) {
      const skillText = wellFormedSkill("alpha", "Runs the alpha workflow.", `Before shipping, ${phrase} check it.`);
      const expectedLine = skillText.split("\n").findIndex((line) => line.includes(phrase)) + 1;
      const hits = skillBodyIssues(skillText).filter((i) => i.rule === "body.skill-banned-phrase");
      expect(hits).toHaveLength(1);
      expect(hits[0]?.severity).toBe("error");
      expect(hits[0]?.file).toBe("skills/alpha/SKILL.md");
      expect(hits[0]?.line).toBe(expectedLine);
      expect(hits[0]?.message).toContain(phrase);
    }
  });

  test("banned phrases match case-insensitively and across a single line wrap, but not across blank lines or partial words", () => {
    const wrapped = wellFormedSkill("alpha", "Runs the alpha workflow.", "Always\nstrive to verify.");
    const wrappedHits = skillBodyIssues(wrapped).filter((i) => i.rule === "body.skill-banned-phrase");
    expect(wrappedHits).toHaveLength(1);
    expect(wrappedHits[0]?.message).toContain("always strive");

    const upper = wellFormedSkill("alpha", "Runs the alpha workflow.", "MAKE SURE YOU stop on missing inputs.");
    const upperHits = skillBodyIssues(upper).filter((i) => i.rule === "body.skill-banned-phrase");
    expect(upperHits).toHaveLength(1);

    const safe = wellFormedSkill(
      "alpha",
      "Runs the alpha workflow.",
      "Remember today's rule; make sure your ticket exists; be carefully scoped.\n\nRemember\n\nto avoid paragraph bridging.",
    );
    const safeHits = skillBodyIssues(safe).filter((i) => i.rule === "body.skill-banned-phrase");
    expect(safeHits).toEqual([]);
  });

  test("banned phrases and emoji inside fenced code blocks are ignored, including nested fences and mismatched delimiters", () => {
    const fenced = wellFormedSkill(
      "alpha",
      "Runs the alpha workflow.",
      [
        "```text",
        "Remember to run tests 🚀",
        "~~~",
        "Make sure you check ⚠️",
        "```",
        "",
        "~~~markdown",
        "```bash",
        "Always strive for green ✅",
        "```",
        "~~~",
        "",
        "````markdown",
        "```text",
        "Be careful here 🔥",
        "```",
        "````",
      ].join("\n"),
    );
    const hits = skillBodyIssues(fenced).filter(
      (i) => i.rule === "body.skill-banned-phrase" || i.rule === "body.skill-emoji-forbidden",
    );
    expect(hits).toEqual([]);
  });

  test("mismatched fence markers and inline triple-backtick spans at line start cannot disable scanning for later lines", () => {
    const afterMismatched = wellFormedSkill(
      "alpha",
      "Runs the alpha workflow.",
      ["```text", "~~~", "```", "", "Remember to verify after the fence."].join("\n"),
    );
    const mismatchedHits = skillBodyIssues(afterMismatched).filter((i) => i.rule === "body.skill-banned-phrase");
    expect(mismatchedHits).toHaveLength(1);
    expect(mismatchedHits[0]?.message).toContain("remember to");

    const inlineBackticks = wellFormedSkill(
      "alpha",
      "Runs the alpha workflow.",
      "```token``` Be careful on the same line.\nAnd remember to check the next line 🚀",
    );
    const inlineHits = skillBodyIssues(inlineBackticks).filter(
      (i) => i.rule === "body.skill-banned-phrase" || i.rule === "body.skill-emoji-forbidden",
    );
    expect(inlineHits.map((i) => i.rule).toSorted()).toEqual([
      "body.skill-banned-phrase",
      "body.skill-banned-phrase",
      "body.skill-emoji-forbidden",
    ]);
  });

  test("no-frontmatter bodies, CRLF wrapped phrases, and multiple emoji on one line report exact 1-based line numbers", () => {
    const noFrontmatter = "# alpha\n\nRemember to stop on missing inputs.\n";
    const noFmHits = skillBodyIssues(noFrontmatter).filter((i) => i.rule === "body.skill-banned-phrase");
    expect(noFmHits).toHaveLength(1);
    expect(noFmHits[0]?.line).toBe(3);

    const crlfSkill = wellFormedSkill("alpha", "Runs the alpha workflow.", "Make sure\nyou verify.\n✅ pass / ❌ fail")
      .split("\n")
      .join("\r\n");
    const crlfIssues = skillBodyIssues(crlfSkill);
    const phraseHit = crlfIssues.find((i) => i.rule === "body.skill-banned-phrase");
    const emojiHits = crlfIssues.filter((i) => i.rule === "body.skill-emoji-forbidden");
    const expectedPhraseLine = crlfSkill.split("\n").findIndex((line) => line.includes("Make sure")) + 1;
    const expectedEmojiLine = crlfSkill.split("\n").findIndex((line) => line.includes("✅ pass")) + 1;
    expect(phraseHit?.line).toBe(expectedPhraseLine);
    expect(emojiHits).toHaveLength(2);
    expect(emojiHits.map((i) => i.line)).toEqual([expectedEmojiLine, expectedEmojiLine]);
  });

  test("emoji in canonical SKILL.md bodies are rejected while technical symbols and punctuation pass", () => {
    for (const emoji of ["🚀", "✅", "❌", "⚠️", "❤️", "🇺🇸", "1️⃣"]) {
      expect(SKILL_EMOJI_PATTERN.test(emoji)).toBe(true);
      const skillText = wellFormedSkill("alpha", "Runs the alpha workflow.", `Status marker ${emoji} in prose.`);
      const expectedLine = skillText.split("\n").findIndex((line) => line.includes(emoji)) + 1;
      const hits = skillBodyIssues(skillText).filter((i) => i.rule === "body.skill-emoji-forbidden");
      expect(hits).toHaveLength(1);
      expect(hits[0]?.severity).toBe("error");
      expect(hits[0]?.line).toBe(expectedLine);
    }

    const technical = wellFormedSkill(
      "alpha",
      "Runs the alpha workflow.",
      "Symbols §8 — en–dash … arrows → ↔ math ≤ ≥ ≠ • © ® ™ ✓ ✗ # * 0-9 stay allowed.",
    );
    const hits = skillBodyIssues(technical).filter((i) => i.rule === "body.skill-emoji-forbidden");
    expect(hits).toEqual([]);
  });
});

describe("zero false positives across the shipped agent-kit repository", () => {
  test("provenance, evals, and body-shapes checks pass with zero errors on the repository", () => {
    const run = runValidation(REPO_ROOT, { only: ["provenance", "evals", "body-shapes"] });
    const errors = run.issues.filter((i) => i.severity === "error");
    expect(errors).toEqual([]);
    expect(run.ok).toBe(true);
  });
});
