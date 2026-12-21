/**
 * File-tree digests, copies and swaps for the activation snapshots.
 *
 * A digest names every regular file by its POSIX path relative to the tree
 * root and its sha256, and every symlink by its target. Two trees are the same
 * install when their digests are equal; the digest of the whole tree is the
 * sha256 of the sorted listing, so a rename, an added file and a changed byte
 * all change it.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  openSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** A write or delete refused because its path is not a safe, owned destination. */
export class WriteRefusedError extends Error {}

export function hasParentSegment(path: string): boolean {
  return path.split(/[\\/]/).includes("..");
}

export function targetExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

/** The `lstat` of `path`, or null when nothing is there. A symlink is reported as itself. */
export function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * The real location of `path`: every symlink in it resolved. A suffix that
 * does not exist yet is kept under the real location of its nearest existing
 * ancestor, so two spellings of one place compare equal before it is created.
 */
export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(canonicalPath(parent), basename(absolute));
  }
}

export function directoryStat(path: string): Stats | null {
  const absolute = resolve(path);
  const parent = dirname(absolute);
  if (parent !== absolute && directoryStat(parent) === null) return null;
  const stat = lstatOrNull(absolute);
  if (stat?.isSymbolicLink()) throw new WriteRefusedError(`${absolute} is a symlink; refusing redirected path ${path}`);
  if (stat !== null && !stat.isDirectory()) throw new WriteRefusedError(`${absolute} is not a directory`);
  return stat;
}

/** Whether `path` is `root` or sits inside it, compared lexically on resolved paths. */
export function isInsidePath(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Throw WriteRefusedError when `path` exists and is not a plain regular file a write may replace. */
export function assertPlainFileTarget(path: string): void {
  directoryStat(dirname(path));
  const stat = lstatOrNull(path);
  if (stat === null) return;
  if (stat.isSymbolicLink()) throw new WriteRefusedError(`${path} is a symlink; refusing to write through it`);
  if (!stat.isFile()) throw new WriteRefusedError(`${path} is not a regular file; refusing to replace it`);
}

function uniqueSuffix(): string {
  return `${process.pid}-${randomBytes(6).toString("hex")}`;
}

/**
 * Throw WriteRefusedError when the directory that would receive `file` cannot
 * be written. Proven by creating and removing a uniquely named temp file in
 * the nearest existing ancestor directory; a bare permission check would say
 * nothing about a read-only mount or a mode root can write past.
 */
export function probeWritableFile(file: string): void {
  assertPlainFileTarget(file);
  let dir = dirname(resolve(file));
  for (;;) {
    const stat = lstatOrNull(dir);
    if (stat !== null) {
      if (!stat.isDirectory()) throw new WriteRefusedError(`${dir} is not a directory; ${file} cannot be written`);
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) throw new WriteRefusedError(`${file} cannot be written: no existing parent directory`);
    dir = parent;
  }
  const probe = join(dir, `.ak-probe-${uniqueSuffix()}.tmp`);
  try {
    writeFileSync(probe, "", { flag: "wx" });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new WriteRefusedError(`${file} cannot be written: ${dir} is not writable (${reason})`);
  }
  rmSync(probe, { force: true });
}

/**
 * Delete the tree at `path`, which must sit inside the owned directory `root`.
 */
export function removeOwnedTree(path: string, root: string): void {
  const target = resolve(path);
  if (!isInsidePath(root, target) || resolve(root) === target)
    throw new WriteRefusedError(`refusing to delete ${target}: it is not inside ${resolve(root)}`);
  if (directoryStat(target) !== null) rmSync(target, { recursive: true, force: true });
}

interface TreeDigest {
  digest: string;
  files: Record<string, string>;
}

export function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The digest of the tree at `root`, or null when nothing is there. */
export function treeDigest(root: string): TreeDigest | null {
  if (directoryStat(root) === null) return null;
  const fileEntry = (path: string, mode: number) => `sha256:${sha256(readFileSync(path))}:x${mode & 0o111}`;
  const files: Record<string, string> = {};
  Object.setPrototypeOf(files, null);
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).toSorted()) {
      const full = join(dir, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) files[rel] = `link:${readlinkSync(full)}`;
      else if (stat.isDirectory()) {
        files[rel] = "directory";
        walk(full, rel);
      } else if (stat.isFile()) files[rel] = fileEntry(full, stat.mode);
      else throw new WriteRefusedError(`${full} has an unsupported file type`);
    }
  };
  walk(root, "");
  const listing = Object.keys(files)
    .toSorted()
    .map((key) => [key, files[key]]);
  return { digest: sha256(JSON.stringify(listing)), files };
}

interface TreeDifference {
  added: string[];
  removed: string[];
  changed: string[];
}

/** What `actual` has that `expected` does not, and the reverse. */
export function compareTrees(expected: TreeDigest, actual: TreeDigest): TreeDifference {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const [path, entry] of Object.entries(expected.files)) {
    if (!Object.hasOwn(actual.files, path)) removed.push(path);
    else if (actual.files[path] !== entry) changed.push(path);
  }
  for (const path of Object.keys(actual.files)) if (!Object.hasOwn(expected.files, path)) added.push(path);
  return { added: added.toSorted(), removed: removed.toSorted(), changed: changed.toSorted() };
}

export function copyTree(from: string, to: string): void {
  if (directoryStat(from) === null || directoryStat(to) !== null)
    throw new WriteRefusedError(`cannot copy ${from} to ${to}: missing source or occupied destination`);
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
}

const STAGING_MARKER = "ak-rollback-staging\n";
const STAGING_REST = /^(old|new)-\d+-[0-9a-f]{12}$/;

const stagingPath = (target: string, kind: "old" | "new"): string => `${target}.ak-rollback-${kind}-${uniqueSuffix()}`;
const markerPath = (staging: string): string => `${staging}.ak-marker`;

function markStaging(target: string, kind: "old" | "new"): string {
  const staging = stagingPath(target, kind);
  if (lstatOrNull(staging) !== null) throw new WriteRefusedError(`${staging} is occupied`);
  writeFileSync(markerPath(staging), STAGING_MARKER, { flag: "wx" });
  return staging;
}

function unmarkStaging(staging: string): void {
  const marker = markerPath(staging);
  if (isMarkedStaging(staging)) rmSync(marker, { force: true });
}

function isMarkedStaging(staging: string): boolean {
  const marker = markerPath(staging);
  return lstatOrNull(marker)?.isFile() === true && readFileSync(marker, "utf8") === STAGING_MARKER;
}

function removeStaging(staging: string, parent: string): void {
  if (!isMarkedStaging(staging)) return;
  removeOwnedTree(staging, parent);
  unmarkStaging(staging);
}

/**
 * Settle a swap an earlier run did not finish. Only staging directories that
 * carry this tool's marker are touched: an `old` staging with no live tree is
 * the live tree, moved back; any other marked staging is a leftover copy and
 * is removed.
 * Everything else that merely shares the prefix is left alone.
 */
function recoverStaging(target: string): void {
  const parent = dirname(target);
  const base = basename(target);
  if (lstatOrNull(parent) === null) return;
  for (const name of readdirSync(parent)) {
    const prefix = `${base}.ak-rollback-`;
    if (!name.startsWith(prefix)) continue;
    const marker = name.endsWith(".ak-marker");
    const stem = marker ? name.slice(0, -".ak-marker".length) : name;
    const rest = stem.slice(prefix.length);
    if (!STAGING_REST.test(rest)) continue;
    const staging = join(parent, stem);
    const stat = lstatOrNull(staging);
    if (marker) {
      if (stat === null) unmarkStaging(staging);
      continue;
    }
    if (!stat?.isDirectory() || !isMarkedStaging(staging)) continue;
    if (rest.startsWith("old-") && lstatOrNull(target) === null) {
      renameSync(staging, target);
      unmarkStaging(staging);
    } else removeStaging(staging, parent);
  }
}

/**
 * Put the tree saved at `saved` at `target`, or remove `target` when `saved` is null.
 *
 * The saved tree is copied to a uniquely named, marker-owned staging sibling
 * first, the current tree is moved to another, and the new one is renamed in,
 * so a copy that fails half way leaves the current tree where it was and a
 * crashed swap can be settled by the next run. A symlink at `target` is
 * refused: the swap never replaces whatever it points to.
 */
export function replaceTree(target: string, saved: string | null): void {
  const resolved = resolve(target);
  const parent = dirname(resolved);
  directoryStat(resolved);
  recoverStaging(resolved);
  const existing = directoryStat(resolved);
  mkdirSync(parent, { recursive: true });
  let incoming: string | null = null;
  let aside: string | null = null;
  let swapped = false;
  try {
    if (saved !== null) {
      incoming = markStaging(resolved, "new");
      copyTree(saved, incoming);
    }
    if (existing !== null) {
      aside = markStaging(resolved, "old");
      renameSync(resolved, aside);
    }
    if (incoming !== null) {
      renameSync(incoming, resolved);
      unmarkStaging(incoming);
      incoming = null;
    }
    swapped = true;
  } catch (error) {
    if (aside !== null && lstatOrNull(resolved) === null && lstatOrNull(aside) !== null) {
      try {
        renameSync(aside, resolved);
        unmarkStaging(aside);
        aside = null;
      } catch {
        // The marked staging stays for the next run to recover.
      }
    }
    throw error;
  } finally {
    if (incoming !== null) removeStaging(incoming, parent);
    if (aside !== null && swapped) removeStaging(aside, parent);
  }
}

/**
 * Write `bytes` to `path` through a uniquely named sibling temporary file and
 * a rename. The file keeps `mode`, or else the mode of the file it replaces.
 * A symlink at `path` is refused, never followed: the rename would otherwise
 * put this cohort's bytes in whatever file the link names, owned or not.
 */
export function writeAtomic(path: string, bytes: string | Buffer, mode?: number): void {
  const target = resolve(path);
  assertPlainFileTarget(target);
  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.ak-${uniqueSuffix()}.tmp`;
  const keep = mode ?? lstatOrNull(target)?.mode;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
    } finally {
      closeSync(fd);
    }
    if (keep !== undefined) chmodSync(temporary, keep & 0o7777);
    renameSync(temporary, target);
  } catch (error) {
    if (lstatOrNull(temporary)?.isFile() === true) rmSync(temporary, { force: true });
    throw error;
  }
}

/** What sits at a path that names a symlink: the link, nothing, or something else entirely. */
type LinkState = { kind: "absent" } | { kind: "link"; target: string } | { kind: "other" };

export function linkState(path: string): LinkState {
  directoryStat(dirname(path));
  const stat = lstatOrNull(path);
  if (stat === null) return { kind: "absent" };
  return stat.isSymbolicLink() ? { kind: "link", target: readlinkSync(path) } : { kind: "other" };
}

/**
 * Point the symlink at `path` to `target`, replacing it with a rename. A
 * regular file or directory at `path` is refused, never replaced.
 *
 * Windows makes a junction, which needs an absolute target; elsewhere the
 * target is written as given, so a relative `runtime-<sha>` stays relative.
 */
export function pointLink(path: string, target: string): void {
  directoryStat(dirname(path));
  const existing = lstatOrNull(path);
  if (existing !== null && !existing.isSymbolicLink())
    throw new WriteRefusedError(`${path} exists and is not a symlink; refusing to replace it`);
  const temporary = `${path}.ak-${uniqueSuffix()}.link`;
  if (process.platform === "win32")
    symlinkSync(isAbsolute(target) ? target : resolve(dirname(path), target), temporary, "junction");
  else symlinkSync(target, temporary);
  try {
    if (process.platform === "win32" && existing !== null) rmSync(path, { force: true, recursive: false });
    renameSync(temporary, path);
  } catch (error) {
    if (lstatOrNull(temporary)?.isSymbolicLink() === true) rmSync(temporary, { force: true });
    throw error;
  }
}
