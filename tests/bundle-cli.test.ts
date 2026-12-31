/**
 * The built bundle as an install holds it: the claude-code bundle's files are written to a scratch
 * directory outside any checkout, and its own `bin/ak` and `bin/ak-gate.mjs` are run as subprocesses.
 * A path that is right for `src/<area>/<file>.ts` is wrong for `bin/<file>`, which no in-process test
 * of `src/` can see.
 */
import { linkDependencies, packagingRoot } from "./helpers/dependencies.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { loadCatalog } from "../src/catalog/load.ts";
import { HOST_IDS, relocateForHost } from "../src/packaging/hosts.ts";
import { isExecutable, planBundle } from "../src/packaging/plan.ts";
import { expectError } from "./helpers/issues.ts";
import { copyWritable, processScratch } from "./helpers/process-tmp.ts";
import { makeTree } from "./helpers/tree.ts";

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
  for (const file of planBundle({ root: packagingRoot(), catalog }, "claude-code", {}).files.values()) {
    mkdirSync(dirname(join(bundle, file.path)), { recursive: true });
    writeFileSync(join(bundle, file.path), file.contents);
    if (isExecutable(file)) chmodSync(join(bundle, file.path), 0o755);
  }
}, TIMEOUT_MS);

const fixtureHome = join(scratch, "home");
const noHooks = join(scratch, "no-hooks");
mkdirSync(fixtureHome, { recursive: true });
mkdirSync(noHooks, { recursive: true });

/**
 * The caller's environment without anything that selects a repository or brings in its git config:
 * a git hook exports GIT_DIR and GIT_WORK_TREE, and a global config can sign commits or run hooks.
 */
let callerEnv = process.env;

function fixtureEnv(env: Record<string, string> = {}) {
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(callerEnv))
    if (value !== undefined && !key.startsWith("GIT_")) kept[key] = value;
  return {
    ...kept,
    HOME: fixtureHome,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: noHooks,
    GIT_CONFIG_KEY_1: "commit.gpgsign",
    GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_KEY_2: "maintenance.auto",
    GIT_CONFIG_VALUE_2: "false",
    ...env,
  };
}

function run(cwd: string, argv: string[], env: Record<string, string> = {}) {
  const result = Bun.spawnSync(argv, { cwd, env: fixtureEnv(env), timeout: TIMEOUT_MS });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function git(cwd: string, ...args: string[]): void {
  const done = run(cwd, ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
  if (done.code !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`);
}

/** A checkout with an open run whose build-checks record names the implementer seat `build-1`. */
function openRun(entry: string[], host = "codex") {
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
  // AC-6: the gate starts outside any checkout and is pointed at the worker with --project.
  const opened = run(base, [...entry, "open", "--project", worker, "--ticket", ticket]);
  const id = /^opened run (.+)$/m.exec(opened.stdout)?.[1];
  if (id === undefined) throw new Error(`open failed: ${opened.stderr}`);
  const recorded = run(base, [
    ...entry,
    "record",
    "--project",
    worker,
    "--gate",
    "build-checks",
    "--class",
    "green",
    "--author-kind",
    "agent",
    "--host",
    host,
    "--seat-id",
    "build-1",
  ]);
  expect(recorded.code, recorded.stderr).toBe(0);
  return { base, worker, state, id };
}

async function verifyRun(cli: string, f: ReturnType<typeof openRun>) {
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
      cli,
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
    { cwd: f.base, env: fixtureEnv({ AK_RUNNER_WORKER_TOKEN: WORKER_TOKEN }), stdout: "pipe", stderr: "pipe" },
  );
  try {
    const reader = service.stdout.getReader();
    const first = await reader.read();
    const banner = first.done ? await new Response(service.stderr).text() : new TextDecoder().decode(first.value);
    expect(banner).toContain("listening on");
    const request = join(f.base, "request.json");
    writeFileSync(request, JSON.stringify({ run: f.id, check: "v-t1" }));
    return run(f.base, [cli, "runner", "call", "run-verify", "--socket", socket, "--json", request], {
      AK_RUNNER_TOKEN: WORKER_TOKEN,
    });
  } finally {
    service.kill();
    await service.exited;
  }
}

describe("the fixture's git", () => {
  test(
    "builds its scratch checkout whatever repository, config and hooks the caller's environment selects",
    () => {
      const decoy = processScratch("ak-bundle-decoy-");
      const hooks = join(decoy, "hooks");
      mkdirSync(hooks);
      writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const hostile = join(decoy, "gitconfig");
      writeFileSync(hostile, `[core]\n\thooksPath = ${hooks}\n[commit]\n\tgpgsign = true\n`);
      git(decoy, "init", "-q", "-b", "main");
      git(decoy, "commit", "-q", "--allow-empty", "-m", "decoy");
      const before = run(decoy, ["git", "rev-parse", "HEAD"]).stdout;
      // What a git hook exports to its children, plus a caller config that signs and runs hooks.
      const selected = { GIT_DIR: join(decoy, ".git"), GIT_WORK_TREE: decoy, GIT_CONFIG_GLOBAL: hostile };
      callerEnv = { ...process.env, ...selected };
      let built: ReturnType<typeof openRun> | undefined;
      try {
        built = openRun(["node", gate]);
      } finally {
        callerEnv = process.env;
      }
      expect(run(decoy, ["git", "rev-parse", "HEAD"]).stdout).toBe(before);
      expect(run(built.worker, ["git", "log", "--format=%s"]).stdout).toBe("change\ninit\n");
    },
    TIMEOUT_MS,
  );
});

describe("the built bundle, run from outside a checkout", () => {
  test(
    "bin/ak runner reads the bundle's policy and the seats bin/ak-gate.mjs recorded",
    async () => {
      const f = openRun(["node", gate]);
      const verified = await verifyRun(ak, f);
      expect(verified.code, verified.stderr).toBe(0);
      expect(verified.stdout).toContain("passed");
      // build-checks and verify both count, so the only refusals left are the review gates not asked about.
      const checked = run(f.base, ["node", gate, "check", "--project", f.worker, "--gates", "build-checks,verify"]);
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

  test(
    "bin/ak firstmate preflight checks its own bundle only for the host that bundle was built for",
    () => {
      const f = openRun(["node", gate]);
      const home = join(f.base, "fm");
      mkdirSync(join(home, "bin"), { recursive: true });
      for (const name of ["fm-brief.sh", "fm-spawn.sh", "fm-tasks-axi.sh"]) writeFileSync(join(home, "bin", name), "");
      const preflight = (kit: string, host: string) =>
        run(f.base, [
          join(kit, "bin", "ak"),
          "firstmate",
          "preflight",
          "--fm-home",
          home,
          "--project",
          f.worker,
          "--host",
          host,
        ]);

      // A Claude Code bundle is not a Codex bundle, so it is refused rather than reported on as one.
      const wrong = preflight(bundle, "codex");
      expect(wrong.code, wrong.stdout + wrong.stderr).toBe(2);
      expect(wrong.stdout).toBe("");
      expect(wrong.stderr).toContain("built for claude-code, not codex");
      expect(wrong.stderr).toContain("--bundle-dir");

      // With no build record the bundle's host is unknown, and unknown is refused, not assumed.
      const unrecorded = join(processScratch("ak-bundle-unrecorded-"), "bundle");
      cpSync(bundle, unrecorded, { recursive: true });
      rmSync(join(unrecorded, ".claude-plugin", "ak.json"));
      const unknown = preflight(unrecorded, "claude-code");
      expect(unknown.code, unknown.stdout + unknown.stderr).toBe(2);
      expect(unknown.stdout).toBe("");
      expect(unknown.stderr).toContain("has no build record naming its host");
    },
    TIMEOUT_MS,
  );
});

describe("the built bundle's legacy preflight", () => {
  test(
    "bin/ak firstmate preflight --legacy-patched runs its own checks against its dist/<host> default",
    () => {
      const f = openRun(["node", gate]);
      const home = join(f.base, "fm");
      mkdirSync(home, { recursive: true });
      // The matching host and the other host: neither is refused, and both look under dist/<host>.
      for (const host of ["claude-code", "codex"]) {
        const result = run(f.base, [
          ak,
          "firstmate",
          "preflight",
          "--legacy-patched",
          "--json",
          "--fm-home",
          home,
          "--project",
          f.worker,
          "--host",
          host,
        ]);
        expect(`${host}:${result.code}`, result.stderr).toBe(`${host}:1`);
        // The legacy result as JSON, with the patch check and the skill-bundle check against dist/<host>.
        expect(() => {
          JSON.parse(result.stdout);
        }, result.stdout).not.toThrow();
        expect(result.stdout).toContain('"id": "patch-applied"');
        expect(result.stdout).toContain(`"detail": "${join(bundle, "dist", host)} is missing`);
      }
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
      for (const dir of ["src", "schemas"]) copyWritable(join(REPO, dir), join(tree, dir));
      linkDependencies(tree);
      const checked = run(f.worker, [
        process.execPath,
        join(tree, "src", "lifecycle", "gate.ts"),
        "check",
        "--gates",
        "build-checks",
      ]);
      expect(checked.code).not.toBe(0);
      expect(checked.stderr).toContain(
        `cannot read the adapter list: no adapter directory at ${join(tree, "adapters")}`,
      );
    },
    TIMEOUT_MS,
  );

  test(
    "the packaged gate reports the missing adapter directory when its embedded list is empty",
    () => {
      const f = openRun(["node", gate]);
      // Keep the fallback lookup two levels above the script inside this fixture.
      const installed = processScratch("ak-gate-no-embedded-");
      const brokenGate = join(installed, "bundle", "bin", "ak-gate.mjs");
      const script = readFileSync(gate, "utf8");
      const broken = script.replace(/var BUNDLED_ADAPTER_IDS=\[[^\]]+\]/, "var BUNDLED_ADAPTER_IDS=[]");
      expect(broken !== script, "failed to clear BUNDLED_ADAPTER_IDS in ak-gate.mjs").toBe(true);
      mkdirSync(dirname(brokenGate), { recursive: true });
      writeFileSync(brokenGate, broken);

      const checked = run(f.worker, ["node", brokenGate, "check", "--gates", "build-checks"]);
      expect(checked.code).not.toBe(0);
      expect(checked.stderr).toContain(
        `cannot read the adapter list: no adapter directory at ${join(installed, "adapters")}`,
      );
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

  /**
   * The source tree with src/lifecycle reached through a link to a directory with another name, so
   * the bundler names gate.ts by its target and a path-matched hook does not fire. Only src/ is
   * copied; every other top-level entry is a link, which keeps the fixture small.
   */
  function linkedTree(): string {
    const tree = processScratch("ak-gate-linked-");
    const skip = new Set(["src", ".git", "node_modules", "dist", ".donors", ".work", "research"]);
    for (const name of readdirSync(REPO)) if (!skip.has(name)) symlinkSync(join(REPO, name), join(tree, name));
    linkDependencies(tree);
    copyWritable(join(REPO, "src"), join(tree, "src"));
    renameSync(join(tree, "src", "lifecycle"), join(tree, "src", "gate-impl"));
    symlinkSync(join(tree, "src", "gate-impl"), join(tree, "src", "lifecycle"));
    return tree;
  }

  for (const [kind, entry] of [
    ["gate", ["src", "lifecycle", "gate.ts"]],
    ["maintenance", ["src", "maintenance", "cli.ts"]],
  ] as const) {
    test(
      `fails a ${kind} build whose gate source the substitution hook did not match`,
      () => {
        const tree = linkedTree();
        const ids = JSON.stringify(["claude-code"]);
        const built = run(tree, [
          process.execPath,
          builder,
          join(tree, ...entry),
          join(tree, `${kind}.mjs`),
          ids,
          kind,
        ]);
        expect(built.code).not.toBe(0);
        expect(built.stderr).toContain("substitution never ran");
      },
      TIMEOUT_MS,
    );
  }
});

describe("the verification validator a bundled program carries", () => {
  const builder = join(REPO, "src", "lifecycle", "build-gate.ts");

  /**
   * The source tree with only src/lifecycle/verification-schema.ts linked to the same file in a sibling
   * directory, so the bundler names it by its target and the path-matched validator hook does not fire.
   */
  /** A source tree whose verification module is a link to `src/schema-impl/<target>`. */
  function linkedValidatorTree(target: string): string {
    const tree = processScratch("ak-validator-linked-");
    const skip = new Set(["src", ".git", "node_modules", "dist", ".donors", ".work", "research"]);
    for (const name of readdirSync(REPO)) if (!skip.has(name)) symlinkSync(join(REPO, name), join(tree, name));
    linkDependencies(tree);
    copyWritable(join(REPO, "src"), join(tree, "src"));
    mkdirSync(join(tree, "src", "schema-impl"));
    renameSync(join(tree, "src", "lifecycle", "verification-schema.ts"), join(tree, "src", "schema-impl", target));
    symlinkSync(join(tree, "src", "schema-impl", target), join(tree, "src", "lifecycle", "verification-schema.ts"));
    return tree;
  }

  for (const [kind, entry, target] of [
    ["gate", ["src", "lifecycle", "gate.ts"], "verification-schema.ts"],
    ["maintenance", ["src", "maintenance", "cli.ts"], "verification-schema.ts"],
    ["gate", ["src", "lifecycle", "gate.ts"], "schema-loader.ts"],
    ["maintenance", ["src", "maintenance", "cli.ts"], "schema-loader.ts"],
  ] as const) {
    test(
      `fails a ${kind} build whose verification module links to ${target} without the standalone validator`,
      () => {
        const tree = linkedValidatorTree(target);
        const built = run(tree, [
          process.execPath,
          builder,
          join(tree, ...entry),
          join(tree, `${kind}.mjs`),
          JSON.stringify(["claude-code"]),
          kind,
        ]);
        expect(built.code, built.stderr).not.toBe(0);
        expect(built.stderr).toContain("verification validator substitution never ran");
      },
      TIMEOUT_MS,
    );
  }
});

describe("the adapter list a build embeds", () => {
  test(
    "bin/ak and bin/ak-gate.mjs accept a new host only after rebuilding the same root",
    async () => {
      const tree = processScratch("ak-adapter-list-");
      const skip = new Set(["adapters", ".git", "node_modules", "dist", ".donors", ".work", "research"]);
      for (const name of readdirSync(REPO)) if (!skip.has(name)) symlinkSync(join(REPO, name), join(tree, name));
      linkDependencies(tree);
      copyWritable(join(REPO, "adapters"), join(tree, "adapters"));
      const plan = () => {
        const { catalog } = loadCatalog(tree);
        if (catalog === null) throw new Error("no catalog");
        const files = planBundle({ root: tree, catalog }, "claude-code", {}).files;
        const installed = processScratch("ak-adapter-installed-");
        for (const file of files.values()) {
          const path = join(installed, file.path);
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, file.contents);
          if (isExecutable(file)) chmodSync(path, 0o755);
        }
        return { cli: join(installed, "bin", "ak"), gate: join(installed, "bin", "ak-gate.mjs") };
      };
      const first = plan();
      const known = openRun(["node", first.gate]);
      const ordinary = await verifyRun(first.cli, known);
      expect(ordinary.code, ordinary.stderr).toBe(0);
      expect(ordinary.stdout).toContain("passed");
      const unknown = run(known.base, [
        "node",
        first.gate,
        "record",
        "--project",
        known.worker,
        "--gate",
        "build-checks",
        "--class",
        "green",
        "--author-kind",
        "agent",
        "--host",
        "zz-probe",
        "--seat-id",
        "build-1",
      ]);
      expect(unknown.code, unknown.stderr).toBe(2);
      expect(unknown.stderr).toContain("--host must be one of");
      mkdirSync(join(tree, "adapters", "zz-probe"));
      const second = plan();
      const added = openRun(["node", second.gate], "zz-probe");
      const stale = await verifyRun(first.cli, added);
      expect(stale.code, stale.stdout + stale.stderr).not.toBe(0);
      expect(stale.stdout + stale.stderr).toContain(
        `no build-checks record of run ${added.id} names an implementer seat`,
      );
      const refreshed = await verifyRun(second.cli, added);
      expect(refreshed.code, refreshed.stderr).toBe(0);
      expect(refreshed.stdout).toContain("passed");
    },
    // Two builds and three service-backed verifier calls share this parent deadline.
    3 * TIMEOUT_MS,
  );
});

/** A minimal tree: planBundle reports issues for what it lacks, and these tests read only its files. */
const MINIMAL_CATALOG = `schema_version: 1
package:
  id: ak
  name: agent-kit
  version: 0.1.0
  namespace: "/ak:"
  default_profile: core
  description: A minimal fixture.
  author: agent-kit maintainers
  license: MIT
skills:
  - id: autopilot
    status: authored
    invocation: M
    profiles: [core]
adapters:
  - id: claude-code
    status: authored
profiles:
  - id: core
    status: authored
`;
const TABLE = readFileSync(join(REPO, "adapters", "claude-code", "CONTRACT.md"), "utf8");

// `skill` is the one skill the fixture emits. autopilot is the default; a CLI-only case passes another id
// so that autopilot's own policy requirement cannot mask the check bin/ak makes.
function minimalPlan(files: Record<string, string>, edit: (root: string) => void = () => {}, skill = "autopilot") {
  const root = makeTree({
    "catalog.yaml": MINIMAL_CATALOG.replace("- id: autopilot", `- id: ${skill}`),
    [`skills/${skill}/SKILL.md`]: `---\nname: ${skill}\ndescription: Use when asked.\n---\n\nPlain body.\n`,
    [`skills/${skill}/skill.yaml`]: `id: ${skill}\nversion: 0.1.0\ninvocation: M\n`,
    "profiles/core.yaml": `id: core\nskills: [${skill}]\n`,
    "policies/invocation.yaml": "schema_version: 1\n",
    "adapters/claude-code/CONTRACT.md": TABLE,
    ...files,
  });
  edit(root);
  const { catalog } = loadCatalog(root);
  if (catalog === null) throw new Error("fixture has no catalog");
  return planBundle({ root, catalog }, "claude-code", {});
}

describe("what a bundle ships for what reads it at run time", () => {
  test("an autopilot bundle without bin/ak still ships the invocation policy a runner reads", () => {
    const plan = minimalPlan({});
    expect(plan.files.has("bin/ak")).toBe(false);
    expect(plan.files.has("skills/autopilot/SKILL.md")).toBe(true);
    expect(plan.files.has("policies/invocation.yaml")).toBe(true);
  });

  test(
    "every host that ships bin/ak ships the policy and capability table it reads",
    () => {
      const { catalog } = loadCatalog(REPO);
      if (catalog === null) throw new Error("no catalog");
      for (const host of HOST_IDS) {
        const plan = planBundle({ root: packagingRoot(), catalog }, host, {});
        expect(`${host}:${plan.files.has(relocateForHost(host, "bin/ak"))}`).toBe(`${host}:true`);
        for (const path of ["policies/invocation.yaml", "adapters/claude-code/CONTRACT.md"])
          expect(`${host}:${path}:${plan.files.has(relocateForHost(host, path))}`).toBe(`${host}:${path}:true`);
      }
    },
    TIMEOUT_MS,
  );

  test(
    "bin/ak that ships without its capability table fails the build",
    () => {
      const cli = { "src/maintenance/cli.ts": 'console.log("ok");\n' };
      const outside = makeTree({ "CONTRACT.md": TABLE });
      const linked = minimalPlan(cli, (root) => {
        rmSync(join(root, "adapters/claude-code/CONTRACT.md"));
        symlinkSync(join(outside, "CONTRACT.md"), join(root, "adapters/claude-code/CONTRACT.md"));
      });
      expect(linked.files.has("bin/ak")).toBe(true);
      expectError(linked.issues, "packaging.capability-table-unshipped", "adapters/claude-code/CONTRACT.md");
      const absent = minimalPlan(cli, (root) => rmSync(join(root, "adapters/claude-code/CONTRACT.md")));
      expectError(absent.issues, "packaging.capability-table-unshipped", "adapters/claude-code/CONTRACT.md");
      const clean = minimalPlan(cli);
      expect(clean.issues.some((issue) => issue.rule === "packaging.capability-table-unshipped")).toBe(false);
    },
    TIMEOUT_MS,
  );

  // Both readers of the policy, bin/ak and an autopilot runner, and both ways to lose it: absent, or a
  // link out of policies/ that validation follows and the copy does not. Each case has one reader
  // only: the bin/ak case emits no autopilot, so autopilot's requirement cannot mask bin/ak's.
  for (const [reader, cli, skill, binAk] of [
    [
      "a CLI-only bundle with bin/ak and no autopilot",
      { "src/maintenance/cli.ts": 'console.log("ok");\n' },
      "demo",
      true,
    ],
    ["an autopilot bundle without bin/ak", {}, "autopilot", false],
  ] as const) {
    test(`${reader} fails the build when the invocation policy cannot ship`, () => {
      const outside = makeTree({ "invocation.yaml": "schema_version: 1\n" });
      const linked = minimalPlan(
        cli,
        (root) => {
          rmSync(join(root, "policies/invocation.yaml"));
          symlinkSync(join(outside, "invocation.yaml"), join(root, "policies/invocation.yaml"));
        },
        skill,
      );
      expect(linked.files.has("bin/ak")).toBe(binAk);
      expect(linked.files.has("skills/autopilot/SKILL.md")).toBe(!binAk);
      expect(linked.files.has("policies/invocation.yaml")).toBe(false);
      expectError(linked.issues, "packaging.invocation-policy-unshipped", "policies/invocation.yaml");
      const absent = minimalPlan(cli, (root) => rmSync(join(root, "policies/invocation.yaml")), skill);
      expectError(absent.issues, "packaging.invocation-policy-unshipped", "policies/invocation.yaml");
      const clean = minimalPlan(cli, () => {}, skill);
      expect(clean.issues.some((issue) => issue.rule === "packaging.invocation-policy-unshipped")).toBe(false);
    });
  }
});
