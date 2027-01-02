/**
 * The gate never starts Apple's launcher (`/usr/bin/git` on macOS). The rules run on a described
 * machine, so they hold on every host; the call sites run in a child that is given a Mac
 * (`helpers/virtual-mac.ts`), where every start of the launcher is written to a log.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { accessListRefusal, behindLauncher, pathGit, type GitHost } from "../../src/lifecycle/apple-git.ts";
import { asJsonObject, type JsonObject } from "../../src/lifecycle/behavior-policy.ts";
import { resolveTrustedGit } from "../../src/lifecycle/git-isolation.ts";
import { makeTree } from "../helpers/tree.ts";

setDefaultTimeout(60_000);

const REPO = join(import.meta.dir, "..", "..");
const LAUNCHER = "/usr/bin/git";
const PYTHON = "/usr/bin/python3";
const TOOLS = "/Library/Developer/CommandLineTools";
const TOOLS_GIT = `${TOOLS}/usr/bin/git`;
const XCODE = "/Applications/Xcode.app/Contents/Developer";
const XCODE_GIT = `${XCODE}/usr/bin/git`;
const SELECTED = "/var/db/xcode_select_link";
const BREW = "/opt/homebrew/bin/git";

interface Entry {
  uid?: number;
  mode?: number;
  link?: string;
  file?: boolean;
  /** The access list's entries, or `unreadable`. */
  acl?: readonly string[] | "unreadable";
  /** Files with the same one are one file under two names. */
  inode?: string;
  /** What the file's bytes say, or `unreadable`. */
  content?: string;
  /** Why the file does not start, though its mode lets this user execute it. */
  broken?: string;
}

/** A machine whose `entries` override root-owned 0755 directories above them. */
function machine(entries: Record<string, Entry>, platform: NodeJS.Platform = "darwin"): GitHost {
  const all = new Map<string, Entry>([["/", {}]]);
  for (const path of Object.keys(entries))
    for (let at = path; at !== ""; at = at.slice(0, at.lastIndexOf("/"))) all.set(at, entries[at] ?? {});
  all.set("/", entries["/"] ?? {});
  const entry = (path: string): Entry => {
    const found = all.get(path);
    if (found === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    return found;
  };
  const executable = (path: string) => all.get(path)?.file === true && ((all.get(path)?.mode ?? 0o755) & 1) === 1;
  return {
    platform,
    lstat: (path) => {
      const { uid = 0, mode = 0o755, link, file = false } = entry(path);
      return { uid, mode, isFile: () => file, isSymbolicLink: () => link !== undefined };
    },
    readlink: (path) => entry(path).link ?? "",
    listing: (path) => {
      const { acl, link } = entry(path);
      if (acl === "unreadable") throw new Error("not permitted");
      return listed(path, acl, link);
    },
    identity: (path) => (all.has(path) ? (all.get(path)?.inode ?? path) : undefined),
    contains: (path, text) => {
      const { content = "" } = entry(path);
      if (content === "unreadable") throw new Error("not permitted");
      return content.includes(text);
    },
    executable,
    version: (path) => {
      const { broken } = entry(path);
      if (broken !== undefined || !executable(path)) throw new Error(broken ?? "EACCES");
      return "git version 2.50.1 (Apple Git-155)\n";
    },
  };
}

/** What `/bin/ls -lde` prints on macOS. */
function listed(path: string, acl?: readonly string[], link?: string): string {
  const mark = acl === undefined ? " " : "+";
  const header = `${link === undefined ? "d" : "l"}rwxr-xr-x${mark}  5 root  wheel  160 Jan  1 00:00 ${path}`;
  const entries = (acl ?? []).map((entry, index) => ` ${index}: ${entry}`);
  return [link === undefined ? header : `${header} -> ${link}`, ...entries, ""].join("\n");
}

const launcher = { [LAUNCHER]: { file: true, inode: "shim" }, [PYTHON]: { file: true, inode: "shim" } };
const tools = { [TOOLS_GIT]: { file: true } };
const xcode = { [XCODE_GIT]: { file: true } };

const attempt = (body: () => string): string => {
  try {
    return `accepted ${body()}`;
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause);
  }
};

/** Why the launcher on this machine is refused, or the git it was replaced by. */
const refusalOf = (entries: Record<string, Entry>, refuse?: (path: string) => boolean) =>
  attempt(() => behindLauncher(LAUNCHER, refuse, machine(entries)));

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
      ...xcode,
      [SELECTED]: { link: XCODE },
      "/Applications": { mode: 0o775 },
    });
    expect(behindLauncher(LAUNCHER, undefined, host)).toBe(TOOLS_GIT);
  });

  const unusable: [string, Entry][] = [
    ["only root may execute", { file: true, mode: 0o700 }],
    ["does not start", { file: true, broken: "EACCES: a volume mounted noexec" }],
  ];
  for (const [name, entry] of unusable)
    test(`passes over a git that ${name}, and is refused when there is no other`, () => {
      const entries = { ...launcher, [TOOLS_GIT]: entry };
      expect(behindLauncher(LAUNCHER, undefined, machine({ ...entries, ...xcode }))).toBe(XCODE_GIT);
      expect(refusalOf(entries)).toContain(`${TOOLS_GIT} cannot be run by this user`);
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
    });

  test("is refused with the step that helps: install missing tools, repair refused ones", () => {
    expect(refusalOf(launcher)).toContain("xcode-select --install");
    const refused = refusalOf({ ...launcher, [TOOLS_GIT]: { file: true, uid: 501 } });
    expect(refused).not.toContain("--install");
    expect(refused).toContain("are installed but were refused: repair what is named above");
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

describe("an access list on the way to the git", () => {
  const DIRECTORY_RIGHTS = "add_file,add_subdirectory,delete_child";

  test("refuses a path another account may change, whichever part carries it", () => {
    const entry = `user:deploy allow ${DIRECTORY_RIGHTS}`;
    for (const at of ["/", "/Library", TOOLS, TOOLS_GIT]) {
      const refusal = refusalOf({ ...launcher, ...tools, [at]: { file: at === TOOLS_GIT, acl: [entry] } });
      expect(refusal).toContain(`${at} has an access list that allows user:deploy add_file`);
    }
  });

  test("refuses one on a link", () => {
    const link = { link: "/Library/Developer/Beta", acl: ["group:staff allow delete"] };
    const beta = { "/Library/Developer/Beta/usr/bin/git": { file: true } };
    expect(refusalOf({ ...launcher, ...beta, [SELECTED]: link })).toContain(
      `${SELECTED} has an access list that allows group:staff delete`,
    );
  });

  test("refuses one that cannot be read", () => {
    expect(refusalOf({ ...launcher, ...tools, [TOOLS]: { acl: "unreadable" } })).toContain(
      `${TOOLS} has an access list that cannot be read`,
    );
  });

  test("accepts one that only denies, or allows reading", () => {
    const acl = [
      "group:everyone deny delete",
      "user:backup inherited allow list,search,readattr,readextattr,readsecurity,file_inherit,directory_inherit",
    ];
    expect(behindLauncher(LAUNCHER, undefined, machine({ ...launcher, ...tools, [TOOLS]: { acl } }))).toBe(TOOLS_GIT);
  });

  const answers: [string, string][] = [
    ["nothing", ""],
    ["another path", listed("/tmp")],
    ["a list it does not show", listed("/x", [])],
    ["an entry of an unknown form", listed("/x", ["user:w maybe write"])],
    ["a gap where an entry was", `${listed("/x", ["group:everyone deny delete"])} 2: user:w deny write\n`],
  ];
  for (const [name, answer] of answers)
    test(`is unreadable when the listing shows ${name}`, () => {
      const host = { ...machine({}), listing: () => answer };
      expect(accessListRefusal("/x", host)).toContain("cannot be read");
    });

  test("refuses every right that changes a file, and one it does not know", () => {
    const rights = ["write", "append", "delete", "delete_child", "add_file", "add_subdirectory", "chown"];
    for (const right of [...rights, "writeattr", "writeextattr", "writesecurity", "future_right"]) {
      const host = { ...machine({}), listing: () => listed("/x", [`user:a b allow read,${right}`]) };
      expect(accessListRefusal("/x", host)).toBe(`/x has an access list that allows user:a b ${right}`);
    }
    expect(accessListRefusal("/x", { ...machine({}), listing: () => listed("/x") })).toBeUndefined();
  });
});

describe("the launcher is known by what the file is", () => {
  test("a git of its own at /usr/bin/git is used as it is", () => {
    const own = { [LAUNCHER]: { file: true, content: "... GIT_EXEC_PATH ..." }, [PYTHON]: { file: true } };
    expect(behindLauncher(LAUNCHER, undefined, machine({ ...own, ...tools }))).toBe(LAUNCHER);
    expect(pathGit({ PATH: "/usr/bin" }, "/", machine({ ...own, ...tools }))).toBe(LAUNCHER);
  });

  test("another name of the launcher is the launcher", () => {
    const alias = "/opt/tools/git";
    const shared = { [alias]: { file: true, inode: "shim" } };
    expect(behindLauncher(alias, undefined, machine({ ...launcher, ...tools, ...shared }))).toBe(TOOLS_GIT);
    const copied = { [alias]: { file: true, content: "/usr/lib/libxcselect.dylib" } };
    expect(behindLauncher(alias, undefined, machine({ ...launcher, ...tools, ...copied }))).toBe(TOOLS_GIT);
  });

  const unclear: [string, string, Entry][] = [
    ["the file at /usr/bin/git shows neither", LAUNCHER, { file: true }],
    ["the file cannot be read", BREW, { file: true, content: "unreadable" }],
  ];
  for (const [name, path, entry] of unclear)
    test(`it is refused when ${name}`, () => {
      const host = machine({ ...tools, [path]: entry });
      expect(attempt(() => behindLauncher(path, undefined, host))).toContain(
        `cannot tell whether ${path} is Apple's launcher or a git of its own`,
      );
    });
});

describe("the git on PATH", () => {
  for (const platform of ["linux", "win32"] as const)
    test(`${platform} keeps the git it found`, () => {
      const host = machine({ ...launcher, ...tools }, platform);
      expect(behindLauncher(LAUNCHER, undefined, host)).toBe(LAUNCHER);
      expect(pathGit({ PATH: "/usr/bin" }, "/", host)).toBe("git");
      expect(pathGit({ PATH: "/nowhere" }, "/", host)).toBe("git");
    });

  test("a Mac with Homebrew git first keeps it, by the path it was found at", () => {
    const host = machine({ ...launcher, [BREW]: { file: true, uid: 501 } });
    expect(pathGit({ PATH: "/opt/homebrew/bin:/usr/bin" }, "/", host)).toBe(BREW);
    expect(behindLauncher(BREW, undefined, host)).toBe(BREW);
  });

  test("a Mac with the launcher first, or no PATH, gets the git behind it", () => {
    const host = machine({ ...launcher, ...tools, [BREW]: { file: true } });
    expect(pathGit({ PATH: "/usr/bin:/opt/homebrew/bin" }, "/", host)).toBe(TOOLS_GIT);
    expect(pathGit({}, "/", host)).toBe(TOOLS_GIT);
  });

  test("a file this user may not execute is passed over, as the system passes it", () => {
    const host = machine({ ...launcher, ...tools, "/opt/a/git": { file: true, mode: 0o700 }, [BREW]: { file: true } });
    expect(pathGit({ PATH: "/opt/a:/opt/homebrew/bin" }, "/", host)).toBe(BREW);
  });

  test("a relative or empty entry is the spawn's directory, and the path is not rewritten", () => {
    const asked: string[] = [];
    const host = {
      ...machine({}),
      executable: (path: string) => {
        asked.push(path);
        return false;
      },
    };
    expect(attempt(() => pathGit({ PATH: "/a/link/..:bin:" }, "/work", host))).toContain("PATH holds no git");
    expect(asked).toEqual(["/a/link/../git", "/work/bin/git", "/work//git"]);
  });
});

const onLinux = test.skipIf(process.platform !== "linux" || !existsSync(LAUNCHER));

describe("the fixed-location lookup", () => {
  onLinux("calls the git behind the launcher", () => {
    const host = machine({ ...launcher, ...tools });
    expect(resolveTrustedGit("/worker", host).binary).toBe(TOOLS_GIT);
    expect(resolveTrustedGit("/worker", machine({}, "linux")).binary).not.toBe(TOOLS_GIT);
  });
});

const run = (cwd: string, ...args: string[]): string => {
  const child = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (child.status !== 0) throw new Error(child.stderr);
  return child.stdout.trim();
};

/** A repository whose default branch opts in to the unattended policy. */
function project(files: Record<string, string> = {}): string {
  const dir = makeTree({ "ak.lifecycle.json": '{"policy":"unattended"}\n', ...files }, { provenance: false });
  run(dir, "init", "-q", "-b", "main");
  run(dir, "add", "-A");
  run(dir, "commit", "-q", "-m", "init");
  run(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  run(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  run(dir, "remote", "add", "origin", dir);
  return dir;
}

interface Mac {
  tree: string;
  /** Every start of the launcher and of the tools' git, in order. */
  starts: () => string[];
}

/** The files of a virtual Mac: the launcher under two names, and the tools' git unless `tools` is false. */
function mac(options: { tools?: boolean; acl?: string; mode?: number } = {}): Mac {
  const tree = makeTree({ acl: options.acl ?? "", starts: "" }, { provenance: false });
  const log = join(tree, "starts");
  const program = (path: string, body: string, mode = 0o755) => {
    mkdirSync(dirname(join(tree, path)), { recursive: true });
    for (let at = dirname(path); at !== "/"; at = dirname(at)) chmodSync(join(tree, at), 0o755);
    writeFileSync(join(tree, path), `#!/bin/sh\n${body}\n`);
    chmodSync(join(tree, path), mode);
  };
  chmodSync(tree, 0o755);
  program("/bin/ls", "exit 9");
  program(LAUNCHER, `echo launcher >> '${log}'; echo "python3: can't open file" >&2; exit 2`);
  linkSync(join(tree, LAUNCHER), join(tree, PYTHON));
  const git = `echo tools >> '${log}'; exec /usr/bin/git "$@"`;
  if (options.tools !== false) program(TOOLS_GIT, git, options.mode);
  return { tree, starts: () => readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

const probes = makeTree({}, { provenance: false });
afterAll(() => rmSync(probes, { recursive: true, force: true }));
const source = (path: string) => JSON.stringify(join(REPO, "src", path));

/** Runs `body` in a child on that Mac, and returns the value of its `answer`. */
function onMac(at: Mac, body: string, env: Record<string, string> = {}): JsonObject {
  const script = join(probes, `${Bun.hash(body)}.ts`);
  writeFileSync(
    script,
    `const attempt = (body) => { try { return body(); } catch (cause) { return "threw " + cause.message; } };
const lines = [];
const io = { out: (line) => lines.push(line), err: (line) => lines.push(line) };
${body}
console.log(JSON.stringify(answer));
`,
  );
  const child = Bun.spawnSync([process.execPath, "--preload", join(REPO, "tests/helpers/virtual-mac.ts"), script], {
    cwd: REPO,
    env: { ...process.env, PATH: "/usr/bin:/bin", ...env, AK_TEST_MAC: at.tree },
  });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  const answer: unknown = JSON.parse(child.stdout.toString());
  if (!asJsonObject(answer)) throw new Error("the child printed no answer");
  return answer;
}

/** Every gate path that runs git, by name, on the project `dir`. */
const everySite = (dir: string, state: string) => `
import { git, takeSnapshot } from ${source("lifecycle/gate.ts")};
import { runGit } from ${source("lifecycle/gate-lanes.ts")};
import { exportProtectedRevision } from ${source("lifecycle/protected-export.ts")};
import { commitMessages } from ${source("lifecycle/publish-scan.ts")};
import { runStopVerify } from ${source("lifecycle/stop-verify.ts")};
import { resolvePolicy } from ${source("lifecycle/unattended.ts")};
import { git as kbGit, listWorktrees } from ${source("kb/git.ts")};
import { gitProcess, resolveRunnerGit } from ${source("runner/snapshot.ts")};
const [dir, state] = ${JSON.stringify([dir, state])};
runStopVerify(io, { project: dir, pid: "999999999", head: "refs/heads/main=" + "a".repeat(40) });
const answer = {
  "gate git": git(dir, ["rev-parse", "HEAD"]),
  "gate snapshot": takeSnapshot(dir),
  "gate lanes": runGit(dir, ["rev-parse", "HEAD"]),
  "protected export": attempt(() => exportProtectedRevision(state, dir, "HEAD")),
  "publish scan": commitMessages(dir, "HEAD"),
  "stop verify": lines,
  "unattended policy": resolvePolicy(dir, {}),
  "knowledgebase git": attempt(() => kbGit(dir, ["rev-parse", "HEAD"])),
  "knowledgebase worktrees": attempt(() => listWorktrees(dir)),
  "runner git": attempt(() => gitProcess(resolveRunnerGit(dir), dir, ["rev-parse", "HEAD"])),
};`;

/** The unattended policy of the project `dir`, by the gate's own lookup. */
const policyOf = (dir: string) => `import { resolvePolicy } from ${source("lifecycle/unattended.ts")};
const answer = resolvePolicy(${JSON.stringify(dir)}, {});`;

describe("every gate path that runs git, on a Mac", () => {
  onLinux("starts the git behind the launcher and never the launcher", () => {
    const at = mac();
    const dir = project();
    const head = run(dir, "rev-parse", "HEAD").slice(0, 12);
    const sites = onMac(at, everySite(dir, probes));
    expect(Object.keys(sites)).toHaveLength(10);
    for (const [site, answer] of Object.entries(sites)) expect(JSON.stringify(answer), site).toContain(head);
    expect(new Set(at.starts())).toEqual(new Set(["tools"]));
  });

  onLinux("refuses with the reason when no git behind the launcher is trusted", () => {
    const at = mac({ acl: `${TOOLS}\tuser:deploy allow delete_child\n` });
    const sites = onMac(at, everySite(project(), probes));
    for (const [site, answer] of Object.entries(sites))
      expect(JSON.stringify(answer), site).toContain(
        `${TOOLS} has an access list that allows user:deploy delete_child`,
      );
    expect(sites["unattended policy"]).toMatchObject({ ok: false });
    expect(at.starts()).toEqual([]);
  });

  onLinux("refuses when an access list cannot be read, or the program that reads it is not protected", () => {
    const hidden = onMac(mac({ acl: `${TOOLS}\t?\n` }), policyOf(project()));
    expect(hidden).toMatchObject({ ok: false });
    expect(JSON.stringify(hidden)).toContain(`${TOOLS} has an access list that cannot be read`);
    const open = mac();
    chmodSync(join(open.tree, "bin/ls"), 0o775);
    const unprotected = onMac(open, policyOf(project()));
    expect(unprotected).toMatchObject({ ok: false });
    expect(JSON.stringify(unprotected)).toContain("/bin/ls is not protected");
  });

  onLinux("gives root the same answers as an ordinary account about what others may change", () => {
    const acl = `${TOOLS_GIT}\tuser:deploy allow write\n`;
    const refused = onMac(mac({ acl }), policyOf(project()), { AK_TEST_ROOT: "1" });
    expect(refused).toMatchObject({ ok: false });
    expect(JSON.stringify(refused)).toContain(`${TOOLS_GIT} has an access list that allows user:deploy write`);
    expect(onMac(mac(), policyOf(project()), { AK_TEST_ROOT: "1" })).toMatchObject({ ok: true });
  });

  onLinux("refuses a git only root may run, and never reads it as no policy", () => {
    const at = mac({ mode: 0o700 });
    const sites = onMac(at, everySite(project(), probes));
    for (const [site, answer] of Object.entries(sites))
      expect(JSON.stringify(answer), site).toContain(`${TOOLS_GIT} cannot be run by this user`);
    expect(sites["unattended policy"]).toMatchObject({ ok: false });
  });

  onLinux("finds the program the system would find through a link and `..`", () => {
    const at = mac();
    const dir = project();
    // link/.. is where the link leads, then up: work/deep, never work.
    const work = makeTree({ "deep/sub/keep": "", git: "" }, { provenance: false });
    symlinkSync("deep/sub", join(work, "link"));
    linkSync(join(at.tree, LAUNCHER), join(work, "deep/git"));
    writeFileSync(join(work, "git"), "#!/bin/sh\nexit 7\n");
    chmodSync(join(work, "git"), 0o755);
    const env = { PATH: `${work}/link/..` };
    const sites = onMac(at, everySite(dir, probes), env);
    const head = run(dir, "rev-parse", "HEAD").slice(0, 12);
    for (const [site, answer] of Object.entries(sites)) expect(JSON.stringify(answer), site).toContain(head);
    expect(at.starts()).not.toContain("launcher");
  });

  onLinux("keeps another git that PATH names, without a second search", () => {
    const at = mac();
    const brew = makeTree({}, { provenance: false });
    writeFileSync(join(brew, "git"), `#!/bin/sh\necho "$0"\n`);
    chmodSync(join(brew, "git"), 0o755);
    const sites = onMac(
      at,
      `import { runGit } from ${source("lifecycle/gate-lanes.ts")};
const answer = { text: runGit("/", ["status"]).text };`,
      { PATH: `${brew}:/usr/bin` },
    );
    expect(sites).toEqual({ text: join(brew, "git") });
  });
});

interface Bound {
  dir: string;
  kb: string;
  registry: string;
  /** A page to publish. */
  file: string;
}

/** A project bound to a registered knowledgebase that holds one page and no artifacts. */
function bound(): Bound {
  const kb = makeTree({ "projects/demo/runs/artifacts.jsonl": "" }, { provenance: false });
  run(kb, "init", "-q", "-b", "main");
  run(kb, "add", "-A");
  run(kb, "commit", "-q", "-m", "init");
  const dir = project({
    "ak.kb.yaml": "backend: local-git\nproject: demo\nlocator:\n  knowledgebase: kb\n",
    "page.md": "A page.\n",
  });
  const registry = join(probes, `${Bun.hash(kb)}.json`);
  writeFileSync(registry, JSON.stringify({ knowledgebases: { kb: { path: kb } } }));
  return { dir, kb, registry, file: join(dir, "page.md") };
}

const callers = ({ dir, kb, registry, file }: Bound) => `
import { runKb } from ${source("kb/cli.ts")};
import { resolveKnowledgebase } from ${source("kb/binding.ts")};
import { lookupCommittedArtifact, lookupPublishedProject } from ${source("kb/local-git.ts")};
import { checkKnowledgebase } from ${source("maintenance/cli.ts")};
import { eventsFromKbFindings } from ${source("learn/review/ingest.ts")};
const [dir, kb, registry, file] = ${JSON.stringify([dir, kb, registry, file])};
const resolved = { binding: { backend: "local-git", project: "demo", locator: { knowledgebase: "kb" } }, knowledgebase: "kb", root: kb };
const ak = (...argv) => {
  lines.length = 0;
  const code = runKb(argv, { cwd: dir, registry, io });
  return { code, lines: [...lines] };
};
const answer = {
  check: ak("check"),
  read: ak("read", "--kind", "adr", "--scope", "project"),
  publish: ak("publish", "document", "--file", file, "--kind", "adr", "--scope", "project", "--id", "a", "--title", "A"),
  register: ak("register", "other", kb),
  intake: ak("bundle-intake", "--bundle", file, "--sha256", "a".repeat(64), "--task", "t", "--home", "h", "--generation", "g"),
  resolve: resolveKnowledgebase(dir, registry),
  project: lookupPublishedProject(resolved, "demo"),
  artifact: lookupCommittedArtifact(resolved, "t"),
  doctor: checkKnowledgebase(dir, registry),
  learn: attempt(() => eventsFromKbFindings(kb, "demo")),
};`;

describe("the knowledgebase names the refusal, not the repository", () => {
  onLinux("through every caller when git is refused, and not at all when it is not", () => {
    const fixture = bound();
    const refused = onMac(mac({ tools: false }), callers(fixture));
    expect(Object.keys(refused)).toHaveLength(10);
    for (const [caller, answer] of Object.entries(refused))
      expect(JSON.stringify(answer), caller).toContain("no trusted git was found behind it");
    for (const command of ["check", "read", "publish", "register", "intake"])
      expect(refused[command], command).toMatchObject({ code: 1 });
    expect(refused.resolve).toMatchObject({ state: "failed", issues: [{ rule: "kb.git-unavailable" }] });

    const worked = onMac(mac(), callers(fixture));
    expect(JSON.stringify(worked)).not.toContain("no trusted git");
    expect(worked.read).toMatchObject({ code: 0 });
    expect(worked.publish).toMatchObject({ code: 0 });
    expect(worked.project).toEqual({ status: "absent" });
  });

  onLinux("when a run is opened and PATH holds no git", () => {
    const { dir, registry } = bound();
    const ticket = join(probes, "ticket.json");
    writeFileSync(ticket, JSON.stringify({ id: "T-1" }));
    const asked = { project: dir, dir: join(probes, "evidence"), ticket, registry };
    const body = `import { openRun } from ${source("lifecycle/gate.ts")};
const answer = openRun(${JSON.stringify(asked)});`;
    expect(onMac(mac(), body, { PATH: "/nowhere" })).toEqual({
      ok: false,
      reason: "PATH holds no git that this user can execute",
    });
  });

  onLinux("when the runner compares committed records, rather than finding no project", () => {
    const { dir, registry } = bound();
    // The lookups start() makes, called by name: a charter would add nothing to what they are asked here.
    const body = `import { Runner } from ${source("runner/core.ts")};
const runner = new Runner(${JSON.stringify(makeTree({}, { provenance: false }))}, ${JSON.stringify(dir)}, ${JSON.stringify(REPO)});
const head = ${JSON.stringify(run(dir, "rev-parse", "HEAD"))};
const answer = {
  records: attempt(() => runner.committedKbView("demo", "T-1", head, runner.kbGit())),
  project: attempt(() => runner.projectLookup("demo", head, runner.kbGit())),
};`;
    const env = { AK_KB_REGISTRY: registry };
    const refused = onMac(mac(), body, { ...env, PATH: "/nowhere" });
    for (const [lookup, answer] of Object.entries(refused))
      expect(JSON.stringify(answer), lookup).toContain("PATH holds no git that this user can execute");
    expect(onMac(mac(), body, env)).toMatchObject({ records: { project: false }, project: { lookup: "absent" } });
  });
});
