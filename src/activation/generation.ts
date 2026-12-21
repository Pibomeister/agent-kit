/**
 * Taking a generation before a change, restoring one, and proving the restore.
 *
 * A generation saves, for every member of one cohort: the home's whole `ak`
 * plugin cache (every version directory), the home's `ak` records, the
 * runtime symlink's target and each named file. A restore puts each back and
 * then re-reads every one of them from disk against the digests taken when
 * the generation was saved; only a restore that reads back equal counts.
 */
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { parseJsonAs, validJson } from "./json.ts";
import { assertHomeDirectory, cacheDir, preflightRecord, readRecord, recordFiles, writeRecord } from "./hosts.ts";
import {
  generationPath,
  listGenerations,
  pruneGenerations,
  StateError,
  writeGeneration,
  type Cohort,
  type Entry,
  type Generation,
} from "./state.ts";
import {
  assertPlainFileTarget,
  directoryStat,
  compareTrees,
  copyTree,
  linkState,
  lstatOrNull,
  pointLink,
  probeWritableFile,
  WriteRefusedError,
  removeOwnedTree,
  replaceTree,
  sha256,
  targetExists,
  treeDigest,
  writeAtomic,
} from "./tree.ts";

const KEEP = 20;

function checkDestinations(cohort: Cohort): void {
  for (const member of cohort.homes) {
    assertHomeDirectory(member.home);
    directoryStat(cacheDir(member.home));
    for (const file of recordFiles(member.host, member.home)) {
      const stat = lstatOrNull(file);
      if (stat?.isSymbolicLink())
        throw new StateError(`${file} is a symlink; refusing to write through it; nothing was changed`);
      if (stat !== null && !stat.isFile())
        throw new StateError(`${file} cannot be read as a regular file; nothing was changed`);
    }
  }
  for (const file of cohort.files) assertPlainFileTarget(file);
  if (cohort.runtime !== undefined && linkState(cohort.runtime).kind === "other")
    throw new StateError(`${cohort.runtime} exists and is not a symlink`);
}

/**
 * Fail before any write when a member's record files cannot be read, safely
 * landed and written, or when the state itself cannot be written. Every
 * target is proven first, so a switch is refused whole instead of stopping
 * half way through a cohort.
 */
function preflight(cohort: Cohort, dir: string): void {
  checkDestinations(cohort);
  for (const member of cohort.homes) preflightRecord(member.host, member.home);
  try {
    probeWritableFile(join(dir, "cohorts.json"));
  } catch (error) {
    if (error instanceof WriteRefusedError) throw new StateError(`${error.message}; nothing was changed`);
    throw error;
  }
}

export function takeGeneration(dir: string, cohort: Cohort, reason: "snapshot" | "on" | "off", now: Date): Generation {
  if (reason === "snapshot") checkDestinations(cohort);
  else preflight(cohort, dir);
  const previous = listGenerations(dir, cohort.name);
  const id = (previous.at(-1)?.id ?? 0) + 1;
  const data = generationPath(dir, cohort.name, id);
  mkdirSync(dirname(data), { recursive: true });
  mkdirSync(data);
  const created = lstatSync(data);
  let written = false;
  try {
    const entries: Entry[] = [];
    for (const member of cohort.homes) {
      const path = cacheDir(member.home);
      const digest = treeDigest(path);
      if (digest !== null) copyTree(path, join(data, `cache-${entries.length}`));
      entries.push({
        kind: "cache",
        host: member.host,
        home: member.home,
        path,
        digest: digest?.digest ?? null,
        files: digest?.files ?? {},
      });
      // Only an explicit null authorizes restoring an absent key. JSON drops undefined.
      const record = readRecord(member.host, member.home);
      const entry: Entry = { kind: "record", host: member.host, home: member.home, enabled: record.enabled ?? null };
      if (member.host === "claude") entry.installed = record.installed ?? null;
      entries.push(entry);
    }
    if (cohort.runtime !== undefined) {
      const state = linkState(cohort.runtime);
      if (state.kind === "other")
        throw new StateError(
          `${cohort.runtime} exists and is not a symlink; refusing to record it as an absent runtime link`,
        );
      const target = state.kind === "link" ? state.target : null;
      const present = target !== null && targetExists(resolve(dirname(cohort.runtime), target));
      entries.push({ kind: "link", path: cohort.runtime, target, target_present: present });
    }
    for (const file of cohort.files) {
      assertPlainFileTarget(file);
      const stat = lstatOrNull(file);
      if (stat === null) {
        entries.push({ kind: "file", path: file, sha256: null });
        continue;
      }
      const mode = stat.mode & 0o7777;
      const bytes = readFileSync(file);
      writeAtomic(join(data, `file-${entries.length}`), bytes, mode);
      entries.push({ kind: "file", path: file, sha256: sha256(bytes), mode });
    }
    const generation: Generation = {
      id,
      cohort: cohort.name,
      reason,
      created_at: now.toISOString(),
      cohort_state: cohort.state ?? null,
      entries,
    };
    writeGeneration(dir, generation);
    written = true;
    pruneGenerations(dir, cohort.name, KEEP);
    return generation;
  } catch (error) {
    if (!written) {
      try {
        const current = directoryStat(data);
        if (current?.dev === created.dev && current.ino === created.ino) removeOwnedTree(data, dirname(data));
      } catch {
        // The half-saved generation was never listed; leaving it lists nothing.
      }
    }
    throw error;
  }
}

function checkMembership(cohort: Cohort, generation: Generation): void {
  const expected = new Set<string>();
  for (const { host, home } of cohort.homes) {
    expected.add(`cache:${host}:${home}`);
    expected.add(`record:${host}:${home}`);
  }
  if (cohort.runtime !== undefined) expected.add(`link:${cohort.runtime}`);
  for (const file of cohort.files) expected.add(`file:${file}`);
  for (const entry of generation.entries) {
    const member = entry.kind === "record" || entry.kind === "cache";
    const path = member ? entry.home : entry.path;
    const key = member ? `${entry.kind}:${entry.host}:${path}` : `${entry.kind}:${path}`;
    if (!expected.delete(key))
      throw new StateError(
        `generation ${generation.id} names ${path}, which cohort ${cohort.name} does not hold now or names twice; nothing was changed`,
      );
    if (entry.kind === "cache" && entry.path !== cacheDir(entry.home))
      throw new StateError(`${entry.path} is not the ak cache of ${entry.home}`);
  }
  if (generation.cohort !== cohort.name || expected.size > 0 || generation.entries.length === 0)
    throw new StateError(`generation ${generation.id} does not match the complete cohort ${cohort.name}`);
}

/**
 * Every saved copy whose bytes no longer match the digest recorded when the
 * generation was taken. Checked before a restore touches anything live, so
 * a corrupted backup refuses whole and the live caches stay as they are.
 */
function verifySavedGeneration(dir: string, generation: Generation): string[] {
  const data = generationPath(dir, generation.cohort, generation.id);
  const problems: string[] = [];
  const copies = new Set(readdirSync(data));
  copies.delete("generation.json");
  generation.entries.forEach((entry, index) => {
    try {
      if (entry.kind === "record") {
        if (
          entry.installed !== undefined &&
          entry.installed !== null &&
          (entry.host !== "claude" || parseJsonAs(entry.installed, validJson) === null)
        )
          problems.push(`${entry.home}: invalid saved install record`);
      } else if (entry.kind === "link") {
        if (
          entry.target_present &&
          (entry.target === null || !targetExists(resolve(dirname(entry.path), entry.target)))
        )
          problems.push(`${entry.path}: saved runtime target is unavailable`);
      } else if (entry.kind === "cache") {
        if (entry.digest === null) {
          if (Object.keys(entry.files).length > 0) problems.push(`${entry.path}: absent cache has an inventory`);
          return;
        }
        copies.delete(`cache-${index}`);
        const saved = join(data, `cache-${index}`);
        const actual = treeDigest(saved);
        const diff = actual === null ? null : compareTrees({ digest: entry.digest, files: entry.files }, actual);
        if (
          actual === null ||
          actual.digest !== entry.digest ||
          diff === null ||
          diff.added.length + diff.removed.length + diff.changed.length > 0
        )
          problems.push(
            `${entry.path}: saved backup reads ${actual?.digest ?? "absent"}, generation ${generation.id} recorded ${entry.digest}; nothing was changed`,
          );
      } else {
        if (entry.sha256 === null) {
          if (entry.mode !== undefined) problems.push(`${entry.path}: absent file has a mode`);
          return;
        }
        copies.delete(`file-${index}`);
        const saved = join(data, `file-${index}`);
        assertPlainFileTarget(saved);
        const stat = lstatSync(saved);
        if ((stat.mode & 0o7777) !== entry.mode) problems.push(`${entry.path}: saved file mode differs`);
        const actual = sha256(readFileSync(saved));
        if (actual !== entry.sha256)
          problems.push(
            `${entry.path}: saved backup reads ${actual}, generation ${generation.id} recorded ${entry.sha256}; nothing was changed`,
          );
      }
    } catch (error) {
      const path = entry.kind === "record" ? entry.home : entry.path;
      problems.push(
        `${path}: saved backup could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });
  for (const extra of copies) problems.push(`${data}: unexpected saved copy ${extra}`);
  return problems;
}

/**
 * Put every entry of `generation` back. The saved copies are verified first:
 * a corrupted backup touches nothing live and every problem is returned. An
 * entry whose write then fails does not stop the others; each failure is
 * returned as `<path>: could not restore: <error>`. Deletes only ever remove
 * the exact owned path as the kind it was saved as — an absent file entry
 * unlinks a file, never a directory, and an absent link entry
 * unlinks a link, never a regular file.
 */
export function restoreGeneration(
  dir: string,
  cohort: Cohort,
  generation: Generation,
): { backupProblems: string[] } | { failures: string[] } {
  checkMembership(cohort, generation);
  const backupProblems = verifySavedGeneration(dir, generation);
  if (backupProblems.length > 0) return { backupProblems };
  preflight(cohort, dir);
  for (const file of cohort.files) probeWritableFile(file);
  const data = generationPath(dir, generation.cohort, generation.id);
  const failures: string[] = [];
  generation.entries.forEach((entry, index) => {
    try {
      if (entry.kind === "cache") {
        replaceTree(entry.path, entry.digest === null ? null : join(data, `cache-${index}`));
      } else if (entry.kind === "record") {
        const enabled = entry.enabled ?? undefined;
        const record = entry.host === "claude" ? { enabled, installed: entry.installed ?? undefined } : { enabled };
        writeRecord(entry.host, entry.home, record);
      } else if (entry.kind === "file") {
        if (entry.sha256 === null) {
          assertPlainFileTarget(entry.path);
          rmSync(entry.path, { force: true });
        } else writeAtomic(entry.path, readFileSync(join(data, `file-${index}`)), entry.mode);
      } else if (entry.target === null) {
        const state = linkState(entry.path);
        if (state.kind === "other")
          throw new StateError(`${entry.path} exists and is not a symlink; refusing to delete it`);
        if (state.kind === "link") rmSync(entry.path, { force: true });
      } else pointLink(entry.path, entry.target);
    } catch (error) {
      const path = entry.kind === "record" ? entry.home : entry.path;
      failures.push(`${path}: could not restore: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  return { failures };
}

function sameTarget(link: string, expected: string, actual: string | null): boolean {
  if (actual === null) return false;
  if (actual === expected) return true;
  const base = dirname(link);
  return resolve(base, actual).replace(/^\\\\\?\\/, "") === resolve(base, expected);
}

/** Every entry whose live state differs from what the generation saved; empty when the restore holds. */
export function verifyGeneration(generation: Generation): string[] {
  const problems: string[] = [];
  for (const entry of generation.entries) {
    try {
      verifyEntry(entry, problems);
    } catch (error) {
      const path = entry.kind === "record" ? entry.home : entry.path;
      problems.push(`${path}: could not read back: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return problems;
}

function verifyEntry(entry: Entry, problems: string[]): void {
  if (entry.kind === "cache") {
    const now = treeDigest(entry.path)?.digest ?? null;
    if (now !== entry.digest)
      problems.push(`${entry.path}: plugin cache reads ${now ?? "absent"}, saved ${entry.digest ?? "absent"}`);
  } else if (entry.kind === "record") {
    const now = readRecord(entry.host, entry.home);
    if ((now.enabled ?? null) !== entry.enabled)
      problems.push(`${entry.home}: ak enabled reads ${String(now.enabled)}, saved ${String(entry.enabled)}`);
    if (entry.host === "claude" && (now.installed ?? null) !== entry.installed)
      problems.push(`${entry.home}: ak install record differs from the saved one`);
  } else if (entry.kind === "file") {
    const stat = lstatOrNull(entry.path);
    if (stat !== null && !stat.isFile()) {
      problems.push(`${entry.path}: is not a file, saved ${entry.sha256 ?? "absent"}`);
      return;
    }
    const now = stat !== null ? sha256(readFileSync(entry.path)) : null;
    if (now !== entry.sha256)
      problems.push(`${entry.path}: reads ${now ?? "absent"}, saved ${entry.sha256 ?? "absent"}`);
    const mode = stat === null ? null : stat.mode & 0o7777;
    if (entry.mode !== undefined && now !== null && mode !== entry.mode)
      problems.push(`${entry.path}: mode reads ${mode?.toString(8)}, saved ${entry.mode.toString(8)}`);
  } else {
    const state = linkState(entry.path);
    const now = state.kind === "link" ? state.target : null;
    const holds = entry.target === null ? state.kind === "absent" : sameTarget(entry.path, entry.target, now);
    if (!holds) problems.push(`${entry.path}: link reads ${now ?? "absent"}, saved ${entry.target ?? "absent"}`);
    // A target missing when the generation was saved is put back as it was, dangling.
    else if (entry.target !== null && entry.target_present && !targetExists(resolve(dirname(entry.path), entry.target)))
      problems.push(`${entry.path}: link target ${entry.target} does not exist`);
  }
}
