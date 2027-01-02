import { describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runLearn } from "../../src/learn/cli.ts";
import { cohortReport } from "../../src/learn/cohort.ts";
import { TASK_OUTCOMES_FILE } from "../../src/learn/sources/task-outcomes.ts";
import { readJsonl } from "../../src/learn/core/store.ts";
import { ASSIGNMENTS_FILE, assignArm, assignUnit, readAssignments, taskArm } from "../../src/learn/memory/holdout.ts";
import { ensureMemoryLedger, memoryDir, SECTIONS, writeLesson } from "../../src/learn/memory/ledger.ts";
import { OUTCOMES_FILE } from "../../src/learn/memory/outcomes.ts";
import { registerRoot } from "../../src/learn/memory/registry.ts";
import { reviewLedger } from "../../src/learn/review/ledger.ts";
import { gitRepo, scratch, testContext, type TestContext } from "./helpers.ts";

const HOLDOUT = { AK_LEARN_HOLDOUT_PERCENT: "50" };

interface Seeded {
  ctx: TestContext;
  ledger: string;
}

function seeded(env: Record<string, string> = HOLDOUT): Seeded {
  const root = gitRepo(join(scratch(), "shop"));
  const ctx = testContext({ cwd: root, env });
  registerRoot(ctx.config, root);
  const ledger = ensureMemoryLedger(memoryDir(ctx.config, root));
  writeFileSync(ledger.path("memory.md"), `${SECTIONS.join("\n")}\n`);
  writeLesson(
    ledger.path("lessons", "ls-001.md"),
    { id: "ls-001", statement: "run bun test before pushing", status: "confirmed", confidence: "0.9" },
    "\n",
  );
  writeFileSync(reviewLedger(ctx.config, root).path("guardrails.md"), "# Guardrails\n\n- [rp-001] read the diff\n");
  return { ctx, ledger: ledger.dir };
}

/** A session id this config draws into the treated arm at `env`'s share, found without recording anything. */
function treatedSession(ctx: TestContext, env: NodeJS.ProcessEnv): string {
  const id = Array.from({ length: 200 }, (_, i) => `session-${i}`).find(
    (key) => assignArm(ctx.config, env, key, "f").arm === "treated",
  );
  if (id === undefined) throw new Error("no treated draw in the fixture");
  return id;
}

async function start(
  ctx: TestContext,
  sessionId: string,
  task?: string,
  extra: Record<string, string> = {},
): Promise<void> {
  const env: NodeJS.ProcessEnv = { ...ctx.env, ...extra };
  if (task !== undefined) env.AK_LEARN_TASK_ID = task;
  const code = await runLearn(["hook", "session-start"], {
    cwd: ctx.cwd,
    io: { out: () => undefined, err: (line) => ctx.err.push(line) },
    env,
    judge: ctx.judge,
    stdin: JSON.stringify({ cwd: ctx.cwd, session_id: sessionId }),
  });
  expect(code).toBe(0);
}

const SHA = "a".repeat(40);

interface TaskRow {
  task_id: string;
  state: string;
  at?: string;
  head_sha?: string;
  evidence?: Record<string, string>;
  review_rounds?: number;
  rework?: boolean;
  human_interventions?: number;
}

function taskOutcome(ctx: TestContext, row: TaskRow): void {
  mkdirSync(ctx.config.runtimeDir, { recursive: true });
  appendFileSync(
    join(ctx.config.runtimeDir, TASK_OUTCOMES_FILE),
    `${JSON.stringify({ v: 2, at: new Date().toISOString(), ...row })}\n`,
  );
}

/** Everything a verified outcome needs. */
function verified(task_id: string): TaskRow {
  const evidence = { verifier: "ci", tested_sha: SHA, acceptance_version: "1", receipt_ref: "run/1" };
  return { task_id, state: "verified", head_sha: SHA, evidence };
}

/** The first task id any install draws into `arm`. */
function taskIn(ctx: TestContext, arm: "control" | "treated"): string {
  for (let index = 0; index < 1_000; index += 1) {
    const id = `shop:test:task-${arm}-${index}`;
    if (taskArm(ctx.config, ctx.env, id).arm === arm) return id;
  }
  throw new Error(`no task drew ${arm}`);
}

describe("persistent holdout assignment (AK-EFF-07)", () => {
  test("repeated starts of one session record one unit, and the first arm is the plain draw", () => {
    const { ctx } = seeded();
    const first = assignUnit(ctx.config, ctx.env, "session-a", "fallback", undefined);
    const again = assignUnit(ctx.config, ctx.env, "session-a", "fallback", undefined);
    expect(again.arm).toBe(first.arm);
    expect(first.unit).toMatch(/^[0-9a-f]{16}$/);
    expect(readAssignments(ctx.config)).toHaveLength(1);
    expect(readAssignments(ctx.config)[0]).toMatchObject({
      unit_basis: "session",
      percent: 50,
      experiment: "holdout@1",
    });
  });

  test("a change of the control share moves new units only", () => {
    const { ctx } = seeded();
    const ids = Array.from({ length: 40 }, (_, index) => `kept-${index}`);
    const before = ids.map((id) => assignUnit(ctx.config, ctx.env, id, "f", undefined).arm);
    expect(before).toContain("treated");
    const everyone = { ...ctx.env, AK_LEARN_HOLDOUT_PERCENT: "100" };
    expect(ids.map((id) => assignUnit(ctx.config, everyone, id, "f", undefined).arm)).toEqual(before);
    // Control: a unit not yet assigned does follow the new share.
    expect(assignUnit(ctx.config, everyone, "new-unit", "f", undefined).arm).toBe("control");
    // Control: without the file the same units would flip, so the file is what holds them.
    writeFileSync(join(ctx.config.runtimeDir, ASSIGNMENTS_FILE), "");
    expect(ids.map((id) => assignUnit(ctx.config, everyone, id, "f", undefined).arm)).not.toEqual(before);
  });

  test("a recorded arm survives a holdout of 0; a new version with 0 is what treats every unit", () => {
    const { ctx } = seeded();
    const everyone = { ...ctx.env, AK_LEARN_HOLDOUT_PERCENT: "100" };
    const first = assignUnit(ctx.config, everyone, "kept", "f", undefined);
    expect(first.arm).toBe("control");
    expect(assignUnit(ctx.config, { ...ctx.env, AK_LEARN_HOLDOUT_PERCENT: "0" }, "kept", "f", undefined)).toMatchObject(
      {
        arm: "control",
        unit: first.unit,
      },
    );
    const fresh = { ...ctx.env, AK_LEARN_HOLDOUT_PERCENT: "0", AK_LEARN_HOLDOUT_VERSION: "2" };
    expect(assignUnit(ctx.config, fresh, "kept", "f", undefined)).toMatchObject({ arm: "treated", unit: null });
    expect(readAssignments(ctx.config)).toHaveLength(1);
  });

  test("an assignment log that cannot be read fails closed: withheld and outside the cohort", () => {
    const { ctx } = seeded();
    const small = { ...ctx.env, AK_LEARN_HOLDOUT_PERCENT: "1" };
    const session = treatedSession(ctx, small);
    mkdirSync(join(ctx.config.runtimeDir, ASSIGNMENTS_FILE), { recursive: true });
    expect(assignUnit(ctx.config, small, session, "f", undefined)).toMatchObject({ arm: "control", unit: null });
    // Control: with the file writable the same start keeps its treated draw and is recorded.
    rmSync(join(ctx.config.runtimeDir, ASSIGNMENTS_FILE), { recursive: true });
    expect(assignUnit(ctx.config, small, session, "f", undefined)).toMatchObject({
      arm: "treated",
      unit_basis: "session",
    });
  });

  test.skipIf(process.platform === "win32")(
    "a new assignment that cannot be written is treated and outside the cohort",
    () => {
      const { ctx } = seeded();
      const everyone = { ...ctx.env, AK_LEARN_HOLDOUT_PERCENT: "100" };
      const file = join(ctx.config.runtimeDir, ASSIGNMENTS_FILE);
      mkdirSync(ctx.config.runtimeDir, { recursive: true });
      // Reads as missing, so no unit is recorded; the append then fails on the missing directory.
      symlinkSync(join(ctx.config.runtimeDir, "missing", "assignments"), file);
      expect(assignUnit(ctx.config, everyone, "unwritable", "f", undefined)).toMatchObject({
        arm: "treated",
        unit: null,
      });
      expect(readAssignments(ctx.config)).toEqual([]);
      // Control: writable, the same start is recorded as control.
      rmSync(file);
      expect(assignUnit(ctx.config, everyone, "unwritable", "f", undefined)).toMatchObject({
        arm: "control",
        unit_basis: "session",
      });
    },
  );

  test("a held lock keeps an enrolled control withheld, and treats only when no holdout or log exists", () => {
    const { ctx } = seeded();
    const everyone = { ...ctx.env, AK_LEARN_HOLDOUT_PERCENT: "100" };
    const off = { ...ctx.env, AK_LEARN_HOLDOUT_PERCENT: "0" };
    const lock = join(ctx.config.runtimeDir, `${ASSIGNMENTS_FILE}.lock`);
    mkdirSync(ctx.config.runtimeDir, { recursive: true });
    // Control: no holdout running and no log, so there is no arm to protect: treated.
    writeFileSync(lock, String(process.pid));
    expect(assignUnit(ctx.config, off, "enrolled", "f", undefined)).toMatchObject({ arm: "treated", unit: null });
    rmSync(lock);
    expect(assignUnit(ctx.config, everyone, "enrolled", "f", undefined).arm).toBe("control");
    writeFileSync(lock, String(process.pid));
    expect(assignUnit(ctx.config, off, "enrolled", "f", undefined)).toMatchObject({ arm: "control", unit: null });
    rmSync(lock);
    expect(assignUnit(ctx.config, off, "enrolled", "f", undefined)).toMatchObject({ arm: "control" });
    expect(readAssignments(ctx.config)).toHaveLength(1);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "an existing log that cannot be read never records a second, contradictory arm",
    () => {
      const { ctx } = seeded();
      const small = { ...ctx.env, AK_LEARN_HOLDOUT_PERCENT: "1" };
      const task = Array.from({ length: 200 }, (_, i) => `task-${i}`).find(
        (id) => assignUnit(ctx.config, small, "probe", "f", id).arm === "treated",
      );
      if (task === undefined) throw new Error("no treated draw in the fixture");
      rmSync(join(ctx.config.runtimeDir, ASSIGNMENTS_FILE));
      const everyone = { ...ctx.env, AK_LEARN_HOLDOUT_PERCENT: "100" };
      expect(assignUnit(ctx.config, everyone, "session", "f", task).arm).toBe("control");
      const file = join(ctx.config.runtimeDir, ASSIGNMENTS_FILE);
      chmodSync(file, 0o200);
      let second;
      try {
        second = assignUnit(ctx.config, small, "session", "f", task);
      } finally {
        chmodSync(file, 0o600);
      }
      expect(second).toMatchObject({ arm: "control", unit: null });
      expect(readAssignments(ctx.config).map((row) => row.arm)).toEqual(["control"]);
      // Control: readable again, the unit's recorded arm is served at the new share.
      expect(assignUnit(ctx.config, small, "session", "f", task)).toMatchObject({ arm: "control", unit_basis: "task" });
    },
  );

  test("a held assignment lock fails closed instead of drawing an unrecorded arm", () => {
    const { ctx } = seeded();
    const small = { ...ctx.env, AK_LEARN_HOLDOUT_PERCENT: "1" };
    const session = treatedSession(ctx, small);
    mkdirSync(ctx.config.runtimeDir, { recursive: true });
    writeFileSync(join(ctx.config.runtimeDir, `${ASSIGNMENTS_FILE}.lock`), String(process.pid));
    expect(assignUnit(ctx.config, small, session, "f", undefined)).toMatchObject({ arm: "control", unit: null });
    expect(readAssignments(ctx.config)).toHaveLength(0);
    // Control: with the lock released the same start keeps its treated draw.
    rmSync(join(ctx.config.runtimeDir, `${ASSIGNMENTS_FILE}.lock`));
    expect(assignUnit(ctx.config, small, session, "f", undefined).arm).toBe("treated");
  });

  test("a runner task is the unit: its sessions share one arm and one assignment row", () => {
    const { ctx } = seeded();
    const arms = ["s-1", "s-2", "s-3"].map((id) => assignUnit(ctx.config, ctx.env, id, "f", "task-42"));
    expect(new Set(arms.map((row) => row.arm)).size).toBe(1);
    expect(new Set(arms.map((row) => row.key))).toEqual(new Set(["s-1", "s-2", "s-3"]));
    expect(arms.every((row) => row.basis === "task" && row.unit_basis === "task")).toBe(true);
    expect(readAssignments(ctx.config)).toHaveLength(1);
    expect(readFileSync(join(ctx.config.runtimeDir, ASSIGNMENTS_FILE), "utf8")).not.toContain("task-42");
  });

  test("a new experiment version assigns afresh; fallback, unsalted and disabled starts are never recorded", () => {
    const { ctx } = seeded();
    assignUnit(ctx.config, ctx.env, "v-session", "f", undefined);
    assignUnit(ctx.config, { ...ctx.env, AK_LEARN_HOLDOUT_VERSION: "2" }, "v-session", "f", undefined);
    expect(readAssignments(ctx.config).map((row) => row.experiment)).toEqual(["holdout@1", "holdout@2"]);
    const outside = [
      assignUnit(ctx.config, ctx.env, undefined, "f", undefined),
      assignUnit(ctx.config, { ...ctx.env, AK_LEARN_HOLDOUT_PERCENT: "0" }, "z", "f", undefined),
    ];
    expect(outside.map((row) => [row.basis, row.unit])).toEqual([
      ["fallback", null],
      ["disabled", null],
    ]);
    expect(readAssignments(ctx.config)).toHaveLength(2);
  });
});

describe("ak learn stats cohort", () => {
  test("joins task units with exposures and outcomes, and counts claims, censored, missing and unknown units apart", async () => {
    const { ctx, ledger } = seeded();
    const control = taskIn(ctx, "control");
    const treated = taskIn(ctx, "treated");
    const lost = `${treated}-lost`;
    await start(ctx, "a-1", control);
    await start(ctx, "a-2", control);
    await start(ctx, "b-1", treated);
    await start(ctx, "c-1", lost);
    await start(ctx, "d-1");
    taskOutcome(ctx, { task_id: control, state: "pending" });
    taskOutcome(ctx, { ...verified(control), review_rounds: 2, rework: true, human_interventions: 1 });
    taskOutcome(ctx, { task_id: treated, state: "pending" });
    taskOutcome(ctx, { task_id: "shop:test:never-started", state: "abandoned" });
    taskOutcome(ctx, { task_id: control, state: "done" });
    appendFileSync(join(ctx.config.runtimeDir, TASK_OUTCOMES_FILE), "not json\n");

    const report = cohortReport(ctx.config, ctx.env);
    const lostArm = report.arms.control.units === 2 ? report.arms.control : report.arms.treated;
    expect(lostArm.missing).toBe(1);
    expect(report.arms.control.verified).toBe(1);
    expect(report.arms.control.review_rounds).toEqual({ n: 1, mean: 2 });
    expect(report.arms.control.rework_rate).toEqual({ n: 1, mean: 1 });
    expect(report.arms.treated.censored).toBe(1);
    // The session no task names is in neither arm.
    expect(report.arms.control.units + report.arms.treated.units).toBe(3);
    expect(report.arms.control.exposures + report.arms.treated.exposures).toBe(4);
    expect(report.excluded).toEqual({ unknown: 1, mixed: 0, superseded: 0, listed: {} });
    expect(report.completeness).toMatchObject({ state: "unknown", reason: "work inventory absent", pct: null });
    expect(report.task_outcome_rows).toEqual({ state: "read", valid: 4, malformed: 2, unmatched: 1 });
    // The control arm still gets its guardrails; only the lessons are held out.
    expect(report.arms.control.exposures_with_guardrails).toBe(report.arms.control.exposures);
    expect(report.arms.control.exposures_with_lessons).toBe(0);
    expect(report.arms.treated.exposures_with_lessons).toBe(report.arms.treated.exposures);

    const rows = readJsonl<{ unit: string | null; experiment: string }>(join(ledger, OUTCOMES_FILE));
    expect(rows.every((row) => row.experiment === "holdout@1" && row.unit !== null)).toBe(true);
    // The raw task id never reaches a file the report reads back.
    expect(readFileSync(join(ledger, OUTCOMES_FILE), "utf8")).not.toContain(control);
  });

  test("rows from before units existed, and from another experiment, are counted apart", async () => {
    const { ctx, ledger } = seeded();
    await start(ctx, "g-1");
    await start(ctx, "g-2", undefined, { AK_LEARN_HOLDOUT_VERSION: "2" });
    appendFileSync(join(ledger, OUTCOMES_FILE), `${JSON.stringify({ sid: "x", sid_basis: "host", arm: "treated" })}\n`);
    await start(ctx, "g-3", undefined, { AK_LEARN_HOLDOUT_PERCENT: "0" });
    expect(cohortReport(ctx.config, ctx.env).outside_cohort).toEqual({
      "other-experiment": 1,
      unversioned: 1,
      disabled: 1,
    });
  });

  test("an exposure whose assignment was lost is counted, not silently dropped", async () => {
    const { ctx } = seeded();
    await start(ctx, "e-1");
    writeFileSync(join(ctx.config.runtimeDir, ASSIGNMENTS_FILE), "");
    const report = cohortReport(ctx.config, ctx.env);
    expect(report.unassigned_exposures).toBe(1);
    expect(report.arms.control.units + report.arms.treated.units).toBe(0);
  });

  test("the verb prints the report and refuses unknown flags", async () => {
    const { ctx } = seeded();
    await start(ctx, "f-1");
    const out: string[] = [];
    const io = { out: (line: string) => out.push(line), err: (line: string) => ctx.err.push(line) };
    expect(await runLearn(["stats", "cohort", "--json"], { cwd: ctx.cwd, io, env: ctx.env, judge: ctx.judge })).toBe(0);
    expect(JSON.parse(out.join("\n"))).toMatchObject({ experiment: "holdout@1", percents: [50] });
    expect(
      await runLearn(["stats", "cohort", "--days", "3"], { cwd: ctx.cwd, io, env: ctx.env, judge: ctx.judge }),
    ).toBe(2);
    expect(existsSync(join(ctx.config.runtimeDir, ASSIGNMENTS_FILE))).toBe(true);
  });

  test("an outcome row's task id is matched as the unit's task id is, around its whitespace", async () => {
    const { ctx } = seeded();
    const task = taskIn(ctx, "control");
    await start(ctx, "t-1", ` ${task} `);
    taskOutcome(ctx, { ...verified(task), task_id: `${task}\n` });
    const report = cohortReport(ctx.config, ctx.env);
    expect(report.arms.control.verified).toBe(1);
    expect(report.arms.control.missing).toBe(0);
    expect(report.task_outcome_rows).toMatchObject({ valid: 1, unmatched: 0 });
  });

  test("replay-export names a bad --days rather than a missing --out", async () => {
    const { ctx } = seeded();
    const err: string[] = [];
    const io = { out: () => undefined, err: (line: string) => err.push(line) };
    const argv = ["stats", "replay-export", "--out", join(scratch(), "x.json"), "--days", "0"];
    expect(await runLearn(argv, { cwd: ctx.cwd, io, env: ctx.env, judge: ctx.judge })).toBe(2);
    expect(err.join("\n")).toContain("--days wants a whole number of days");
    expect(err.join("\n")).not.toContain("--out is required");
  });
});
