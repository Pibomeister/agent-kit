/**
 * Stop verification: a stop order is reported done only after it is checked.
 *
 * A stopped worker is verified two ways. Every process it ran is gone, which a
 * pid check shows, and every branch it could push still points at the head
 * recorded when the stop was ordered, which the remote shows. A worker still
 * running keeps its pid; a worker that pushed after the stop moved a head.
 * Either one refuses. So does anything that cannot be checked: a remote that
 * cannot be read, a branch that has disappeared, a pid or head that does not
 * parse, and a stop that names no pid or no head. A stop nobody could check is
 * not a verified stop.
 *
 * A pid the system has reused for another process reads as still running; that
 * errs toward refusing, never toward a false "stopped".
 *
 * Self-contained and importing only `node:` built-ins, so `gate.ts` can bundle it.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

import { pathGit } from "./apple-git.ts";

/** A branch, and the full commit it pointed at when the stop was ordered. */
interface ExpectedHead {
  /** The ref as the remote names it: `refs/heads/<branch>` for a bare branch name. */
  ref: string;
  expected: string;
}

interface ProcessObservation {
  pid: number;
  alive: boolean;
}

/** A named head and what the remote names for it now. */
type HeadObservation = ExpectedHead & RemoteRead;

interface StopObservation {
  processes: readonly ProcessObservation[];
  heads: readonly HeadObservation[];
}

interface StopVerdict {
  verified: boolean;
  /** One line per reason the stop is not verified. Empty when it is. */
  problems: string[];
  /** One line per check that held. */
  confirmed: string[];
}

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The verdict on what was observed. Pure: the same observation always gives the same answer. */
export function judgeStop(observation: StopObservation): StopVerdict {
  const problems: string[] = [];
  const confirmed: string[] = [];
  if (observation.processes.length === 0)
    problems.push("no pid named: a stop is verified by its processes being gone, so name every pid the worker ran");
  if (observation.heads.length === 0)
    problems.push(
      "no head named: a stop is verified by its branches not moving, so name every branch with the head it had at the stop",
    );
  for (const observed of observation.processes) {
    if (observed.alive) problems.push(`pid ${observed.pid} is still running`);
    else confirmed.push(`pid ${observed.pid} is gone`);
  }
  for (const head of observation.heads) {
    if (head.error !== undefined) problems.push(`cannot read ${head.ref} from the remote: ${head.error}`);
    else if (head.observed === null)
      problems.push(`${head.ref} no longer exists on the remote; it was at ${head.expected.slice(0, 12)} at the stop`);
    else if (head.observed !== head.expected)
      problems.push(
        `${head.ref} moved after the stop: it was at ${head.expected.slice(0, 12)} and is now at ${head.observed.slice(0, 12)}`,
      );
    else confirmed.push(`${head.ref} is still at ${head.expected.slice(0, 12)}`);
  }
  return { verified: problems.length === 0, problems, confirmed };
}

/** Pids from `--pid 12,34`. Anything but positive integers is a usage error. */
export function parsePids(raw: string): number[] {
  const parts = raw.split(",").map((part) => part.trim());
  return parts.map((part) => {
    if (!/^[1-9]\d*$/.test(part)) throw new TypeError(`--pid takes positive integers, not ${JSON.stringify(part)}`);
    const pid = Number(part);
    if (!Number.isSafeInteger(pid)) throw new TypeError(`--pid ${part} is out of range`);
    return pid;
  });
}

/** Heads from `--head <branch>=<sha>,...`. The sha must be full: a prefix could match a different commit. */
export function parseHeads(raw: string): ExpectedHead[] {
  return raw.split(",").map((part) => {
    const at = part.indexOf("=");
    const name = at === -1 ? "" : part.slice(0, at).trim();
    const sha =
      at === -1
        ? ""
        : part
            .slice(at + 1)
            .trim()
            .toLowerCase();
    if (name === "" || name.startsWith("-") || /\s/.test(name))
      throw new TypeError(`--head takes <branch>=<sha>, not ${JSON.stringify(part)}`);
    if (!FULL_SHA.test(sha))
      throw new TypeError(`--head ${name} needs the full commit sha recorded at the stop, not ${JSON.stringify(sha)}`);
    return { ref: name.startsWith("refs/") ? name : `refs/heads/${name}`, expected: sha };
  });
}

/**
 * Whether a pid names a live process. Signal 0 probes without delivering anything: no such
 * process is gone, a process owned by someone else is alive. A zombie has exited and cannot
 * act, so it counts as gone. Any other answer counts as alive, which refuses the stop.
 */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (cause) {
    return !(cause instanceof Error && "code" in cause && cause.code === "ESRCH");
  }
  const stat = `/proc/${pid}/stat`;
  if (!existsSync(stat)) return true;
  try {
    // The state field follows the parenthesised command name, which may itself hold spaces.
    const text = readFileSync(stat, "utf8");
    return (
      text
        .slice(text.lastIndexOf(")") + 1)
        .trim()
        .split(" ")[0] !== "Z"
    );
  } catch {
    return true;
  }
}

/** What reading one ref from the remote found. */
interface RemoteRead {
  /** The commit the remote names for the ref; null when it has no such ref or could not be read. */
  observed: string | null;
  /** Why the remote could not be read. Set, the head is unverified. */
  error?: string;
}

function remoteHeads(project: string, remote: string, refs: readonly string[]): ReadonlyMap<string, string> | Error {
  let program: string;
  try {
    program = pathGit(process.env);
  } catch (cause) {
    return cause instanceof Error ? cause : new Error(String(cause));
  }
  const result = spawnSync(program, ["-C", project, "ls-remote", remote, ...refs], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.error !== undefined) return result.error;
  if (result.status !== 0)
    return new Error((result.stderr ?? "").trim() || `git ls-remote exited ${String(result.status)}`);
  const advertised = new Map<string, string>();
  for (const row of result.stdout.split("\n")) {
    const [sha, ref] = row.split("\t");
    if (sha !== undefined && ref !== undefined) advertised.set(ref, sha.toLowerCase());
  }
  return advertised;
}

export interface StopObservers {
  alive: (pid: number) => boolean;
  heads: (refs: readonly string[]) => ReadonlyMap<string, string> | Error;
}

/** Observe every named pid and head, then judge. Observers are injectable for tests. */
function verifyStop(pids: readonly number[], heads: readonly ExpectedHead[], observers: StopObservers): StopVerdict {
  const processes = pids.map((pid) => ({ pid, alive: observers.alive(pid) }));
  const advertised = observers.heads(heads.map((head) => head.ref));
  return judgeStop({
    processes,
    heads: heads.map((head) =>
      advertised instanceof Error
        ? { ...head, observed: null, error: advertised.message }
        : { ...head, observed: advertised.get(head.ref) ?? null },
    ),
  });
}

interface StopVerifyArgs {
  pid: string | undefined;
  head: string | undefined;
  remote: string | undefined;
  json: boolean;
  project: string;
}

/**
 * `ak lifecycle stop-verify`: exit 0 only when every pid is gone and every head is unchanged;
 * 1 when the stop is not verified; 2 on bad usage.
 */
export function runStopVerify(
  io: { out: (line: string) => void; err: (line: string) => void },
  args: StopVerifyArgs,
  observers?: StopObservers,
): number {
  if (args.pid === undefined || args.head === undefined) {
    io.err("ak lifecycle stop-verify: --pid and --head are both required; a stop is verified by process and by head");
    return 2;
  }
  let pids: number[];
  let heads: ExpectedHead[];
  try {
    pids = parsePids(args.pid);
    heads = parseHeads(args.head);
  } catch (error) {
    io.err(`ak lifecycle stop-verify: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  const remote = args.remote ?? "origin";
  if (remote === "" || remote.startsWith("-")) {
    io.err(`ak lifecycle stop-verify: --remote takes a remote name or URL, not ${JSON.stringify(remote)}`);
    return 2;
  }
  const verdict = verifyStop(
    pids,
    heads,
    observers ?? { alive: processAlive, heads: (refs) => remoteHeads(args.project, remote, refs) },
  );
  if (args.json) {
    io.out(JSON.stringify({ remote, ...verdict }));
    return verdict.verified ? 0 : 1;
  }
  for (const line of verdict.confirmed) io.out(`verified: ${line}`);
  if (verdict.verified) {
    io.out(`stop verified against ${remote}: every pid is gone and every head is unchanged`);
    return 0;
  }
  for (const line of verdict.problems) io.err(`refused: ${line}`);
  io.err("stop not verified: do not report it as done");
  return 1;
}
