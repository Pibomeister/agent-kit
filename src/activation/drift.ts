/**
 * Codex plugin cache drift: the `ak` Codex actually loads is not the `ak` it was given.
 *
 * Codex copies a plugin into `<CODEX_HOME>/plugins/cache/agent-kit/ak/<version>/`
 * at `codex plugin add` and runs that copy from then on. The copy drifts when
 * the source moves on without a new add (a local marketplace rebuilt in place),
 * when an earlier version directory is left beside the current one, when a
 * file in the copy is edited, or when the Codex home stays on a version the
 * cohort's Claude Code homes have left. Each is a finding here; none is
 * repaired here, because the repair is the host's own `codex plugin add`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { cachedVersions, cacheDir, codexLocalSource, readRecord } from "./hosts.ts";
import { parseJsonAs, validIntegrityFile, validPluginManifest } from "./json.ts";
import type { CacheEntry } from "./state.ts";
import { compareTrees, hasParentSegment, sha256, targetExists, treeDigest } from "./tree.ts";

type DriftKind =
  | "cache-missing"
  | "multiple-versions"
  | "manifest-version"
  | "integrity"
  | "content"
  | "host-version-skew"
  | "changed-since-generation";

export interface DriftFinding {
  home: string;
  kind: DriftKind;
  detail: string;
  /** False for a finding that reports a change rather than a fault. */
  fails: boolean;
}

function manifestVersion(dir: string, manifest: string): string | null {
  const path = join(dir, manifest);
  if (!targetExists(path)) return null;
  return parseJsonAs(readFileSync(path, "utf8"), validPluginManifest)?.version ?? null;
}

/** Codex names a remote install `<version>-<hash>` and a local one `<version>`. */
function dirHoldsVersion(dirName: string, version: string): boolean {
  return dirName === version || dirName.startsWith(`${version}-`);
}

/** Paths the bundle owns: the host-written `integrity.json` beside the copy is never content drift. */
function contentPaths(paths: string[]): string[] {
  return paths.filter((p) => p !== "integrity.json");
}

function listPaths(paths: string[]): string {
  const head = paths.slice(0, 5).join(", ");
  return paths.length > 5 ? `${head} and ${paths.length - 5} more` : head;
}

function integrityProblems(dir: string): string[] {
  const path = join(dir, "integrity.json");
  if (!targetExists(path)) return [];
  const value = parseJsonAs(readFileSync(path, "utf8"), validIntegrityFile);
  if (value === null) return ["integrity.json is not a valid integrity file"];
  const problems: string[] = [];
  for (const file of value.files) {
    if (hasParentSegment(file.path)) {
      problems.push(`${file.path} contains a parent segment`);
      continue;
    }
    const full = join(dir, file.path);
    if (!targetExists(full)) problems.push(`${file.path} missing`);
    else if (sha256(readFileSync(full)) !== file.sha256) problems.push(`${file.path} changed`);
  }
  return problems;
}

interface CodexDriftOptions {
  /** The bundle the cache should equal; defaults to the home's local marketplace source. */
  against?: string;
  /** The cache entry of the newest generation for this home, if any. */
  saved?: CacheEntry;
  savedId?: number;
}

export function codexDrift(home: string, options: CodexDriftOptions = {}): DriftFinding[] {
  const findings: DriftFinding[] = [];
  const add = (kind: DriftKind, detail: string, fails = true) => findings.push({ home, kind, detail, fails });
  const versions = cachedVersions(home);
  const { enabled } = readRecord("codex", home);
  if (options.saved !== undefined) {
    const now = treeDigest(cacheDir(home))?.digest ?? null;
    if (now !== options.saved.digest)
      add("changed-since-generation", `the cache changed since generation ${String(options.savedId)}`, false);
  }
  if (versions.length === 0) {
    if (enabled === true) add("cache-missing", `${home} enables ak but ${cacheDir(home)} holds no version`);
    return findings;
  }
  if (versions.length > 1)
    add("multiple-versions", `${cacheDir(home)} holds ${versions.join(", ")}; Codex loads one and the rest are stale`);
  for (const name of versions) {
    const dir = join(cacheDir(home), name);
    const declared = manifestVersion(dir, ".codex-plugin/plugin.json");
    if (declared === null) add("manifest-version", `${name}: no readable .codex-plugin/plugin.json version`);
    else if (!dirHoldsVersion(name, declared))
      add("manifest-version", `${name}: .codex-plugin/plugin.json says ${declared}`);
    const broken = integrityProblems(dir);
    if (broken.length > 0) add("integrity", `${name}: ${listPaths(broken)}`);
  }
  const reference = options.against ?? codexLocalSource(home);
  if (reference !== null && reference !== undefined) {
    const want = treeDigest(reference);
    const version = want === null ? null : manifestVersion(reference, ".codex-plugin/plugin.json");
    if (want === null) add("content", `the reference bundle ${reference} does not exist`);
    else if (version === null)
      add("content", `the reference bundle ${reference} has no .codex-plugin/plugin.json version`);
    else {
      const match = versions.find((name) => dirHoldsVersion(name, version));
      if (match === undefined)
        add("content", `the reference bundle is ${version}; the cache holds ${versions.join(", ")}`);
      else {
        const have = treeDigest(join(cacheDir(home), match));
        const diff = have === null ? null : compareTrees(want, have);
        const changed =
          diff === null
            ? []
            : [
                ...contentPaths(diff.changed),
                ...contentPaths(diff.added).map((p) => `${p} (only in the cache)`),
                ...contentPaths(diff.removed).map((p) => `${p} (missing from the cache)`),
              ];
        if (changed.length > 0) add("content", `${match} differs from ${reference}: ${listPaths(changed)}`);
      }
    }
  }
  return findings;
}

/** The versions a home's cache holds, read from each directory's manifest, else its name. */
function heldVersions(home: string, manifest: string): string[] {
  return cachedVersions(home).map((name) => manifestVersion(join(cacheDir(home), name), manifest) ?? name);
}

/** Codex homes on a version none of the cohort's Claude Code homes hold. */
export function hostSkew(claudeHomes: string[], codexHomes: string[]): DriftFinding[] {
  const claude = new Set(claudeHomes.flatMap((home) => heldVersions(home, ".claude-plugin/plugin.json")));
  if (claude.size === 0) return [];
  const findings: DriftFinding[] = [];
  for (const home of codexHomes) {
    const versions = heldVersions(home, ".codex-plugin/plugin.json");
    if (versions.length === 0) continue;
    if (!versions.some((version) => claude.has(version)))
      findings.push({
        home,
        kind: "host-version-skew",
        detail: `Codex holds ${versions.join(", ")}; the cohort's Claude Code homes hold ${[...claude].toSorted().join(", ")}`,
        fails: true,
      });
  }
  return findings;
}
