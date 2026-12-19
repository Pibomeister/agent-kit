/**
 * File-tree digests, copies and swaps for the activation snapshots.
 *
 * A digest names every regular file by its POSIX path relative to the tree
 * root and its sha256, and every symlink by its target. Two trees are the same
 * install when their digests are equal; the digest of the whole tree is the
 * sha256 of the sorted listing, so a rename, an added file and a changed byte
 * all change it.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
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
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

interface TreeDigest {
  /** sha256 of the sorted `path\tentry` listing. */
  digest: string;
  /** POSIX relative path -> `sha256:<hex>` for a file, `link:<target>` for a symlink. */
  files: Record<string, string>;
}

export function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The digest of the tree at `root`, or null when nothing is there. */
export function treeDigest(root: string): TreeDigest | null {
  if (!existsSync(root)) return null;
  const files: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).toSorted()) {
      const full = join(dir, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) files[rel] = `link:${readlinkSync(full)}`;
      else if (stat.isDirectory()) walk(full, rel);
      else if (stat.isFile()) files[rel] = `sha256:${sha256(readFileSync(full))}`;
    }
  };
  if (lstatSync(root).isDirectory()) walk(root, "");
  else files[""] = `sha256:${sha256(readFileSync(root))}`;
  const listing = Object.keys(files)
    .toSorted()
    .map((key) => `${key}\t${files[key]}`)
    .join("\n");
  return { digest: sha256(listing), files };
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
    const other = actual.files[path];
    if (other === undefined) removed.push(path);
    else if (other !== entry) changed.push(path);
  }
  for (const path of Object.keys(actual.files)) if (expected.files[path] === undefined) added.push(path);
  return { added: added.toSorted(), removed: removed.toSorted(), changed: changed.toSorted() };
}

export function copyTree(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
}

/**
 * Put the tree saved at `saved` at `target`, or remove `target` when `saved` is null.
 *
 * The current tree is moved aside first and removed only once the new one is
 * in place, so a copy that fails half way leaves the current tree where it was.
 */
export function replaceTree(target: string, saved: string | null): void {
  const aside = `${target}.ak-rollback-old`;
  const incoming = `${target}.ak-rollback-new`;
  rmSync(aside, { recursive: true, force: true });
  rmSync(incoming, { recursive: true, force: true });
  if (saved !== null) copyTree(saved, incoming);
  const hadTarget = existsSync(target);
  if (hadTarget) renameSync(target, aside);
  try {
    if (saved !== null) renameSync(incoming, target);
  } catch (error) {
    if (hadTarget) renameSync(aside, target);
    throw error;
  }
  rmSync(aside, { recursive: true, force: true });
}

/** The permission bits of the file at `path`, or null when nothing is there. */
export function fileMode(path: string): number | null {
  try {
    return statSync(path).mode & 0o7777;
  } catch {
    return null;
  }
}

/**
 * Write `bytes` to `path` through a sibling temporary file and a rename. The
 * file keeps `mode`, or else the mode of the file it replaces. A symlink at
 * `path` is kept: the write goes to the file it points to.
 */
export function writeAtomic(path: string, bytes: string | Buffer, mode?: number): void {
  const link = linkTarget(path);
  const real = existsSync(path) ? realpathSync(path) : link === null ? path : resolve(dirname(path), link);
  mkdirSync(dirname(real), { recursive: true });
  const temporary = `${real}.ak-${process.pid}.tmp`;
  const keep = mode ?? fileMode(real);
  writeFileSync(temporary, bytes);
  if (keep !== null) chmodSync(temporary, keep);
  renameSync(temporary, real);
}

/** The target a symlink records, or null when `path` is not a symlink. */
export function linkTarget(path: string): string | null {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null;
  } catch {
    return null;
  }
}

/**
 * Point the symlink at `path` to `target`, replacing it with a rename.
 *
 * Windows makes a junction, which needs an absolute target; elsewhere the
 * target is written as given, so a relative `runtime-<sha>` stays relative.
 */
export function pointLink(path: string, target: string): void {
  const temporary = `${path}.ak-${process.pid}.link`;
  rmSync(temporary, { force: true });
  if (process.platform === "win32") {
    symlinkSync(isAbsolute(target) ? target : resolve(dirname(path), target), temporary, "junction");
    rmSync(path, { force: true, recursive: false });
  } else symlinkSync(target, temporary);
  renameSync(temporary, path);
}
