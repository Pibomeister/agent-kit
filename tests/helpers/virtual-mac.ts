/**
 * A preload that gives one child process a Mac: `process.platform` is darwin, and the system paths
 * below are read from the tree `AK_TEST_MAC` names, as files of root's. `/bin/ls` answers for that
 * tree, a program is found on PATH as the system finds it, and the process is an ordinary account, or
 * root when `AK_TEST_ROOT` is set: root may execute what anyone may, and every check of a right passes.
 * It runs before any product module, so their `node:fs` and `node:child_process` imports get it.
 * It stands for the rules of a Mac, not for one: nothing here is proof about real macOS.
 *
 * In the tree, each line of `acl` is a path, a tab and an entry of its access list, or `?` when the
 * list cannot be read.
 */
import type { SpawnSyncOptions } from "node:child_process";
import type { StatSyncOptions } from "node:fs";
import { posix } from "node:path";

const tree = process.env.AK_TEST_MAC ?? "";
const fs = process.getBuiltinModule("node:fs");
const childProcess = process.getBuiltinModule("node:child_process");
const real = { ...fs };
const spawn = childProcess.spawnSync;
const asRoot = process.env.AK_TEST_ROOT !== undefined;
const SYSTEM = /^\/$|^\/(?:bin|Applications|Library|usr\/bin|var\/db)(?:\/|$)/;

const accessLists = new Map<string, string[]>();
for (const line of real.readFileSync(`${tree}/acl`, "utf8").split("\n").filter(Boolean)) {
  const [path = "", entry = ""] = line.split("\t");
  accessLists.set(path, [...(accessLists.get(path) ?? []), entry]);
}
const at = (path: string): string => (SYSTEM.test(path) ? `${tree}${path}` : path);
const failure = (code: string, path: string) => Object.assign(new Error(`${code}: ${path}`), { code });

function rootOwned<Facts extends object | undefined>(path: string, found: Facts, options?: StatSyncOptions): Facts {
  if (found !== undefined && SYSTEM.test(path))
    Object.defineProperty(found, "uid", { value: options?.bigint === true ? 0n : 0 });
  return found;
}

/** Whether this account may execute the file: of a file of root's, the last bit decides for an ordinary one. */
function executable(path: string): boolean {
  const file = real.statSync(at(path), { throwIfNoEntry: false });
  const bits = asRoot ? 0o111 : SYSTEM.test(path) ? 0o001 : 0o100;
  return file?.isFile() === true && (file.mode & bits) !== 0;
}

function access(path: string, mode?: number): void {
  if (mode === fs.constants.X_OK && SYSTEM.test(path) && !executable(path)) throw failure("EACCES", path);
  real.accessSync(at(path), mode);
}

function listing(path: string): string {
  const file = real.lstatSync(at(path));
  const entries = accessLists.get(path);
  if (entries?.includes("?") === true) throw failure("EPERM", path);
  const kind = file.isSymbolicLink() ? "l" : file.isDirectory() ? "d" : "-";
  const target = file.isSymbolicLink() ? ` -> ${real.readlinkSync(at(path))}` : "";
  const header = `${kind}rwxr-xr-x${entries === undefined ? " " : "+"}  2 root  wheel  64 Jan  1 00:00 ${path}${target}`;
  return [header, ...(entries ?? []).map((entry, index) => ` ${index}: ${entry}`), ""].join("\n");
}

function start(program: string, args: readonly string[], options: SpawnSyncOptions = {}) {
  const cwd = String(options.cwd ?? process.cwd());
  const search = (options.env ?? process.env).PATH ?? "/usr/bin:/bin";
  const found = program.includes("/")
    ? program
    : search
        .split(":")
        .map((entry) => `${posix.isAbsolute(entry) ? entry : `${cwd}/${entry}`}/${program}`)
        .find(executable);
  if (found === "/bin/ls") {
    try {
      return { status: 0, signal: null, stdout: listing(args.at(-1) ?? ""), stderr: "" };
    } catch {
      return { status: 1, signal: null, stdout: "", stderr: "ls: Operation not permitted" };
    }
  }
  if (found === undefined || !executable(found))
    return { status: null, signal: null, stdout: null, stderr: null, error: failure("EACCES", program) };
  return spawn(at(found), args, options);
}

Object.defineProperty(process, "platform", { value: "darwin" });
if (asRoot) for (const name of ["getuid", "geteuid"]) Reflect.set(process, name, () => 0);
Reflect.set(fs, "lstatSync", (path: string, options?: StatSyncOptions) =>
  rootOwned(path, real.lstatSync(at(path), options), options),
);
Reflect.set(fs, "statSync", (path: string, options?: StatSyncOptions) =>
  rootOwned(path, real.statSync(at(path), options), options),
);
Reflect.set(fs, "accessSync", access);
Reflect.set(fs, "readlinkSync", (path: string) => real.readlinkSync(at(path)));
Reflect.set(fs, "readFileSync", (path: string, options?: BufferEncoding) =>
  options === undefined ? real.readFileSync(at(path)) : real.readFileSync(at(path), options),
);
Reflect.set(fs, "realpathSync", (path: string) => {
  const found = real.realpathSync(at(path));
  return found.startsWith(`${tree}/`) ? found.slice(tree.length) : found;
});
Reflect.set(childProcess, "spawnSync", start);
