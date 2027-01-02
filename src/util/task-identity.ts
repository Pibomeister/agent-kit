/**
 * The task a process works on, as its launcher named it. `AK_LEARN_TASK_ID` is the standard: the join
 * key `<workspace>:<source>:<native task id>`, the same string on every host, retry, reviewer and pull
 * request of one task. `FM_TASK_ID`, which Firstmate gives its workers, is read only when
 * `AK_LEARN_TASK_ID` is unset, so work already in flight under it keeps its experiment arm.
 *
 * A value of `AK_LEARN_TASK_ID` in any other form names no task and hides `FM_TASK_ID` too: guessing
 * would join unrelated work, since a bare `task-7` is a different task in every workspace.
 */
export interface TaskIdentity {
  id: string;
  /** Which variable named it, and so which one hands it on. */
  source: "stable" | "legacy";
}

const MAX_CHARS = 256;
/** A workspace, a source and a native id; only the native id may itself hold colons or inner spaces. */
const STABLE = /^[^\s:]+:[^\s:]+:[^\s:](?:.*\S)?$/;

export function isStableTaskId(id: string): boolean {
  return id.length <= MAX_CHARS && STABLE.test(id);
}

function named(env: NodeJS.ProcessEnv, name: string): string {
  return env[name]?.trim() ?? "";
}

/** The task this environment names, trimmed; undefined when it names none, which is an unlinked session. */
export function taskIdentity(env: NodeJS.ProcessEnv): TaskIdentity | undefined {
  const stable = named(env, "AK_LEARN_TASK_ID");
  if (stable !== "") return isStableTaskId(stable) ? { id: stable, source: "stable" } : undefined;
  const legacy = named(env, "FM_TASK_ID");
  return legacy === "" ? undefined : { id: legacy, source: "legacy" };
}

/** Whether `AK_LEARN_TASK_ID` is set to something that is not a join key. */
export function malformedTaskId(env: NodeJS.ProcessEnv): boolean {
  const stable = named(env, "AK_LEARN_TASK_ID");
  return stable !== "" && !isStableTaskId(stable);
}

/** `env` naming exactly `task`, whatever it named before; unchanged when there is no task to hand on. */
export function withTask(env: NodeJS.ProcessEnv, task: TaskIdentity | undefined): NodeJS.ProcessEnv {
  if (task === undefined) return env;
  const { AK_LEARN_TASK_ID: _stable, FM_TASK_ID: _legacy, ...rest } = env;
  return { ...rest, [task.source === "stable" ? "AK_LEARN_TASK_ID" : "FM_TASK_ID"]: task.id };
}
