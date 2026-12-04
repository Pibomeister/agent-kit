import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import Ajv from "ajv";
import type { LifecycleVerifyArgs } from "./lifecycle-verify.ts";

export interface ObservationOracle {
  version: 2;
  expected: Record<string, string>;
  baseline?: string;
}

const isObservation = new Ajv().compile<Record<string, string>>({
  type: "object",
  additionalProperties: { type: "string" },
});

/** Candidate stdout supplies measured values. The runner alone constructs the verdict report. */
export function observationReport(stdout: Buffer, exit: number, oracle: ObservationOracle, reproduction?: string) {
  let observation: unknown;
  if (exit === 0 && stdout.length <= 1024 * 1024) {
    try {
      observation = JSON.parse(stdout.toString("utf8"));
    } catch {
      observation = undefined;
    }
  }
  const values = new Map(isObservation(observation) ? Object.entries(observation) : []);
  return Buffer.from(
    JSON.stringify(
      Object.entries(oracle.expected).map(([id, expected]) => {
        const measured = values.get(id);
        let status = "skipped";
        if (measured !== undefined) {
          if (id === reproduction)
            status = measured === oracle.baseline ? "failed" : measured === expected ? "passed" : "skipped";
          else status = measured === expected ? "passed" : "failed";
        }
        return { id, status };
      }),
    ),
  );
}

const inside = (parent: string, path: string): boolean => {
  const rel = relative(parent, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
};

export async function isolatedObservation(args: LifecycleVerifyArgs, argv: string[], tree: string, timeout: number) {
  if (process.platform !== "linux")
    throw new Error("structured evidence unavailable: Bubblewrap requires a Linux host");
  const launcher = "/usr/bin/bwrap";
  const binary = argv[0];
  if (binary === undefined || !isAbsolute(binary))
    throw new Error("structured evidence unavailable: use an absolute supervisor-managed runtime");
  if (statSync(binary, { throwIfNoEntry: false })?.isFile() !== true)
    throw new Error("structured evidence unavailable: the configured supervisor runtime is missing or is not a file");
  const runtime = realpathSync(binary);
  const worker = realpathSync(args.workerRoot);
  const state = realpathSync(args.stateDir);
  if (
    inside(worker, runtime) ||
    inside(state, runtime) ||
    inside(worker, state) ||
    inside("/usr", state) ||
    inside("/usr", worker)
  )
    throw new Error("structured evidence unavailable: runtime, worker and runner state overlap an exposed mount");
  const stateInfo = statSync(state);
  if (stateInfo.uid !== process.getuid?.() || (stateInfo.mode & 0o077) !== 0)
    throw new Error("structured evidence unavailable: runner state must be owned by the supervisor with mode 0700");
  const info = statSync(launcher, { throwIfNoEntry: false });
  if (info?.uid !== 0 || (info.mode & 0o6022) !== 0)
    throw new Error(
      "structured evidence unavailable: /usr/bin/bwrap must be root-owned, non-setuid and non-writable by other users",
    );
  const sandbox = [
    launcher,
    "--unshare-all",
    "--unshare-user",
    "--disable-userns",
    "--die-with-parent",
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
  const probe = spawnSync(launcher, [...sandbox.slice(1), "--", "/usr/bin/true"], {
    cwd: "/",
    env,
    timeout: 5_000,
    encoding: "utf8",
  });
  if (probe.status !== 0)
    throw new Error(
      `structured evidence unavailable: Bubblewrap isolation probe failed: ${probe.error?.message ?? probe.stderr.trim()}`,
    );
  return args.spawn(
    [
      ...sandbox,
      "--ro-bind",
      tree,
      "/candidate",
      "--ro-bind",
      runtime,
      "/runtime",
      "--chdir",
      "/candidate",
      "--",
      "/runtime",
      ...argv.slice(1),
    ],
    "/",
    env,
    timeout,
  );
}
