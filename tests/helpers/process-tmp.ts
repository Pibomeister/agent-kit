/**
 * One temporary directory per process, removed when the process exits.
 *
 * Fixtures created through processScratch share this directory, so these
 * helpers add one entry to the temporary parent and a killed process leaves
 * one entry, not one per fixture. Other fixture builders manage their own paths.
 * On macOS the directory sits under `/tmp`, not `os.tmpdir()`: the
 * per-user `$TMPDIR` collects entries until each create in it stalls, and bun
 * lists every directory above a script it starts. Elsewhere it sits under
 * `os.tmpdir()`.
 *
 * - `processDir()` is the directory, with one canonical spelling. The first
 *   call creates it and registers its removal on exit.
 * - `processScratch(prefix)` is a fresh child of it, for one fixture.
 * - `makeWritable(path)`, `copyWritable(source, dest)` and `removeTree(path)`
 *   relax modes on scratch copies taken from read-only source trees so tests
 *   can edit and remove them.
 *
 * Nothing here lists the temporary parent: finding leaks from earlier runs is
 * not a test's job.
 */
import { chmodSync, cpSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir: string | undefined;

/** Where the process directory is created on `platform`. */
export function processTmpParent(platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin" ? "/tmp" : tmpdir();
}

export function processDir(): string {
  if (dir === undefined) {
    const created = realpathSync(mkdtempSync(join(processTmpParent(), "ak-proc-")));
    process.on("exit", removeProcessDir);
    dir = created;
  }
  return dir;
}

/**
 * Add the owner write bit (and, for directories, owner access) to a tree.
 *
 * A copy taken from a read-only source tree — a sealed export, where every
 * committed file is mode 444 and every directory 555 — keeps those modes, so
 * a fixture copied into scratch cannot be written, renamed or removed until
 * its modes are relaxed. Only scratch copies are passed here, never a source
 * tree.
 */
export function makeWritable(path: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return;
  }
  // A symlink in a copy may point back into the source tree; never follow it.
  if (stat.isSymbolicLink()) return;
  chmodSync(path, stat.mode | (stat.isDirectory() ? 0o300 : 0o200));
  if (!stat.isDirectory()) return;
  for (const name of readdirSync(path)) makeWritable(join(path, name));
}

/** Copy a tree into scratch and relax the copy's modes with `makeWritable`. */
export function copyWritable(source: string, dest: string): void {
  cpSync(source, dest, { recursive: true });
  makeWritable(dest);
}

/** Remove a scratch tree even when it holds copies of read-only files. */
export function removeTree(path: string): void {
  makeWritable(path);
  rmSync(path, { recursive: true, force: true });
}

/** Bun's test runner uses suite teardown instead of emitting the process exit event. */
export function removeProcessDir(): void {
  const current = dir;
  if (current === undefined) return;
  dir = undefined;
  process.off("exit", removeProcessDir);
  removeTree(current);
}

export function processScratch(prefix: string): string {
  return mkdtempSync(join(processDir(), prefix));
}
