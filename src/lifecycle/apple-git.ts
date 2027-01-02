/**
 * The real git behind Apple's launcher.
 *
 * On macOS `/usr/bin/git` and `/usr/bin/python3` are one file, which picks the tool to run from the
 * name it was started by. Under load it has started python3 when git was asked for, so the gate calls
 * the tool behind it by path. The lookup starts two programs, both by fixed path with an environment
 * of its own: `/bin/ls`, to read access lists, and the git it is about to return, to see that it runs.
 * It reads no caller variable but PATH, so DEVELOPER_DIR, SDKROOT and the `xcrun` cache cannot steer it.
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants, lstatSync, readFileSync, readlinkSync, statSync, type Stats } from "node:fs";
import { posix } from "node:path";

/** The part of a file's `lstat` the trust check reads. */
type FileFacts = Pick<Stats, "uid" | "mode" | "isFile" | "isSymbolicLink">;

/** What the lookup asks of the machine. Tests pass their own; every gate path uses `HOST`. */
export interface GitHost {
  platform: NodeJS.Platform;
  lstat: (path: string) => FileFacts;
  readlink: (path: string) => string;
  /** What `/bin/ls -lde` prints for `path`; throws when it prints nothing usable. */
  listing: (path: string) => string;
  /** One string per file, links followed; undefined when there is none. */
  identity: (path: string) => string | undefined;
  /** Whether the file at `path`, links followed, contains `text`; throws when it cannot be read. */
  contains: (path: string, text: string) => boolean;
  /** Whether `path` is a regular file this process may execute, links followed. */
  executable: (path: string) => boolean;
  /** What `path --version` prints; throws when it does not run. */
  version: (path: string) => string;
}

const LAUNCHER = "/usr/bin/git";
/** Other names of the launcher. A file shared with one of them picks its tool by name; git does not. */
const OTHER_TOOLS = ["/usr/bin/python3", "/usr/bin/clang", "/usr/bin/make"] as const;
const LS = "/bin/ls";
const COMMAND_LINE_TOOLS = "/Library/Developer/CommandLineTools";

/** Where Apple's tools live: the directory `xcode-select` recorded, then the two default installs. */
const DEVELOPER_DIRECTORIES = [
  "/var/db/xcode_select_link",
  COMMAND_LINE_TOOLS,
  "/Applications/Xcode.app/Contents/Developer",
] as const;

const MAX_LINKS = 32;

const parts = (path: string): string[] => path.split("/").filter((part) => part !== "" && part !== ".");
const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
const isMissing = (cause: unknown): boolean => cause instanceof Error && "code" in cause && cause.code === "ENOENT";

/** Runs a fixed program with nothing of the caller's environment, or throws why it did not finish. */
function runClean(program: string, args: readonly string[]): string {
  const run = spawnSync(program, args, { cwd: "/", env: { LC_ALL: "C" }, encoding: "utf8", timeout: 30_000 });
  if (run.error !== undefined) throw run.error;
  if (run.status !== 0) throw new Error(`${program} exited ${run.status ?? run.signal}`);
  return run.stdout;
}

const answers = new Map<string, string>();

/**
 * `ask()`, once for each state of the file: a changed file, mode or access list has a new change time.
 * With `links`, a link is a file of its own rather than what it leads to.
 */
function once(question: string, path: string, ask: () => string, links = false): string {
  const { dev, ino, ctimeNs } = (links ? lstatSync : statSync)(path, { bigint: true });
  const key = [question, path, dev, ino, ctimeNs].join("\0");
  const answer = answers.get(key) ?? ask();
  answers.set(key, answer);
  return answer;
}

/** `ls` is trusted by where it is: a file of root's, in directories of root's, that no mode opens. */
function requireSystemLs(): void {
  for (const path of ["/", posix.dirname(LS), LS]) {
    const facts = lstatSync(path);
    if (facts.uid !== 0 || facts.isSymbolicLink() || (facts.mode & 0o022) !== 0)
      throw new Error(`${path} is not protected`);
  }
}

const HOST: GitHost = {
  platform: process.platform,
  lstat: (path) => lstatSync(path),
  readlink: (path) => readlinkSync(path),
  listing: (path) =>
    once(
      "listing",
      path,
      () => {
        requireSystemLs();
        return runClean(LS, ["-lde", path]);
      },
      true,
    ),
  identity(path) {
    const file = statSync(path, { throwIfNoEntry: false });
    return file === undefined ? undefined : `${file.dev}:${file.ino}`;
  },
  contains: (path, text) => once(text, path, () => String(readFileSync(path).includes(text))) === "true",
  executable(path) {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
  version: (path) => once("version", path, () => runClean(path, ["--version"])),
};

/** The rights and flags an access list may allow an account without letting it change the file. */
const HARMLESS = new Set([
  "read",
  "execute",
  "list",
  "search",
  "readattr",
  "readextattr",
  "readsecurity",
  "file_inherit",
  "directory_inherit",
  "limit_inherit",
  "only_inherit",
]);

/** What in a listing of `path` lets an account change it, or keeps that from being known. */
function accessListProblem(path: string, listing: string): string | undefined {
  const unknown = `${path} has an access list that cannot be read`;
  const [header = "", ...entries] = listing.replace(/\n$/, "").split("\n");
  const shown = /^[-dl][-rwxsStT]{9}([ +@%]) +\d+ /.exec(header);
  const named = header.endsWith(` ${path}`) || header.includes(` ${path} -> `);
  if (shown === null || !named || (shown[1] === "+" && entries.length === 0)) return unknown;
  for (const [index, entry] of entries.entries()) {
    const read = /^ (\d+): (.+?)(?: inherited)? (allow|deny) ([a-z_,]*)$/.exec(entry);
    if (read === null || Number(read[1]) !== index) return unknown;
    const right = (read[4] ?? "").split(",").find((name) => name !== "" && !HARMLESS.has(name));
    if (read[3] === "allow" && right !== undefined)
      return `${path} has an access list that allows ${read[2] ?? "an account"} ${right}`;
  }
  return undefined;
}

/** Why `path` may be changed by way of its access list, or undefined when it may not. */
export function accessListRefusal(path: string, host: GitHost = HOST): string | undefined {
  try {
    return accessListProblem(path, host.listing(path));
  } catch (cause) {
    return `${path} has an access list that cannot be read (${messageOf(cause)})`;
  }
}

/**
 * The real path of `path`, provided only root can change what it names. Every directory, link and
 * file crossed on the way must belong to root, be closed to group and others, and have no access list
 * that lets any account change it. The access list is read, not tried, so the answer covers accounts
 * other than this one and holds under root too. That also closes the gap between this check and the
 * spawn: nobody but root can swap a component in between.
 */
function rootOnlyPath(path: string, host: GitHost): string {
  const check = (at: string): FileFacts => {
    let facts: FileFacts;
    try {
      facts = host.lstat(at);
    } catch (cause) {
      throw new Error(isMissing(cause) ? `${at} does not exist` : `${at} cannot be read`, { cause });
    }
    if (facts.uid !== 0) throw new Error(`${at} is not owned by root`);
    // A link's own mode is ignored by the system; its directory decides who may replace it.
    if (!facts.isSymbolicLink() && (facts.mode & 0o022) !== 0)
      throw new Error(`${at} is writable by its group or by others`);
    const refusal = accessListRefusal(at, host);
    if (refusal !== undefined) throw new Error(refusal);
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

/**
 * Whether the file at `path` is Apple's launcher, under any name: it is the file another tool's name
 * leads to, or it links the library that picks the tool. A git says so by the variable only git reads.
 * Throws when the file where Apple puts the launcher shows neither, or a file cannot be read.
 */
function isLauncher(path: string, host: GitHost): boolean {
  const file = host.identity(path);
  if (file !== undefined && OTHER_TOOLS.some((tool) => host.identity(tool) === file)) return true;
  const unclear = `cannot tell whether ${path} is Apple's launcher or a git of its own`;
  try {
    if (host.contains(path, "GIT_EXEC_PATH")) return false;
    if (host.contains(path, "libxcselect")) return true;
  } catch (cause) {
    throw new Error(`${unclear}: ${messageOf(cause)}`, { cause });
  }
  if (file === host.identity(LAUNCHER)) throw new Error(unclear);
  return false;
}

function toolGit(directory: string, host: GitHost, refuse: (path: string) => boolean): string {
  const binary = rootOnlyPath(`${directory}/usr/bin/git`, host);
  const facts = host.lstat(binary);
  if (!facts.isFile() || (facts.mode & 0o111) === 0) throw new Error(`${binary} is not an executable file`);
  if (posix.basename(binary) !== "git") throw new Error(`${binary} is not named git`);
  if (isLauncher(binary, host)) throw new Error(`${binary} is the launcher again`);
  if (refuse(binary)) throw new Error(`${binary} is inside the worker root`);
  let version: string;
  try {
    version = host.version(binary);
  } catch (cause) {
    throw new Error(`${binary} cannot be run by this user (${messageOf(cause)})`, { cause });
  }
  if (!version.startsWith("git version ")) throw new Error(`${binary} does not answer as git`);
  return binary;
}

/** What to do about a launcher with no trusted git behind it: install the tools, or repair them. */
function remedy(host: GitHost): string {
  try {
    host.lstat(`${COMMAND_LINE_TOOLS}/usr/bin/git`);
  } catch (cause) {
    if (isMissing(cause)) return "install the Command Line Tools with `xcode-select --install`";
  }
  return "the Command Line Tools are installed but were refused: repair what is named above, or reinstall them";
}

/**
 * `binary`, or the git behind it when `binary` is Apple's launcher on macOS. Throws when the launcher
 * is found and no git behind it is trusted, or when it is unclear whether `binary` is the launcher; the
 * launcher itself is never returned. `refuse` names paths the caller does not accept.
 */
export function behindLauncher(
  binary: string,
  refuse: (path: string) => boolean = () => false,
  host: GitHost = HOST,
): string {
  if (host.platform !== "darwin" || !isLauncher(binary, host)) return binary;
  const reasons: string[] = [];
  for (const directory of DEVELOPER_DIRECTORIES) {
    try {
      return toolGit(directory, host, refuse);
    } catch (cause) {
      reasons.push(messageOf(cause));
    }
  }
  throw new Error(
    `${binary} is Apple's launcher and no trusted git was found behind it (${[...new Set(reasons)].join("; ")}); ${remedy(host)}`,
  );
}

/**
 * The program to spawn where a gate path runs the `git` on the caller's PATH. On macOS it is the file
 * the system would find for the `env` and `cwd` of the spawn, by the absolute path it was found at, so
 * the spawn does not search again; Apple's launcher is replaced as in `behindLauncher`. PATH is joined
 * as written, since a `..` after a link is the system's to follow. Throws when PATH holds no git.
 * Elsewhere it is the name `git`.
 */
export function pathGit(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  host: GitHost = HOST,
): string {
  if (host.platform !== "darwin") return "git";
  for (const entry of (env.PATH ?? "/usr/bin:/bin").split(posix.delimiter)) {
    const found = `${entry.startsWith("/") ? entry : `${cwd}/${entry}`}/git`;
    if (host.executable(found)) return behindLauncher(found, undefined, host);
  }
  throw new Error("PATH holds no git that this user can execute");
}
