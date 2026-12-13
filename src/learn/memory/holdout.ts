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
 */
import type { LearnConfig } from "../core/config.ts";
import { saltedDraw } from "../core/trace.ts";

export type Arm = "control" | "treated";

/** Where the draw came from: the host's session id, the fallback, no salt, or a holdout of 0. */
type ArmBasis = "host" | "fallback" | "unsalted" | "disabled";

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
