/**
 * Cohort-scoped activation, `ak rollback` and Codex plugin cache drift.
 *
 * Every fixture home is laid out the way the hosts lay it out (verified with
 * isolated homes, `docs/decisions/0020-cohort-activation-and-rollback.md`):
 * the plugin under `plugins/cache/agent-kit/ak/<version>/`, Claude Code's
 * enablement in `settings.json` and its install record in
 * `plugins/installed_plugins.json`, Codex's enablement and local marketplace
 * in `config.toml`. Assertions read those files raw and compare them with the
 * literal bytes the fixture wrote, never through the module's own readers, so
 * a restore that does nothing, or writes the wrong thing, fails here.
 */
import { describe, expect, spyOn, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { pointLink, writeAtomic } from "../../src/activation/tree.ts";
import { runActivation, runRollback } from "../../src/activation/cli.ts";
import { verifyGeneration } from "../../src/activation/generation.ts";
import { setCodexEnabled } from "../../src/activation/hosts.ts";
import {
  parseJsonAs,
  parseTomlAs,
  validClaudeSettings,
  validCodexConfig,
  validJsonObject,
} from "../../src/activation/json.ts";
import { listGenerations, sessionActive, stateDir } from "../../src/activation/state.ts";
import { runCli } from "../../src/cli.ts";
import { runLearn } from "../../src/learn/cli.ts";
import { processScratch } from "../helpers/process-tmp.ts";

interface DriftReport {
  drift: boolean;
  findings: { kind: string; detail: string }[];
}
const validDriftReport = new Ajv2020({ strict: false }).compile<DriftReport>({
  type: "object",
  required: ["drift", "findings"],
  properties: {
    drift: { type: "boolean" },
    findings: {
      type: "array",
      items: {
        type: "object",
        required: ["kind", "detail"],
        properties: { kind: { type: "string" }, detail: { type: "string" } },
      },
    },
  },
});

const posixOnly = process.platform === "win32" ? test.skip : test;

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) }, out, err };
}

interface World {
  root: string;
  env: NodeJS.ProcessEnv;
  activation: (...argv: string[]) => { code: number; out: string; err: string };
  rollback: (...argv: string[]) => { code: number; out: string; err: string };
}

function world(): World {
  const root = processScratch("ak-activation-");
  const env = { ...process.env, AK_ACTIVATION_DIR: join(root, "state") };
  const call =
    (fn: typeof runActivation) =>
    (...argv: string[]) => {
      const c = capture();
      const code = fn(argv, { io: c.io, env, now: () => new Date("2026-12-18T12:00:00Z") });
      return { code, out: c.out.join("\n"), err: c.err.join("\n") };
    };
  return { root, env, activation: call(runActivation), rollback: call(runRollback) };
}

/** A bundle as `ak build` writes it, reduced to the files the checks read. */
function bundle(dir: string, version: string, body: string): string {
  mkdirSync(join(dir, ".codex-plugin"), { recursive: true });
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
  mkdirSync(join(dir, "skills", "scout"), { recursive: true });
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, ".codex-plugin", "plugin.json"), `{"name":"ak","version":"${version}"}\n`);
  writeFileSync(join(dir, ".claude-plugin", "plugin.json"), `{"name":"ak","version":"${version}"}\n`);
  writeFileSync(join(dir, "skills", "scout", "SKILL.md"), body);
  writeFileSync(join(dir, "bin", "ak"), `#!/bin/sh\necho ${version}\n`);
  return dir;
}

function copyDir(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const source = join(from, name);
    if (lstatSync(source).isDirectory()) copyDir(source, join(to, name));
    else writeFileSync(join(to, name), readFileSync(source));
  }
}

const CODEX_OTHER = [
  `[projects."/work/repo"]`,
  `trust_level = "trusted"`,
  ``,
  `[hooks.state."/home/u/.codex/hooks.json:stop:0:0"]`,
  `enabled = true`,
  `trusted_hash = "sha256:00ff"`,
  ``,
  `[plugins."github@openai-curated"]`,
  `enabled = true`,
].join("\n");

/** What `codex plugin marketplace add <bundle>` and `codex plugin add ak@agent-kit` leave. */
function installCodex(home: string, source: string, version: string): void {
  copyDir(source, join(home, "plugins", "cache", "agent-kit", "ak", version));
  writeFileSync(
    join(home, "config.toml"),
    `${CODEX_OTHER}\n\n[marketplaces.agent-kit]\nsource_type = "local"\nsource = '${source}'\n\n[plugins."ak@agent-kit"]\nenabled = true\n`,
  );
}

function installedJson(home: string, version: string): string {
  const path = join(home, "plugins", "cache", "agent-kit", "ak", version);
  return `${JSON.stringify({ version: 2, plugins: { "ak@agent-kit": [{ scope: "user", installPath: path, version }], "other@x": [{ scope: "user", version: "1.0.0" }] } }, null, 2)}\n`;
}

/** What `claude plugin marketplace add <bundle>` and `claude plugin install ak@agent-kit` leave. */
function installClaude(home: string, source: string, version: string): void {
  copyDir(source, join(home, "plugins", "cache", "agent-kit", "ak", version));
  writeFileSync(
    join(home, "settings.json"),
    `${JSON.stringify({ model: "kept", enabledPlugins: { "ak@agent-kit": true, "other@x": true } }, null, 2)}\n`,
  );
  writeFileSync(join(home, "plugins", "installed_plugins.json"), installedJson(home, version));
}

/** Every file under `dir`, path -> bytes, read without the module under test. */
interface FileMap {
  [path: string]: string;
}

function snapshotFiles(dir: string): FileMap {
  const files: FileMap = {};
  Object.setPrototypeOf(files, null);
  const walk = (at: string, prefix: string) => {
    for (const name of readdirSync(at).toSorted()) {
      const full = join(at, name);
      const rel = `${prefix}${name}`;
      if (lstatSync(full).isSymbolicLink()) files[rel] = `link:${readlinkSync(full)}`;
      else if (lstatSync(full).isDirectory()) walk(full, `${rel}/`);
      else files[rel] = readFileSync(full, "latin1");
    }
  };
  walk(dir, "");
  return files;
}

/** The shape checks only; the reads are the test's own. */
const claudeEnabled = (home: string): boolean | undefined =>
  parseJsonAs(readFileSync(join(home, "settings.json"), "utf8"), validClaudeSettings)?.enabledPlugins?.["ak@agent-kit"];
const codexEnabled = (home: string): boolean | undefined =>
  parseTomlAs(readFileSync(join(home, "config.toml"), "utf8"), validCodexConfig)?.plugins?.["ak@agent-kit"]?.enabled;
const cacheVersions = (home: string): string[] =>
  readdirSync(join(home, "plugins", "cache", "agent-kit", "ak")).toSorted();

/** Two Claude Code homes and two Codex homes on 0.1.168; `canary` holds the first of each. */
function twoCohorts(w: World) {
  const v1 = bundle(join(w.root, "dist-168"), "0.1.168", "scout v1\n");
  const homes = {
    canaryClaude: join(w.root, "canary", ".claude"),
    canaryCodex: join(w.root, "canary", ".codex"),
    otherClaude: join(w.root, "other", ".claude"),
    otherCodex: join(w.root, "other", ".codex"),
  };
  installClaude(homes.canaryClaude, v1, "0.1.168");
  installCodex(homes.canaryCodex, v1, "0.1.168");
  installClaude(homes.otherClaude, v1, "0.1.168");
  installCodex(homes.otherCodex, v1, "0.1.168");
  expect(
    w.activation("cohort", "add", "canary", "--claude", homes.canaryClaude, "--codex", homes.canaryCodex).code,
  ).toBe(0);
  expect(w.activation("cohort", "add", "rest", "--claude", homes.otherClaude, "--codex", homes.otherCodex).code).toBe(
    0,
  );
  return { v1, homes };
}

describe("cohort-scoped activation", () => {
  test("a temporarily missing home cannot leave a destructive snapshot for rollback", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    const home = homes.canaryCodex;
    const before = snapshotFiles(home);
    const offline = join(w.root, "offline");
    renameSync(home, offline);
    const snapshot = w.activation("snapshot", "canary");
    expect(snapshot.code).toBe(1);
    expect(snapshot.err).toContain(home);
    expect(existsSync(join(w.root, "state", "generations", "canary"))).toBe(false);
    renameSync(offline, home);
    expect(w.rollback("canary").err).toContain("no unrestored generation");
    expect(snapshotFiles(home)).toEqual(before);
  });

  test("a regular file cannot stand in for a registered home", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    expect(w.activation("snapshot", "canary").code).toBe(0);
    renameSync(homes.canaryClaude, join(w.root, "offline"));
    writeFileSync(homes.canaryClaude, "keep");
    for (const verb of ["snapshot", "on", "off", "rollback"]) {
      const result = verb === "rollback" ? w.rollback("canary") : w.activation(verb, "canary");
      expect(result.code).toBe(1);
      expect(result.err).toContain(homes.canaryClaude);
    }
    expect(readFileSync(homes.canaryClaude, "utf8")).toBe("keep");
    expect(codexEnabled(homes.canaryCodex)).toBe(true);
  });

  test("a blocked named-file path cannot be saved as absent", () => {
    const w = world();
    const home = join(w.root, "host");
    mkdirSync(home);
    const parent = join(w.root, "blocked");
    expect(w.activation("cohort", "add", "unit", "--codex", home, "--file", join(parent, "env")).code).toBe(0);
    writeFileSync(parent, "blocked");
    expect(w.activation("snapshot", "unit").code).toBe(1);
    expect(existsSync(join(w.root, "state", "generations", "unit", "000001"))).toBe(false);
  });

  posixOnly("new host records start private", () => {
    const w = world();
    const home = join(w.root, "host");
    mkdirSync(home);
    expect(w.activation("cohort", "add", "unit", "--codex", home).code).toBe(0);
    expect(w.activation("off", "unit").code).toBe(0);
    expect(statSync(join(home, "config.toml")).mode & 0o777).toBe(0o600);
  });

  test("a failed Codex readback reports failed reversion and still restores earlier members", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    expect(w.activation("off", "canary").code).toBe(0);
    rmSync(join(homes.canaryCodex, "plugins"), { recursive: true });
    const config = join(homes.canaryCodex, "config.toml");
    const errors: string[] = [];
    const code = runActivation(["on", "canary"], {
      env: w.env,
      io: {
        out: capture().io.out,
        err: (line) => {
          if (line.startsWith("WARN")) writeFileSync(config, "marketplaces = 42\n");
          errors.push(line);
        },
      },
    });
    expect(code).toBe(1);
    expect(readFileSync(config, "utf8")).toContain("enabled = false");
    expect(errors.join("\n")).toContain(`failed to revert ${homes.canaryCodex}`);
    expect(claudeEnabled(homes.canaryClaude)).toBe(false);
  });

  posixOnly("rollback refuses a saved executable that lost execute permission", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    const executable = join("0.1.168", "bin", "ak");
    const live = join(homes.canaryClaude, "plugins", "cache", "agent-kit", "ak", executable);
    chmodSync(live, 0o755);
    expect(w.activation("snapshot", "canary").code).toBe(0);
    chmodSync(join(w.root, "state", "generations", "canary", "000001", "cache-0", executable), 0o644);
    writeFileSync(live, "upgrade");
    const result = w.rollback("canary");
    expect(result.code).toBe(1);
    expect(result.err).toContain("saved backup does not verify");
    expect(readFileSync(live, "utf8")).toBe("upgrade");
  });

  test("off and on change only the cohort's homes, and only the ak record in them", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    const others = { claude: snapshotFiles(homes.otherClaude), codex: snapshotFiles(homes.otherCodex) };
    const canaryConfig = readFileSync(join(homes.canaryCodex, "config.toml"), "utf8");
    const canaryCache = snapshotFiles(join(homes.canaryCodex, "plugins"));

    const off = w.activation("off", "canary");
    expect(off.code).toBe(0);
    expect(claudeEnabled(homes.canaryClaude)).toBe(false);
    expect(codexEnabled(homes.canaryCodex)).toBe(false);
    // The other cohort's homes are byte-for-byte as they were.
    expect(snapshotFiles(homes.otherClaude)).toEqual(others.claude);
    expect(snapshotFiles(homes.otherCodex)).toEqual(others.codex);
    // Inside the cohort, one line of config.toml changed and the cache did not.
    expect(readFileSync(join(homes.canaryCodex, "config.toml"), "utf8")).toBe(
      canaryConfig.replace(`[plugins."ak@agent-kit"]\nenabled = true`, `[plugins."ak@agent-kit"]\nenabled = false`),
    );
    expect(snapshotFiles(join(homes.canaryCodex, "plugins"))).toEqual(canaryCache);
    expect(parseJsonAs(readFileSync(join(homes.canaryClaude, "settings.json"), "utf8"), validJsonObject)).toEqual({
      model: "kept",
      enabledPlugins: { "ak@agent-kit": false, "other@x": true },
    });

    expect(w.activation("on", "canary").code).toBe(0);
    expect(claudeEnabled(homes.canaryClaude)).toBe(true);
    expect(codexEnabled(homes.canaryCodex)).toBe(true);
    expect(snapshotFiles(homes.otherCodex)).toEqual(others.codex);
  });

  test("a home already in one cohort cannot join another", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    const before = readFileSync(join(w.root, "state", "cohorts.json"), "utf8");
    const clash = w.activation("cohort", "add", "late", "--codex", homes.canaryCodex);
    expect(clash.code).toBe(1);
    expect(clash.err).toContain("already belongs to cohort canary");
    expect(readFileSync(join(w.root, "state", "cohorts.json"), "utf8")).toBe(before);
  });

  test("an unreadable member file changes nothing in any member and saves no generation", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    writeFileSync(join(homes.canaryClaude, "settings.json"), "{ not json");
    const codexBefore = readFileSync(join(homes.canaryCodex, "config.toml"), "utf8");
    const off = w.activation("off", "canary");
    expect(off.code).toBe(1);
    expect(off.err).toContain("settings.json is not valid JSON of the expected shape; nothing was changed");
    expect(readFileSync(join(homes.canaryCodex, "config.toml"), "utf8")).toBe(codexBefore);
    expect(existsSync(join(w.root, "state", "generations", "canary"))).toBe(false);
  });

  test("a member record file that cannot be read is named, not thrown, and nothing changes", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    const settings = join(homes.canaryClaude, "settings.json");
    rmSync(settings);
    mkdirSync(settings);
    const codexBefore = readFileSync(join(homes.canaryCodex, "config.toml"), "utf8");
    const off = w.activation("off", "canary");
    expect(off.code).toBe(1);
    expect(off.err).toContain(`${settings} cannot be read`);
    expect(off.err).toContain("nothing was changed");
    expect(readFileSync(join(homes.canaryCodex, "config.toml"), "utf8")).toBe(codexBefore);
    expect(existsSync(join(w.root, "state", "generations", "canary"))).toBe(false);
  });

  test("an ak table this tool cannot edit is refused before any write", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    const config = join(homes.canaryCodex, "config.toml");
    const inline = `[plugins]\n"ak@agent-kit" = { enabled = true }\n\n${CODEX_OTHER}\n`;
    writeFileSync(config, inline);
    const off = w.activation("off", "canary");
    expect(off.code).toBe(1);
    expect(off.err).toContain(`${config} has an ak table this tool cannot edit; nothing was changed`);
    expect(readFileSync(config, "utf8")).toBe(inline);
    expect(claudeEnabled(homes.canaryClaude)).toBe(true);
  });

  test("a cohort name that is an Object.prototype member names no cohort", () => {
    const w = world();
    twoCohorts(w);
    const before = readFileSync(join(w.root, "state", "cohorts.json"), "utf8");
    for (const name of ["constructor", "toString", "hasOwnProperty"]) {
      expect(sessionActive({ ...w.env, AK_COHORT: name })).toEqual({
        active: false,
        reason: `AK_COHORT=${name} names no cohort`,
      });
      for (const run of [w.activation("on", name), w.activation("status", name), w.rollback(name)]) {
        expect(run.code).toBe(1);
        expect(run.err).toContain(`no cohort named ${name}`);
      }
    }
    expect(readFileSync(join(w.root, "state", "cohorts.json"), "utf8")).toBe(before);
    expect(w.activation("cohort", "add", "constructor", "--claude", join(w.root, "fresh", ".claude")).code).toBe(0);
    expect(sessionActive({ ...w.env, AK_COHORT: "constructor" })).toEqual({ active: true });
  });

  test("a session tagged with an off cohort runs no learning hook; untagged and on sessions do", async () => {
    const w = world();
    twoCohorts(w);
    expect(sessionActive({ ...w.env, AK_COHORT: "canary" })).toEqual({ active: true });
    expect(w.activation("off", "canary").code).toBe(0);
    expect(sessionActive({ ...w.env, AK_COHORT: "canary" })).toEqual({ active: false, reason: "cohort canary is off" });
    expect(sessionActive({ ...w.env, AK_COHORT: "rest" })).toEqual({ active: true });
    expect(sessionActive({ ...w.env, AK_COHORT: "nobody" }).active).toBe(false);
    expect(sessionActive({ ...w.env, AK_COHORT: undefined })).toEqual({ active: true });

    const c = capture();
    const code = await runLearn(["hook", "session-start"], {
      cwd: w.root,
      io: c.io,
      env: { ...w.env, AK_COHORT: "canary" },
      stdin: "{}",
    });
    expect(code).toBe(0);
    expect(c.out).toEqual([]);
    expect(c.err).toEqual(["ak learn hook: skipped; cohort canary is off"]);
  });
});

/** A cohort on 0.1.168 with a runtime link and its wrapper, snapshotted, then upgraded to 0.1.169. */
function upgraded() {
  const w = world();
  const { v1, homes } = twoCohorts(w);
  const share = join(w.root, "share", "ak-learn");
  mkdirSync(join(share, "runtime-aaaa1111", "src"), { recursive: true });
  mkdirSync(join(share, "runtime-bbbb2222", "src"), { recursive: true });
  symlinkSync("runtime-aaaa1111", join(share, "runtime"));
  const wrapper = join(share, "ak");
  writeFileSync(wrapper, '#!/bin/sh\nexport AK_LEARN_HOLDOUT_PERCENT=0\nexec bun runtime/src/cli.ts "$@"\n');
  chmodSync(wrapper, 0o755);
  const runtimeHome = join(w.root, "rt", ".claude");
  installClaude(runtimeHome, v1, "0.1.168");
  expect(
    w.activation("cohort", "add", "m4", "--claude", runtimeHome, "--runtime", join(share, "runtime"), "--file", wrapper)
      .code,
  ).toBe(0);
  const before = {
    canaryClaude: snapshotFiles(homes.canaryClaude),
    canaryCodex: snapshotFiles(homes.canaryCodex),
    other: snapshotFiles(homes.otherCodex),
  };
  expect(w.activation("snapshot", "canary").code).toBe(0);
  expect(w.activation("snapshot", "m4").code).toBe(0);

  // The upgrade a host performs: a new version directory, the old one removed, records moved on.
  const v2 = bundle(join(w.root, "dist-169"), "0.1.169", "scout v2\n");
  for (const home of [homes.canaryClaude, homes.canaryCodex, runtimeHome]) {
    rmSync(join(home, "plugins", "cache", "agent-kit", "ak", "0.1.168"), { recursive: true });
    copyDir(v2, join(home, "plugins", "cache", "agent-kit", "ak", "0.1.169"));
  }
  writeFileSync(
    join(homes.canaryClaude, "plugins", "installed_plugins.json"),
    installedJson(homes.canaryClaude, "0.1.169"),
  );
  rmSync(join(share, "runtime"));
  symlinkSync("runtime-bbbb2222", join(share, "runtime"));
  writeFileSync(wrapper, '#!/bin/sh\nexec bun runtime/src/cli.ts "$@"\n');
  return { w, homes, share, wrapper, before, runtimeHome };
}

describe("ak rollback", () => {
  posixOnly("restores the previous plugin caches and install records, byte for byte", () => {
    const { w, homes, before } = upgraded();
    const done = w.rollback("canary");
    expect(done.err).toBe("");
    expect(done.code).toBe(0);
    expect(cacheVersions(homes.canaryClaude)).toEqual(["0.1.168"]);
    expect(cacheVersions(homes.canaryCodex)).toEqual(["0.1.168"]);
    expect(
      readFileSync(
        join(homes.canaryCodex, "plugins", "cache", "agent-kit", "ak", "0.1.168", "skills", "scout", "SKILL.md"),
        "utf8",
      ),
    ).toBe("scout v1\n");
    expect(
      readFileSync(join(homes.canaryClaude, "plugins", "cache", "agent-kit", "ak", "0.1.168", "bin", "ak"), "utf8"),
    ).toBe("#!/bin/sh\necho 0.1.168\n");
    expect(readFileSync(join(homes.canaryClaude, "plugins", "installed_plugins.json"), "utf8")).toBe(
      installedJson(homes.canaryClaude, "0.1.168"),
    );
    expect(snapshotFiles(homes.canaryClaude)).toEqual(before.canaryClaude);
    expect(snapshotFiles(homes.canaryCodex)).toEqual(before.canaryCodex);
    // No leftovers from the swap.
    expect(readdirSync(join(homes.canaryCodex, "plugins", "cache", "agent-kit"))).toEqual(["ak"]);
    // The other cohort was never on the path.
    expect(snapshotFiles(homes.otherCodex)).toEqual(before.other);
  });

  posixOnly("puts back a runtime link that was dangling when it was saved", () => {
    const w = world();
    const share = join(w.root, "share", "ak-learn");
    mkdirSync(join(share, "runtime-live"), { recursive: true });
    symlinkSync("runtime-gone", join(share, "runtime"));
    const home = join(w.root, ".claude");
    installClaude(home, bundle(join(w.root, "dist"), "0.1.168", "scout v1\n"), "0.1.168");
    expect(w.activation("cohort", "add", "rt", "--claude", home, "--runtime", join(share, "runtime")).code).toBe(0);
    expect(w.activation("snapshot", "rt").code).toBe(0);
    rmSync(join(share, "runtime"));
    symlinkSync("runtime-live", join(share, "runtime"));
    const done = w.rollback("rt");
    expect(done.err).toBe("");
    expect(done.code).toBe(0);
    expect(readlinkSync(join(share, "runtime"))).toBe("runtime-gone");
  });

  posixOnly("restores the previous runtime link and its wrapper, and leaves canary alone", () => {
    const { w, share, wrapper, homes, runtimeHome } = upgraded();
    const canary = snapshotFiles(homes.canaryCodex);
    const done = w.rollback("m4");
    expect(done.code).toBe(0);
    expect(readlinkSync(join(share, "runtime"))).toBe("runtime-aaaa1111");
    expect(readFileSync(wrapper, "utf8")).toBe(
      '#!/bin/sh\nexport AK_LEARN_HOLDOUT_PERCENT=0\nexec bun runtime/src/cli.ts "$@"\n',
    );
    expect(cacheVersions(runtimeHome)).toEqual(["0.1.168"]);
    // canary is still on the upgrade: rolling back m4 did not reach it.
    expect(snapshotFiles(homes.canaryCodex)).toEqual(canary);
    expect(cacheVersions(homes.canaryCodex)).toEqual(["0.1.169"]);
  });

  posixOnly("a generation is restored once; a second rollback has nothing to restore", () => {
    const { w } = upgraded();
    expect(w.rollback("canary").code).toBe(0);
    const again = w.rollback("canary");
    expect(again.code).toBe(1);
    expect(again.err).toContain("no unrestored generation");
    expect(w.rollback("canary", "--list").out).toContain("restored 2026-12-18T12:00:00.000Z");
  });

  posixOnly("a corrupted saved cache leaves the live cache intact, exits 1 and stays unrestored", () => {
    const { w, homes } = upgraded();
    // Damage the saved copy. The backup is verified before anything live is
    // touched, so the upgraded (v2) cache must survive the refusal whole.
    const liveBefore = snapshotFiles(homes.canaryCodex);
    const saved = join(w.root, "state", "generations", "canary", "000001");
    const index = readdirSync(saved)
      .filter((name) => name.startsWith("cache-"))
      .toSorted()[1];
    expect(index).toBeDefined();
    appendFileSync(join(saved, index ?? "", "0.1.168", "skills", "scout", "SKILL.md"), "tampered\n");
    const done = w.rollback("canary");
    expect(done.code).toBe(1);
    expect(done.err).toContain(
      `FAIL ${join(homes.canaryCodex, "plugins", "cache", "agent-kit", "ak")}: saved backup reads`,
    );
    expect(done.err).toContain("generation 1 saved backup does not verify; nothing was changed");
    expect(snapshotFiles(homes.canaryCodex)).toEqual(liveBefore);
    expect(cacheVersions(homes.canaryCodex)).toEqual(["0.1.169"]);
    expect(w.rollback("canary", "--list").out).toContain("not restored");
  });

  posixOnly("a wrapper directory blocks the whole restore and leaves the generation unrestored", () => {
    const { w, wrapper } = upgraded();
    rmSync(wrapper);
    mkdirSync(wrapper);
    writeFileSync(join(wrapper, "keep"), "x\n");
    const before = snapshotFiles(w.root);
    const done = w.rollback("m4");
    expect(done.code).toBe(1);
    expect(done.err).toContain(`${wrapper} is not a regular file`);
    expect(done.err).not.toContain("    at ");
    expect(snapshotFiles(w.root)).toEqual(before);
    expect(w.rollback("m4", "--list").out).toContain("not restored");
  });

  posixOnly("unreadable files fail readback and leave rollback unrestored", () => {
    if (process.getuid?.() === 0) return; // root reads a mode-000 file
    const { w, share, wrapper } = upgraded();
    const generation = listGenerations(join(w.root, "state"), "m4").at(-1);
    if (generation === undefined) throw new Error("missing m4 generation");
    chmodSync(wrapper, 0o000);
    chmodSync(share, 0o555);
    let done;
    try {
      expect(
        verifyGeneration(generation).some((problem) => problem.startsWith(`${wrapper}: could not read back:`)),
      ).toBe(true);
      done = w.rollback("m4");
    } finally {
      chmodSync(share, 0o755);
      chmodSync(wrapper, 0o644);
    }
    expect(done.code).toBe(1);
    expect(done.err).toContain(wrapper);
    expect(done.err).toContain("EACCES");
    expect(done.err).not.toContain("    at ");
    expect(w.rollback("m4", "--list").out).toContain("not restored");
  });

  posixOnly("restores the wrapper's mode, and keeps a 0600 host file at 0600 through off", () => {
    const { w, wrapper, homes } = upgraded();
    chmodSync(wrapper, 0o644);
    const done = w.rollback("m4");
    expect(done.code).toBe(0);
    expect(statSync(wrapper).mode & 0o777).toBe(0o755);
    chmodSync(join(homes.canaryCodex, "config.toml"), 0o600);
    chmodSync(join(homes.canaryClaude, "settings.json"), 0o600);
    expect(w.activation("off", "canary").code).toBe(0);
    expect(statSync(join(homes.canaryCodex, "config.toml")).mode & 0o777).toBe(0o600);
    expect(statSync(join(homes.canaryClaude, "settings.json")).mode & 0o777).toBe(0o600);
  });

  posixOnly(
    "refuses a symlinked host file rather than writing through it, and saves a 0600 --file copy at 0600",
    () => {
      const w = world();
      const { homes } = twoCohorts(w);
      const dotfiles = join(w.root, "dotfiles");
      mkdirSync(dotfiles, { recursive: true });
      const real = join(dotfiles, "config.toml");
      const config = join(homes.canaryCodex, "config.toml");
      writeFileSync(real, readFileSync(config));
      rmSync(config);
      symlinkSync(real, config);
      const dropIn = join(w.root, "unit.conf");
      writeFileSync(dropIn, "[Service]\nEnvironment=K=v\n");
      chmodSync(dropIn, 0o600);
      expect(w.activation("cohort", "add", "unit", "--claude", join(w.root, "rt"), "--file", dropIn).code).toBe(0);
      mkdirSync(join(w.root, "rt"), { recursive: true });
      expect(w.activation("snapshot", "unit").code).toBe(0);
      const saved = join(w.root, "state", "generations", "unit", "000001");
      const copy = readdirSync(saved).find((name) => name.startsWith("file-"));
      expect(statSync(join(saved, copy ?? "")).mode & 0o777).toBe(0o600);

      const realBefore = readFileSync(real, "utf8");
      const off = w.activation("off", "canary");
      expect(off.code).toBe(1);
      expect(off.err).toContain(`${config} is a symlink; refusing to write through it`);
      expect(lstatSync(config).isSymbolicLink()).toBe(true);
      expect(readlinkSync(config)).toBe(real);
      expect(readFileSync(real, "utf8")).toBe(realBefore);
      expect(codexEnabled(homes.canaryCodex)).toBe(true);
    },
  );

  posixOnly("refuses a dangling symlinked host file and creates nothing through it", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    const settings = join(homes.canaryClaude, "settings.json");
    const real = join(w.root, "dotfiles", "settings.json");
    rmSync(settings);
    symlinkSync(real, settings);
    const off = w.activation("off", "canary");
    expect(off.code).toBe(1);
    expect(off.err).toContain("is a symlink; refusing to write through it");
    expect(readlinkSync(settings)).toBe(real);
    expect(existsSync(real)).toBe(false);
  });

  test("a generation naming a home the cohort no longer holds is refused and writes nothing", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    expect(w.activation("off", "canary").code).toBe(0);
    expect(w.activation("cohort", "remove", "canary").code).toBe(0);
    expect(w.activation("cohort", "add", "moved", "--claude", homes.canaryClaude).code).toBe(0);
    expect(w.activation("cohort", "add", "canary", "--codex", homes.canaryCodex).code).toBe(0);
    const moved = snapshotFiles(homes.canaryClaude);
    const done = w.rollback("canary");
    expect(done.code).toBe(1);
    expect(done.err).toContain(`names ${homes.canaryClaude}, which cohort canary does not hold now`);
    expect(snapshotFiles(homes.canaryClaude)).toEqual(moved);
    expect(codexEnabled(homes.canaryCodex)).toBe(false);
  });

  test("rolling back an off restores enablement and the cohort's session state", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    expect(w.activation("off", "canary").code).toBe(0);
    expect(sessionActive({ ...w.env, AK_COHORT: "canary" }).active).toBe(false);
    expect(w.rollback("canary").code).toBe(0);
    expect(claudeEnabled(homes.canaryClaude)).toBe(true);
    expect(codexEnabled(homes.canaryCodex)).toBe(true);
    expect(sessionActive({ ...w.env, AK_COHORT: "canary" }).active).toBe(true);
  });
});

function codexHome() {
  const w = world();
  const source = bundle(join(w.root, "dist-codex"), "0.1.168", "scout v1\n");
  const home = join(w.root, ".codex");
  installCodex(home, source, "0.1.168");
  const cached = join(home, "plugins", "cache", "agent-kit", "ak", "0.1.168");
  return { w, source, home, cached };
}

describe("Codex plugin cache drift", () => {
  test("a Claude Code cache directory named with a hash still matches its Codex version", () => {
    const w = world();
    const v1 = bundle(join(w.root, "dist-168"), "0.1.168", "scout v1\n");
    const claude = join(w.root, ".claude");
    copyDir(v1, join(claude, "plugins", "cache", "agent-kit", "ak", "0.1.168-abcdef123456"));
    installCodex(join(w.root, ".codex"), v1, "0.1.168");
    expect(w.activation("cohort", "add", "m4", "--claude", claude, "--codex", join(w.root, ".codex")).code).toBe(0);
    const r = w.activation("drift", "m4");
    expect(r.out).not.toContain("host-version-skew");
    expect(r.code).toBe(0);
  });

  test("a cache emptied since the newest generation is still noted as changed", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    expect(w.activation("off", "canary").code).toBe(0);
    rmSync(join(homes.canaryCodex, "plugins"), { recursive: true });
    const r = w.activation("drift", "canary");
    expect(r.out).toContain("NOTE  changed-since-generation");
    expect(r.out).toContain("the cache changed since generation 1");
  });

  test("a cache equal to its local marketplace source is not drift", () => {
    const { w, home } = codexHome();
    const r = w.activation("drift", "--codex", home);
    expect(r.out).toContain("no drift in 1 Codex home(s)");
    expect(r.code).toBe(0);
  });

  test("an edited cached file is content drift naming the file", () => {
    const { w, home, cached } = codexHome();
    appendFileSync(join(cached, "skills", "scout", "SKILL.md"), "edited\n");
    const r = w.activation("drift", "--codex", home);
    expect(r.code).toBe(1);
    expect(r.out).toContain("DRIFT content");
    expect(r.out).toContain("skills/scout/SKILL.md");
  });

  test("a source rebuilt in place without a new codex plugin add is content drift", () => {
    const { w, home, source } = codexHome();
    writeFileSync(join(source, "bin", "ak"), "#!/bin/sh\necho rebuilt\n");
    writeFileSync(join(source, "skills", "new.md"), "new\n");
    const r = w.activation("drift", "--codex", home, "--json");
    expect(r.code).toBe(1);
    const report = parseJsonAs(r.out, validDriftReport);
    expect(report?.drift).toBe(true);
    expect(report?.findings.map((f) => f.kind)).toEqual(["content"]);
    expect(report?.findings[0]?.detail).toContain("bin/ak");
    expect(report?.findings[0]?.detail).toContain("skills/new.md (missing from the cache)");
  });

  test("a stale version beside the current one, a mislabelled version and a broken integrity file are drift", () => {
    const { w, home, source } = codexHome();
    const stale = join(home, "plugins", "cache", "agent-kit", "ak", "0.1.150");
    copyDir(source, stale);
    writeFileSync(
      join(stale, "integrity.json"),
      JSON.stringify({ files: [{ path: "bin/ak", sha256: "0".repeat(64) }] }),
    );
    const r = w.activation("drift", "--codex", home);
    expect(r.code).toBe(1);
    expect(r.out).toContain("DRIFT multiple-versions");
    expect(r.out).toContain("DRIFT manifest-version");
    expect(r.out).toContain("0.1.150: .codex-plugin/plugin.json says 0.1.168");
    expect(r.out).toContain("DRIFT integrity");
    expect(r.out).toContain("bin/ak changed");
  });

  test("a source at a newer version than the cache, as after a rollback, is content drift", () => {
    const { w, home, source } = codexHome();
    writeFileSync(join(source, ".codex-plugin", "plugin.json"), `{"name":"ak","version":"0.1.169"}\n`);
    const r = w.activation("drift", "--codex", home);
    expect(r.code).toBe(1);
    expect(r.out).toContain("the reference bundle is 0.1.169; the cache holds 0.1.168");
  });

  test("a home that enables ak with an empty cache is drift", () => {
    const { w, home } = codexHome();
    rmSync(join(home, "plugins"), { recursive: true });
    const r = w.activation("drift", "--codex", home);
    expect(r.code).toBe(1);
    expect(r.out).toContain("DRIFT cache-missing");
  });

  test("a cohort's Codex home left behind its Claude Code homes is host version skew", () => {
    const w = world();
    const v1 = bundle(join(w.root, "dist-168"), "0.1.168", "scout v1\n");
    const v2 = bundle(join(w.root, "dist-169"), "0.1.169", "scout v2\n");
    installClaude(join(w.root, ".claude"), v2, "0.1.169");
    installCodex(join(w.root, ".codex"), v1, "0.1.168");
    expect(
      w.activation("cohort", "add", "m4", "--claude", join(w.root, ".claude"), "--codex", join(w.root, ".codex")).code,
    ).toBe(0);
    const r = w.activation("drift", "m4");
    expect(r.code).toBe(1);
    expect(r.out).toContain("DRIFT host-version-skew");
    expect(r.out).toContain("Codex holds 0.1.168; the cohort's Claude Code homes hold 0.1.169");
  });
});

describe("setCodexEnabled", () => {
  test("switches an unterminated ak table without joining the key to the header", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    const config = join(homes.canaryCodex, "config.toml");
    const header = `[plugins."ak@agent-kit"]`;
    writeFileSync(config, header);
    expect(w.activation("off", "canary").code).toBe(0);
    expect(readFileSync(config, "utf8")).toBe(`${header}\nenabled = false\n`);
    const commented = `title = "kept"\r\n[plugins.'ak@agent-kit'] # kept`;
    writeFileSync(config, commented);
    expect(w.activation("on", "canary").code).toBe(0);
    expect(readFileSync(config, "utf8")).toBe(`${commented}\r\nenabled = true\r\n`);
  });

  test("keeps each line's own ending in a file that mixes them", () => {
    const text = `[projects."/a"]\r\ntrust_level = "trusted"\r\n\n[plugins."ak@agent-kit"]\nenabled = true\r\n[tui]\nx = 1`;
    expect(setCodexEnabled(text, false)).toBe(
      `[projects."/a"]\r\ntrust_level = "trusted"\r\n\n[plugins."ak@agent-kit"]\nenabled = false\r\n[tui]\nx = 1`,
    );
    expect(setCodexEnabled(`a = 1\r\nb = 2`, true)).toBe(
      `a = 1\r\nb = 2\r\n\r\n[plugins."ak@agent-kit"]\r\nenabled = true\r\n`,
    );
  });

  test("rewrites only the ak table's enabled line and keeps CRLF endings", () => {
    const text = `${CODEX_OTHER}\n\n[plugins."ak@agent-kit"]\nenabled = true\n`.replace(/\n/g, "\r\n");
    const off = setCodexEnabled(text, false);
    expect(off).toBe(
      text.replace(`[plugins."ak@agent-kit"]\r\nenabled = true`, `[plugins."ak@agent-kit"]\r\nenabled = false`),
    );
    expect(off).not.toBe(text);
  });

  test("appends a table when there is none, and removes it again when the saved state had none", () => {
    const added = setCodexEnabled(`${CODEX_OTHER}\n`, true);
    expect(added).toBe(`${CODEX_OTHER}\n\n[plugins."ak@agent-kit"]\nenabled = true\n`);
    expect(setCodexEnabled(added, undefined)).toBe(`${CODEX_OTHER}\n`);
    expect(setCodexEnabled("", false)).toBe(`[plugins."ak@agent-kit"]\nenabled = false\n`);
  });
});

describe("ak CLI wiring", () => {
  test("activation and rollback are commands of the source CLI", () => {
    const c = capture();
    expect(runCli(["activation"], { cwd: process.cwd(), io: c.io })).toBe(2);
    expect(c.err.join("\n")).toContain("ak activation on <name> | off <name>");
    const r = capture();
    expect(runCli(["rollback"], { cwd: process.cwd(), io: r.io })).toBe(2);
    expect(r.err.join("\n")).toContain("usage: ak rollback <cohort> [--list]");
  });
});

describe("hardening: no write or delete escapes its cohort", () => {
  test("unused options and extra arguments cannot mutate a cohort or its backups", () => {
    const w = world();
    twoCohorts(w);
    expect(w.activation("snapshot", "canary").code).toBe(0);
    const before = snapshotFiles(w.root);
    for (const args of [
      ["off", "canary", "--list"],
      ["on", "canary", "--json"],
      ["snapshot", "canary", "extra"],
      ["status", "canary", "--file", "x"],
      ["cohort", "remove", "canary", "extra"],
      ["cohort", "add", "late", "--codex", join(w.root, "late"), "--against", "x"],
      ["cohort", "list", "--json"],
      ["drift", "canary", "--claude", "x"],
      ["drift", "canary", "extra"],
    ])
      expect(w.activation(...args).code).toBe(2);
    expect(w.rollback("canary", "--json").code).toBe(2);
    expect(snapshotFiles(w.root)).toEqual(before);
  });

  test("registration and registry reads reject overlapping subtrees and reserved state", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    const file = join(homes.canaryCodex, "config.toml");
    const state = join(w.root, "state");
    const registry = join(state, "cohorts.json");
    const add = (...args: string[]) => w.activation("cohort", "add", "late", ...args);
    for (const path of [
      file,
      join(homes.canaryClaude, "plugins", "cache", "agent-kit", "ak", "version"),
      registry,
      join(state, "lock"),
      join(state, "generations", "x"),
    ])
      expect(add("--codex", join(w.root, "fresh"), "--file", path).code).toBe(1);
    for (const path of [join(w.root, "canary"), join(homes.canaryClaude, "nested"), w.root])
      expect(add("--claude", path).code).toBe(1);
    const original = readFileSync(registry, "utf8");
    writeFileSync(registry, original.replace('"files": []', `"files": ${JSON.stringify([file])}`));
    expect(w.activation("off", "canary").code).toBe(1);
    expect(codexEnabled(homes.canaryCodex)).toBe(true);
  });

  posixOnly("a linked file or runtime parent cannot redirect registration or rollback", () => {
    const w = world();
    const home = join(w.root, "home");
    const parent = join(w.root, "parent");
    const target = join(w.root, "target");
    mkdirSync(home);
    mkdirSync(target);
    const file = join(parent, "env");
    const runtime = join(parent, "runtime");
    const add = (...args: string[]) => w.activation("cohort", "add", "unit", "--codex", home, ...args);
    symlinkSync(target, parent);
    expect(add("--runtime", runtime).code).toBe(1);
    expect(add("--file", file).code).toBe(1);
    rmSync(parent);
    mkdirSync(parent);
    writeFileSync(join(target, "env"), "keep");
    symlinkSync(join(target, "env"), file);
    expect(add("--file", file).code).toBe(1);
    rmSync(file);
    expect(add("--file", file, "--runtime", runtime).code).toBe(0);
    expect(w.activation("snapshot", "unit").code).toBe(0);
    symlinkSync(join(target, "env"), file);
    expect(w.rollback("unit").code).toBe(1);
    expect(readlinkSync(file)).toBe(join(target, "env"));
    renameSync(parent, join(w.root, "original"));
    symlinkSync(target, parent);
    symlinkSync("other", join(target, "runtime"));
    expect(w.rollback("unit").code).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("keep");
    expect(readlinkSync(runtime)).toBe("other");
  });

  posixOnly("redirected cache and record ancestors stop the entire cohort before mutation", () => {
    const { w, homes } = upgraded();
    const plugins = join(homes.canaryCodex, "plugins");
    const cache = join(plugins, "cache");
    const other = join(homes.otherCodex, "plugins", "cache");
    renameSync(cache, join(w.root, "original"));
    symlinkSync(other, cache);
    const before = snapshotFiles(w.root);
    expect(w.activation("snapshot", "canary").code).toBe(1);
    expect(w.activation("off", "canary").code).toBe(1);
    expect(w.rollback("canary").code).toBe(1);
    expect(snapshotFiles(w.root)).toEqual(before);
    rmSync(cache);
    const records = join(homes.canaryClaude, "plugins");
    renameSync(records, join(w.root, "saved"));
    symlinkSync(join(homes.otherClaude, "plugins"), records);
    expect(w.activation("snapshot", "canary").code).toBe(1);
    expect(w.rollback("canary").code).toBe(1);
    expect(cacheVersions(homes.otherClaude)).toEqual(["0.1.168"]);
  });

  posixOnly("state and generation redirects are errors even when the target exists", () => {
    const w = world();
    twoCohorts(w);
    expect(w.activation("snapshot", "canary").code).toBe(0);
    const state = join(w.root, "state");
    const saved = join(w.root, "saved");
    for (const path of [
      state,
      join(state, "cohorts.json"),
      join(state, "generations"),
      join(state, "generations", "canary"),
      join(state, "generations", "canary", "000001"),
    ]) {
      renameSync(path, saved);
      symlinkSync(saved, path);
      const before = snapshotFiles(w.root);
      expect(w.activation("snapshot", "canary").code).toBe(1);
      expect(w.rollback("canary", "--list").err).toContain("symlink");
      expect(snapshotFiles(w.root)).toEqual(before);
      rmSync(path);
      renameSync(saved, path);
    }
  });

  test("occupied generation slots survive snapshot and switch failures", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    const slot = join(w.root, "state", "generations", "canary", "000001");
    mkdirSync(slot, { recursive: true });
    writeFileSync(join(slot, "keep"), "untouched");
    expect(w.activation("snapshot", "canary").code).toBe(1);
    expect(w.activation("off", "canary").code).toBe(1);
    expect(readFileSync(join(slot, "keep"), "utf8")).toBe("untouched");
    expect(claudeEnabled(homes.canaryClaude)).toBe(true);
  });

  test("an absent cache never authorizes deleting a file or unmarked staging directory", () => {
    const w = world();
    const home = join(w.root, "host");
    const parent = join(home, "plugins", "cache", "agent-kit");
    mkdirSync(parent, { recursive: true });
    expect(w.activation("cohort", "add", "unit", "--codex", home).code).toBe(0);
    expect(w.activation("snapshot", "unit").code).toBe(0);
    const live = join(parent, "ak");
    const old = live + ".ak-rollback-old";
    mkdirSync(old);
    writeFileSync(join(old, "keep"), "keep");
    const marker = join(parent, "other.ak-rollback-old-1-123456789abc.ak-marker");
    writeFileSync(marker, "ak-rollback-staging\n");
    writeFileSync(live, "keep");
    expect(w.rollback("unit").code).toBe(1);
    expect(readFileSync(live, "utf8")).toBe("keep");
    rmSync(live);
    expect(w.rollback("unit").code).toBe(0);
    expect(readFileSync(join(old, "keep"), "utf8")).toBe("keep");
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(live)).toBe(false);
  });

  posixOnly("incomplete or inconsistent manifests fail before restoring any entry", () => {
    const { w, runtimeHome, share } = upgraded();
    const dir = join(w.root, "state");
    const manifest = join(dir, "generations", "m4", "000001", "generation.json");
    const generation = listGenerations(dir, "m4")[0];
    if (!generation) throw new Error("missing generation");
    const entries = generation.entries;
    const before = snapshotFiles(runtimeHome);
    const files = snapshotFiles(share);
    for (const altered of [
      [],
      ...entries.map((_, index) => entries.toSpliced(index, 1)),
      [...entries, ...entries],
      entries.map((e) => (e.kind === "cache" ? { ...e, digest: null, files: {} } : e)),
      entries.map((e) => (e.kind === "record" ? { ...e, installed: "{" } : e)),
      entries.map((e) => (e.kind === "file" ? { kind: e.kind, path: e.path, sha256: null } : e)),
      entries.map((e) => (e.kind === "file" ? { ...e, mode: 0 } : e)),
      entries.map((e) => (e.kind === "link" ? { ...e, target: null, target_present: true } : e)),
    ]) {
      writeFileSync(manifest, JSON.stringify({ ...generation, entries: altered }));
      expect(w.rollback("m4").code).toBe(1);
      expect(snapshotFiles(runtimeHome)).toEqual(before);
      expect(snapshotFiles(share)).toEqual(files);
    }
  });

  posixOnly("cache inventories cover empty versions, prototype keys and unsupported entries", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    const live = join(homes.canaryClaude, "plugins", "cache", "agent-kit", "ak");
    mkdirSync(join(live, "empty"));
    writeFileSync(join(live, "__proto__"), "original");
    expect(w.activation("snapshot", "canary").code).toBe(0);
    const saved = join(w.root, "state", "generations", "canary", "000001", "cache-0");
    rmSync(join(saved, "empty"), { recursive: true });
    expect(w.rollback("canary").code).toBe(1);
    mkdirSync(join(saved, "empty"));
    writeFileSync(join(saved, "__proto__"), "changed");
    expect(w.rollback("canary").code).toBe(1);
    expect(readFileSync(join(live, "__proto__"), "utf8")).toBe("original");
    writeFileSync(join(saved, "__proto__"), "original");
    expect(Bun.spawnSync(["mkfifo", join(saved, "pipe")]).exitCode).toBe(0);
    expect(w.rollback("canary").err).toContain("unsupported file type");
    renameSync(join(saved, "pipe"), join(live, "pipe"));
    expect(w.activation("snapshot", "canary").err).toContain("unsupported file type");
    expect(existsSync(join(w.root, "state", "generations", "canary", "000002"))).toBe(false);
    rmSync(join(live, "pipe"));
    expect(w.rollback("canary").code).toBe(0);
  });

  posixOnly("a record file symlinked into another cohort is refused and that cohort is untouched", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    const settings = join(homes.canaryClaude, "settings.json");
    const otherSettings = join(homes.otherClaude, "settings.json");
    const otherBefore = readFileSync(otherSettings, "utf8");
    rmSync(settings);
    symlinkSync(otherSettings, settings);
    const off = w.activation("off", "canary");
    expect(off.code).toBe(1);
    expect(off.err).toContain("is a symlink; refusing to write through it");
    expect(readFileSync(otherSettings, "utf8")).toBe(otherBefore);
    expect(claudeEnabled(homes.otherClaude)).toBe(true);
    expect(codexEnabled(homes.canaryCodex)).toBe(true);
    expect(existsSync(join(w.root, "state", "generations", "canary"))).toBe(false);
  });

  posixOnly("a symlinked alias of an owned home cannot join another cohort", () => {
    const w = world();
    const { homes } = twoCohorts(w);
    const alias = join(w.root, "alias-codex");
    symlinkSync(homes.canaryCodex, alias);
    const clash = w.activation("cohort", "add", "late", "--codex", alias);
    expect(clash.code).toBe(1);
    expect(clash.err).toContain("is a symlink");
  });

  posixOnly("an unwritable member refuses the whole switch before any member or generation", () => {
    if (process.getuid?.() === 0) return; // root writes past the mode
    const w = world();
    const { homes } = twoCohorts(w);
    chmodSync(homes.canaryCodex, 0o555);
    let off: { code: number; out: string; err: string };
    try {
      off = w.activation("off", "canary");
    } finally {
      chmodSync(homes.canaryCodex, 0o755);
    }
    expect(off.code).toBe(1);
    expect(off.err).toContain("nothing was changed");
    expect(off.err).not.toContain("    at ");
    expect(claudeEnabled(homes.canaryClaude)).toBe(true);
    expect(codexEnabled(homes.canaryCodex)).toBe(true);
    expect(existsSync(join(w.root, "state", "generations", "canary"))).toBe(false);
  });

  posixOnly("a generation whose cache path was retargeted is refused and the target is untouched", () => {
    const { w, homes } = upgraded();
    const victim = join(w.root, "victim");
    mkdirSync(victim, { recursive: true });
    writeFileSync(join(victim, "keep.txt"), "keep me\n");
    const liveBefore = snapshotFiles(homes.canaryCodex);
    const manifestPath = join(w.root, "state", "generations", "canary", "000001", "generation.json");
    const cachePath = join(homes.canaryCodex, "plugins", "cache", "agent-kit", "ak");
    writeFileSync(
      manifestPath,
      readFileSync(manifestPath, "utf8").replace(`"path": "${cachePath}"`, `"path": "${victim}"`),
    );
    const done = w.rollback("canary");
    expect(done.code).toBe(1);
    expect(done.err).toContain(victim);
    expect(readFileSync(join(victim, "keep.txt"), "utf8")).toBe("keep me\n");
    expect(snapshotFiles(homes.canaryCodex)).toEqual(liveBefore);
    expect(w.rollback("canary", "--list").out).toContain("not restored");
  });

  posixOnly("a generation manifest with a malformed entry is refused before any path is used", () => {
    const { w, homes } = upgraded();
    const liveBefore = snapshotFiles(homes.canaryCodex);
    const manifestPath = join(w.root, "state", "generations", "canary", "000001", "generation.json");
    const cachePath = join(homes.canaryCodex, "plugins", "cache", "agent-kit", "ak");
    writeFileSync(manifestPath, readFileSync(manifestPath, "utf8").replace(`"path": "${cachePath}"`, `"path": 7`));
    const done = w.rollback("canary");
    expect(done.code).toBe(1);
    expect(done.err).toContain("is not an activation generation");
    expect(snapshotFiles(homes.canaryCodex)).toEqual(liveBefore);
  });

  posixOnly("a regular file at the --runtime path is refused at cohort add and preserved", () => {
    const w = world();
    const share = join(w.root, "share", "ak-learn");
    mkdirSync(share, { recursive: true });
    const runtime = join(share, "runtime");
    writeFileSync(runtime, "not a link\n");
    const home = join(w.root, ".claude");
    installClaude(home, bundle(join(w.root, "dist"), "0.1.168", "scout v1\n"), "0.1.168");
    const added = w.activation("cohort", "add", "rt", "--claude", home, "--runtime", runtime);
    expect(added.code).toBe(1);
    expect(added.err).toContain(`${runtime} exists and is not a symlink`);
    expect(readFileSync(runtime, "utf8")).toBe("not a link\n");
  });

  posixOnly("a regular file appearing at a link recorded absent is never deleted on rollback", () => {
    const w = world();
    const share = join(w.root, "share", "ak-learn");
    mkdirSync(join(share, "runtime-live"), { recursive: true });
    const runtime = join(share, "runtime");
    symlinkSync("runtime-live", runtime);
    const home = join(w.root, ".claude");
    installClaude(home, bundle(join(w.root, "dist"), "0.1.168", "scout v1\n"), "0.1.168");
    expect(w.activation("cohort", "add", "rt", "--claude", home, "--runtime", runtime).code).toBe(0);
    rmSync(runtime);
    expect(w.activation("snapshot", "rt").code).toBe(0);
    writeFileSync(runtime, "mine now\n");
    const done = w.rollback("rt");
    expect(done.code).toBe(1);
    expect(done.err).toContain(runtime);
    expect(readFileSync(runtime, "utf8")).toBe("mine now\n");
    expect(w.rollback("rt", "--list").out).toContain("not restored");
  });

  test("a cohort name differing only by case from an existing one is refused", () => {
    const w = world();
    twoCohorts(w);
    const fresh = join(w.root, "fresh", ".claude");
    mkdirSync(fresh, { recursive: true });
    const clash = w.activation("cohort", "add", "Canary", "--claude", fresh);
    expect(clash.code).toBe(1);
    expect(clash.err).toContain("differs only by case from cohort canary");
  });

  posixOnly("cohort state persists before a generation is marked restored", () => {
    if (process.getuid?.() === 0) return; // root writes past the mode
    const w = world();
    const { homes } = twoCohorts(w);
    expect(w.activation("off", "canary").code).toBe(0);
    expect(sessionActive({ ...w.env, AK_COHORT: "canary" }).active).toBe(false);
    const generationDir = join(w.root, "state", "generations", "canary", "000001");
    chmodSync(generationDir, 0o555);
    let done: { code: number; out: string; err: string };
    try {
      done = w.rollback("canary");
    } finally {
      chmodSync(generationDir, 0o755);
    }
    // The restore verified and the state write landed; only the restored
    // mark failed, so the run fails cleanly but sessions already read the
    // rolled-back state and the generation can be restored again.
    expect(done.code).toBe(1);
    expect(done.err).not.toContain("    at ");
    expect(sessionActive({ ...w.env, AK_COHORT: "canary" })).toEqual({ active: true });
    expect(claudeEnabled(homes.canaryClaude)).toBe(true);
    expect(w.rollback("canary", "--list").out).toContain("not restored");
  });

  posixOnly("directories at the old fixed staging names are left alone by a rollback", () => {
    const { w, homes } = upgraded();
    const agentKit = join(homes.canaryCodex, "plugins", "cache", "agent-kit");
    for (const name of ["ak.ak-rollback-old", "ak.ak-rollback-new"]) {
      mkdirSync(join(agentKit, name), { recursive: true });
      writeFileSync(join(agentKit, name, "keep.txt"), `keep ${name}\n`);
    }
    const done = w.rollback("canary");
    expect(done.code).toBe(0);
    expect(cacheVersions(homes.canaryCodex)).toEqual(["0.1.168"]);
    for (const name of ["ak.ak-rollback-old", "ak.ak-rollback-new"])
      expect(readFileSync(join(agentKit, name, "keep.txt"), "utf8")).toBe(`keep ${name}\n`);
  });

  test("a host-written integrity.json is not content drift against the bundle", () => {
    const { w, home, cached } = codexHome();
    writeFileSync(join(cached, "integrity.json"), JSON.stringify({ files: [] }));
    const r = w.activation("drift", "--codex", home);
    expect(r.code).toBe(0);
    expect(r.out).toContain("no drift in 1 Codex home(s)");
  });

  test("an explicit --codex home is still checked when a cohort is named", () => {
    const w = world();
    twoCohorts(w);
    const source = bundle(join(w.root, "dist-extra"), "0.1.168", "scout v1\n");
    const extra = join(w.root, "extra", ".codex");
    installCodex(extra, source, "0.1.168");
    appendFileSync(
      join(extra, "plugins", "cache", "agent-kit", "ak", "0.1.168", "skills", "scout", "SKILL.md"),
      "edited\n",
    );
    const r = w.activation("drift", "canary", "--codex", extra);
    expect(r.code).toBe(1);
    expect(r.out).toContain(extra);
    expect(r.out).toContain("DRIFT content");
  });

  test("stateDir ignores a relative XDG_DATA_HOME and an empty HOME", () => {
    expect(stateDir({ HOME: "", XDG_DATA_HOME: "relative/data" })).toBe(
      join(homedir(), ".local", "share", "agent-kit", "activation"),
    );
    expect(stateDir({ XDG_DATA_HOME: "/data/x" })).toBe(join("/data/x", "agent-kit", "activation"));
    expect(stateDir({ AK_ACTIVATION_DIR: "/a/b", XDG_DATA_HOME: "/data/x" })).toBe("/a/b");
  });
});
describe("rollback safeguards", () => {
  test("a missing newest manifest cannot select an older generation", () => {
    const w = world();
    twoCohorts(w);
    expect(w.activation("off", "canary").code).toBe(0);
    expect(w.activation("snapshot", "canary").code).toBe(0);
    rmSync(join(w.root, "state", "generations", "canary", "000002", "generation.json"));
    const before = snapshotFiles(w.root);
    expect(w.rollback("canary").code).toBe(1);
    expect(snapshotFiles(w.root)).toEqual(before);
  });

  for (const key of ["enabled", "installed"]) {
    test(`an omitted Claude ${key} field cannot erase live keys`, () => {
      const w = world();
      twoCohorts(w);
      expect(w.activation("snapshot", "canary").code).toBe(0);
      const dir = join(w.root, "state");
      const generation = listGenerations(dir, "canary")[0];
      if (!generation) throw new Error("missing generation");
      const entries = generation.entries.map((entry) =>
        entry.kind === "record" && entry.host === "claude" ? { ...entry, [key]: undefined } : entry,
      );
      writeFileSync(
        join(dir, "generations", "canary", "000001", "generation.json"),
        JSON.stringify({ ...generation, entries }),
      );
      const before = snapshotFiles(w.root);
      expect(w.rollback("canary").code).toBe(1);
      expect(snapshotFiles(w.root)).toEqual(before);
    });
  }

  test("explicitly absent Claude keys restore as absent", () => {
    const w = world();
    const home = join(w.root, "home");
    mkdirSync(home);
    expect(w.activation("cohort", "add", "unit", "--claude", home).code).toBe(0);
    expect(w.activation("on", "unit").code).toBe(0);
    mkdirSync(join(home, "plugins"), { recursive: true });
    const index = join(home, "plugins", "installed_plugins.json");
    writeFileSync(index, installedJson(home, "1"));
    expect(w.rollback("unit").code).toBe(0);
    expect(claudeEnabled(home)).toBeUndefined();
    expect(readFileSync(index, "utf8")).not.toContain("ak@agent-kit");
  });

  posixOnly("relative parent segments through a symlink cannot redirect registration", () => {
    const w = world();
    mkdirSync(join(w.root, "other", "child"), { recursive: true });
    mkdirSync(join(w.root, "home"));
    symlinkSync("other/child", join(w.root, "current"));
    const cwd = process.cwd();
    try {
      process.chdir(w.root);
      expect(w.activation("cohort", "add", "unit", "--claude", "current/../home").code).toBe(1);
      expect(existsSync(join(w.root, "state", "cohorts.json"))).toBe(false);
    } finally {
      process.chdir(cwd);
    }
  });

  test("a directory at a named file blocks restore before settings change", () => {
    const w = world();
    const home = join(w.root, "home");
    const file = join(w.root, "env");
    mkdirSync(home);
    writeFileSync(file, "saved");
    expect(w.activation("cohort", "add", "unit", "--claude", home, "--file", file).code).toBe(0);
    expect(w.activation("on", "unit").code).toBe(0);
    rmSync(file);
    mkdirSync(file);
    const before = snapshotFiles(w.root);
    expect(w.rollback("unit").code).toBe(1);
    expect(snapshotFiles(w.root)).toEqual(before);
  });

  posixOnly("exclusive creation collisions preserve unowned files and links", () => {
    const w = world();
    const path = join(w.root, "target");
    const prefix = `${path}.ak-${process.pid}-000000000000`;
    writeFileSync(`${prefix}.tmp`, "keep");
    symlinkSync("keep", `${prefix}.link`);
    const before = snapshotFiles(w.root);
    // Pin the random suffix only for the two synchronous creation attempts.
    const suffix = spyOn(Buffer.prototype, "toString").mockReturnValue("000000000000");
    try {
      expect(() => writeAtomic(path, "new")).toThrow(/EEXIST/);
      expect(() => pointLink(path, "new")).toThrow(/EEXIST/);
    } finally {
      suffix.mockRestore();
    }
    expect(snapshotFiles(w.root)).toEqual(before);
  });
});

test("integrity paths with parent segments are rejected before hashing", () => {
  const { w, home, cached } = codexHome();
  writeFileSync(join(cached, "integrity.json"), JSON.stringify({ files: [{ path: "../outside", sha256: "" }] }));
  expect(w.activation("drift", "--codex", home).out).toContain("../outside contains a parent segment");
});
