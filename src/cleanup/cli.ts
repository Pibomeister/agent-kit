/**
 * `ak cleanup`: print a plan of leftovers this package created, and delete
 * them only on `--apply` from a human tty.
 */
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { isInside } from "../util/fs.ts";
import {
  AK_OWNED_TOOL,
  classifyCleanup,
  parseWorktreePorcelain,
  strictlyInside,
  tempPrefixOf,
  type CleanupListings,
  type Liveness,
  type MarkerParse,
  type PlanItem,
  type TempDirEntry,
  type Trilean,
  type WorkDirEntry,
  type WorktreeFacts,
} from "./classify.ts";

export interface CleanupIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export type GhPrResult = "none" | "open" | "failed";

export interface CleanupOptions {
  cwd: string;
  io: CleanupIo;
  nowMs?: number;
  tmpdir?: string;
  stdinTty?: boolean;
  stdoutTty?: boolean;
  liveCwds?: () => LiveCwdsResult;
  ghPr?: (head: string) => GhPrResult;
  procRoot?: string;
}

const USAGE = [
  "ak cleanup — list leftovers this package created; delete only on --apply from a human tty",
  "",
  "  ak cleanup                         dry-run: print the plan, write nothing, exit 0",
  "  ak cleanup --apply --receipt <path>  delete removable rows after a live re-check; human tty only",
  "",
  "Classes: ak temp dirs, gitignored .work/ entries, ak-owned git worktrees.",
  "Orca, herdr, tmux and Chrome are listed as skipped and never deleted.",
  "Dry-run is the default. --apply is refused without a human tty on stdin and stdout.",
];

const APPLY_REFUSED = "ak cleanup: --apply needs a human tty on stdin and stdout; nothing deleted";
const TMPDIR_UNSAFE = "ak cleanup: tmpdir is unsafe; nothing deleted";
const RECEIPT_WRITE_FAILED = "ak cleanup: deleted a path but could not write the receipt; nothing more deleted";

function usage(io: CleanupIo, message: string): number {
  io.err(`ak cleanup: ${message}`);
  for (const line of USAGE) io.err(line);
  return 2;
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
}

interface SpawnedGit {
  status: number;
  stdout: string;
  stderr: string;
}

function git(cwd: string, args: readonly string[], literalPathspecs = true): SpawnedGit {
  const argv = literalPathspecs ? ["--literal-pathspecs", "-C", cwd, ...args] : ["-C", cwd, ...args];
  const run = spawnSync("git", argv, {
    encoding: "utf8",
    env: gitEnv(),
  });
  return { status: run.status ?? 1, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
}

function defaultGhPr(head: string): GhPrResult {
  const run = spawnSync("gh", ["pr", "list", "--state", "open", "--json", "number", `--head=${head}`], {
    encoding: "utf8",
    env: process.env,
  });
  if (run.error !== undefined || (run.status ?? 1) !== 0) return "failed";
  const text = run.stdout.trim();
  if (text === "") return "failed";
  let value: unknown;
  try {
    value = JSON.parse(run.stdout);
  } catch {
    return "failed";
  }
  if (!Array.isArray(value)) return "failed";
  return value.length === 0 ? "none" : "open";
}

function selfUid(): number | "unsure" {
  const getuid = process.getuid;
  if (getuid === undefined) return "unsure";
  return getuid();
}

const PROC_ROOT = "/proc";

/**
 * Readable process current directories.
 * A /proc/<pid>/cwd this user owns and cannot read marks the list incomplete, so
 * unmatched paths are held unsure. A matching cwd is still live.
 * A pid owned by another uid that cannot be read is skipped.
 * ENOENT and ESRCH on cwd (the pid is gone) are skipped and do not mark the list incomplete.
 */
export function procLiveCwds(procRoot = PROC_ROOT): CwdList | "unsure" {
  if (!existsSync(procRoot)) return "unsure";
  const uid = selfUid();
  if (uid === "unsure") return "unsure";
  let pids = 0;
  const cwds: string[] = [];
  let complete = true;
  let names: string[];
  try {
    names = readdirSync(procRoot);
  } catch {
    return "unsure";
  }
  for (const name of names) {
    if (!/^[0-9]+$/.test(name)) continue;
    pids += 1;
    try {
      cwds.push(readlinkSync(join(procRoot, name, "cwd")));
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && (cause.code === "ENOENT" || cause.code === "ESRCH")) {
        continue;
      }
      try {
        if (lstatSync(join(procRoot, name)).uid === uid) complete = false;
      } catch {
        // The pid exited between readdir and lstat.
      }
    }
  }
  if (pids === 0) return "unsure";
  if (cwds.length === 0) return "unsure";
  return { paths: cwds, complete };
}

function isNonemptyString(value: unknown): value is string {
  return Object.prototype.toString.call(value) === "[object String]" && value !== "";
}

interface ParsedJsonRow {
  tool?: unknown;
  class?: unknown;
  run_id?: unknown;
  created_at?: unknown;
  heartbeat_at?: unknown;
  path?: unknown;
}

function isParsedJsonRow(value: unknown): value is ParsedJsonRow {
  return Object.prototype.toString.call(value) === "[object Object]" && value !== null;
}

const MARKER_KEYS = new Set(["tool", "class", "run_id", "created_at", "heartbeat_at"]);

function isIsoTimestamp(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value)) return false;
  return Number.isFinite(Date.parse(value));
}

export function parseAkOwnedMarker(text: string): MarkerParse {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "invalid";
  }
  if (!isParsedJsonRow(value)) return "unowned";
  const row = value;
  for (const key of Object.keys(row)) {
    if (!MARKER_KEYS.has(key)) return "unowned";
  }
  if (
    !isNonemptyString(row.tool) ||
    row.tool !== AK_OWNED_TOOL ||
    !isNonemptyString(row.class) ||
    !isNonemptyString(row.run_id) ||
    !isNonemptyString(row.created_at) ||
    !isIsoTimestamp(row.created_at)
  ) {
    return "unowned";
  }
  if (row.heartbeat_at !== undefined && (!isNonemptyString(row.heartbeat_at) || !isIsoTimestamp(row.heartbeat_at))) {
    return "unowned";
  }
  return row.heartbeat_at === undefined
    ? { tool: row.tool, class: row.class, run_id: row.run_id, created_at: row.created_at }
    : {
        tool: row.tool,
        class: row.class,
        run_id: row.run_id,
        created_at: row.created_at,
        heartbeat_at: row.heartbeat_at,
      };
}

function readMarker(dir: string): MarkerParse {
  const file = join(dir, ".ak-owned");
  if (!existsSync(file)) return null;
  try {
    return parseAkOwnedMarker(readFileSync(file, "utf8"));
  } catch {
    return "invalid";
  }
}

function parseIsoMs(value: string): number | "invalid" {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : "invalid";
}

function heartbeatRecent(dir: string, marker: MarkerParse, nowMs: number): Trilean {
  const file = join(dir, ".ak-heartbeat");
  if (existsSync(file)) {
    try {
      if (nowMs - statSync(file).mtimeMs < STALE_HEARTBEAT_MS) return true;
    } catch {
      return "unsure";
    }
  }
  if (marker === null || marker === "invalid" || marker === "unowned" || marker.heartbeat_at === undefined) {
    return false;
  }
  const at = parseIsoMs(marker.heartbeat_at);
  if (at === "invalid") return "unsure";
  return nowMs - at < STALE_HEARTBEAT_MS;
}

const STALE_HEARTBEAT_MS = 60 * 60 * 1000;

function escapedFrom(path: string, parent: string): boolean {
  try {
    return !strictlyInside(realpathSync(path), realpathSync(parent));
  } catch {
    return true;
  }
}

export interface CwdList {
  paths: readonly string[];
  complete: boolean;
}

export type LiveCwdsResult = readonly string[] | "unsure" | CwdList;

function isCwdList(value: LiveCwdsResult): value is CwdList {
  return value !== "unsure" && !Array.isArray(value);
}

function cwdListOf(value: LiveCwdsResult): CwdList | "unsure" {
  if (value === "unsure") return "unsure";
  if (isCwdList(value)) return value;
  return { paths: value, complete: true };
}

function cwdInside(path: string, cwds: CwdList | "unsure"): Trilean {
  if (cwds === "unsure") return "unsure";
  let target: string;
  try {
    target = realpathSync(path);
  } catch {
    return "unsure";
  }
  for (const cwd of cwds.paths) {
    let resolved: string;
    try {
      resolved = realpathSync(cwd);
    } catch {
      resolved = cwd;
    }
    if (resolved === target || isInside(resolved, target)) return true;
  }
  if (!cwds.complete) return "unsure";
  return false;
}

function lexists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function liveness(path: string, marker: MarkerParse, nowMs: number, cwds: CwdList | "unsure"): Liveness {
  return { cwdInside: cwdInside(path, cwds), heartbeatRecent: heartbeatRecent(path, marker, nowMs) };
}

function ownedDirectory(path: string): boolean {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const uid = selfUid();
    if (uid === "unsure") return false;
    return st.uid === uid;
  } catch {
    return false;
  }
}

function listTemps(parent: string, nowMs: number, cwds: CwdList | "unsure"): TempDirEntry[] {
  const entries: TempDirEntry[] = [];
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return entries;
  }
  for (const name of names) {
    if (tempPrefixOf(name) === null) continue;
    const path = join(parent, name);
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      mtimeMs = 0;
    }
    const present = lexists(path);
    const marker = present ? readMarker(path) : null;
    const ours = present && ownedDirectory(path);
    entries.push({
      name,
      path,
      mtimeMs,
      marker: ours ? marker : marker === null ? "unowned" : marker,
      live: liveness(path, marker, nowMs, cwds),
      exists: present,
      escaped: present && (!ours || escapedFrom(path, parent)),
    });
  }
  return entries;
}

interface WorkDirListing {
  parent: { path: string; escaped: boolean } | null;
  entries: WorkDirEntry[];
}

function gitToplevel(cwd: string): string | null {
  const run = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (run.status !== 0) return null;
  const top = run.stdout.trim();
  if (top === "") return null;
  try {
    return realpathSync(top);
  } catch {
    return null;
  }
}

function workParentEscaped(root: string, parent: string): boolean {
  try {
    if (lstatSync(parent).isSymbolicLink()) return true;
  } catch {
    return true;
  }
  const top = gitToplevel(root);
  if (top === null) return true;
  try {
    const real = realpathSync(parent);
    return real !== top && !strictlyInside(real, top);
  } catch {
    return true;
  }
}

interface IgnoreState {
  ignored: Trilean;
  tracked: Trilean;
}

function ignoreState(root: string, path: string): IgnoreState {
  const rel = relative(root, path);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return { ignored: "unsure", tracked: "unsure" };
  const ignoredRun = git(root, ["check-ignore", "-q", "--", rel], false);
  const ignored: Trilean = ignoredRun.status === 0 ? true : ignoredRun.status === 1 ? false : "unsure";
  const listed = git(root, ["ls-files", "--", rel], false);
  const tracked: Trilean = listed.status !== 0 ? "unsure" : listed.stdout.trim() !== "";
  return { ignored, tracked };
}

function listWorkDirs(root: string, nowMs: number, cwds: CwdList | "unsure"): WorkDirListing {
  const parent = join(root, ".work");
  const entries: WorkDirEntry[] = [];
  if (!lexists(parent)) return { parent: null, entries };
  if (workParentEscaped(root, parent)) return { parent: { path: parent, escaped: true }, entries };
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return { parent: { path: parent, escaped: true }, entries };
  }
  for (const name of names) {
    const path = join(parent, name);
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      mtimeMs = 0;
    }
    const gitState = ignoreState(root, path);
    entries.push({
      name,
      path,
      mtimeMs,
      live: liveness(path, readMarker(path), nowMs, cwds),
      exists: lexists(path),
      escaped: lexists(path) && escapedFrom(path, parent),
      ignored: gitState.ignored,
      tracked: gitState.tracked,
    });
  }
  return { parent: { path: parent, escaped: false }, entries };
}

function mergedIntoOriginHead(path: string): Trilean {
  const run = git(path, ["merge-base", "--is-ancestor", "HEAD", "origin/HEAD"]);
  if (run.status === 0) return true;
  if (run.status === 1) return false;
  return "unsure";
}

function openPrOf(branch: string | null, ghPr: (head: string) => GhPrResult): boolean | "unsure" | "gh-failure" {
  if (branch === null || branch === "") return "unsure";
  const result = ghPr(branch);
  if (result === "failed") return "gh-failure";
  if (result === "open") return true;
  return false;
}

function porcelainStatusPath(line: string): string | null {
  if (line.length < 4 || line[2] !== " ") return null;
  const rest = line.slice(3);
  if (rest.startsWith('"') || rest.includes(" -> ")) return null;
  return rest;
}

function dirtyOf(path: string): Trilean {
  const run = git(path, ["status", "--porcelain", "--untracked-files=all", "--ignored"]);
  if (run.status !== 0) return "unsure";
  for (const line of run.stdout.split("\n")) {
    if (line === "") continue;
    const entry = porcelainStatusPath(line);
    if (entry === null) return "unsure";
    if (entry === ".ak-owned") continue;
    return true;
  }
  return false;
}

function worktreeFacts(
  porcelain: string,
  nowMs: number,
  cwds: CwdList | "unsure",
  ghPr: (head: string) => GhPrResult,
): WorktreeFacts[] {
  const trees = parseWorktreePorcelain(porcelain);
  if (trees === "invalid") return [];
  const facts: WorktreeFacts[] = [];
  for (const tree of trees) {
    const owned = lexists(tree.path) ? readMarker(tree.path) : null;
    const stashRun = git(tree.path, ["stash", "list"]);
    facts.push({
      path: tree.path,
      owned,
      dirty: dirtyOf(tree.path),
      stash: stashRun.status !== 0 ? "unsure" : stashRun.stdout.trim() !== "",
      mergedIntoOriginHead: mergedIntoOriginHead(tree.path),
      openPr: tree.main ? false : openPrOf(tree.branch, ghPr),
      live: liveness(tree.path, owned, nowMs, cwds),
      exists: lexists(tree.path),
      escaped: lexists(tree.path) && escapedFrom(tree.path, dirname(tree.path)),
      locked: tree.locked,
      bare: tree.bare,
    });
  }
  return facts;
}

function homeRoots(): string[] {
  const roots: string[] = [];
  for (const raw of [homedir(), process.env.HOME]) {
    if (raw === undefined || raw === "") continue;
    try {
      roots.push(realpathSync(raw));
    } catch {
      // Unresolvable HOME is ignored; a later check still refuses / and git trees.
    }
  }
  return roots;
}

function tmpdirUnsafe(tmp: string): boolean {
  let real: string;
  try {
    real = realpathSync(tmp);
  } catch {
    return true;
  }
  try {
    if (!statSync(real).isDirectory()) return true;
  } catch {
    return true;
  }
  if (real === "/" || real === "") return true;
  for (const home of homeRoots()) {
    if (real === home || isInside(home, real)) return true;
  }
  const top = git(real, ["rev-parse", "--show-toplevel"]);
  return top.status === 0;
}

function gather(
  options: CleanupOptions,
  nowMs: number,
  tmp: string,
  cwds: CwdList | "unsure",
  ghPr: (head: string) => GhPrResult,
  unsafeTmp: boolean,
): CleanupListings {
  const listed = git(options.cwd, ["worktree", "list", "--porcelain"]);
  const porcelain = listed.status === 0 ? listed.stdout : "";
  const work = listWorkDirs(options.cwd, nowMs, cwds);
  return {
    nowMs,
    temps: unsafeTmp ? [] : listTemps(tmp, nowMs, cwds),
    workDirs: work.entries,
    porcelain,
    worktreeFacts: worktreeFacts(porcelain, nowMs, cwds, ghPr),
    workParent: work.parent,
    tmpdirUnsafe: unsafeTmp,
    tmpdirPath: tmp,
  };
}

function formatItem(item: PlanItem): string {
  const hold = item.holdReason === null ? "" : `  hold=${item.holdReason}`;
  return `${item.action}  ${item.class}  ${item.path}  ${item.reason}${hold}`;
}

function printPlan(io: CleanupIo, items: readonly PlanItem[], apply: boolean): void {
  io.out(apply ? "ak cleanup: apply" : "ak cleanup: dry-run (nothing deleted)");
  let removable = 0;
  let held = 0;
  let skipped = 0;
  let gone = 0;
  for (const item of items) {
    io.out(formatItem(item));
    if (item.action === "remove") removable += 1;
    else if (item.action === "hold") held += 1;
    else if (item.action === "skip") skipped += 1;
    else gone += 1;
  }
  io.out(`${removable} removable, ${held} held, ${skipped} skipped, ${gone} absent`);
}

export function removeUnderParent(target: string, parent: string): "removed" | "absent" | "escaped" {
  if (!lexists(target)) return "absent";
  let resolved: string;
  let resolvedParent: string;
  try {
    resolved = realpathSync(target);
    resolvedParent = realpathSync(parent);
  } catch {
    return "escaped";
  }
  if (!strictlyInside(resolved, resolvedParent)) return "escaped";
  rmSync(target, { recursive: true, force: true });
  return "removed";
}

function parentOf(item: PlanItem, tmp: string, cwd: string): string | null {
  if (item.class === "ak-temp") return tmp;
  if (item.class === "work-dir") return join(cwd, ".work");
  if (item.class === "git-worktree") return dirname(item.path);
  return null;
}

function restoreOwnedMarker(marker: string, bytes: Buffer | null, cause: unknown): string {
  const reason = cause instanceof Error ? cause.message : String(cause);
  if (bytes === null) return reason;
  try {
    writeFileSync(marker, bytes);
    return reason;
  } catch (restoreCause) {
    const extra = restoreCause instanceof Error ? restoreCause.message : String(restoreCause);
    process.stderr.write(`ak cleanup: failed to restore .ak-owned at ${marker}: ${extra}\n`);
    return `${reason}; also failed to restore .ak-owned: ${extra}`;
  }
}

function applyItem(
  item: PlanItem,
  cwd: string,
  tmp: string,
): { ok: true; command: string } | { ok: false; reason: string } {
  const parent = parentOf(item, tmp, cwd);
  if (parent === null) return { ok: false, reason: "class is not deleted in this slice" };
  if (item.class === "ak-temp") {
    if (!ownedDirectory(item.path)) return { ok: false, reason: "path-escape" };
  }
  if (item.class === "work-dir") {
    if (workParentEscaped(cwd, parent)) return { ok: false, reason: "path-escape" };
    try {
      if (lstatSync(parent).isSymbolicLink()) return { ok: false, reason: "path-escape" };
      const parentReal = realpathSync(parent);
      const targetReal = realpathSync(item.path);
      if (!strictlyInside(targetReal, parentReal)) return { ok: false, reason: "path-escape" };
    } catch {
      return { ok: false, reason: "path-escape" };
    }
    const gitState = ignoreState(cwd, item.path);
    if (gitState.tracked !== false) return { ok: false, reason: "tracked" };
    if (gitState.ignored !== true) return { ok: false, reason: "not-ignored" };
  }
  if (item.class === "git-worktree") {
    if (!lexists(item.path)) return { ok: false, reason: "absent" };
    let resolved: string;
    let resolvedParent: string;
    try {
      resolved = realpathSync(item.path);
      resolvedParent = realpathSync(parent);
    } catch {
      return { ok: false, reason: "path-escape" };
    }
    if (!strictlyInside(resolved, resolvedParent)) return { ok: false, reason: "path-escape" };
    const marker = join(item.path, ".ak-owned");
    let markerBytes: Buffer | null = null;
    if (lexists(marker)) {
      try {
        markerBytes = readFileSync(marker);
        unlinkSync(marker);
      } catch (cause) {
        return { ok: false, reason: cause instanceof Error ? cause.message : "cannot unlink .ak-owned" };
      }
    }
    let run: SpawnedGit;
    try {
      run = git(cwd, ["worktree", "remove", "--", item.path]);
    } catch (cause) {
      return { ok: false, reason: restoreOwnedMarker(marker, markerBytes, cause) };
    }
    if (run.status !== 0) {
      return {
        ok: false,
        reason: restoreOwnedMarker(marker, markerBytes, run.stderr.trim() || "git worktree remove failed"),
      };
    }
    return { ok: true, command: `git worktree remove -- ${item.path}` };
  }
  const result = removeUnderParent(item.path, parent);
  if (result === "removed") return { ok: true, command: `rm -rf -- ${item.path}` };
  return { ok: false, reason: result };
}

interface ReceiptLine {
  class: string;
  path: string;
}

function isReceiptLine(value: unknown): value is ReceiptLine {
  if (!isParsedJsonRow(value)) return false;
  return isNonemptyString(value.class) && isNonemptyString(value.path);
}

function reportGoneReceiptPaths(receiptPath: string, io: CleanupIo): void {
  if (!existsSync(receiptPath)) return;
  let text: string;
  try {
    text = readFileSync(receiptPath, "utf8");
  } catch {
    return;
  }
  for (const line of text.split("\n")) {
    if (line === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isReceiptLine(value)) continue;
    if (!lexists(value.path)) io.out(`absent  ${value.class}  ${value.path}  already gone`);
  }
}

function appendReceipt(path: string, item: PlanItem, command: string, nowMs: number): void {
  const line = JSON.stringify({
    timestamp: new Date(nowMs).toISOString(),
    class: item.class,
    path: item.path,
    command,
    reason: item.reason,
    dry_run: false,
  });
  appendFileSync(path, `${line}\n`);
}

function receiptLocation(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return null;
    }
  }
}

function receiptInsideTarget(itemPath: string, receiptPath: string): boolean {
  const rec = receiptLocation(receiptPath);
  if (rec === null) return true;
  try {
    const item = realpathSync(itemPath);
    return item === rec || isInside(rec, item);
  } catch {
    return true;
  }
}

function holdReceiptTargets(items: readonly PlanItem[], receiptPath: string): PlanItem[] {
  const out: PlanItem[] = [];
  for (const item of items) {
    if (item.action !== "remove") {
      out.push(item);
      continue;
    }
    if (!receiptInsideTarget(item.path, receiptPath)) {
      out.push(item);
      continue;
    }
    out.push({
      ...item,
      action: "hold",
      reason: "receipt path is inside this target",
      holdReason: "receipt-inside-target",
      command: null,
    });
  }
  return out;
}

interface TtyState {
  stdin: boolean;
  stdout: boolean;
}

function streamIsTty(flag: boolean | undefined): boolean {
  return flag ?? false;
}

function ttyOf(options: CleanupOptions): TtyState {
  return {
    stdin: options.stdinTty ?? streamIsTty(process.stdin.isTTY),
    stdout: options.stdoutTty ?? streamIsTty(process.stdout.isTTY),
  };
}

interface CleanupArgs {
  apply: boolean;
  receipt: string | null;
  bad: string | null;
}

function parseCleanupArgs(argv: readonly string[]): CleanupArgs {
  let apply = false;
  let receipt: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (token === "--apply") {
      apply = true;
      continue;
    }
    if (token === "--receipt") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return { apply, receipt, bad: "--receipt" };
      receipt = value;
      i += 1;
      continue;
    }
    if (token.startsWith("--receipt=")) {
      const value = token.slice("--receipt=".length);
      if (value === "") return { apply, receipt, bad: "--receipt" };
      receipt = value;
      continue;
    }
    if (token === "--help" || token === "-h") return { apply, receipt, bad: "help" };
    return { apply, receipt, bad: token };
  }
  return { apply, receipt, bad: null };
}

function removableKeys(items: readonly PlanItem[]): Set<string> {
  const keys = new Set<string>();
  for (const item of items) {
    if (item.action === "remove") keys.add(`${item.class}\0${item.path}`);
  }
  return keys;
}

export function runCleanup(argv: readonly string[], options: CleanupOptions): number {
  const args = parseCleanupArgs(argv);
  if (args.bad === "help") {
    for (const line of USAGE) options.io.out(line);
    return 0;
  }
  if (args.bad !== null) return usage(options.io, `unknown argument ${args.bad}`);
  if (args.apply && args.receipt === null) return usage(options.io, "--apply needs --receipt <path>");
  if (!args.apply && args.receipt !== null) return usage(options.io, "--receipt is only valid with --apply");

  const tty = ttyOf(options);
  if (args.apply && (!tty.stdin || !tty.stdout)) {
    options.io.err(APPLY_REFUSED);
    return 1;
  }

  const nowMs = options.nowMs ?? Date.now();
  const tmp = options.tmpdir ?? tmpdir();
  const unsafeTmp = tmpdirUnsafe(tmp);
  const cwds = options.liveCwds === undefined ? procLiveCwds(options.procRoot) : cwdListOf(options.liveCwds());
  const ghPr = options.ghPr ?? defaultGhPr;
  let items = classifyCleanup(gather(options, nowMs, tmp, cwds, ghPr, unsafeTmp));
  if (args.apply) {
    const receiptArg = args.receipt ?? "";
    const receiptPath = isAbsolute(receiptArg) ? receiptArg : resolve(options.cwd, receiptArg);
    items = holdReceiptTargets(items, receiptPath);
  }
  printPlan(options.io, items, args.apply);
  if (!args.apply) return 0;
  if (unsafeTmp) {
    options.io.err(TMPDIR_UNSAFE);
    return 2;
  }

  const receipt = args.receipt ?? "";
  const receiptPath = isAbsolute(receipt) ? receipt : resolve(options.cwd, receipt);
  try {
    appendFileSync(receiptPath, "");
  } catch (cause) {
    options.io.err(
      `ak cleanup: cannot write receipt ${receiptPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return 1;
  }
  reportGoneReceiptPaths(receiptPath, options.io);

  let failed = 0;
  for (const item of items) {
    if (item.action !== "remove") continue;
    if (receiptInsideTarget(item.path, receiptPath)) {
      options.io.out(`hold  ${item.class}  ${item.path}  re-check refused delete`);
      continue;
    }
    const fresh = holdReceiptTargets(
      classifyCleanup(
        gather(
          options,
          options.nowMs ?? Date.now(),
          tmp,
          options.liveCwds === undefined ? procLiveCwds(options.procRoot) : cwdListOf(options.liveCwds()),
          ghPr,
          tmpdirUnsafe(tmp),
        ),
      ),
      receiptPath,
    );
    if (!removableKeys(fresh).has(`${item.class}\0${item.path}`)) {
      options.io.out(`hold  ${item.class}  ${item.path}  re-check refused delete`);
      continue;
    }
    const result = applyItem(item, options.cwd, tmp);
    if (!result.ok) {
      if (result.reason === "absent") {
        options.io.out(`absent  ${item.class}  ${item.path}  already gone`);
        continue;
      }
      options.io.err(`ak cleanup: held ${item.path}: ${result.reason}`);
      failed += 1;
      continue;
    }
    try {
      appendReceipt(receiptPath, item, result.command, options.nowMs ?? Date.now());
    } catch (cause) {
      options.io.err(`${RECEIPT_WRITE_FAILED}: ${cause instanceof Error ? cause.message : String(cause)}`);
      return 1;
    }
    options.io.out(`deleted  ${item.class}  ${item.path}`);
  }
  return failed === 0 ? 0 : 1;
}

export const CLEANUP_USAGE = USAGE;
export const CLEANUP_APPLY_REFUSED = APPLY_REFUSED;
export const CLEANUP_TMPDIR_UNSAFE = TMPDIR_UNSAFE;
