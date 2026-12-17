/**
 * Regressions from the independent review of the judge-efficiency change (review item 38): each case
 * failed on the reviewed head and passes now. The executor's own cases are in `judge-work.test.ts`
 * under "fencing after acceptance" and "policy transitions"; these are the roles and readers around it.
 */
import { describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeUsage, usageTotals } from "../../src/learn/core/usage.ts";
import { assignUnit } from "../../src/learn/memory/holdout.ts";
import { ensureMemoryLedger, saveState } from "../../src/learn/memory/ledger.ts";
import { backfill, unscreenedIds } from "../../src/learn/memory/reflect.ts";
import { sessionStart } from "../../src/learn/memory/session-context.ts";
import { reviewLedger } from "../../src/learn/review/ledger.ts";
import { ClaudeMemSource } from "../../src/learn/sources/claude-mem.ts";
import { gitRepo, MemFixture, reflectorReply, scratch, testContext } from "./helpers.ts";

/** A memory ledger with one native observation the watermark passed unscreened. */
function unscreened() {
  const dir = scratch();
  const dbPath = join(dir, "mem.db");
  const mem = new MemFixture(dbPath);
  mem.session({ sid: "session", project: "app", started: 1 });
  const id = mem.observation({
    sid: "session",
    project: "app",
    type: "discovery",
    title: "unscreened",
    at: Date.now(),
  });
  mem.close();
  const book = ensureMemoryLedger(join(dir, "memory"));
  saveState(book, { last_obs_id_reflected: id });
  book.commit("setup");
  const source = ClaudeMemSource.open(dbPath);
  if (source === null) throw new Error("fixture database did not open");
  return { book, id, source };
}

describe("backfill screening receipts", () => {
  test("a backfill whose commit fails leaves its observations unscreened, and the next run screens them", () => {
    const { book, id, source } = unscreened();
    const ctx = testContext({ replies: [reflectorReply, reflectorReply] });
    const before = book.head();
    try {
      writeFileSync(join(book.dir, ".git", "index.lock"), "");
      expect(backfill(ctx, source, book, "app", [id])).toBe("backfill: commit failed at stage");
      rmSync(join(book.dir, ".git", "index.lock"));
      expect(book.head()).toBe(before);
      expect(unscreenedIds(source, book, [id])).toEqual([id]);
      expect(backfill(ctx, source, book, "app", [id])).toContain("backfill: ok");
      expect(book.head()).not.toBe(before);
      expect(unscreenedIds(source, book, [id])).toEqual([]);
    } finally {
      source.close();
    }
  });

  test("control: a backfill whose commit lands screens its observations at once", () => {
    const { book, id, source } = unscreened();
    const ctx = testContext({ replies: [reflectorReply] });
    try {
      expect(backfill(ctx, source, book, "app", [id])).toContain("backfill: ok");
      expect(unscreenedIds(source, book, [id])).toEqual([]);
    } finally {
      source.close();
    }
  });
});

describe("holdout assignment", () => {
  test("a stored assignment survives the allocation dropping to zero", () => {
    const ctx = testContext({ env: { AK_LEARN_HOLDOUT_PERCENT: "100" } });
    const first = assignUnit(ctx.config, ctx.env, "session", "fallback", "task");
    expect(first.arm).toBe("control");
    const later = assignUnit(ctx.config, { ...ctx.env, AK_LEARN_HOLDOUT_PERCENT: "0" }, "session", "fallback", "task");
    expect(later).toMatchObject({ arm: "control", unit: first.unit });
  });
});

describe("usage coverage", () => {
  test("a malformed per-model entry makes the attempt's totals partial, never fully known", () => {
    const usage = normalizeUsage({ modelUsage: { alpha: { inputTokens: 4 }, beta: null } });
    expect(usageTotals([usage]).input_uncached).toMatchObject({ known_attempts: 0, unknown_attempts: 1 });
  });

  test("control: well-formed per-model entries are summed as known", () => {
    const usage = normalizeUsage({ modelUsage: { alpha: { inputTokens: 4 }, beta: { inputTokens: 6 } } });
    expect(usageTotals([usage]).input_uncached).toMatchObject({ known: 10, known_attempts: 1, unknown_attempts: 0 });
  });
});

describe("guardrail delivery receipt", () => {
  test("guardrails the memory cap cuts are counted in the delivery receipt", () => {
    const root = gitRepo(join(scratch(), "project"));
    const ctx = testContext({ cwd: root, env: { AK_LEARN_MEMORY_TOKENS: "100" } });
    const book = reviewLedger(ctx.config, root);
    writeFileSync(book.path("guardrails.md"), `- [rp-001] ${"qualifier ".repeat(80)}\n- [rp-002] do this check\n`);
    const delivered = sessionStart(ctx, "codex", { budgetChars: 9000, arm: "control" });
    expect(delivered.block).not.toContain("rp-002");
    expect(delivered.fit?.guardrailsDropped).toBeGreaterThan(0);
    expect(delivered.guardrailsCapped).toBeGreaterThan(0);
  });

  test("control: with room under the cap no guardrail is counted dropped", () => {
    const root = gitRepo(join(scratch(), "project"));
    const ctx = testContext({ cwd: root, env: { AK_LEARN_MEMORY_TOKENS: "2000" } });
    const book = reviewLedger(ctx.config, root);
    writeFileSync(book.path("guardrails.md"), `- [rp-001] ${"qualifier ".repeat(80)}\n- [rp-002] do this check\n`);
    const delivered = sessionStart(ctx, "codex", { budgetChars: 9000, arm: "control" });
    expect(delivered.block).toContain("rp-002");
    expect(delivered.fit?.guardrailsDropped).toBe(0);
  });
});
