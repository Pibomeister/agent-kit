import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { gitEnv, isolationArgs, resolveTrustedGit } from "./git-isolation.ts";

interface GitRun {
  code: number;
  text: string;
  err: string;
}

function trustedGit(workerRoot: string, cwd: string, args: readonly string[], home: string): GitRun {
  const git = resolveTrustedGit(workerRoot);
  const run = spawnSync(
    git.binary,
    [
      ...isolationArgs(cwd),
      `-c`,
      `safe.directory=${workerRoot}`,
      "-c",
      "protocol.allow=never",
      "-c",
      "protocol.file.allow=always",
      ...args,
    ],
    {
      cwd,
      env: { ...gitEnv({ path: git.path, home }), GIT_NO_LAZY_FETCH: "1" },
      maxBuffer: 1 << 26,
      timeout: 300_000,
      killSignal: "SIGKILL",
    },
  );
  return {
    code: run.status ?? -1,
    text: (run.stdout ?? "").toString().trim(),
    err: (run.stderr ?? "").toString().trim() || (run.error?.message ?? ""),
  };
}

/**
 * A fresh clone at `revision` under the runner state directory: no worker config, hooks or index, and
 * objects shared read-only from the worker's store.
 */
export function exportProtectedRevision(stateDir: string, workerRoot: string, revision: string): string {
  const parent = join(stateDir, "lifecycle-verify", "exports");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const scratch = mkdtempSync(join(parent, "x-"));
  const tree = join(scratch, "tree");
  try {
    const clone = trustedGit(
      workerRoot,
      scratch,
      ["clone", "--quiet", "--shared", "--no-checkout", workerRoot, tree],
      stateDir,
    );
    if (clone.code !== 0) throw new Error(`runner cannot clone the revision: ${clone.err}`);
    const checkout = trustedGit(workerRoot, tree, ["checkout", "--quiet", "--detach", revision], stateDir);
    if (checkout.code !== 0) throw new Error(`runner cannot check out ${revision}: ${checkout.err}`);
    const head = trustedGit(workerRoot, tree, ["rev-parse", "HEAD"], stateDir);
    if (head.text !== revision) throw new Error(`runner export is at ${head.text}, not ${revision}`);
    return tree;
  } catch (e) {
    rmSync(scratch, { recursive: true, force: true });
    throw e;
  }
}
