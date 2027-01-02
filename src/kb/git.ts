import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";

import { pathGit } from "../lifecycle/apple-git.ts";

interface GitRun {
  status: number;
  stdout: string;
  stderr: string;
}

/** No git may be run on this machine, and why. Not an answer about a repository, so it is never read as one. */
class GitUnavailable extends Error {}

/** `body()`, or `otherwise(reason)` when the machine has no git to run. Any other error passes through. */
export function withoutGit<T>(body: () => T, otherwise: (reason: string) => T): T {
  try {
    return body();
  } catch (cause) {
    if (cause instanceof GitUnavailable) return otherwise(cause.message);
    throw cause;
  }
}

/** Passes on, from a `catch` that reads any other error as an answer, the one that is not. */
export function rethrowGitUnavailable(cause: unknown): void {
  if (cause instanceof GitUnavailable) throw cause;
}

/** A git invocation. Runner.start passes its isolated git; other callers use `git`. */
export type GitFn = (root: string, args: readonly string[], input?: string) => GitRun;

function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    ...extra,
  };
}

function runGit(root: string, args: readonly string[], env: NodeJS.ProcessEnv, input?: string): GitRun {
  let program: string;
  try {
    program = pathGit(env);
  } catch (cause) {
    throw new GitUnavailable(cause instanceof Error ? cause.message : String(cause));
  }
  const run = spawnSync(program, ["--literal-pathspecs", "-C", root, ...args], {
    encoding: "utf8",
    env,
    input,
    maxBuffer: Infinity,
  });
  return { status: run.status ?? 1, stdout: run.stdout ?? "", stderr: run.error?.message ?? run.stderr ?? "" };
}

/**
 * Git as the knowledgebase adapter needs it: pathspecs taken literally, and no
 * `GIT_*` variable from the caller -- `GIT_DIR` or `GIT_WORK_TREE` set by a
 * hook would point a publish at the repository the run is working in, which is
 * the one place it must never land (adapters/knowledgebase/CONTRACT.md §3).
 * Throws `GitUnavailable` when the lookup of git itself refuses (`pathGit`).
 */
export function git(root: string, args: readonly string[], input?: string): GitRun {
  return runGit(root, args, gitEnv(), input);
}

export function listWorktrees(root: string): GitRun {
  return runGit(root, ["worktree", "list", "--porcelain", "-z"], gitEnv({ LC_ALL: "C" }));
}

/** The caller's git; an explicit revision requires one. */
export function gitForRevision(revision: string | undefined, gitFn?: GitFn): GitFn {
  if (revision !== undefined && revision !== "") {
    if (gitFn === undefined) throw new Error("an explicit revision requires a git function");
    return gitFn;
  }
  return gitFn ?? git;
}

function gitPath(run: GitRun): string | null {
  const path = run.stdout.replace(/\n$/, "");
  return run.status === 0 && path !== "" ? realpathSync(path) : null;
}

/** The top of the work tree `dir` is in, by real path; null outside a repository. */
export function workTreeTop(dir: string, gitFn: GitFn = git): string | null {
  return gitPath(gitFn(dir, ["rev-parse", "--show-toplevel"]));
}

/** The directory every work tree of one repository shares, by real path; null outside a repository. */
export function commonDir(dir: string): string | null {
  return gitPath(git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
}
