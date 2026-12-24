import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runLearn } from "../../src/learn/cli.ts";
import { loadConfig } from "../../src/learn/core/config.ts";
import { readJsonl } from "../../src/learn/core/store.ts";
import { SPAN_FILE, type SpanRow } from "../../src/learn/core/trace.ts";
import { assignArm, controlPercent, unitTask } from "../../src/learn/memory/holdout.ts";
import { ensureMemoryLedger, memoryDir, SECTIONS, writeLesson } from "../../src/learn/memory/ledger.ts";
import { ledgerId, OUTCOMES_FILE } from "../../src/learn/memory/outcomes.ts";
import { reviewLedger } from "../../src/learn/review/ledger.ts";
import { gitRepo, scratch, testContext, type TestContext } from "./helpers.ts";

const HOLDOUT = { AK_LEARN_HOLDOUT_PERCENT: "20" };

interface Outcome {
  sid: string | null;
  unit: string | null;
  unit_basis: string | null;
  host: string;
  sid_basis: string;
  ledger_id: string;
  root_key: string;
  config_dir_id: string;
  arm: string;
  shown: string[];
  lessons_shown: number;
  guardrails_shown: number;
  block_chars: number;
  block_tokens_est: number;
  ts: string;
}

interface Seeded {
  ctx: TestContext;
  root: string;
  ledger: string;
}

function seeded(env: Record<string, string> = HOLDOUT): Seeded {
  const root = gitRepo(join(scratch(), "shop"));
  const ctx = testContext({ cwd: root, env });
  const ledger = ensureMemoryLedger(memoryDir(ctx.config, root));
  writeFileSync(
    ledger.path("memory.md"),
    `${[SECTIONS[0], "- the refund api moved to v2 [obs:11]", ...SECTIONS.slice(1)].join("\n")}\n`,
  );
  for (const [id, statement] of [
    ["ls-001", "never hand-edit dist/"],
    ["ls-002", "run bun test before pushing"],
  ] as const)
    writeLesson(ledger.path("lessons", `${id}.md`), { id, statement, status: "confirmed", confidence: "0.9" }, "\n");
  writeFileSync(
    reviewLedger(ctx.config, root).path("guardrails.md"),
    "# Guardrails\n\n- [rp-001] check the diff against the PR body\n",
  );
  return { ctx, root, ledger: ledger.dir };
}

/** The first synthetic session id this install puts in `arm`. */
function sessionIn(ctx: TestContext, arm: "control" | "treated"): string {
  for (let index = 0; index < 1_000; index += 1) {
    const id = `session-${index}`;
    if (assignArm(ctx.config, ctx.env, id, "unused").arm === arm) return id;
  }
  throw new Error(`no session drew ${arm}`);
}

interface StartPayload {
  session_id?: string;
  source?: string;
}

async function start(ctx: TestContext, payload: StartPayload, argv: string[] = []): Promise<string> {
  const out: string[] = [];
  const code = await runLearn(["hook", "session-start", ...argv], {
    cwd: ctx.cwd,
    io: { out: (line) => out.push(line), err: (line) => ctx.err.push(line) },
    env: ctx.env,
    judge: ctx.judge,
    stdin: JSON.stringify({ cwd: ctx.cwd, ...payload }),
  });
  expect(code).toBe(0);
  return out.join("\n");
}

function startSpans(ctx: TestContext): SpanRow[] {
  const path = join(ctx.config.runtimeDir, SPAN_FILE);
  return existsSync(path) ? readJsonl<SpanRow>(path).filter((row) => row.name === "hook.session-start") : [];
}

function outcomes(ledger: string): Outcome[] {
  const path = join(ledger, OUTCOMES_FILE);
  return existsSync(path) ? readJsonl<Outcome>(path) : [];
}

describe("holdout arm assignment", () => {
  test("over 10,000 synthetic session ids the control share is between 18% and 22%", () => {
    const ctx = testContext({ env: HOLDOUT });
    let control = 0;
    for (let index = 0; index < 10_000; index += 1)
      if (assignArm(ctx.config, ctx.env, `synthetic-${index}`, "unused").arm === "control") control += 1;
    expect(control).toBeGreaterThanOrEqual(1_800);
    expect(control).toBeLessThanOrEqual(2_200);
  });

  test("the arm is the same in a separate process on the same install", async () => {
    const ctx = testContext({ env: HOLDOUT });
    const ids = Array.from({ length: 200 }, (_, index) => `cross-${index}`);
    const here = ids.map((id) => assignArm(ctx.config, ctx.env, id, "unused").arm);
    const script = join(scratch(), "arms.ts");
    writeFileSync(
      script,
      [
        `import { loadConfig } from ${JSON.stringify(resolve(import.meta.dir, "../../src/learn/core/config.ts"))};`,
        `import { assignArm } from ${JSON.stringify(resolve(import.meta.dir, "../../src/learn/memory/holdout.ts"))};`,
        `const env = { CLAUDE_CONFIG_DIR: ${JSON.stringify(ctx.config.configDir)}, AK_LEARN_HOLDOUT_PERCENT: "20" };`,
        `const config = loadConfig(env);`,
        `const ids = ${JSON.stringify(ids)};`,
        `console.log(JSON.stringify(ids.map((id) => assignArm(config, env, id, "unused").arm)));`,
      ].join("\n"),
    );
    const child = Bun.spawn(["bun", script], { stdout: "pipe", stderr: "pipe" });
    const text = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(JSON.parse(text)).toEqual(here);
    expect(here).toContain("control");
    expect(here).toContain("treated");
  }, 60_000);

  test("AK_LEARN_HOLDOUT_PERCENT: 0 treats everyone, 100 holds everyone out, anything else is 20", () => {
    const config = loadConfig({ CLAUDE_CONFIG_DIR: join(scratch(), "config") });
    expect(assignArm(config, { AK_LEARN_HOLDOUT_PERCENT: "0" }, "s", "f")).toEqual({
      arm: "treated",
      basis: "disabled",
      key: "s",
    });
    expect(assignArm(config, { AK_LEARN_HOLDOUT_PERCENT: "100" }, "s", "f")).toMatchObject({ arm: "control" });
    expect(assignArm(config, { AK_LEARN_HOLDOUT_PERCENT: "100" }, undefined, "f")).toMatchObject({
      arm: "control",
      basis: "fallback",
      key: "f",
    });
    for (const raw of [undefined, "", "-5", "101", "12.5", "x"])
      expect(controlPercent({ AK_LEARN_HOLDOUT_PERCENT: raw })).toBe(20);
    expect(controlPercent({ AK_LEARN_HOLDOUT_PERCENT: "35" })).toBe(35);
  });

  test("the install salt is never printed", async () => {
    const { ctx } = seeded();
    const printed = await start(ctx, { session_id: sessionIn(ctx, "treated") });
    const salt = readFileSync(join(ctx.config.runtimeDir, ".salt"));
    expect(printed).not.toContain(salt.toString("hex"));
    expect(readFileSync(join(ctx.config.runtimeDir, SPAN_FILE), "utf8")).not.toContain(salt.toString("hex"));
  });
});

describe("session-start under the holdout", () => {
  test("a control session gets guardrails and the roster only: no memory body and no lesson id", async () => {
    const { ctx } = seeded();
    const printed = await start(ctx, { session_id: sessionIn(ctx, "control") });
    expect(printed).toContain("[rp-001]");
    expect(printed).toContain("## Skill roster");
    expect(printed).not.toContain("refund api moved to v2");
    expect(printed).not.toMatch(/\[ls-\d+\]/);
    expect(printed).not.toContain("memory: reflected");
  });

  test("a treated session gets the memory and the lessons", async () => {
    const { ctx } = seeded();
    const printed = await start(ctx, { session_id: sessionIn(ctx, "treated") });
    expect(printed).toContain("refund api moved to v2");
    expect(printed).toContain("[ls-001]");
    expect(printed).toContain("[rp-001]");
  });

  test("resume and compaction keep the arm the session started in", async () => {
    const { ctx } = seeded();
    for (const arm of ["control", "treated"] as const) {
      const id = sessionIn(ctx, arm);
      const first = await start(ctx, { session_id: id, source: "startup" });
      expect(await start(ctx, { session_id: id, source: "resume" })).toBe(first);
      expect(await start(ctx, { session_id: id, source: "compact" })).toBe(first);
    }
    expect(startSpans(ctx).map((row) => row.attrs.arm)).toEqual([
      "control",
      "control",
      "control",
      "treated",
      "treated",
      "treated",
    ]);
  });

  test("a carrier re-arm keeps the arm", async () => {
    const { ctx } = seeded();
    const id = sessionIn(ctx, "control");
    const first = await start(ctx, { session_id: id }, ["--host", "kimi"]);
    expect(first).not.toMatch(/\[ls-\d+\]/);
    expect(await start(ctx, { session_id: id }, ["--host", "kimi"])).toBe("");
    await start(ctx, { session_id: id }, ["--host", "kimi", "--arm"]);
    expect(await start(ctx, { session_id: id }, ["--host", "kimi"])).toBe(first);
    // A call that finds the session already delivered leaves no span.
    expect(startSpans(ctx).map((row) => row.attrs.arm)).toEqual(["control", "control"]);
  });

  test("treated and control starts each record the arm on the span and one outcome row with ids and counts", async () => {
    const { ctx, ledger } = seeded();
    await start(ctx, { session_id: sessionIn(ctx, "treated") });
    await start(ctx, { session_id: sessionIn(ctx, "control") });
    expect(startSpans(ctx).map((row) => [row.attrs.arm, row.attrs.arm_basis])).toEqual([
      ["treated", "host"],
      ["control", "host"],
    ]);
    const id = ledgerId(ledger);
    const [treated, control] = outcomes(ledger);
    expect(treated).toMatchObject({
      host: "claude-code",
      sid_basis: "host",
      ledger_id: id,
      arm: "treated",
      shown: [`${id}:ls-001`, `${id}:ls-002`],
      lessons_shown: 2,
      guardrails_shown: 1,
    });
    expect(control).toMatchObject({ arm: "control", shown: [], lessons_shown: 0, guardrails_shown: 1 });
    for (const row of [treated, control]) {
      expect(row?.sid).toMatch(/^[0-9a-f]{16}$/);
      expect(row?.block_chars).toBeGreaterThan(0);
      expect(row?.block_tokens_est).toBeGreaterThan(0);
      expect(Object.keys(row ?? {}).toSorted()).toEqual(
        [
          "sid",
          "host",
          "sid_basis",
          "experiment",
          "unit",
          "task",
          "unit_basis",
          "config_dir_id",
          "root_key",
          "ledger_id",
          "arm",
          "shown",
          "block_chars",
          "block_tokens_est",
          "lessons_shown",
          "guardrails_shown",
          "ts",
        ].toSorted(),
      );
    }
    // Ids and counts only: no path, statement or memory text reaches the row.
    const text = readFileSync(join(ledger, OUTCOMES_FILE), "utf8");
    expect(text).not.toContain(ctx.cwd);
    expect(text).not.toContain("hand-edit");
    expect(text).not.toContain("refund");
  });

  test("a payload with no session id draws from the fallback and the row says so", async () => {
    const { ctx, ledger } = seeded();
    await start(ctx, {});
    expect(outcomes(ledger)[0]?.sid_basis).toBe("fallback");
    expect(startSpans(ctx)[0]?.attrs.arm_basis).toBe("fallback");
  });

  test("the hook prints its block and exits 0 when the ledger cannot be written", async () => {
    const { ctx, ledger } = seeded();
    mkdirSync(join(ledger, "raw"), { recursive: true });
    chmodSync(join(ledger, "raw"), 0o500);
    try {
      const printed = await start(ctx, { session_id: sessionIn(ctx, "treated") });
      expect(printed).toContain("[ls-001]");
      expect(ctx.err).toEqual([]);
      expect(outcomes(ledger)).toEqual([]);
    } finally {
      chmodSync(join(ledger, "raw"), 0o700);
    }
  });

  test("AK_LEARN_HOLDOUT_PERCENT=0 shows every session the memory", async () => {
    const { ctx, ledger } = seeded({ AK_LEARN_HOLDOUT_PERCENT: "0" });
    const printed: string[] = [];
    for (let index = 0; index < 20; index += 1) printed.push(await start(ctx, { session_id: `s-${index}` }));
    expect(printed.every((block) => block.includes("the refund api moved to v2"))).toBe(true);
    const rows = outcomes(ledger);
    expect(rows).toHaveLength(20);
    expect(rows.every((row) => row.arm === "treated" && row.sid_basis === "disabled")).toBe(true);
  });
});

/** The first synthetic task id this install puts in `arm` (`task:<id>` is the unit's draw). */
function taskIn(ctx: TestContext, arm: "control" | "treated"): string {
  for (let index = 0; index < 1_000; index += 1) {
    const id = `task-${index}`;
    if (assignArm(ctx.config, ctx.env, `task:${id}`, "unused").arm === arm) return id;
  }
  throw new Error(`no task drew ${arm}`);
}

/** Two synthetic session ids this install would each put in the treated arm. */
function treatedSessions(ctx: TestContext): [string, string] {
  const ids: string[] = [];
  for (let index = 0; index < 1_000 && ids.length < 2; index += 1)
    if (assignArm(ctx.config, ctx.env, `solo-${index}`, "unused").arm === "treated") ids.push(`solo-${index}`);
  const [one, two] = ids;
  if (one === undefined || two === undefined) throw new Error("no two sessions drew treated");
  return [one, two];
}

/** The same install and checkout, started under `extra` env. */
function under(ctx: TestContext, extra: Record<string, string>): TestContext {
  return { ...ctx, env: { ...ctx.env, ...extra } };
}

describe("the task is the holdout unit", () => {
  test("unitTask: AK_LEARN_TASK_ID, else FM_TASK_ID, trimmed; blank names none", () => {
    expect(unitTask({ AK_LEARN_TASK_ID: " ak-1 ", FM_TASK_ID: "fm-1" })).toEqual({ id: "ak-1", source: "runner" });
    expect(unitTask({ AK_LEARN_TASK_ID: "  ", FM_TASK_ID: " fm-1 " })).toEqual({ id: "fm-1", source: "firstmate" });
    expect(unitTask({ FM_TASK_ID: "" })).toBeUndefined();
    expect(unitTask({})).toBeUndefined();
  });

  test("two sessions with the same FM_TASK_ID share the task's arm, whatever each session would draw", async () => {
    const { ctx, ledger } = seeded();
    const task = under(ctx, { FM_TASK_ID: taskIn(ctx, "control") });
    // Each session alone would be treated; under the task both are held out.
    const [one, two] = treatedSessions(ctx);
    const first = await start(task, { session_id: one });
    const second = await start(task, { session_id: two });
    for (const block of [first, second]) expect(block).not.toContain("the refund api moved to v2");
    const rows = outcomes(ledger);
    expect(rows.map((row) => [row.arm, row.sid_basis, row.unit_basis])).toEqual([
      ["control", "task", "task"],
      ["control", "task", "task"],
    ]);
    expect(rows[0]?.unit).toMatch(/^[0-9a-f]{16}$/);
    expect(rows[1]?.unit).toBe(rows[0]?.unit ?? "");
    expect(rows[0]?.sid).not.toBe(rows[1]?.sid ?? "");
    expect(startSpans(ctx).map((row) => [row.attrs.arm, row.attrs.unit_basis])).toEqual([
      ["control", "task"],
      ["control", "task"],
    ]);
    // A salted key only: the raw task id is in no row and no span.
    const id = task.env.FM_TASK_ID ?? "";
    expect(readFileSync(join(ledger, OUTCOMES_FILE), "utf8")).not.toContain(id);
    expect(readFileSync(join(ctx.config.runtimeDir, SPAN_FILE), "utf8")).not.toContain(id);
  });

  test("AK_LEARN_TASK_ID wins over FM_TASK_ID", async () => {
    const { ctx, ledger } = seeded();
    const runner = taskIn(ctx, "treated");
    const fleet = taskIn(ctx, "control");
    await start(under(ctx, { AK_LEARN_TASK_ID: runner }), { session_id: "s-runner" });
    const both = await start(under(ctx, { AK_LEARN_TASK_ID: runner, FM_TASK_ID: fleet }), { session_id: "s-both" });
    await start(under(ctx, { FM_TASK_ID: fleet }), { session_id: "s-fleet" });
    expect(both).toContain("the refund api moved to v2");
    const [alone, together, fleetOnly] = outcomes(ledger);
    expect(together).toMatchObject({ arm: "treated", unit_basis: "task", unit: alone?.unit ?? "" });
    expect(fleetOnly).toMatchObject({ arm: "control", unit_basis: "task" });
    expect(fleetOnly?.unit).not.toBe(alone?.unit ?? "");
  });

  test("with no task named the session is the unit, and the row and span say so", async () => {
    const { ctx, ledger } = seeded();
    await start(ctx, { session_id: sessionIn(ctx, "treated") });
    expect(outcomes(ledger)[0]).toMatchObject({ sid_basis: "host", unit_basis: "session" });
    expect(startSpans(ctx)[0]?.attrs.unit_basis).toBe("session");
  });

  test("a session recorded under its own unit keeps its control arm when resumed with FM_TASK_ID", async () => {
    const { ctx, ledger } = seeded();
    const session = sessionIn(ctx, "control");
    await start(ctx, { session_id: session });
    const fleet = under(ctx, { FM_TASK_ID: taskIn(ctx, "treated") });
    const fresh = await start(fleet, { session_id: "fresh-session" });
    expect(fresh).toContain("the refund api moved to v2");
    const resumed = await start(fleet, { session_id: session });
    expect(resumed).not.toContain("the refund api moved to v2");
    const [before, other, after] = outcomes(ledger);
    expect(after).toMatchObject({ arm: "control", unit_basis: "session", unit: before?.unit ?? "" });
    expect(other).toMatchObject({ arm: "treated", unit_basis: "task" });
    const runner = await start(under(fleet, { AK_LEARN_TASK_ID: fleet.env.FM_TASK_ID ?? "" }), { session_id: session });
    expect(runner).toContain("the refund api moved to v2");
    expect(outcomes(ledger)[3]).toMatchObject({ arm: "treated", unit_basis: "task", unit: other?.unit ?? "" });
  });
});
