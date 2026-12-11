import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { BehaviorMode } from "./behavior-policy.ts";

const LINUX_REQUIRED = "protected evidence unavailable: Linux account isolation is required";

const inside = (parent: string, path: string): boolean => {
  const rel = relative(parent, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
};

/** Check the Linux DAC boundary for the account owning the worker checkout. */
export function protectedStateProblem(stateDir: string, workerRoot: string): string | undefined {
  if (process.platform !== "linux") return LINUX_REQUIRED;
  try {
    const state = realpathSync(stateDir);
    const worker = realpathSync(workerRoot);
    const uid = process.getuid?.();
    const workerUid = statSync(worker).uid;
    if (workerUid === 0 || workerUid === uid)
      return "protected evidence unavailable: checkout owner must be a separate unprivileged Linux worker account";
    const info = statSync(state);
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0)
      return "protected evidence unavailable: runner state must be private to the supervisor account";
    if (inside("/usr", state) || inside("/usr", worker))
      return "protected evidence unavailable: worker checkout and state must be outside the sandbox system mount";
    if (inside(worker, state) || inside(state, worker))
      return "protected evidence unavailable: worker checkout and runner state must be disjoint";
    for (let path = state; path !== dirname(path); path = dirname(path)) {
      const ancestor = statSync(path);
      if (
        (ancestor.uid !== 0 && ancestor.uid !== uid) ||
        ((ancestor.mode & 0o022) !== 0 && (ancestor.mode & 0o1000) === 0)
      )
        return "protected evidence unavailable: runner state has a worker-writable ancestor";
    }
    for (const folder of ["evidence", "attestations", "lifecycle-verify"]) {
      const entry = lstatSync(join(state, folder), { throwIfNoEntry: false });
      if (entry !== undefined && (!entry.isDirectory() || entry.uid !== uid || (entry.mode & 0o022) !== 0))
        return `protected evidence unavailable: ${folder} must be a supervisor-owned directory inside state`;
    }
    const enrollment = join(state, "worker-process");
    const seal = lstatSync(enrollment, { throwIfNoEntry: false });
    if (seal?.isFile() !== true || seal.uid !== uid || (seal.mode & 0o077) !== 0)
      return "protected evidence unavailable: a supervisor-private worker-process enrollment is required";
    const enrolled = /^([1-9]\d*) ([1-9]\d*)$/.exec(readFileSync(enrollment, "utf8").trim());
    const pid = enrolled?.[1];
    if (pid === undefined) return "protected evidence unavailable: worker-process enrollment is malformed";
    const proc = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = proc.slice(proc.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z" || fields[0] === "X" || fields[19] !== enrolled?.[2])
      return "protected evidence unavailable: the enrolled worker process changed";
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const uidLine = /^Uid:[ \t]+([\d \t]+)$/m.exec(status)?.[1];
    if (uidLine?.trim().split(/\s+/).join(" ") !== Array(4).fill(String(workerUid)).join(" "))
      return "protected evidence unavailable: enrolled worker credentials do not match checkout ownership";
    if (
      !/^NoNewPrivs:[ \t]+1$/m.test(status) ||
      !["CapEff", "CapPrm", "CapAmb"].every((name) => new RegExp(`^${name}:[ \t]+0+$`, "m").test(status))
    )
      return "protected evidence unavailable: enrolled worker may acquire supervisor privileges";
  } catch {
    return "protected evidence unavailable: worker identity and supervisor ownership could not be verified";
  }
  return undefined;
}

export function protectedActivationProblem(stateDir: string, workerRoot: string): string | undefined {
  const problem = protectedStateProblem(stateDir, workerRoot);
  if (problem !== undefined) return problem;
  try {
    protectedSandbox();
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause);
  }
  return undefined;
}

/** Recorded on a run that opened without protected isolation, with the reason the check gave. */
export interface IsolationObservation {
  kind: "darwin-unisolated";
  reason: string;
}

export type ProtectedActivation = { ok: true; observation?: IsolationObservation } | { ok: false; reason: string };

/**
 * Whether a run that freezes structured checks may open. Shadow evidence is never gate evidence, so
 * shadow mode on macOS opens and records `darwin-unisolated` instead of refusing. Mode on, and any
 * other host without isolation, still refuses.
 */
export function protectedActivation(
  stateDir: string,
  workerRoot: string,
  mode: BehaviorMode,
  platform: string = process.platform,
): ProtectedActivation {
  if (mode === "shadow" && platform === "darwin")
    return { ok: true, observation: { kind: "darwin-unisolated", reason: LINUX_REQUIRED } };
  const problem = protectedActivationProblem(stateDir, workerRoot);
  return problem === undefined ? { ok: true } : { ok: false, reason: problem };
}

function sandboxProbeFailed(probe: { error?: Error; status: number | null; stderr: string }): boolean {
  if (probe.error !== undefined) return true;
  if (probe.status === 0) return false;
  return /(?:^|\n)bwrap:/.test(probe.stderr) || probe.stderr.includes("Can't find source path");
}

function protectedSandbox(runtime?: string) {
  const launcher = "/usr/bin/bwrap";
  const info = statSync(launcher, { throwIfNoEntry: false });
  if (info?.uid !== 0 || (info.mode & 0o6022) !== 0)
    throw new Error(
      "protected command unavailable: /usr/bin/bwrap must be root-owned, non-setuid and non-writable by other users",
    );
  const sandbox = [
    launcher,
    "--unshare-all",
    "--unshare-user",
    "--disable-userns",
    "--die-with-parent",
    "--new-session",
    "--cap-drop",
    "ALL",
    "--clearenv",
    "--setenv",
    "PATH",
    "/usr/bin",
    "--setenv",
    "HOME",
    "/tmp",
    "--ro-bind",
    "/usr",
    "/usr",
    "--symlink",
    "usr/bin",
    "/bin",
    "--symlink",
    "usr/lib",
    "/lib",
    "--symlink",
    "usr/lib64",
    "/lib64",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
  ];
  const env = { PATH: "/usr/bin" };
  const probeArgs =
    runtime === undefined
      ? [...sandbox.slice(1), "--", "/usr/bin/true"]
      : [...sandbox.slice(1), "--ro-bind", runtime, "/runtime", "--", "/runtime"];
  const probe = spawnSync(launcher, probeArgs, {
    cwd: "/",
    env,
    timeout: 5_000,
    encoding: "utf8",
  });
  if (sandboxProbeFailed(probe))
    throw new Error(
      `protected command unavailable: Bubblewrap isolation probe failed: ${probe.error?.message ?? probe.stderr.trim()}`,
    );
  return { sandbox, env };
}

export function protectedCommand(stateDir: string, workerRoot: string, tree: string, argv: readonly string[]) {
  if (process.platform !== "linux") throw new Error("protected command unavailable: Bubblewrap requires a Linux host");
  const binary = argv[0];
  if (binary === undefined || !isAbsolute(binary))
    throw new Error("protected command unavailable: use an absolute supervisor-managed runtime");
  if (statSync(binary, { throwIfNoEntry: false })?.isFile() !== true)
    throw new Error("protected command unavailable: the configured supervisor runtime is missing or is not a file");
  const runtime = realpathSync(binary);
  const worker = realpathSync(workerRoot);
  const state = realpathSync(stateDir);
  if (
    inside(worker, runtime) ||
    inside(state, runtime) ||
    inside(worker, state) ||
    inside(state, worker) ||
    inside("/usr", state) ||
    inside("/usr", worker)
  )
    throw new Error("protected command unavailable: runtime, worker and runner state overlap an exposed mount");
  const stateInfo = statSync(state);
  if (stateInfo.uid !== process.getuid?.() || (stateInfo.mode & 0o077) !== 0)
    throw new Error("protected command unavailable: runner state must be owned by the supervisor with mode 0700");
  const { sandbox, env } = protectedSandbox(runtime);
  const git = join(tree, ".git");
  const gitKind = lstatSync(git, { throwIfNoEntry: false });
  if (gitKind?.isSymbolicLink()) throw new Error("protected command unavailable: .git is a symlink");
  const metadata = gitKind?.isDirectory()
    ? ["--tmpfs", "/candidate/.git"]
    : gitKind?.isFile()
      ? ["--ro-bind", "/dev/null", "/candidate/.git"]
      : [];
  return {
    argv: [
      ...sandbox,
      "--ro-bind",
      tree,
      "/candidate",
      ...metadata,
      "--ro-bind",
      runtime,
      "/runtime",
      "--chdir",
      "/candidate",
      "--",
      "/runtime",
      ...argv.slice(1),
    ],
    cwd: "/",
    env,
  };
}
