/**
 * The gate never starts Apple's launcher (`/usr/bin/git` on macOS). The rules run on a described
 * machine, so they hold on every host; the call sites run in a child told it is on macOS, where the
 * host's own `/usr/bin/git` stands for a launcher with nothing trusted behind it.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { behindLauncher, pathGit, type GitHost } from "../../src/lifecycle/apple-git.ts";
import { resolveTrustedGit } from "../../src/lifecycle/git-isolation.ts";
import { makeTree } from "../helpers/tree.ts";

setDefaultTimeout(60_000);

const REPO = join(import.meta.dir, "..", "..");
const LAUNCHER = "/usr/bin/git";
const TOOLS = "/Library/Developer/CommandLineTools";
const TOOLS_GIT = `${TOOLS}/usr/bin/git`;
const XCODE = "/Applications/Xcode.app/Contents/Developer";
const SELECTED = "/var/db/xcode_select_link";

interface Entry {
  uid?: number;
  mode?: number;
  link?: string;
  file?: boolean;
  /** An access list lets this user write it although the mode does not. */
  writable?: boolean;
}

/** A machine whose `entries` override root-owned 0755 directories above them. */
function machine(entries: Record<string, Entry>, platform: NodeJS.Platform = "darwin"): GitHost {
  const all = new Map<string, Entry>([["/", {}]]);
  for (const path of Object.keys(entries))
    for (let at = path; at !== ""; at = at.slice(0, at.lastIndexOf("/"))) all.set(at, entries[at] ?? {});
  const entry = (path: string): Entry => {
    const found = all.get(path);
    if (found === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    return found;
  };
  return {
    platform,
    isLauncher: (path) => path === LAUNCHER,
    lstat: (path) => {
      const { uid = 0, mode = 0o755, link, file = false } = entry(path);
      return { uid, mode, isFile: () => file, isSymbolicLink: () => link !== undefined };
    },
    readlink: (path) => entry(path).link ?? "",
    writable: (path) => entry(path).writable ?? false,
    executable: (path) => (all.get(path)?.file === true ? path : undefined),
  };
}

const launcher = { [LAUNCHER]: { file: true } };
const tools = { [TOOLS_GIT]: { file: true } };

/** Why the launcher on this machine is refused, or the git it was replaced by. */
function refusalOf(entries: Record<string, Entry>, refuse?: (path: string) => boolean): string {
  try {
    return `accepted ${behindLauncher(LAUNCHER, refuse, machine(entries))}`;
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause);
  }
}

describe("the git behind Apple's launcher", () => {
  test("is the Command Line Tools git when no directory is selected", () => {
    expect(behindLauncher(LAUNCHER, undefined, machine({ ...launcher, ...tools }))).toBe(TOOLS_GIT);
  });

  test("is the git in the directory xcode-select recorded, by its real path", () => {
    const other = "/Library/Developer/Beta";
    const host = machine({
      ...launcher,
      ...tools,
      "/var": { link: "private/var" },
      "/private/var/db/xcode_select_link": { link: other },
      [`${other}/usr/bin/git`]: { file: true },
    });
    expect(behindLauncher(LAUNCHER, undefined, host)).toBe(`${other}/usr/bin/git`);
  });

  test("passes over an untrusted selected directory for the next fixed, trusted one", () => {
    const host = machine({
      ...launcher,
      ...tools,
      [SELECTED]: { link: XCODE },
      "/Applications": { mode: 0o775 },
      [`${XCODE}/usr/bin/git`]: { file: true },
    });
    expect(behindLauncher(LAUNCHER, undefined, host)).toBe(TOOLS_GIT);
  });

  const refusals: [string, Record<string, Entry>, string][] = [
    ["nothing is installed", {}, "/Library does not exist"],
    ["the file belongs to a user", { [TOOLS_GIT]: { file: true, uid: 501 } }, `${TOOLS_GIT} is not owned by root`],
    ["a parent belongs to a user", { ...tools, [TOOLS]: { uid: 501 } }, `${TOOLS} is not owned by root`],
    [
      "the file is group writable",
      { [TOOLS_GIT]: { file: true, mode: 0o775 } },
      `${TOOLS_GIT} is writable by its group or by others`,
    ],
    [
      "a parent is writable by others",
      { ...tools, "/Library/Developer": { mode: 0o757 } },
      "/Library/Developer is writable by its group or by others",
    ],
    [
      "an access list lets this user write a parent",
      { ...tools, [TOOLS]: { writable: true } },
      `${TOOLS} is writable by this user`,
    ],
    ["the file is not executable", { [TOOLS_GIT]: { file: true, mode: 0o644 } }, "is not an executable file"],
    ["the path is a directory", { [TOOLS_GIT]: {} }, "is not an executable file"],
    ["a user owns the link", { [TOOLS_GIT]: { link: "/bin/git", uid: 501 } }, `${TOOLS_GIT} is not owned by root`],
    [
      "the link leads through a user's directory",
      { [TOOLS_GIT]: { link: "/Users/w/git" }, "/Users/w": { uid: 501 }, "/Users/w/git": { file: true } },
      "/Users/w is not owned by root",
    ],
    [
      "the link leads to another program",
      { [TOOLS_GIT]: { link: "/bin/echo" }, "/bin/echo": { file: true } },
      "/bin/echo is not named git",
    ],
    ["the link leads back to the launcher", { [TOOLS_GIT]: { link: LAUNCHER } }, `${LAUNCHER} is the launcher again`],
    ["the link is a loop", { [TOOLS_GIT]: { link: "git" } }, "crosses too many links"],
  ];
  for (const [name, entries, reason] of refusals)
    test(`is refused when ${name}`, () => {
      const refusal = refusalOf({ ...launcher, ...entries });
      expect(refusal).toContain(reason);
      expect(refusal).toContain("Apple's launcher and no trusted git was found behind it");
      expect(refusal).toContain("xcode-select --install");
    });

  test("is refused inside the worker root", () => {
    const refusal = refusalOf({ ...launcher, ...tools }, (path) => path.startsWith(TOOLS));
    expect(refusal).toContain(`${TOOLS_GIT} is inside the worker root`);
  });

  test("is not chosen by the environment", () => {
    const evil = "/Users/w/evil";
    const names = ["DEVELOPER_DIR", "SDKROOT", "TOOLCHAINS", "xcrun_db"];
    const saved = names.map((name) => process.env[name]);
    for (const name of names) process.env[name] = evil;
    try {
      const host = machine({ ...launcher, ...tools, [`${evil}/usr/bin/git`]: { file: true } });
      expect(behindLauncher(LAUNCHER, undefined, host)).toBe(TOOLS_GIT);
      expect(pathGit({ PATH: "/usr/bin", DEVELOPER_DIR: evil, SDKROOT: evil }, "/", host)).toBe(TOOLS_GIT);
    } finally {
      names.forEach((name, i) => {
        const value = saved[i];
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      });
    }
  });
});

describe("machines without the launcher are unchanged", () => {
  const brew = "/opt/homebrew/bin/git";
  for (const platform of ["linux", "win32"] as const)
    test(`${platform} keeps the git it found`, () => {
      const host = machine({ ...launcher, ...tools }, platform);
      expect(behindLauncher(LAUNCHER, undefined, host)).toBe(LAUNCHER);
      expect(pathGit({ PATH: "/usr/bin" }, "/", host)).toBe("git");
    });

  test("a Mac with Homebrew git first on PATH keeps the name git", () => {
    const host = machine({ ...launcher, [brew]: { file: true, uid: 501 } });
    expect(pathGit({ PATH: "/opt/homebrew/bin:/usr/bin" }, "/", host)).toBe("git");
    expect(behindLauncher(brew, undefined, host)).toBe(brew);
  });

  test("a Mac with the launcher first on PATH, or no PATH, gets the git behind it", () => {
    const host = machine({ ...launcher, ...tools, [brew]: { file: true } });
    expect(pathGit({ PATH: "/usr/bin:/opt/homebrew/bin" }, "/", host)).toBe(TOOLS_GIT);
    expect(pathGit({}, "/", host)).toBe(TOOLS_GIT);
  });
});

const onLinux = test.skipIf(process.platform !== "linux" || !existsSync(LAUNCHER));

describe("every gate path that runs git", () => {
  onLinux("calls the git behind the launcher in the fixed locations", () => {
    const host = machine({ ...launcher, ...tools });
    expect(resolveTrustedGit("/worker", host).binary).toBe(TOOLS_GIT);
    expect(resolveTrustedGit("/worker", machine({}, "linux")).binary).not.toBe(TOOLS_GIT);
  });

  onLinux("refuses with the reason when no git behind the launcher is trusted", () => {
    const dir = makeTree({ "a.txt": "a\n" }, { provenance: false });
    const git = (...args: string[]) => {
      const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir });
      if (run.status !== 0) throw new Error(run.stderr.toString());
    };
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const source = (path: string) => JSON.stringify(join(REPO, "src", path));
    const probe = makeTree({}, { provenance: false });
    writeFileSync(
      join(probe, "darwin.ts"),
      `Object.defineProperty(process, "platform", { value: "darwin" });\nprocess.env.PATH = "/usr/bin:/bin";\n`,
    );
    writeFileSync(
      join(probe, "probe.ts"),
      `import { git, takeSnapshot } from ${source("lifecycle/gate.ts")};
import { runGit } from ${source("lifecycle/gate-lanes.ts")};
import { exportProtectedRevision } from ${source("lifecycle/protected-export.ts")};
import { commitMessages } from ${source("lifecycle/publish-scan.ts")};
import { runStopVerify } from ${source("lifecycle/stop-verify.ts")};
import { resolvePolicy } from ${source("lifecycle/unattended.ts")};
import { git as kbGit, listWorktrees } from ${source("kb/git.ts")};
import { resolveRunnerGit } from ${source("runner/snapshot.ts")};
const [dir, state] = process.argv.slice(2);
const attempt = (body) => {
  try {
    return body();
  } catch (cause) {
    return cause.message;
  }
};
const lines = [];
const io = { out: (line) => lines.push(line), err: (line) => lines.push(line) };
runStopVerify(io, { project: dir, pid: "999999999", head: "refs/heads/main=" + "a".repeat(40) });
console.log(JSON.stringify({
  "gate git": git(dir, ["rev-parse", "HEAD"]),
  "gate snapshot": takeSnapshot(dir),
  "gate lanes": runGit(dir, ["rev-parse", "HEAD"]),
  "protected export": attempt(() => exportProtectedRevision(state, dir, "HEAD")),
  "publish scan": commitMessages(dir, "HEAD"),
  "stop verify": lines,
  "unattended policy": resolvePolicy(dir, {}),
  "knowledgebase git": kbGit(dir, ["rev-parse", "HEAD"]),
  "knowledgebase worktrees": listWorktrees(dir),
  "runner git": attempt(() => resolveRunnerGit(dir)),
}));
`,
    );
    const child = Bun.spawnSync(
      [process.execPath, "--preload", join(probe, "darwin.ts"), join(probe, "probe.ts"), dir, probe],
      { cwd: REPO, env: process.env },
    );
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    const sites = Object.entries(JSON.parse(child.stdout.toString()));
    expect(sites).toHaveLength(10);
    for (const [site, answer] of sites)
      expect(JSON.stringify(answer), site).toContain("is Apple's launcher and no trusted git was found behind it");
    const policy = sites.find(([site]) => site === "unattended policy")?.[1];
    expect(policy).toMatchObject({ ok: false });
  });

  test("no gate module starts git by name", () => {
    const named = /\b(?:spawnSync|spawn|exec|execFileSync|run)\(\s*\[?\s*["']git["']/;
    expect(named.test('spawnSync(\n  "git",')).toBe(true);
    for (const area of ["lifecycle", "runner", "kb"])
      for (const file of readdirSync(join(REPO, "src", area)).filter((name) => name.endsWith(".ts")))
        expect(named.test(readFileSync(join(REPO, "src", area, file), "utf8")), `${area}/${file}`).toBe(false);
  });
});
