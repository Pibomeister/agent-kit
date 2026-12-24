/**
 * Where learning state lives, and how a working directory maps to a project.
 *
 * Ledgers are written under `<configDir>/projects/<folder>/agent-kit/<loop>/`
 * and never inside a repository: no candidate directory, no `.git/info/exclude`
 * edit, nothing a `git status` in the project would show.
 *
 * The memory loop is the exception to `<configDir>`: its ledgers live beside the
 * learn runtime store the scheduled tick writes (`memoryHome`), so a host started
 * with another `CLAUDE_CONFIG_DIR` that shares that store reads the same lessons.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import type { LearnConfig } from "./config.ts";
import { run } from "./proc.ts";

export type Loop = "review" | "memory" | "skills";

/** Claude Code's convention: every non-alphanumeric except `-` becomes `-`. `/Users/bob/my_app` -> `-Users-bob-my-app`. */
export function projectFolderName(path: string): string {
  return resolve(path).replace(/[^A-Za-z0-9-]/g, "-");
}

/**
 * claude-reflect's own convention keeps underscores and dots: `/Users/bob/my_app` -> `-Users-bob-my_app`.
 * Both are needed because each tool reads its own directory under `projects/`.
 */
export function reflectFolderName(path: string): string {
  return `-${resolve(path).replace(/[\\/]/g, "-").replace(/^-+/, "")}`;
}

/**
 * The main worktree root, so every linked worktree shares one ledger. Spawns git,
 * so it is for foreground use only; a scheduled tick uses `rootOf` instead.
 */
export function mainRepoRoot(cwd: string): string | null {
  const result = run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, timeoutMs: 10_000 });
  const common = result.code === 0 ? result.stdout.trim() : "";
  // A linked worktree made by Windows git names its gitdir `C:/...`, which git under WSL cannot follow;
  // the pointer read with `hostPath` still finds the main root.
  if (common === "") return linkedWorktree(cwd)?.root ?? null;
  return common.endsWith("/.git") || common.endsWith("\\.git") ? dirname(common) : common;
}

/** The top of the worktree holding `cwd`, linked or main. Spawns git, so foreground only, like `mainRepoRoot`. */
export function worktreeRoot(cwd: string): string | null {
  const result = run(["git", "rev-parse", "--show-toplevel"], { cwd, timeoutMs: 10_000 });
  const top = result.stdout.trim();
  return result.code !== 0 || top === "" ? null : resolve(top);
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** `cwd` and each directory above it, as far as git would search: a directory listed in GIT_CEILING_DIRECTORIES is not searched from below. */
function searched(cwd: string): string[] {
  const ceilings = new Set(
    (process.env.GIT_CEILING_DIRECTORIES ?? "")
      .split(delimiter)
      .filter((entry) => entry !== "")
      .map((entry) => resolve(entry)),
  );
  const dirs = [resolve(cwd)];
  for (;;) {
    const dir = dirs[dirs.length - 1] ?? "";
    const parent = dirname(dir);
    if (parent === dir || ceilings.has(parent)) return dirs;
    dirs.push(parent);
  }
}

/**
 * Main repo root found by walking up for a `.git` directory, with stat only.
 *
 * Never opens a file and never spawns git. Under a macOS scheduler, opening a
 * file inside a protected folder blocks uninterruptibly on the privacy prompt
 * and ignores every timeout, so discovery may only stat. A linked worktree
 * (whose `.git` is a file) returns null; its main root registers from its own
 * foreground sessions instead.
 *
 * Stops where git stops, so this walk and `mainRepoRoot` agree on what is outside.
 */
export function rootOf(cwd: string): string | null {
  return searched(cwd).find((dir) => isDirectory(join(dir, ".git"))) ?? null;
}

/**
 * Whether `path` is one of the macOS privacy-protected folders under `home` (Documents, Desktop,
 * Downloads) or sits inside one. Decided from the two paths as text, so asking can never raise the
 * prompt the answer exists to avoid; names compare without case, as the default macOS volume does.
 * False on every other platform.
 */
export function inProtectedFolder(path: string, home: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "darwin") return false;
  const [folder] = relative(resolve(home).toLowerCase(), resolve(path).toLowerCase()).split(sep);
  return folder === "documents" || folder === "desktop" || folder === "downloads";
}

/**
 * Resolve a linked worktree through its `.git` pointer and administrative `commondir`, without
 * running Git. `root` is the main worktree or bare common repository. The read guard covers each
 * target before its contents are opened. Null for a main worktree, a missing pointer or an
 * unreadable target.
 */
export function linkedWorktree(
  cwd: string,
  canRead: (path: string) => boolean = () => true,
): { worktree: string; root: string } | null {
  for (const worktree of searched(cwd)) {
    const pointer = join(worktree, ".git");
    try {
      const stat = statSync(pointer, { throwIfNoEntry: false });
      if (stat === undefined) continue;
      if (!stat.isFile()) return null;
      if (!canRead(pointer)) return null;
      const gitdir = /^gitdir: (.+)$/m.exec(readFileSync(pointer, "utf8"))?.[1];
      if (gitdir === undefined) return null;
      const administrative = resolve(worktree, hostPath(gitdir.trim()));
      const commonPath = join(administrative, "commondir");
      if (!canRead(commonPath)) return null;
      const common = resolve(administrative, hostPath(readFileSync(commonPath, "utf8").trim()));
      if (!canRead(common)) return null;
      return { worktree, root: common.endsWith(`${sep}.git`) ? dirname(common) : common };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * A path another host on the same machine recorded, as this host spells it. Under WSL, Windows
 * agents record `C:\Users\x` and `\\wsl.localhost\<distro>\home\x`; the Linux side sees those as
 * `/mnt/c/Users/x` and `/home/x`. Text only, never a stat. Unchanged on Windows and for any path
 * that is neither form. The drive mount root is `AK_LEARN_WSL_MOUNT` when set, else `/mnt`.
 */
export function hostPath(
  path: string,
  platform: NodeJS.Platform = process.platform,
  mount: string = process.env.AK_LEARN_WSL_MOUNT?.trim() || "/mnt",
): string {
  if (platform === "win32") return path;
  const unc = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/][^\\/]+(?:[\\/](.*))?$/i.exec(path);
  if (unc !== null) return `/${(unc[1] ?? "").replace(/\\/g, "/")}`.replace(/(.)\/+$/, "$1");
  const drive = /^([A-Za-z]):(?:[\\/](.*))?$/.exec(path);
  if (drive === null) return path;
  const rest = (drive[2] ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  return `${mount.replace(/\/+$/, "")}/${(drive[1] ?? "").toLowerCase()}${rest === "" ? "" : `/${rest}`}`;
}

/** `<configDir>/projects/<folder>/agent-kit`. */
export function projectLedgerRoot(config: LearnConfig, repoRoot: string): string {
  return join(config.configDir, "projects", projectFolderName(repoRoot), "agent-kit");
}

/** `path` resolved through every symlink, or null when it does not exist or cannot be resolved. */
function real(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * The config directory whose `projects/` holds memory ledgers: the one that owns the learn runtime
 * store (`<home>/agent-kit/learn`). A second config directory whose `agent-kit` links to the first's
 * shares its store, and so its memory ledgers, while its own `projects/` keeps host-specific files.
 * Found by resolving symlinks, which reads no file. `configDir` itself, spelled as configured, when
 * the store resolves back to it or does not exist yet, so a single-config install is unchanged.
 */
export function memoryHome(config: LearnConfig): string {
  const learn = real(config.runtimeDir);
  const agentKit = learn === null ? real(dirname(config.runtimeDir)) : dirname(learn);
  if (agentKit === null) return config.configDir;
  const home = dirname(agentKit);
  return home === real(config.configDir) ? config.configDir : home;
}

/**
 * The memory ledger for a project root, under `memoryHome`. A ledger that only exists at the
 * per-config-dir location an older version wrote is read where it is: nothing is moved.
 */
export function memoryLedgerDir(config: LearnConfig, repoRoot: string): string {
  const home = memoryHome(config);
  const tail = join("projects", projectFolderName(repoRoot), "agent-kit", "memory");
  const canonical = join(home, tail);
  if (home === config.configDir) return canonical;
  const legacy = join(config.configDir, tail);
  return !existsSync(canonical) && existsSync(legacy) ? legacy : canonical;
}

/** One git repository per loop, so each loop commits and reverts on its own history. */
export function loopDir(config: LearnConfig, repoRoot: string, loop: Loop): string {
  return loop === "memory" ? memoryLedgerDir(config, repoRoot) : join(projectLedgerRoot(config, repoRoot), loop);
}

/** The runtime-wide project registry: folder -> { root, mem_project, last_seen }. */
export function registryPath(config: LearnConfig): string {
  return join(config.runtimeDir, "projects.json");
}

/** Linked worktree path -> registered root, written by foreground sessions for the scheduled tick to read. */
export function worktreesPath(config: LearnConfig): string {
  return join(config.runtimeDir, "worktrees.json");
}

export function tickLogPath(config: LearnConfig): string {
  return join(config.runtimeDir, "tick.log");
}
