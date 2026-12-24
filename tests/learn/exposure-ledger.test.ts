import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runLearn } from "../../src/learn/cli.ts";
import { readJsonl } from "../../src/learn/core/store.ts";
import { sessionKey, SPAN_FILE, span, type SpanRow } from "../../src/learn/core/trace.ts";
import { shownLookup } from "../../src/learn/memory/exposure.ts";
import { ensureMemoryLedger, memoryDir, SECTIONS, writeLesson } from "../../src/learn/memory/ledger.ts";
import { ledgerId } from "../../src/learn/memory/outcomes.ts";
import { gitRepo, scratch, testContext, type TestContext } from "./helpers.ts";

/**
 * A repository with its own origin whose memory ledger holds one confirmed lesson, `ls-001`.
 * The fixture template gives every copy one root commit, so the origin is what keeps two
 * repositories apart.
 */
interface LessonRepo {
  root: string;
  /** The ledger id the start span qualifies the lesson by. */
  ledger: string;
}

function repoWithLesson(ctx: TestContext, name: string, statement: string): LessonRepo {
  const root = gitRepo(join(scratch(), name));
  execFileSync("git", ["remote", "add", "origin", `https://example.com/acme/${name}.git`], { cwd: root });
  const ledger = ensureMemoryLedger(memoryDir(ctx.config, root));
  writeFileSync(ledger.path("memory.md"), `${SECTIONS.join("\n")}\n`);
  writeLesson(
    ledger.path("lessons", "ls-001.md"),
    { id: "ls-001", statement, status: "confirmed", confidence: "0.9" },
    "\n",
  );
  return { root, ledger: ledgerId(ledger.dir) };
}

async function start(ctx: TestContext, cwd: string, sessionId: string): Promise<string> {
  const out: string[] = [];
  expect(
    await runLearn(["hook", "session-start"], {
      cwd,
      io: { out: (line) => out.push(line), err: (line) => ctx.err.push(line) },
      env: ctx.env,
      judge: ctx.judge,
      stdin: JSON.stringify({ cwd, session_id: sessionId }),
    }),
  ).toBe(0);
  return out.join("\n");
}

function startSpans(ctx: TestContext): SpanRow[] {
  const path = join(ctx.config.runtimeDir, SPAN_FILE);
  return existsSync(path) ? readJsonl<SpanRow>(path).filter((row) => row.name === "hook.session-start") : [];
}

describe("exposure ids qualified by ledger", () => {
  test("two ledgers that both hold ls-001 record two different exposure ids", async () => {
    const ctx = testContext();
    const shop = repoWithLesson(ctx, "shop", "never hand-edit dist/");
    const cart = repoWithLesson(ctx, "cart", "run the cart migrations first");
    expect(shop.ledger).not.toBe(cart.ledger);
    expect(await start(ctx, shop.root, "host-1")).toContain("never hand-edit dist/ [ls-001]");
    expect(await start(ctx, cart.root, "host-1")).toContain("run the cart migrations first [ls-001]");
    expect(startSpans(ctx).map((row) => row.attrs.shown)).toEqual([
      [`${shop.ledger}:ls-001`],
      [`${cart.ledger}:ls-001`],
    ]);
    // Asked for one ledger, the join answers that ledger's lesson only, in its own namespace.
    expect(shownLookup(ctx.config, shop.ledger)("host-1")).toEqual(["ls-001"]);
    expect(shownLookup(ctx.config, cart.ledger)("host-1")).toEqual(["ls-001"]);
    expect(shownLookup(ctx.config, "lg-000000000000")("host-1")).toEqual([]);
    expect(shownLookup(ctx.config)("host-1")).toEqual([`${shop.ledger}:ls-001`, `${cart.ledger}:ls-001`]);
  });

  test("a second clone records the lesson under the ledger it reads", async () => {
    const ctx = testContext();
    const shop = repoWithLesson(ctx, "shop", "never hand-edit dist/");
    const clone = gitRepo(join(scratch(), "shop-clone"));
    execFileSync("git", ["remote", "add", "origin", "git@example.com:acme/shop.git"], { cwd: clone });
    // The source checkout starts first, which registers it; the clone then resolves to it.
    expect(await start(ctx, shop.root, "host-1")).toContain("never hand-edit dist/ [ls-001]");
    expect(await start(ctx, clone, "host-2")).toContain("never hand-edit dist/ [ls-001]");
    expect(startSpans(ctx)[1]?.attrs.shown).toEqual([`${shop.ledger}:ls-001`]);
    expect(shownLookup(ctx.config, shop.ledger)("host-2")).toEqual(["ls-001"]);
  });

  test("spans written before qualification keep answering with their bare ids", () => {
    const ctx = testContext();
    span(ctx, "hook.session-start", "hook", (traced) => {
      traced.span?.attr("session", sessionKey(ctx.config, "legacy") ?? "");
      traced.span?.attr("shown", ["rp-001", "ls-003"]);
    });
    expect(shownLookup(ctx.config, "lg-0123456789ab")("legacy")).toEqual(["rp-001", "ls-003"]);
    expect(shownLookup(ctx.config)("legacy")).toEqual(["rp-001", "ls-003"]);
  });

  test("a span id that is neither a guardrail nor a lesson, bare or qualified, is not recorded", () => {
    const ctx = testContext();
    span(ctx, "hook.session-start", "hook", (traced) => {
      traced.span?.attr("session", sessionKey(ctx.config, "odd") ?? "");
      traced.span?.attr("shown", ["lg-xyz:ls-001"]);
    });
    expect(shownLookup(ctx.config)("odd")).toBeUndefined();
  });
});
