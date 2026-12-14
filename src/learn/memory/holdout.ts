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
 * `assignUnit` makes the arm persistent per analysis unit and experiment (AK-EFF-07). The unit is
 * the runner's task when it names one (`AK_LEARN_TASK_ID`), so every session of one task shares an
 * arm and counts once; otherwise it is the host session. The first start of a unit records its arm in
 * `<runtimeDir>/holdout-assignments.jsonl`. Every later start reads that arm back, so a change of
 * `AK_LEARN_HOLDOUT_PERCENT` moves only units not yet assigned. `AK_LEARN_HOLDOUT_VERSION` names the
 * experiment; a new version starts fresh assignments. A start with no unit id, no salt or a holdout
 * of 0 is not recorded: it stays operational and outside the randomized cohort.
 */
import Ajv from "ajv";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LearnConfig } from "../core/config.ts";
import { saltedDraw, sessionKey } from "../core/trace.ts";

export type Arm = "control" | "treated";

/** Where the draw came from: the runner's task, the host's session id, the fallback, no salt, or a holdout of 0. */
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

export const ASSIGNMENTS_FILE = "holdout-assignments.jsonl";

/** The experiment this install runs: `holdout@<AK_LEARN_HOLDOUT_VERSION>`, version 1 by default. */
export function experimentId(env: NodeJS.ProcessEnv): string {
  const version = env.AK_LEARN_HOLDOUT_VERSION?.trim() ?? "";
  return `holdout@${/^[A-Za-z0-9._-]{1,32}$/.test(version) ? version : "1"}`;
}

export interface AssignmentRow {
  v: 1;
  experiment: string;
  /** The salted unit key: a task's or a host session's, never the raw id. */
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

/** Every recorded assignment, in the order written; a line that is not one is skipped. */
export function readAssignments(config: LearnConfig): AssignmentRow[] {
  let text: string;
  try {
    text = readFileSync(join(config.runtimeDir, ASSIGNMENTS_FILE), "utf8");
  } catch {
    return [];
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
  /** The salted unit key; null for a start outside the randomized cohort. */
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
  now = new Date(),
): UnitAssignment {
  const experiment = experimentId(env);
  const task = taskId?.trim() ?? "";
  const session = hostSessionId ?? "";
  const basis = task !== "" ? "task" : session !== "" ? "session" : null;
  // The session unit draws on the session id itself, so existing sessions keep the arm they had.
  // The session's own draw keeps the outcome row's `sid` the session's key even when a task is the unit.
  const own = assignArm(config, env, hostSessionId, fallback);
  const drawn = basis === "task" ? assignArm(config, env, `task:${task}`, fallback) : own;
  const outside = { ...own, experiment, unit: null, unit_basis: null };
  if (basis === null || drawn.basis === "disabled" || drawn.basis === "unsalted") return outside;
  const unit = sessionKey(config, basis === "task" ? `task:${task}` : session);
  if (unit === null) return outside;
  const recorded = readAssignments(config).find((row) => row.experiment === experiment && row.unit === unit);
  const arm = recorded?.arm ?? drawn.arm;
  if (recorded === undefined) {
    const row: AssignmentRow = {
      v: 1,
      experiment,
      unit,
      unit_basis: basis,
      arm,
      percent: controlPercent(env),
      assigned_at: now.toISOString(),
    };
    try {
      mkdirSync(config.runtimeDir, { recursive: true });
      appendFileSync(join(config.runtimeDir, ASSIGNMENTS_FILE), `${JSON.stringify(row)}\n`);
    } catch {
      // An assignment that cannot be recorded is still drawn deterministically; it is not lost work.
    }
  }
  return { arm, basis: basis === "task" ? "task" : "host", key: own.key, experiment, unit, unit_basis: basis };
}
