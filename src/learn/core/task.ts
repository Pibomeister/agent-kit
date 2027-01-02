/**
 * The keys and the draw of a task named by its stable id. They use no install salt: every install
 * that sees `AK_LEARN_TASK_ID` gets the same key and the same draw, which is what lets one task's
 * sessions on two hosts share an arm and join one row. The cost is that a key can be confirmed by
 * someone who already has a candidate id. It still does not give the id away.
 *
 * Any other id (Firstmate's `FM_TASK_ID`, which is unique on one install only) keeps the salted key
 * and draw it always had, so work in flight under it stays in its arm.
 */
import { createHash } from "node:crypto";
import { isStableTaskId } from "../../util/task-identity.ts";
import type { LearnConfig } from "./config.ts";
import { sessionKey } from "./trace.ts";

function digest(label: string, value: string): Buffer {
  return createHash("sha256").update(`agent-kit:${label}:v1:${value}`).digest();
}

/** The key of a task id, around its whitespace; null for a blank id, or a legacy id without a salt. */
export function taskKey(config: LearnConfig, taskId: string | undefined): string | null {
  const id = taskId?.trim() ?? "";
  if (id === "") return null;
  return isStableTaskId(id) ? digest("task", id).toString("hex").slice(0, 16) : sessionKey(config, `task:${id}`);
}

/** A uniform draw in [0, 1) fixed by the experiment and the stable task id alone. */
export function stableDraw(experiment: string, taskId: string): number {
  return digest("holdout", `${experiment}:${taskId}`).readUInt32BE(0) / 2 ** 32;
}
