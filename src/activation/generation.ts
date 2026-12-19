/**
 * Taking a generation before a change, restoring one, and proving the restore.
 *
 * A generation saves, for every member of one cohort: the home's whole `ak`
 * plugin cache (every version directory), the home's `ak` records, the
 * runtime symlink's target and each named file. A restore puts each back and
 * then re-reads every one of them from disk against the digests taken when
 * the generation was saved; only a restore that reads back equal counts.
 */
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { cacheDir, readRecord, writeRecord } from "./hosts.ts";
import {
  generationPath,
  listGenerations,
  pruneGenerations,
  writeGeneration,
  type Cohort,
  type Entry,
  type Generation,
} from "./state.ts";
import { copyTree, fileMode, linkTarget, pointLink, replaceTree, sha256, treeDigest, writeAtomic } from "./tree.ts";

const KEEP = 20;

export function takeGeneration(dir: string, cohort: Cohort, reason: string, now: Date): Generation {
  const previous = listGenerations(dir, cohort.name);
  const id = (previous.at(-1)?.id ?? 0) + 1;
  const data = generationPath(dir, cohort.name, id);
  rmSync(data, { recursive: true, force: true });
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
    entries.push({ kind: "record", host: member.host, home: member.home, ...readRecord(member.host, member.home) });
  }
  if (cohort.runtime !== undefined) {
    const target = linkTarget(cohort.runtime);
    const present = target !== null && existsSync(resolve(dirname(cohort.runtime), target));
    entries.push({ kind: "link", path: cohort.runtime, target, target_present: present });
  }
  for (const file of cohort.files) {
    const present = existsSync(file);
    const mode = fileMode(file);
    if (present) writeAtomic(join(data, `file-${entries.length}`), readFileSync(file), mode ?? undefined);
    const entry: Extract<Entry, { kind: "file" }> = {
      kind: "file",
      path: file,
      sha256: present ? sha256(readFileSync(file)) : null,
    };
    if (mode !== null) entry.mode = mode;
    entries.push(entry);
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
  pruneGenerations(dir, cohort.name, KEEP);
  return generation;
}

/**
 * Put every entry of `generation` back. An entry whose write fails does not
 * stop the others; each failure is returned as `<path>: could not restore: <error>`.
 */
export function restoreGeneration(dir: string, generation: Generation): string[] {
  const data = generationPath(dir, generation.cohort, generation.id);
  const failures: string[] = [];
  generation.entries.forEach((entry, index) => {
    try {
      if (entry.kind === "cache") replaceTree(entry.path, entry.digest === null ? null : join(data, `cache-${index}`));
      else if (entry.kind === "record") {
        const record =
          entry.host === "claude" ? { enabled: entry.enabled, installed: entry.installed } : { enabled: entry.enabled };
        writeRecord(entry.host, entry.home, record);
      } else if (entry.kind === "file") {
        if (entry.sha256 === null) rmSync(entry.path, { force: true });
        else writeAtomic(entry.path, readFileSync(join(data, `file-${index}`)), entry.mode);
      } else if (entry.target === null) rmSync(entry.path, { force: true });
      else pointLink(entry.path, entry.target);
    } catch (error) {
      const path = entry.kind === "record" ? entry.home : entry.path;
      failures.push(`${path}: could not restore: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  return failures;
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
    if (now.enabled !== entry.enabled)
      problems.push(`${entry.home}: ak enabled reads ${String(now.enabled)}, saved ${String(entry.enabled)}`);
    if (entry.host === "claude" && now.installed !== entry.installed)
      problems.push(`${entry.home}: ak install record differs from the saved one`);
  } else if (entry.kind === "file") {
    if (existsSync(entry.path) && !statSync(entry.path).isFile()) {
      problems.push(`${entry.path}: is not a file, saved ${entry.sha256 ?? "absent"}`);
      return;
    }
    const now = existsSync(entry.path) ? sha256(readFileSync(entry.path)) : null;
    if (now !== entry.sha256)
      problems.push(`${entry.path}: reads ${now ?? "absent"}, saved ${entry.sha256 ?? "absent"}`);
    const mode = fileMode(entry.path);
    if (entry.mode !== undefined && now !== null && mode !== entry.mode)
      problems.push(`${entry.path}: mode reads ${mode?.toString(8)}, saved ${entry.mode.toString(8)}`);
  } else {
    const now = linkTarget(entry.path);
    const holds =
      entry.target === null ? now === null && !existsSync(entry.path) : sameTarget(entry.path, entry.target, now);
    if (!holds) problems.push(`${entry.path}: link reads ${now ?? "absent"}, saved ${entry.target ?? "absent"}`);
    // A target missing when the generation was saved is put back as it was, dangling.
    else if (
      entry.target !== null &&
      entry.target_present !== false &&
      !existsSync(resolve(dirname(entry.path), entry.target))
    )
      problems.push(`${entry.path}: link target ${entry.target} does not exist`);
  }
}
