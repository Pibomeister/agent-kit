/**
 * The whole-payload fit for a host that clips its developer message: the budget holds, lesson ids
 * sit at the head, guardrails outrank lessons, and anything dropped is named.
 */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CODEX_PAYLOAD_CHARS,
  codexBudget,
  fitBlock,
  fitBlockReport,
  LESSON_CUT_MARKER,
  serializedChars,
  type BlockPieces,
} from "../../src/learn/memory/capped-block.ts";
import { ensureMemoryLedger, memoryDir, writeLesson } from "../../src/learn/memory/ledger.ts";
import { sessionStartBlock, trim } from "../../src/learn/memory/session-context.ts";
import { reviewLedger } from "../../src/learn/review/ledger.ts";
import { gitRepo, scratch, testContext } from "./helpers.ts";

const GUARDRAIL_HEAD =
  "Review guardrails (recurring review findings in this repo; check the diff against these before asking for review):";

function synthetic(guardrailCount = 80): BlockPieces {
  const memory = [
    "## Current state",
    ...Array.from({ length: 460 }, (_, i) => `- état courant numéro ${i}: the refund flow moved — détails [obs:${i}]`),
    "## Completed ✅ (last 7 days)",
    ...Array.from({ length: 200 }, (_, i) => `- shipped change ${i} of the checkout [obs:${1000 + i}]`),
  ].join("\n");
  expect(memory.length).toBeGreaterThan(40_000);
  const roster = [
    "## Skill roster",
    "",
    "Skills (read the SKILL.md and follow it when a task matches):",
    ...Array.from({ length: 220 }, (_, i) => `- skill-${i}: ${"describes what the skill is for ".repeat(2).trim()}`),
    "Human-only commands (suggest one when it fits; never start it yourself): /ak:one, /ak:two",
  ].join("\n");
  expect(roster.length / 4).toBeGreaterThan(4_000);
  return {
    guardrails: [
      GUARDRAIL_HEAD,
      ...Array.from({ length: guardrailCount }, (_, i) => `- [rp-${String(i).padStart(3, "0")}] vérifier le diff ${i}`),
    ].join("\n"),
    lessons: Array.from({ length: 60 }, (_, i) => ({
      id: `ls-${String(i + 1).padStart(3, "0")}`,
      statement: `leçon numéro ${i}: run bun test — never hand-edit dist/ ✓`,
    })),
    memory,
    status: "memory: reflected 1d ago · 60 lessons (60 confirmed) · next nightly 2026-12-13 · `ak learn memory show`",
    roster,
  };
}

const ids = (block: string, pattern: RegExp): string[] => [...block.matchAll(pattern)].map((match) => match[1] ?? "");

describe("fitBlock", () => {
  test("a block that fits whole, with no confirmed lessons, names nothing as omitted", () => {
    // Oracle: the omission line exists to name what was dropped (module header). A repo with no
    // confirmed lessons dropped none, and a block under budget dropped nothing at all, so the
    // wrong behavior this rejects is "(omitted to fit ...: 0 lessons)" on every lesson-less start.
    const pieces: BlockPieces = {
      guardrails: "",
      lessons: [],
      memory: "## Current state\n- seen [obs:1]",
      status: "memory: reflected 1m ago · 0 lessons (0 confirmed)",
      roster: "## Skill roster\n\nSkills:\n- one: does one thing",
    };
    const report = fitBlockReport(pieces, CODEX_PAYLOAD_CHARS, trim);
    expect(report.omitted).toEqual([]);
    expect(report.block).not.toContain("(omitted to fit");
    expect(report.block).toContain("[obs:1]");
  });

  test("a large synthetic block fits the budget, lesson ids first, with one omission line", () => {
    const block = fitBlock(synthetic(), CODEX_PAYLOAD_CHARS, trim);
    expect(serializedChars(block)).toBeLessThanOrEqual(CODEX_PAYLOAD_CHARS);
    const lessons = ids(block, /\[(ls-\d+)\]$/gm);
    expect(lessons.length).toBe(60);
    for (const id of lessons) expect(block.indexOf(`[${id}]`)).toBeLessThan(6_000);
    expect(ids(block, /^- \[(rp-\d+)\]/gm).length).toBe(80);
    const omissions = block.split("\n").filter((line) => line.startsWith("(omitted to fit"));
    expect(omissions).toHaveLength(1);
    expect(omissions[0]).toContain("working memory");
    expect(omissions[0]).toContain("the skill roster list");
    expect(block).toContain("222 skills and commands");
    expect(block).toContain("`ak learn skills roster`");
  });

  test("guardrails are never dropped while a lesson is kept", () => {
    for (const budget of [1_500, 2_500, 4_000, 6_000, 9_000]) {
      const block = fitBlock(synthetic(), budget, trim);
      expect(serializedChars(block)).toBeLessThanOrEqual(budget);
      const guardrails = ids(block, /^- \[(rp-\d+)\]/gm).length;
      if (ids(block, /\[(ls-\d+)\]$/gm).length > 0) expect(guardrails).toBe(80);
    }
    const tight = fitBlock(synthetic(), 1_500, trim);
    expect(ids(tight, /\[(ls-\d+)\]$/gm)).toEqual([]);
    expect(tight).toMatch(/\(omitted to fit this host's 1500-character limit: \d+ guardrails, 60 lessons/);
  });

  test("non-ASCII text is counted as its escaped form", () => {
    expect(serializedChars("é")).toBe(6);
    expect(serializedChars("a\nb")).toBe(4);
    const block = fitBlock({ ...synthetic(0), guardrails: "", memory: "é".repeat(5_000), roster: "" }, 3_000, trim);
    expect(serializedChars(block)).toBeLessThanOrEqual(3_000);
  });

  test("a long statement is clipped on one line and keeps its id", () => {
    const block = fitBlock(
      {
        guardrails: "",
        lessons: [{ id: "ls-007", statement: `first line\n${"x".repeat(600)}` }],
        memory: "",
        status: "",
        roster: "",
      },
      9_000,
      trim,
    );
    const row = block.split("\n").find((line) => line.endsWith("[ls-007]")) ?? "";
    expect(row.startsWith("- first line x")).toBe(true);
    expect(row).toContain(LESSON_CUT_MARKER);
    expect(row.length).toBeLessThan(300);
  });

  const LONG_NEGATION =
    "Run the integration suite from the main worktree before every merge to the release branch, because linked worktrees " +
    "share the object store but not the generated fixtures, and the stale fixtures make the suite pass vacuously; " +
    "never trust a green run from a linked worktree unless the fixtures were regenerated in that worktree first.";

  test("a cut lesson ends on a word, says it was cut and where the full text is, and is reported", () => {
    const fit = fitBlockReport(
      { guardrails: "", lessons: [{ id: "ls-009", statement: LONG_NEGATION }], memory: "", status: "", roster: "" },
      9_000,
      trim,
    );
    const row = fit.block.split("\n").find((line) => line.endsWith("[ls-009]")) ?? "";
    // The qualifier at the end is not delivered, so the line must not read as the whole lesson.
    expect(row).not.toContain("unless the fixtures were regenerated");
    expect(row).toContain(`never trust a${LESSON_CUT_MARKER}`);
    expect(fit.cut).toEqual(["ls-009"]);
  });

  test("control: a lesson within the compact length is delivered whole and not reported as cut", () => {
    const fit = fitBlockReport(
      {
        guardrails: "",
        lessons: [{ id: "ls-010", statement: "never edit dist/ by hand" }],
        memory: "",
        status: "",
        roster: "",
      },
      9_000,
      trim,
    );
    expect(fit.block).toContain("- never edit dist/ by hand [ls-010]");
    expect(fit.cut).toEqual([]);
  });

  test("a budget smaller than the omission line still holds, omission note included", () => {
    // Oracle: the budget is the host's stated character limit (module header); nothing may exceed it.
    for (const budget of [12, 40, 100, 200]) {
      const fit = fitBlockReport(synthetic(5), budget, trim);
      expect({ budget, chars: serializedChars(fit.block) <= budget }).toEqual({ budget, chars: true });
    }
  });

  test("guardrails that do not fit are counted as dropped required controls", () => {
    const pieces = synthetic(80);
    const fit = fitBlockReport(pieces, 2_000, trim);
    expect(serializedChars(fit.block)).toBeLessThanOrEqual(2_000);
    expect(fit.guardrailsDropped).toBeGreaterThan(0);
    expect(fitBlockReport(pieces, 60_000, trim).guardrailsDropped).toBe(0);
  });

  test("a Unicode-heavy payload stays inside the budget as the largest serialization counts it", () => {
    const statement = "不要在发布分支上直接提交 — 先在主工作树中运行测试 🚀 ".repeat(3).trim();
    const lessons = Array.from({ length: 8 }, (_, i) => ({ id: `ls-${i + 1}`, statement }));
    const fit = fitBlockReport({ guardrails: "", lessons, memory: "", status: "", roster: "" }, 1_500, trim);
    expect(serializedChars(fit.block)).toBeLessThanOrEqual(1_500);
    expect(fit.block).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});

describe("codexBudget", () => {
  test("defaults to 9000, reads the override, and 0 turns the cap off", () => {
    expect(codexBudget({})).toBe(9_000);
    expect(codexBudget({ AK_LEARN_CODEX_CHARS: "7000" })).toBe(7_000);
    expect(codexBudget({ AK_LEARN_CODEX_CHARS: "0" })).toBe(0);
    expect(codexBudget({ AK_LEARN_CODEX_CHARS: "lots" })).toBe(9_000);
  });
});

describe("session start for codex", () => {
  test("a budget of 0 is the uncapped block byte for byte; other hosts are unchanged", () => {
    const root = gitRepo(join(scratch(), "shop"));
    const ctx = testContext({ cwd: root });
    const ledger = ensureMemoryLedger(memoryDir(ctx.config, root));
    writeFileSync(ledger.path("memory.md"), synthetic().memory);
    for (const lesson of synthetic().lessons)
      writeLesson(
        ledger.path("lessons", `${lesson.id}.md`),
        { ...lesson, status: "confirmed", confidence: "0.9" },
        "\n",
      );
    writeFileSync(reviewLedger(ctx.config, root).path("guardrails.md"), `# Guardrails\n\n- [rp-001] check the diff\n`);
    const uncapped = sessionStartBlock(ctx, "codex", { budgetChars: 0 });
    // Oracle: the fixture overshoots the default budget, so a block that was fitted could not match these.
    expect(serializedChars(uncapped)).toBeGreaterThan(CODEX_PAYLOAD_CHARS);
    expect(uncapped).not.toContain("omitted to fit");
    expect(uncapped).toBe(sessionStartBlock(ctx, "codex"));
    const capped = sessionStartBlock(ctx, "codex", { budgetChars: CODEX_PAYLOAD_CHARS });
    expect(serializedChars(capped)).toBeLessThanOrEqual(CODEX_PAYLOAD_CHARS);
    expect(ids(capped, /\[(ls-\d+)\]$/gm)).toHaveLength(8);
    expect(capped).toContain("- état courant numéro 0:");
    expect(capped).toMatch(
      /\(omitted to fit this host's 9000-character limit: part of the working memory, the skill roster list\)/,
    );
    const other = sessionStartBlock(ctx);
    expect(serializedChars(other)).toBeGreaterThan(CODEX_PAYLOAD_CHARS);
    expect(other).not.toContain("omitted to fit");
  });
});
