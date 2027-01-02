/**
 * The real git behind Apple's launcher.
 *
 * On macOS `/usr/bin/git` and `/usr/bin/python3` are one file, which picks the tool to run from the
 * name it was started by. Under load it has started python3 when git was asked for, so the gate calls
 * the tool behind it by path. The lookup reads the file system only: it starts no program and reads
 * no environment variable, so DEVELOPER_DIR, SDKROOT and the per-user `xcrun` cache cannot steer it.
 */
import { accessSync, constants, lstatSync, readlinkSync, realpathSync, statSync, type Stats } from "node:fs";
import { posix } from "node:path";

/** The part of a file's `lstat` the trust check reads. */
export type FileFacts = Pick<Stats, "uid" | "mode" | "isFile" | "isSymbolicLink">;

/** What the lookup asks of the machine. Tests pass their own; every gate path uses `HOST`. */
export interface GitHost {
  platform: NodeJS.Platform;
  /** Whether `path` is the launcher, under any of its names. */
  isLauncher: (path: string) => boolean;
  lstat: (path: string) => FileFacts;
  readlink: (path: string) => string;
  /** Whether this process may write `path`, which also answers for an access list the mode omits. */
  writable: (path: string) => boolean;
  /** The real path of an executable file, or undefined when `path` is not one. */
  executable: (path: string) => string | undefined;
}

const LAUNCHER = "/usr/bin/git";

/** Where Apple's tools live: the directory `xcode-select` recorded, then the two default installs. */
const DEVELOPER_DIRECTORIES = [
  "/var/db/xcode_select_link",
  "/Library/Developer/CommandLineTools",
  "/Applications/Xcode.app/Contents/Developer",
] as const;

const MAX_LINKS = 32;

const parts = (path: string): string[] => path.split("/").filter((part) => part !== "" && part !== ".");

const HOST: GitHost = {
  platform: process.platform,
  isLauncher(path) {
    if (path === LAUNCHER) return true;
    const launcher = statSync(LAUNCHER, { throwIfNoEntry: false });
    const file = statSync(path, { throwIfNoEntry: false });
    return launcher !== undefined && file !== undefined && launcher.dev === file.dev && launcher.ino === file.ino;
  },
  lstat: (path) => lstatSync(path),
  readlink: (path) => readlinkSync(path),
  writable(path) {
    // Root passes every access check, so the answer says nothing about anyone else.
    if (process.getuid?.() === 0) return false;
    try {
      accessSync(path, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  },
  executable(path) {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile() ? realpathSync(path) : undefined;
    } catch {
      return undefined;
    }
  },
};

/**
 * The real path of `path`, provided only root can change what it names. Every directory, link and
 * file crossed on the way must belong to root and be closed to group and others. That also closes the
 * gap between this check and the spawn: nobody but root can swap a component in between.
 */
function rootOnlyPath(path: string, host: GitHost): string {
  const check = (at: string): FileFacts => {
    let facts: FileFacts;
    try {
      facts = host.lstat(at);
    } catch (cause) {
      const missing = cause instanceof Error && "code" in cause && cause.code === "ENOENT";
      throw new Error(missing ? `${at} does not exist` : `${at} cannot be read`, { cause });
    }
    if (facts.uid !== 0) throw new Error(`${at} is not owned by root`);
    // A link's own mode is ignored by the system; its directory decides who may replace it.
    if (facts.isSymbolicLink()) return facts;
    if ((facts.mode & 0o022) !== 0) throw new Error(`${at} is writable by its group or by others`);
    if (host.writable(at)) throw new Error(`${at} is writable by this user`);
    return facts;
  };
  const rest = parts(path);
  let at = "/";
  let links = 0;
  check(at);
  for (let name = rest.shift(); name !== undefined; name = rest.shift()) {
    const next = posix.join(at, name);
    if (!check(next).isSymbolicLink()) {
      at = next;
      continue;
    }
    links += 1;
    if (links > MAX_LINKS) throw new Error(`${path} crosses too many links`);
    const target = host.readlink(next);
    if (target.startsWith("/")) at = "/";
    rest.unshift(...parts(target));
  }
  return at;
}

function toolGit(directory: string, host: GitHost, refuse: (path: string) => boolean): string {
  const binary = rootOnlyPath(`${directory}/usr/bin/git`, host);
  const facts = host.lstat(binary);
  if (!facts.isFile() || (facts.mode & 0o111) === 0) throw new Error(`${binary} is not an executable file`);
  if (posix.basename(binary) !== "git") throw new Error(`${binary} is not named git`);
  if (host.isLauncher(binary)) throw new Error(`${binary} is the launcher again`);
  if (refuse(binary)) throw new Error(`${binary} is inside the worker root`);
  return binary;
}

/**
 * `binary`, or the git behind it when `binary` is Apple's launcher on macOS. Throws when the launcher
 * is found and no git behind it is trusted; the launcher itself is never returned. `refuse` names
 * paths the caller does not accept.
 */
export function behindLauncher(
  binary: string,
  refuse: (path: string) => boolean = () => false,
  host: GitHost = HOST,
): string {
  if (host.platform !== "darwin" || !host.isLauncher(binary)) return binary;
  const reasons: string[] = [];
  for (const directory of DEVELOPER_DIRECTORIES) {
    try {
      return toolGit(directory, host, refuse);
    } catch (cause) {
      reasons.push(cause instanceof Error ? cause.message : String(cause));
    }
  }
  throw new Error(
    `${binary} is Apple's launcher and no trusted git was found behind it (${reasons.join("; ")}); ` +
      "install the Command Line Tools with `xcode-select --install`",
  );
}

/**
 * The program to spawn where a gate path runs the `git` on the caller's PATH: the name `git`, as
 * before, unless PATH leads to Apple's launcher on macOS. Throws as `behindLauncher` does.
 */
export function pathGit(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  host: GitHost = HOST,
): string {
  if (host.platform !== "darwin") return "git";
  for (const entry of (env.PATH ?? "/usr/bin:/bin").split(posix.delimiter)) {
    const found = host.executable(posix.resolve(cwd, entry, "git"));
    if (found !== undefined) return host.isLauncher(found) ? behindLauncher(found, undefined, host) : "git";
  }
  return "git";
}
