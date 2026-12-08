/**
 * Classify leftover paths this package created. No git, tmux or filesystem
 * calls. Callers pass already-parsed listings.
 */
import { isAbsolute, relative, sep } from "node:path";

/** Temp directory prefixes `src/` creates with `mkdtempSync(join(tmpdir(), …))`. Longest first. */
export const TEMP_PREFIXES = [
  "ak-review-isolation-",
  "ak-doctor-index-",
  "ak-fm-index-",
  "ak-council-",
  "ak-ignore-",
  "ak-review-",
  "ak-index-",
  "ak-cgi-",
] as const;

export const STALE_MS = 24 * 60 * 60 * 1000;

/** Classes this slice never deletes. The plan still lists them. */
export const SKIPPED_SLICE_CLASSES = ["orca", "herdr", "tmux", "chrome"] as const;

export const SKIPPED_SLICE_REASON = "not implemented in this slice (fail closed)";

/** Value written as `.ak-owned` `tool`. Nothing in `src/` writes the marker today. */
export const AK_OWNED_TOOL = "ak";

export const RESERVED_WORK_NAMES = ["orca", "herdr", "tmux", "chrome", "chromium"] as const;

export type CleanupClass = "ak-temp" | "work-dir" | "git-worktree" | (typeof SKIPPED_SLICE_CLASSES)[number];

export type PlanAction = "remove" | "hold" | "skip" | "absent";

export type HoldReason =
  | "live"
  | "dirty"
  | "stash"
  | "unmerged"
  | "open-pr"
  | "gh-failure"
  | "main-tree"
  | "unowned"
  | "too-recent"
  | "parse-error"
  | "unknown-name"
  | "unsure-liveness"
  | "path-escape"
  | "tracked"
  | "not-ignored"
  | "reserved-name"
  | "receipt-inside-target";

export type MarkerParse = AkOwnedMarker | null | "invalid" | "unowned";

export type Trilean = boolean | "unsure";

export interface AkOwnedMarker {
  tool: string;
  class: string;
  run_id: string;
  created_at: string;
  heartbeat_at?: string;
}

export interface Liveness {
  cwdInside: Trilean;
  heartbeatRecent: Trilean;
}

export interface TempDirEntry {
  name: string;
  path: string;
  mtimeMs: number;
  marker: MarkerParse;
  live: Liveness;
  exists: boolean;
  escaped: boolean;
}

export interface WorkDirEntry {
  name: string;
  path: string;
  mtimeMs: number;
  live: Liveness;
  exists: boolean;
  escaped: boolean;
  ignored: Trilean;
  tracked: Trilean;
}

export interface WorktreeFacts {
  path: string;
  owned: MarkerParse;
  dirty: Trilean;
  stash: Trilean;
  mergedIntoOriginHead: Trilean;
  openPr: boolean | "unsure" | "gh-failure";
  live: Liveness;
  exists: boolean;
  escaped: boolean;
  locked: boolean;
  bare: boolean;
}

export interface CleanupListings {
  nowMs: number;
  temps: readonly TempDirEntry[];
  workDirs: readonly WorkDirEntry[];
  porcelain: string;
  worktreeFacts: readonly WorktreeFacts[];
  workParent: { path: string; escaped: boolean } | null;
  tmpdirUnsafe: boolean;
  tmpdirPath: string;
}

export interface PlanItem {
  class: CleanupClass;
  path: string;
  action: PlanAction;
  reason: string;
  holdReason: HoldReason | null;
  command: string | null;
}

export interface ParsedWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  main: boolean;
}

export function tempPrefixOf(name: string): (typeof TEMP_PREFIXES)[number] | null {
  for (const prefix of TEMP_PREFIXES) {
    if (name.startsWith(prefix)) return prefix;
  }
  return null;
}

/** True when `child` is under `parent`, not equal to it. Both paths must be absolute. */
export function strictlyInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function liveHold(live: Liveness, locked: boolean): HoldReason | null {
  if (locked) return "live";
  if (live.cwdInside === true || live.heartbeatRecent === true) return "live";
  if (live.cwdInside === "unsure" || live.heartbeatRecent === "unsure") return "unsure-liveness";
  return null;
}

function hold(classId: CleanupClass, path: string, reason: string, holdReason: HoldReason): PlanItem {
  return { class: classId, path, action: "hold", reason, holdReason, command: null };
}

function remove(classId: CleanupClass, path: string, reason: string, command: string): PlanItem {
  return { class: classId, path, action: "remove", reason, holdReason: null, command };
}

function absent(classId: CleanupClass, path: string): PlanItem {
  return {
    class: classId,
    path,
    action: "absent",
    reason: "already gone",
    holdReason: null,
    command: null,
  };
}

function skip(classId: (typeof SKIPPED_SLICE_CLASSES)[number]): PlanItem {
  return {
    class: classId,
    path: "-",
    action: "skip",
    reason: SKIPPED_SLICE_REASON,
    holdReason: null,
    command: null,
  };
}

function markerClassHold(classId: "ak-temp" | "work-dir" | "git-worktree", marker: MarkerParse): HoldReason | null {
  if (marker === "unowned") return "unowned";
  if (marker === "invalid") return "parse-error";
  if (marker === null) return null;
  if (marker.tool !== AK_OWNED_TOOL || marker.class !== classId) return "unowned";
  return null;
}

function classifyTemp(entry: TempDirEntry, nowMs: number): PlanItem {
  if (tempPrefixOf(entry.name) === null) {
    return hold("ak-temp", entry.path, "name is not an ak temp prefix", "unknown-name");
  }
  if (!entry.exists) return absent("ak-temp", entry.path);
  if (entry.escaped) return hold("ak-temp", entry.path, "realpath leaves the temp parent", "path-escape");
  const owned = markerClassHold("ak-temp", entry.marker);
  if (owned === "parse-error") {
    return hold("ak-temp", entry.path, "unreadable .ak-owned marker", "parse-error");
  }
  if (owned === "unowned") {
    return hold("ak-temp", entry.path, "marker is not an ak-owned temp dir", "unowned");
  }
  const living = liveHold(entry.live, false);
  if (living !== null) {
    return hold(
      "ak-temp",
      entry.path,
      living === "live" ? "live process or heartbeat" : "liveness could not be proven",
      living,
    );
  }
  const stale = nowMs - entry.mtimeMs >= STALE_MS;
  if (entry.marker === null && !stale) {
    return hold("ak-temp", entry.path, "younger than 24h and unmarked", "too-recent");
  }
  const why = entry.marker === null ? "stale ak temp dir" : "ak-owned temp dir";
  return remove("ak-temp", entry.path, why, `rm -rf -- ${entry.path}`);
}

function reservedWorkName(name: string): boolean {
  const lower = name.toLowerCase();
  for (const reserved of RESERVED_WORK_NAMES) {
    if (reserved === lower) return true;
  }
  return false;
}

function classifyWorkDir(entry: WorkDirEntry, nowMs: number): PlanItem {
  if (!entry.exists) return absent("work-dir", entry.path);
  if (reservedWorkName(entry.name)) {
    return hold("work-dir", entry.path, "name is reserved for a skipped class", "reserved-name");
  }
  if (entry.escaped) return hold("work-dir", entry.path, "realpath leaves .work", "path-escape");
  const living = liveHold(entry.live, false);
  if (living !== null) {
    return hold(
      "work-dir",
      entry.path,
      living === "live" ? "live process or heartbeat" : "liveness could not be proven",
      living,
    );
  }
  if (nowMs - entry.mtimeMs < STALE_MS) {
    return hold("work-dir", entry.path, "younger than 24h", "too-recent");
  }
  if (entry.tracked !== false) {
    return hold("work-dir", entry.path, "path is tracked in git", "tracked");
  }
  if (entry.ignored !== true) {
    return hold("work-dir", entry.path, "path is not gitignored", "not-ignored");
  }
  return remove("work-dir", entry.path, "unused gitignored .work entry", `rm -rf -- ${entry.path}`);
}

/**
 * Parse `git worktree list --porcelain`. Empty text and any malformed block
 * are invalid. The first worktree is the main tree.
 */
export function parseWorktreePorcelain(text: string): ParsedWorktree[] | "invalid" {
  const blocks: string[][] = [];
  let current: string[] = [];
  for (const line of text.split("\n")) {
    if (line === "") {
      if (current.length > 0) blocks.push(current);
      current = [];
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) blocks.push(current);
  if (blocks.length === 0) return "invalid";
  const trees: ParsedWorktree[] = [];
  for (const [index, block] of blocks.entries()) {
    const first = block[0];
    if (first === undefined || !first.startsWith("worktree ")) return "invalid";
    const path = first.slice("worktree ".length);
    if (path === "") return "invalid";
    let head: string | null = null;
    let branch: string | null = null;
    let detached = false;
    let bare = false;
    let locked = false;
    let prunable = false;
    for (const line of block.slice(1)) {
      if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length);
      else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length);
        branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      } else if (line === "detached") detached = true;
      else if (line === "bare") bare = true;
      else if (line === "prunable" || line.startsWith("prunable ")) prunable = true;
      else if (line === "locked" || line.startsWith("locked ")) locked = true;
      else return "invalid";
    }
    trees.push({ path, head, branch, detached, bare, locked, prunable, main: index === 0 });
  }
  return trees;
}

function factsFor(path: string, facts: readonly WorktreeFacts[]): WorktreeFacts | null {
  for (const row of facts) {
    if (row.path === path) return row;
  }
  return null;
}

function classifyWorktree(tree: ParsedWorktree, facts: WorktreeFacts | null): PlanItem {
  if (facts === null) {
    return hold("git-worktree", tree.path, "no facts for this porcelain path", "parse-error");
  }
  if (!facts.exists) return absent("git-worktree", tree.path);
  if (facts.escaped) {
    return hold("git-worktree", tree.path, "realpath leaves the worktree parent", "path-escape");
  }
  if (tree.main) return hold("git-worktree", tree.path, "main worktree", "main-tree");
  if (facts.bare || tree.bare) return hold("git-worktree", tree.path, "bare worktree", "parse-error");
  const owned = markerClassHold("git-worktree", facts.owned);
  if (owned === "parse-error") {
    return hold("git-worktree", tree.path, "unreadable .ak-owned marker", "parse-error");
  }
  if (owned === "unowned" || facts.owned === null) {
    return hold("git-worktree", tree.path, "unmarked worktree", "unowned");
  }
  const living = liveHold(facts.live, facts.locked || tree.locked);
  if (living !== null) {
    return hold(
      "git-worktree",
      tree.path,
      living === "live" ? "live process, heartbeat or lock" : "liveness could not be proven",
      living,
    );
  }
  if (facts.dirty === true) return hold("git-worktree", tree.path, "dirty worktree", "dirty");
  if (facts.dirty === "unsure") return hold("git-worktree", tree.path, "dirty state could not be proven", "dirty");
  if (facts.stash === true) return hold("git-worktree", tree.path, "stash present", "stash");
  if (facts.stash === "unsure") return hold("git-worktree", tree.path, "stash state could not be proven", "stash");
  if (facts.mergedIntoOriginHead !== true) {
    return hold("git-worktree", tree.path, "commits not on origin/HEAD", "unmerged");
  }
  if (facts.openPr === true) return hold("git-worktree", tree.path, "open pull request", "open-pr");
  if (facts.openPr === "gh-failure") {
    return hold("git-worktree", tree.path, "gh pr list failed", "gh-failure");
  }
  if (facts.openPr === "unsure") {
    return hold("git-worktree", tree.path, "cannot prove no open pull request", "open-pr");
  }
  return remove("git-worktree", tree.path, "merged ak-owned worktree", `git worktree remove -- ${tree.path}`);
}

export function classifyCleanup(listings: CleanupListings): PlanItem[] {
  const items: PlanItem[] = [];
  if (listings.tmpdirUnsafe) {
    items.push(hold("ak-temp", listings.tmpdirPath, "tmpdir is unsafe", "path-escape"));
  } else {
    for (const entry of listings.temps) items.push(classifyTemp(entry, listings.nowMs));
  }
  if (listings.workParent?.escaped === true) {
    items.push(hold("work-dir", listings.workParent.path, "realpath leaves the git toplevel", "path-escape"));
  } else {
    for (const entry of listings.workDirs) items.push(classifyWorkDir(entry, listings.nowMs));
  }
  const trees = parseWorktreePorcelain(listings.porcelain);
  if (trees === "invalid") {
    items.push(hold("git-worktree", "-", "git worktree list --porcelain is unreadable", "parse-error"));
  } else {
    for (const tree of trees) items.push(classifyWorktree(tree, factsFor(tree.path, listings.worktreeFacts)));
  }
  for (const classId of SKIPPED_SLICE_CLASSES) items.push(skip(classId));
  return items;
}
