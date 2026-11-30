/**
 * The built bundle as an install holds it: the claude-code bundle's files are written to a scratch
 * directory outside any checkout, and its own `bin/ak` and `bin/ak-gate.mjs` are run as subprocesses.
 * A path that is right for `src/<area>/<file>.ts` is wrong for `bin/<file>`, which no in-process test
 * of `src/` can see.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { loadCatalog } from "../src/catalog/load.ts";
import { isExecutable, planBundle } from "../src/packaging/plan.ts";
import { processScratch } from "./helpers/process-tmp.ts";

const REPO = join(import.meta.dir, "..");
/** Building the bundle and starting the service take longer than the 5s default under load. */
const TIMEOUT_MS = 180_000;
const WORKER_TOKEN = "w".repeat(40);

const scratch = processScratch("ak-bundle-cli-");
const bundle = join(scratch, "bundle");
const ak = join(bundle, "bin", "ak");
const gate = join(bundle, "bin", "ak-gate.mjs");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

beforeAll(() => {
  const { catalog } = loadCatalog(REPO);
  if (catalog === null) throw new Error("no catalog");
  for (const file of planBundle({ root: REPO, catalog }, "claude-code", {}).files.values()) {
    mkdirSync(dirname(join(bundle, file.path)), { recursive: true });
    writeFileSync(join(bundle, file.path), file.contents);
    if (isExecutable(file)) chmodSync(join(bundle, file.path), 0o755);
  }
}, TIMEOUT_MS);

function run(cwd: string, argv: string[], env: Record<string, string> = {}) {
  const result = Bun.spawnSync(argv, { cwd, env: { ...process.env, ...env }, timeout: TIMEOUT_MS });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function git(cwd: string, ...args: string[]): void {
  const done = run(cwd, ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
  if (done.code !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`);
}

/** A checkout with an open run whose build-checks record names the implementer seat `build-1`. */
function openRun(entry: string[]) {
  const base = processScratch("ak-bundle-run-");
  const worker = join(base, "worker");
  const state = join(base, "state");
  mkdirSync(join(worker, "src"), { recursive: true });
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(join(worker, "src", "a.js"), "export const a = 1;\n");
  git(worker, "init", "-q", "-b", "main");
  git(worker, "add", "-A");
  git(worker, "commit", "-q", "-m", "init");
  git(worker, "checkout", "-q", "-b", "feature");
  writeFileSync(join(worker, "src", "a.js"), "export const a = 2;\n");
  git(worker, "commit", "-q", "-am", "change");
  const ticket = join(base, "ticket.json");
  writeFileSync(
    ticket,
    JSON.stringify({
      schema: "ticket",
      schema_version: 1,
      id: "bundle-proof",
      acceptance_criteria: [{ id: "AC-1", text: "The behavior is verified." }],
      verification: [{ id: "v-t1", check: "Run the project check.", kind: "command", supports: ["AC-1"] }],
      approvals: [{ role: "human", approved_at: "2026-09-29T00:00:00Z" }],
    }),
  );
  const opened = run(worker, [...entry, "open", "--ticket", ticket]);
  const id = /^opened run (.+)$/m.exec(opened.stdout)?.[1];
  if (id === undefined) throw new Error(`open failed: ${opened.stderr}`);
  const recorded = run(worker, [
    ...entry,
    "record",
    "--gate",
    "build-checks",
    "--class",
    "green",
    "--author-kind",
    "agent",
    "--host",
    "codex",
    "--seat-id",
    "build-1",
  ]);
  expect(recorded.code, recorded.stderr).toBe(0);
  return { base, worker, state, id };
}

describe("the built bundle, run from outside a checkout", () => {
  test(
    "bin/ak runner reads the bundle's policy and the seats bin/ak-gate.mjs recorded",
    async () => {
      const f = openRun(["node", gate]);
      const socket = join(f.base, "s.sock");
      const admin = join(f.base, "admin.token");
      const verifyConfig = join(f.base, "verify.json");
      writeFileSync(admin, "a".repeat(40), { mode: 0o600 });
      writeFileSync(
        verifyConfig,
        JSON.stringify({
          lifecycle: {
            verifier_seat: "verifier-1",
            implementer_seat: "build-1",
            excluded_lineage: ["build-1"],
            environment: { id: "bundle-test", secrets_policy: "none" },
            checks: { "v-t1": { argv: [process.execPath, "-e", "console.log('ok')"], supports: ["AC-1"] } },
          },
        }),
        { mode: 0o600 },
      );
      // No --kit-root: the service must find its own bundle.
      const service = Bun.spawn(
        [
          ak,
          "runner",
          "serve",
          "--socket",
          socket,
          "--state-dir",
          f.state,
          "--worker-root",
          f.worker,
          "--run-id",
          f.id,
          "--admin-token-file",
          admin,
          "--verify-config",
          verifyConfig,
        ],
        { cwd: f.base, env: { ...process.env, AK_RUNNER_WORKER_TOKEN: WORKER_TOKEN }, stdout: "pipe", stderr: "pipe" },
      );
      try {
        const reader = service.stdout.getReader();
        const first = await reader.read();
        const banner = first.done ? await new Response(service.stderr).text() : new TextDecoder().decode(first.value);
        expect(banner).toContain("listening on");
        const request = join(f.base, "request.json");
        writeFileSync(request, JSON.stringify({ run: f.id, check: "v-t1" }));
        const verified = run(f.base, [ak, "runner", "call", "run-verify", "--socket", socket, "--json", request], {
          AK_RUNNER_TOKEN: WORKER_TOKEN,
        });
        expect(verified.code, verified.stderr).toBe(0);
        expect(verified.stdout).toContain("passed");
      } finally {
        service.kill();
        await service.exited;
      }
      // build-checks and verify both count, so the only refusals left are the review gates not asked about.
      const checked = run(f.worker, ["node", gate, "check", "--gates", "build-checks,verify"]);
      expect(checked.stderr.trim().split("\n")).toEqual([
        "refused: ship decision did not check required gate review-full",
        "refused: ship decision did not check required gate review-readiness",
      ]);
    },
    TIMEOUT_MS,
  );

  test(
    "bin/ak firstmate preflight finds the bundle it runs from",
    () => {
      const f = openRun(["node", gate]);
      const home = join(f.base, "fm");
      mkdirSync(join(home, "bin"), { recursive: true });
      for (const name of ["fm-brief.sh", "fm-spawn.sh", "fm-tasks-axi.sh"]) writeFileSync(join(home, "bin", name), "");
      const result = run(f.base, [ak, "firstmate", "preflight", "--fm-home", home, "--project", f.worker]);
      expect(result.stdout).toMatch(/^ok {4}host-capabilities/m);
      expect(result.stdout).toMatch(/^ok {4}skill-bundle/m);
      expect(result.code, result.stdout + result.stderr).toBe(0);
    },
    TIMEOUT_MS,
  );
});

describe("a gate that cannot read the adapter list", () => {
  test(
    "refuses loudly instead of dropping the records that name an implementer",
    () => {
      const f = openRun(["node", gate]);
      // The source tree without its adapters/ directory.
      const tree = processScratch("ak-no-adapters-");
      for (const dir of ["src", "schemas"]) cpSync(join(REPO, dir), join(tree, dir), { recursive: true });
      symlinkSync(join(REPO, "node_modules"), join(tree, "node_modules"));
      const checked = run(f.worker, [
        process.execPath,
        join(tree, "src", "lifecycle", "gate.ts"),
        "check",
        "--gates",
        "build-checks",
      ]);
      expect(checked.code).not.toBe(0);
      expect(checked.stderr).toContain("cannot read the adapter list");
    },
    TIMEOUT_MS,
  );
});

describe("the gate builder", () => {
  const builder = join(REPO, "src", "lifecycle", "build-gate.ts");

  test(
    "refuses to bake an empty adapter list, which would send a bundled gate outside its bundle",
    () => {
      const out = join(processScratch("ak-gate-empty-"), "ak-gate.mjs");
      const built = run(REPO, [process.execPath, builder, join(REPO, "src", "lifecycle", "gate.ts"), out, "[]"]);
      expect(built.code).not.toBe(0);
      expect(built.stderr).toContain("empty adapter list");
    },
    TIMEOUT_MS,
  );

  test(
    "fails when the gate source is reached by a path its substitution hook does not match",
    () => {
      // src/lifecycle is a link to a directory with another name, so the bundler names gate.ts by its target.
      const tree = processScratch("ak-gate-linked-");
      const skip = new Set(
        ["node_modules", ".git", "dist", ".donors", ".work", "research"].map((name) => join(REPO, name)),
      );
      cpSync(REPO, tree, { recursive: true, filter: (path) => !skip.has(path) });
      symlinkSync(join(REPO, "node_modules"), join(tree, "node_modules"));
      renameSync(join(tree, "src", "lifecycle"), join(tree, "src", "gate-impl"));
      symlinkSync(join(tree, "src", "gate-impl"), join(tree, "src", "lifecycle"));
      const ids = JSON.stringify(["claude-code"]);
      for (const [entry, kind] of [
        [join(tree, "src", "lifecycle", "gate.ts"), "gate"],
        [join(tree, "src", "maintenance", "cli.ts"), "maintenance"],
      ] as const) {
        const built = run(tree, [process.execPath, builder, entry, join(tree, `${kind}.mjs`), ids, kind]);
        expect(`${kind}:${built.code === 0}`).toBe(`${kind}:false`);
        expect(built.stderr).toContain("substitution never ran");
      }
    },
    TIMEOUT_MS,
  );
});
