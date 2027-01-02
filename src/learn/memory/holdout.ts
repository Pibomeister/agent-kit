/**
 * The holdout arm: a fixed share of sessions starts without the memory page and the lessons, so
 * the sessions that got them can be compared against sessions that did not.
 *
 * The arm is a draw from the install salt and the host's session id (`core/trace.ts`
 * `saltedDraw`), so every process on this install puts a session in the same arm: a resume, a
 * compaction and a carrier re-arm keep it. A host payload with no session id draws from a fallback
 * of host, root and UTC day, and the assignment says so. Without a readable salt nothing can be
 * drawn and the session is treated. `AK_LEARN_HOLDOUT_PERCENT` (0-100, default 20) is the control
 * share; 0 treats every session.
 *
 * A task named by its stable id is drawn from that id and the experiment instead, with no salt
 * (`core/task.ts` `stableDraw`), so every install running the same experiment at the same share puts
 * it in the same arm. Installs that differ in either can disagree, which the reports show as `mixed`.
 *
 * `assignUnit` makes the arm persistent per analysis unit and experiment (AK-EFF-07). The unit is
 * the task when one is named (`util/task-identity.ts`: `AK_LEARN_TASK_ID`, else `FM_TASK_ID` for work
 * already in flight under it), so every session of one task shares an arm and counts once; otherwise
 * it is the host session, which is outside every causal comparison (`cohort.ts`). A session already recorded under its own session unit in
 * this experiment keeps that unit and arm when `FM_TASK_ID` alone names a task, so a session that
 * started before that task became the unit is never moved to another arm; `AK_LEARN_TASK_ID`
 * moves it to the task unit as before. The first start of a unit records its arm in
 * `<runtimeDir>/holdout-assignments.jsonl`. Every later start reads that arm back, so a change of
 * `AK_LEARN_HOLDOUT_PERCENT`, to 0 included, moves only units not yet assigned. The lookup and the
 * append run under one lock file, so two first starts of a unit record one arm. A start that cannot
 * take the lock or read an existing log cannot prove its unit's arm: it fails closed, withheld as
 * control and outside the cohort, so a unit enrolled as control is never exposed to treatment (with
 * no holdout running and no log at all there is no arm to protect, and it is treated). A start whose
 * new assignment cannot be written is treated and outside the cohort. `AK_LEARN_HOLDOUT_VERSION`
 * names the experiment; a new version starts fresh assignments, which is how every unit is treated at
 * once: a new version with a holdout of 0. A start with no unit id, no salt, or a holdout of 0 and no
 * recorded arm is not recorded: it stays operational and outside the randomized cohort.
 */
import Ajv from "ajv";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LearnConfig } from "../core/config.ts";
import { acquireLock } from "../core/ledger.ts";
import { stableDraw, taskKey } from "../core/task.ts";
import { saltedDraw, sessionKey } from "../core/trace.ts";
import { isStableTaskId } from "../../util/task-identity.ts";

export type Arm = "control" | "treated";

/** Where the draw came from: the task, the host's session id, the fallback, no salt, or a holdout of 0. */
type ArmBasis = "task" | "host" | "fallback" | "unsalted" | "disabled";

export interface ArmAssignment {
  arm: Arm;
  basis: ArmBasis;
  /** The value the draw was keyed on; the session key (`sessionKey`) is derived from it too. */
  key: string;
}

const DEFAULT_CONTROL_PERCENT = 20;

export function controlPercent(env: NodeJS.ProcessEnv): number {
  const raw = env.AK_LEARN_HOLDOUT_PERCENT?.trim() ?? "";
  if (!/^\d{1,3}$/.test(raw)) return DEFAULT_CONTROL_PERCENT;
  const value = Number.parseInt(raw, 10);
  return value <= 100 ? value : DEFAULT_CONTROL_PERCENT;
}

/** The fallback key for a payload with no session id: one per host, root and UTC day. */
export function fallbackKey(host: string, root: string, now = new Date()): string {
  return `fallback:${host}:${root}:${now.toISOString().slice(0, 10)}`;
}

export function assignArm(
  config: LearnConfig,
  env: NodeJS.ProcessEnv,
  hostSessionId: string | undefined,
  fallback: string,
): ArmAssignment {
  const fromHost = hostSessionId !== undefined && hostSessionId !== "";
  const key = fromHost ? hostSessionId : fallback;
  const percent = controlPercent(env);
  if (percent === 0) return { arm: "treated", basis: "disabled", key };
  const draw = saltedDraw(config, "holdout", key);
  if (draw === null) return { arm: "treated", basis: "unsalted", key };
  return { arm: draw * 100 < percent ? "control" : "treated", basis: fromHost ? "host" : "fallback", key };
}

/** The arm a task draws: its stable id's own, or the salted draw a legacy id always had. */
export function taskArm(config: LearnConfig, env: NodeJS.ProcessEnv, taskId: string): ArmAssignment {
  if (!isStableTaskId(taskId)) return assignArm(config, env, `task:${taskId}`, "");
  const percent = controlPercent(env);
  if (percent === 0) return { arm: "treated", basis: "disabled", key: taskId };
  return {
    arm: stableDraw(experimentId(env), taskId) * 100 < percent ? "control" : "treated",
    basis: "task",
    key: taskId,
  };
}

export const ASSIGNMENTS_FILE = "holdout-assignments.jsonl";

/** The experiment this install runs: `holdout@<AK_LEARN_HOLDOUT_VERSION>`, version 1 by default. */
export function experimentId(env: NodeJS.ProcessEnv): string {
  const version = env.AK_LEARN_HOLDOUT_VERSION?.trim() ?? "";
  return `holdout@${/^[A-Za-z0-9._-]{1,32}$/.test(version) ? version : "1"}`;
}

export interface AssignmentRow {
  v: 1;
  experiment: string;
  /** The unit key: a task's (`core/task.ts` `taskKey`) or a host session's, never the raw id. */
  unit: string;
  unit_basis: "task" | "session";
  arm: Arm;
  /** The control share when this unit was assigned. */
  percent: number;
  assigned_at: string;
}

const isAssignment = new Ajv({ strict: false }).compile<AssignmentRow>({
  type: "object",
  required: ["v", "experiment", "unit", "unit_basis", "arm", "percent", "assigned_at"],
  properties: {
    v: { const: 1 },
    experiment: { type: "string" },
    unit: { type: "string" },
    unit_basis: { enum: ["task", "session"] },
    arm: { enum: ["control", "treated"] },
    percent: { type: "integer", minimum: 0, maximum: 100 },
    assigned_at: { type: "string" },
  },
});

/** Every recorded assignment, in the order written; a line that is not one is skipped. An unreadable log reads as empty. */
export function readAssignments(config: LearnConfig): AssignmentRow[] {
  return loadAssignments(config) ?? [];
}

/** Every recorded assignment, or null when the log exists and cannot be read; a missing log is empty. */
function loadAssignments(config: LearnConfig): AssignmentRow[] | null {
  let text: string;
  try {
    text = readFileSync(join(config.runtimeDir, ASSIGNMENTS_FILE), "utf8");
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT" ? [] : null;
  }
  return text.split("\n").flatMap((line) => {
    if (line.trim() === "") return [];
    try {
      const row: unknown = JSON.parse(line);
      return isAssignment(row) ? [row] : [];
    } catch {
      return [];
    }
  });
}

export interface UnitAssignment extends ArmAssignment {
  experiment: string;
  /** The unit key; null for a start outside the randomized cohort. */
  unit: string | null;
  unit_basis: "task" | "session" | null;
}

/** The persistent arm for this start's analysis unit, recorded on the unit's first start. */
export function assignUnit(
  config: LearnConfig,
  env: NodeJS.ProcessEnv,
  hostSessionId: string | undefined,
  fallback: string,
  taskId: string | undefined,
  keepSession = false,
  now = new Date(),
): UnitAssignment {
  const experiment = experimentId(env);
  const task = taskId?.trim() ?? "";
  const session = hostSessionId ?? "";
  const basis = task !== "" ? "task" : session !== "" ? "session" : null;
  // The session unit draws on the session id itself, so existing sessions keep the arm they had.
  // The session's own draw keeps the outcome row's `sid` the session's key even when a task is the unit.
  const own = assignArm(config, env, hostSessionId, fallback);
  const drawn = basis === "task" ? taskArm(config, env, task) : own;
  const outside = { ...own, experiment, unit: null, unit_basis: null };
  if (basis === null) return outside;
  // The unit key does not depend on the share, so a recorded unit is read back at any share.
  const unit = basis === "task" ? taskKey(config, task) : sessionKey(config, session);
  if (unit === null) return outside;
  const assigned = (arm: Arm, held = unit, heldBasis: "task" | "session" = basis): UnitAssignment => ({
    arm,
    basis: heldBasis === "task" ? "task" : "host",
    key: own.key,
    experiment,
    unit: held,
    unit_basis: heldBasis,
  });
  // A new assignment that cannot be written stays outside the cohort, and treated: no record exists.
  const unrecorded: UnitAssignment = { ...outside, arm: "treated" };
  // A start that cannot read its unit's record fails closed: withheld, outside the cohort. With no
  // holdout running and no log at all, no unit has an arm to protect.
  const withheld: UnitAssignment = { ...outside, arm: "control" };
  const unprotected =
    (drawn.basis === "disabled" || drawn.basis === "unsalted") &&
    !existsSync(join(config.runtimeDir, ASSIGNMENTS_FILE));
  const release = lockAssignments(config);
  if (release === null) return unprotected ? outside : withheld;
  try {
    const rows = loadAssignments(config);
    if (rows === null) return withheld;
    if (keepSession && basis === "task" && session !== "") {
      const ownUnit = sessionKey(config, session);
      const held = rows.find(
        (row) => row.experiment === experiment && row.unit === ownUnit && row.unit_basis === "session",
      );
      if (held !== undefined) return assigned(held.arm, held.unit, "session");
    }
    const recorded = rows.find((row) => row.experiment === experiment && row.unit === unit);
    if (recorded !== undefined) return assigned(recorded.arm);
    if (drawn.basis === "disabled" || drawn.basis === "unsalted") return outside;
    const row: AssignmentRow = {
      v: 1,
      experiment,
      unit,
      unit_basis: basis,
      arm: drawn.arm,
      percent: controlPercent(env),
      assigned_at: now.toISOString(),
    };
    try {
      appendFileSync(join(config.runtimeDir, ASSIGNMENTS_FILE), `${JSON.stringify(row)}\n`);
    } catch {
      return unrecorded;
    }
    return assigned(drawn.arm);
  } finally {
    release();
  }
}

const LOCK_WAIT_MS = 2_000;
const LOCK_POLL_MS = 20;

/** The assignment file's lock, so a lookup and its append are one step; null when it stays held. */
function lockAssignments(config: LearnConfig): (() => void) | null {
  try {
    mkdirSync(config.runtimeDir, { recursive: true });
  } catch {
    return null;
  }
  const path = join(config.runtimeDir, `${ASSIGNMENTS_FILE}.lock`);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let waited = 0; waited <= LOCK_WAIT_MS; waited += LOCK_POLL_MS) {
    try {
      const release = acquireLock(path);
      if (release !== null) return release;
    } catch {
      return null;
    }
    Atomics.wait(pause, 0, 0, LOCK_POLL_MS);
  }
  return null;
}
