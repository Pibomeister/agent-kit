/**
 * The git facts `ak review scope` compares (ADR-0018): the pull request at a
 * head, and the pull request at a new head against the one at the last
 * reviewed head.
 *
 * Every diff a patch is read from has no context lines, so a change beside the
 * pull request's lines on the base branch is not a change to the pull request.
 * Renames are not detected, user diff drivers do not run, gitlinks are not
 * ignored, and the algorithm is fixed, so two machines read the same patch from
 * the same commits. `git range-diff` only pairs commits.
 * Empty is the raw tree: the same path, mode and blob at both heads, no novel
 * non-merge commit in previous..head excluding base, and no two-parent merge
 * whose tree is not the isolated merge-tree of its parents. A commit is novel
 * unless it is empty or its patch is a reviewed own commit's or the reviewed
 * pull request's. The changed-line patch id is only for rewritten-commit
 * matching.
 *
 * This file changes no work tree, index or ref of the author's repository.
 * Merge-tree and range-diff run in a throwaway GIT_DIR. It needs git 2.38 or
 * later.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  gitProcess,
  isolatedGitArgv,
  isolatedGitEnv,
  resolveRunnerGit,
  withThrowawayObjectStore,
  type RunnerGitContext,
} from "../runner/snapshot.ts";
import { linesNotIn, readPatch, type DeltaFacts, type Patch } from "./scope.ts";

const DIFF = [
  "-U0",
  "--no-renames",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--full-index",
  "--ignore-submodules=none",
  "--submodule=short",
  "--diff-algorithm=myers",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

/**
 * `--full-index` fills patch `index` lines; `--no-abbrev` keeps `--raw` blob
 * ids full. `-z` is what keeps paths unquoted: `core.quotePath=false` still
 * quotes `"`, `\\` and newline.
 */
const RAW = [
  "--raw",
  "-z",
  "--no-renames",
  "--no-ext-diff",
  "--full-index",
  "--no-abbrev",
  "--ignore-submodules=none",
] as const;
const RAW_ROW = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z]\d*)$/;

interface TreeEntry {
  mode: string;
  sha: string;
}

interface RawRow {
  srcMode: string;
  dstMode: string;
  srcSha: string;
  dstSha: string;
  status: string;
  path: string;
}

/**
 * NUL-separated `--raw -z` records: header, path, and a dest path for rename or copy.
 * `-z` replaces the tab-separated path, it does not keep it.
 */
function parseRaw(text: string): RawRow[] {
  const rows: RawRow[] = [];
  const parts = text.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (rec === undefined || rec === "") continue;
    const match = RAW_ROW.exec(rec);
    if (match === null) continue;
    const [, srcMode, dstMode, srcSha, dstSha, status] = match;
    i += 1;
    const path = parts[i];
    if (
      srcMode === undefined ||
      dstMode === undefined ||
      srcSha === undefined ||
      dstSha === undefined ||
      status === undefined ||
      path === undefined ||
      path === ""
    )
      continue;
    let result = path;
    if (status.startsWith("R") || status.startsWith("C")) {
      i += 1;
      const dest = parts[i];
      if (dest !== undefined && dest !== "") result = dest;
    }
    rows.push({ srcMode, dstMode, srcSha, dstSha, status, path: result });
  }
  return rows;
}

function rawRows(repo: string, from: string, to: string): RawRow[] {
  return parseRaw(git(repo, ["diff", ...RAW, from, to]).out);
}

/** The resulting path, mode and blob of a pull request diff. Deleted paths are absent. */
function treeOf(rows: readonly RawRow[]): Map<string, TreeEntry> {
  const tree = new Map<string, TreeEntry>();
  for (const row of rows) {
    if (row.status.startsWith("D")) tree.delete(row.path);
    else tree.set(row.path, { mode: row.dstMode, sha: row.dstSha });
  }
  return tree;
}

function sameTree(left: Map<string, TreeEntry>, right: Map<string, TreeEntry>): boolean {
  if (left.size !== right.size) return false;
  for (const [path, entry] of left) {
    const other = right.get(path);
    if (other === undefined || other.mode !== entry.mode || other.sha !== entry.sha) return false;
  }
  return true;
}

/** Paths that changed as a gitlink, or as a same-blob add and delete, between two result trees. */
function pathIdentity(before: Map<string, TreeEntry>, now: Map<string, TreeEntry>): string[] {
  const paths = new Set([...before.keys(), ...now.keys()]);
  const hits = new Set<string>();
  for (const path of paths) {
    const left = before.get(path);
    const right = now.get(path);
    const gitlink = left?.mode === "160000" || right?.mode === "160000";
    if (gitlink && (left?.mode !== right?.mode || left?.sha !== right?.sha)) hits.add(path);
  }
  const gone = [...before.entries()].filter(([path]) => !now.has(path));
  const came = [...now.entries()].filter(([path]) => !before.has(path));
  for (const [from, left] of gone) {
    if (left.sha === "0".repeat(left.sha.length)) continue;
    for (const [to, right] of came) {
      if (left.sha === right.sha) {
        hits.add(from);
        hits.add(to);
      }
    }
  }
  return [...hits].toSorted();
}

/**
 * Pair two commit ranges. `git range-diff` does not pass its diff flags to the
 * inner log, so this runs in the throwaway object store, where the repository's
 * config and attributes do not apply. `-c` does reach that inner log.
 */
function rangeDiff(repo: string, left: string, right: string): string {
  const home = mkdtempSync(join(tmpdir(), "ak-review-"));
  try {
    const context = { ...resolveRunnerGit(repo), home };
    return withThrowawayObjectStore(context, repo, (extraEnv) => {
      const result = gitProcess(
        context,
        repo,
        [
          "-c",
          "diff.renames=false",
          "-c",
          "diff.algorithm=myers",
          "range-diff",
          "--no-patch",
          "--no-color",
          "--no-abbrev",
          "--no-notes",
          left,
          right,
        ],
        120_000,
        undefined,
        extraEnv,
      );
      if (result.code !== 0) throw new Error(`git range-diff failed: ${result.stderr}`);
      return decode(result.stdout);
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Run git in `repo` and return what it printed. A status outside `statuses` is an error. */
function git(repo: string, args: readonly string[], statuses: readonly number[] = [0]) {
  const context = resolveRunnerGit(repo);
  const run = spawnSync(
    context.binary,
    ["--no-replace-objects", "-C", repo, ...isolatedGitArgv(repo, ["-c", "core.quotePath=false", ...args])],
    {
      cwd: repo,
      env: isolatedGitEnv(context.path, context.home),
      encoding: "utf8",
      maxBuffer: 1024 * 1024 * 1024,
    },
  );
  if (run.error !== undefined) throw new Error(`git ${args[0] ?? ""} did not run: ${run.error.message}`);
  if (run.status === null || !statuses.includes(run.status))
    throw new Error(`git ${args.join(" ")} failed: ${run.stderr.trim()}`);
  return { status: run.status, out: run.stdout };
}

/** The full id of the commit `revision` names. `role` says what the revision is, for the error. */
export function resolveCommit(repo: string, revision: string, role: string): string {
  const run = git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`], [0, 1]);
  const id = run.out.trim();
  if (run.status !== 0 || id === "") throw new Error(`${role} ${revision} is not a commit in this repository`);
  return id;
}

export function mergeBase(repo: string, base: string, head: string): string {
  const run = git(repo, ["merge-base", base, head], [0, 1]);
  const id = run.out.trim().split("\n")[0] ?? "";
  if (run.status !== 0 || id === "") throw new Error("refusing to merge unrelated histories");
  return id;
}

/** The parents of `commit`, in order. A merge has two or more; its second parent is what it brought in. */
export function commitParents(repo: string, commit: string): string[] {
  const run = git(repo, ["rev-list", "--parents", "-n", "1", commit]);
  return run.out
    .trim()
    .split(" ")
    .slice(1)
    .filter((id) => id !== "");
}

/** Whether `older` is an ancestor of `newer`, including when they are the same commit. */
export function isAncestor(repo: string, older: string, newer: string): boolean {
  return git(repo, ["merge-base", "--is-ancestor", older, newer], [0, 1]).status === 0;
}

const TRUNK = ["refs/remotes/origin/HEAD", "main", "master"] as const;

/**
 * The base branch tip `head` is compared against: `prBase` when supplied, else
 * origin/HEAD, else main, else master, the first that shares history with `head`.
 */
function comparisonTrunk(repo: string, head: string, prBase?: string): string {
  if (prBase !== undefined) return resolveCommit(repo, prBase, "--base");
  for (const rev of TRUNK) {
    try {
      const tip = resolveCommit(repo, rev, "the comparison trunk");
      mergeBase(repo, tip, head);
      return tip;
    } catch {
      continue;
    }
  }
  throw new Error("the repository has no origin/HEAD, main or master to compare against; pass --base <rev>");
}

/** The commit a branch ref names, or null. Tags and every other revision name never resolve here. */
function branchTip(repo: string, refs: readonly string[]): string | null {
  for (const ref of refs) {
    const run = git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], [0, 1]);
    const id = run.out.trim();
    if (run.status === 0 && id !== "") return id;
  }
  return null;
}

/**
 * The tip a trunk sync must come from: the repository's default branch
 * only (`origin/HEAD`, else the `main` branch, else `master`), resolved
 * as branches — never a tag or any other revision name, and never
 * anything the caller supplies. Null when no such branch exists: then
 * no trunk sync can be proven and scope takes its ordinary outcome.
 */
export function trunkTip(repo: string): string | null {
  return (
    branchTip(repo, ["refs/remotes/origin/HEAD"]) ??
    branchTip(repo, ["refs/heads/main", "refs/remotes/origin/main"]) ??
    branchTip(repo, ["refs/heads/master", "refs/remotes/origin/master"])
  );
}

/** Merge-base of `head` with its comparison trunk. */
export function comparisonPin(repo: string, head: string, prBase?: string): string {
  return mergeBase(repo, comparisonTrunk(repo, head, prBase), head);
}

/** The pull request at one head: what its commits change against the merge base with the base branch. */
export interface HeadReading {
  head: string;
  merge_base: string;
  patch_id: string;
  /** Changed lines of the pull request. */
  lines: number;
}

interface HeadPatch {
  reading: HeadReading;
  patch: Patch;
}

function headPatch(repo: string, base: string, head: string): HeadPatch {
  const from = mergeBase(repo, base, head);
  const patch = readPatch(git(repo, ["diff", ...DIFF, from, head]).out);
  return { reading: { head, merge_base: from, patch_id: patch.id, lines: patch.lines }, patch };
}

/** Read the pull request at `head`. `base` and `head` are full commit ids. */
export function readHead(repo: string, base: string, head: string): HeadReading {
  return headPatch(repo, base, head).reading;
}

/** Patch of a non-merge commit against its parent. A missing parent is a novel commit. */
function commitPatch(repo: string, commit: string): Patch | null {
  const run = git(repo, ["diff", ...DIFF, `${commit}^`, commit], [0, 1, 128]);
  if (run.status === 128) return null;
  return readPatch(run.out);
}

interface NovelInspection {
  novel: boolean;
  paths: string[];
  lines: number;
}

/**
 * Whether `head` has a non-merge commit that is not on `base`, is not an
 * ancestor of `previous`, and is neither empty nor a patch a reviewed own
 * commit or the reviewed pull request already had. Carry is then false even
 * if the result trees match. `paths` and `lines` are that commit versus its
 * parent, so a closure seat still sees the hidden work.
 */
function novelNonMerge(
  repo: string,
  base: string,
  previous: string,
  head: string,
  reviewedFrom: string,
  reviewedPatchId: string,
): NovelInspection {
  const known = new Set(ownCommits(repo, reviewedFrom, previous).map(({ patch }) => patch.id));
  known.add(reviewedPatchId);
  const paths = new Set<string>();
  let lines = 0;
  let novel = false;
  for (const commit of git(repo, ["rev-list", "--no-merges", `${previous}..${head}`, "--not", base]).out.split("\n")) {
    if (commit === "") continue;
    const patch = commitPatch(repo, commit);
    if (patch === null) {
      novel = true;
      continue;
    }
    if (patch.lines === 0) continue;
    if (!known.has(patch.id)) {
      novel = true;
      for (const path of diffPaths(repo, `${commit}^`, commit)) paths.add(path);
      lines += patch.lines;
    }
  }
  return { novel, paths: [...paths].toSorted(), lines };
}

/** Each own commit of a head, oldest first: every commit after the merge base that is not a merge. */
function ownCommits(repo: string, from: string, head: string): { commit: string; patch: Patch }[] {
  const log = git(repo, ["log", "--reverse", "--no-merges", "--format=%x00%H", "-p", ...DIFF, `${from}..${head}`]).out;
  return log
    .split("\0")
    .slice(1)
    .map((entry) => {
      const end = entry.indexOf("\n");
      return { commit: entry.slice(0, end), patch: readPatch(entry.slice(end + 1)) };
    });
}

/**
 * Changed lines that a rewrite changed, as `DeltaFacts.rewritten_lines` states.
 *
 * A commit of the new head is reviewed work when a reviewed commit has its
 * patch, or git range-diff pairs it with a reviewed commit. The pull request
 * is read again at the last such commit, the cut, from its own merge base,
 * and compared with the reviewed one as a whole, so a line added and removed
 * again nets to nothing and a squash or a reword moves no line. With no
 * reviewed work at the new head, the pull request at the cut is empty. Later
 * unpaired prefixes can lower the count when they retain aggregate reviewed work.
 */
function linesRewritten(repo: string, base: string, reviewed: HeadPatch, now: HeadReading, head: string): number {
  // With the same merge base, a descendant still contains every reviewed own commit.
  if (reviewed.reading.merge_base === now.merge_base && isAncestor(repo, reviewed.reading.head, head)) return 0;

  const older = ownCommits(repo, reviewed.reading.merge_base, reviewed.reading.head);
  const newer = ownCommits(repo, now.merge_base, head);
  const kept = new Set(newer.map(({ patch }) => patch.id));
  if (older.every(({ patch }) => kept.has(patch.id))) return 0;
  const held = new Set(older.map(({ patch }) => patch.id));
  const comparison =
    newer.length === 0
      ? ""
      : rangeDiff(repo, `${reviewed.reading.merge_base}..${reviewed.reading.head}`, `${now.merge_base}..${head}`);
  const paired = new Set<string>();
  for (const line of comparison.split("\n")) {
    const commit = /^\s*\d+:\s+[a-f0-9]+\s+[=!]\s+\d+:\s+([a-f0-9]+)\s/.exec(line)?.[1];
    if (commit !== undefined) paired.add(commit);
  }
  const old = reviewed.patch;
  const work = newer.filter(({ commit, patch }) => held.has(patch.id) || paired.has(commit));
  const cut = work.at(-1)?.commit;
  const atCut = cut === undefined ? readPatch("") : headPatch(repo, base, cut).patch;
  let rewritten = Math.max(linesNotIn(old, atCut), linesNotIn(atCut, old));
  for (const { commit } of newer.slice(newer.findIndex((entry) => entry.commit === cut) + 1)) {
    const aggregate = headPatch(repo, base, commit).patch;
    rewritten = Math.min(rewritten, Math.max(linesNotIn(old, aggregate), linesNotIn(aggregate, old)));
  }
  return rewritten;
}

/**
 * Paths in which a merge that is new at `head` had a conflict, and whether a
 * two-parent merge recorded a tree that is not the isolated merge-tree of its
 * parents.
 *
 * A merge is new when `head` reaches it and neither the last reviewed head nor
 * the base branch does. So the pull request's own history made it, and a path
 * that conflicts in it is one the pull request's commits changed. Each merge is
 * repeated from its two parents. A merge of more than two parents is treated as
 * conflicted even when its tree equals the first parent. A two-parent merge
 * whose tree is not merge-tree's is novel: the dirty tree is only on the merge.
 */
interface PathLines {
  path: string;
  lines: number;
  mode: string;
  sha: string;
}

function blobKey(mode: string, sha: string): string {
  return `${mode} ${sha}`;
}

interface MergeInspection {
  conflict_paths: string[];
  novel_merge: boolean;
  novel_paths: string[];
  novel_path_lines: PathLines[];
}

interface ThrowawayDiff {
  paths: string[];
  path_lines: PathLines[];
}

function decode(stdout: Uint8Array): string {
  return new TextDecoder().decode(stdout);
}

function isZeroOid(sha: string): boolean {
  return sha === "" || /^0+$/.test(sha);
}

/** Prefer the recorded (`from`) side of a `--raw` row. */
function recordedBlob(row: RawRow) {
  if (!isZeroOid(row.srcSha)) return { mode: row.srcMode, sha: row.srcSha };
  return { mode: row.dstMode, sha: row.dstSha };
}

function emptyBlob(context: RunnerGitContext, repo: string, extraEnv: NodeJS.ProcessEnv): string {
  const run = gitProcess(
    context,
    repo,
    ["hash-object", "-w", "-t", "blob", "--stdin"],
    10_000,
    new Uint8Array(),
    extraEnv,
  );
  if (run.code !== 0 || run.text === "") throw new Error(`git hash-object failed: ${run.stderr}`);
  return run.text;
}

const OBJECT_ID = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const FILE_MODE = new Set(["100644", "100755", "120000"]);
const BATCH_PRESENT = /^([0-9a-f]{40}|[0-9a-f]{64}) (blob|tree|commit|tag) (\d+)$/;
const BATCH_MISSING = /^([0-9a-f]{40}|[0-9a-f]{64}) missing$/;

type CatType = "blob" | "tree" | "commit" | "tag" | "missing";
type SideKind = "absent" | "blob" | "gitlink" | "tree";

/** Parse `cat-file --batch-check` text. Unknown or malformed lines throw. */
export function parseBatchCheck(text: string): Map<string, CatType> {
  const types = new Map<string, CatType>();
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const missing = BATCH_MISSING.exec(line);
    if (missing?.[1] !== undefined) {
      types.set(missing[1], "missing");
      continue;
    }
    const present = BATCH_PRESENT.exec(line);
    const id = present?.[1];
    const type = present?.[2];
    if (id !== undefined && (type === "blob" || type === "tree" || type === "commit" || type === "tag")) {
      types.set(id, type);
      continue;
    }
    throw new Error(`malformed cat-file line: ${line}`);
  }
  return types;
}

function mismatch(path: string, mode: string, type: string): Error {
  return new Error(`${path}: mode ${mode} type ${type}`);
}

/**
 * One kind from the raw mode and the cat-file type. A stuffed gitlink
 * (`160000` + blob) is a blob. A missing object under a file mode throws.
 */
function classifySide(path: string, mode: string, sha: string, types: Map<string, CatType>): SideKind {
  if (isZeroOid(sha)) return "absent";
  const type = types.get(sha);
  if (type === undefined) throw mismatch(path, mode, "unknown");
  if (FILE_MODE.has(mode) && type === "blob") return "blob";
  if (mode === "160000" && type === "blob") return "blob";
  if (mode === "160000" && (type === "commit" || type === "missing")) return "gitlink";
  if (mode === "040000" && type === "tree") return "tree";
  throw mismatch(path, mode, type);
}

/** One `cat-file --batch-check` for every non-zero id in `rows`. */
function objectTypes(
  context: RunnerGitContext,
  repo: string,
  extraEnv: NodeJS.ProcessEnv,
  rows: readonly RawRow[],
): Map<string, CatType> {
  const ids = [
    ...new Set(rows.flatMap((row) => [row.srcSha, row.dstSha]).filter((sha) => !isZeroOid(sha) && OBJECT_ID.test(sha))),
  ];
  if (ids.length === 0) return new Map();
  const run = gitProcess(
    context,
    repo,
    ["cat-file", "--batch-check"],
    10_000,
    new TextEncoder().encode(`${ids.join("\n")}\n`),
    extraEnv,
  );
  if (run.code !== 0) throw new Error(`git cat-file failed: ${run.stderr}`);
  const types = parseBatchCheck(decode(run.stdout));
  for (const id of ids) if (!types.has(id)) throw new Error(`cat-file omitted ${id}`);
  return types;
}

/**
 * Changed lines of two blob object ids. The argv is only those two ids, so a
 * parsed path cannot become a pathspec.
 */
function diffBlobPair(
  context: RunnerGitContext,
  repo: string,
  extraEnv: NodeJS.ProcessEnv,
  from: string,
  to: string,
): number {
  if (!OBJECT_ID.test(from) || !OBJECT_ID.test(to)) throw new Error("git diff of blobs needs two object ids");
  const patch = gitProcess(
    context,
    repo,
    ["-c", "diff.ignoreSubmodules=all", "diff", ...DIFF, "--end-of-options", from, to],
    10_000,
    undefined,
    extraEnv,
  );
  if (patch.code !== 0 && patch.code !== 1) throw new Error(`git diff failed: ${patch.stderr}`);
  return readPatch(decode(patch.stdout)).lines;
}

/**
 * Changed lines of one `--raw` row from the (mode, type) classifier. A stuffed
 * gitlink blob counts its content. A real gitlink counts as one line. A
 * hunkless empty add or delete counts as one line. Equal ids with different
 * modes count as one line. A mode/type mismatch throws.
 */
function blobPairLines(
  context: RunnerGitContext,
  repo: string,
  extraEnv: NodeJS.ProcessEnv,
  empty: string,
  types: Map<string, CatType>,
  row: RawRow,
): number {
  const srcKind = classifySide(row.path, row.srcMode, row.srcSha, types);
  const dstKind = classifySide(row.path, row.dstMode, row.dstSha, types);
  if (!isZeroOid(row.srcSha) && row.srcSha === row.dstSha)
    return row.srcMode !== row.dstMode || srcKind !== dstKind ? 1 : 0;
  const srcBlob = srcKind === "blob";
  const dstBlob = dstKind === "blob";
  if (srcKind === "absent" || dstKind === "absent") {
    if (!srcBlob && !dstBlob) return 1;
    const sha = srcBlob ? row.srcSha : row.dstSha;
    if (sha === empty) return 1;
    return diffBlobPair(context, repo, extraEnv, empty, sha);
  }
  if (srcBlob || dstBlob) {
    if (srcBlob && dstBlob && row.srcMode !== row.dstMode) {
      const recorded = recordedBlob(row);
      return diffBlobPair(context, repo, extraEnv, empty, recorded.sha);
    }
    const from = srcBlob ? row.srcSha : empty;
    const to = dstBlob ? row.dstSha : empty;
    return diffBlobPair(context, repo, extraEnv, from, to);
  }
  return 1;
}

/**
 * Paths and changed lines of `from` versus `to` inside the throwaway object store.
 * The store is bare, so `.gitmodules ignore=all` is not read. `-c
 * diff.ignoreSubmodules=all` is that setting; `--ignore-submodules=none` is the
 * override that still lists a gitlink. Line counts classify each side by
 * (mode, type). A mismatch throws.
 */
function throwawayDiff(
  context: RunnerGitContext,
  repo: string,
  extraEnv: NodeJS.ProcessEnv,
  from: string,
  to: string,
): ThrowawayDiff {
  const raw = gitProcess(
    context,
    repo,
    ["-c", "core.quotePath=false", "-c", "diff.ignoreSubmodules=all", "diff", ...RAW, "--end-of-options", from, to],
    10_000,
    undefined,
    extraEnv,
  );
  if (raw.code !== 0 && raw.code !== 1) throw new Error(`git diff failed: ${raw.stderr}`);
  const rows = parseRaw(decode(raw.stdout));
  const empty = emptyBlob(context, repo, extraEnv);
  const types = objectTypes(context, repo, extraEnv, rows);
  const paths = rows.map((row) => row.path);
  const path_lines: PathLines[] = [];
  for (const row of rows) {
    const { mode, sha } = recordedBlob(row);
    path_lines.push({
      path: row.path,
      lines: blobPairLines(context, repo, extraEnv, empty, types, row),
      mode,
      sha,
    });
  }
  return { paths, path_lines };
}

function inspectMerges(repo: string, base: string, previous: string, head: string): MergeInspection {
  const merges = git(repo, ["rev-list", "--merges", head, `^${previous}`, `^${base}`]).out.split("\n");
  const conflicted = new Set<string>();
  const novelPaths = new Set<string>();
  const byBlob = new Map<string, PathLines>();
  const pairs: { merge: string; ours: string; theirs: string }[] = [];
  let novel_merge = false;
  for (const merge of merges) {
    if (merge === "") continue;
    const parents = git(repo, ["rev-list", "--parents", "-n", "1", merge]).out.trim().split(" ").slice(1);
    const [ours, theirs] = parents;
    if (parents.length > 2) {
      const before = conflicted.size;
      const first = parents[0];
      if (first !== undefined) {
        const names = git(repo, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", first, merge]).out;
        for (const path of names.split("\0")) if (path !== "") conflicted.add(path);
      }
      if (conflicted.size === before) conflicted.add(".");
      continue;
    }
    if (parents.length !== 2 || ours === undefined || theirs === undefined) continue;
    pairs.push({ merge, ours, theirs });
  }
  if (pairs.length > 0) {
    const home = mkdtempSync(join(tmpdir(), "ak-review-"));
    try {
      const context = { ...resolveRunnerGit(repo), home };
      for (const { merge, ours, theirs } of pairs) {
        const run = withThrowawayObjectStore(context, repo, (extraEnv) => {
          const result = gitProcess(
            context,
            repo,
            ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ours, theirs],
            10_000,
            undefined,
            extraEnv,
          );
          if (result.code !== 0 && result.code !== 1) throw new Error(`git merge-tree failed: ${result.stderr}`);
          const out = decode(result.stdout);
          const resultTree = out.split("\0")[0]?.trim() ?? "";
          let extra: ThrowawayDiff = { paths: [], path_lines: [] };
          let novel = false;
          if (result.code === 0) {
            const recordedRun = gitProcess(
              context,
              repo,
              ["rev-parse", "--verify", "--end-of-options", `${merge}^{tree}`],
              10_000,
              undefined,
              extraEnv,
            );
            if (recordedRun.code !== 0) throw new Error(`git rev-parse failed: ${recordedRun.stderr}`);
            const recorded = recordedRun.text;
            if (resultTree === "" || resultTree !== recorded) {
              novel = true;
              if (resultTree !== "" && recorded !== "")
                extra = throwawayDiff(context, repo, extraEnv, recorded, resultTree);
            }
          }
          return { code: result.code, out, novel, extra };
        });
        if (run.novel) {
          novel_merge = true;
          for (const path of run.extra.paths) novelPaths.add(path);
          for (const entry of run.extra.path_lines) {
            if (entry.sha === "" || entry.mode === "") continue;
            const key = blobKey(entry.mode, entry.sha);
            if (!byBlob.has(key)) byBlob.set(key, entry);
          }
        }
        if (run.code === 0) continue;
        // The first field is the tree. The rest are the conflicted paths.
        for (const path of run.out.split("\0").slice(1)) if (path !== "") conflicted.add(path);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  const novel_paths = [...novelPaths].toSorted();
  return {
    conflict_paths: [...conflicted].toSorted(),
    novel_merge,
    novel_paths,
    novel_path_lines: [...byBlob.values()],
  };
}

/** Paths `git diff --name-only` names between two commits, sorted. */
export function diffPaths(repo: string, previous: string, head: string): string[] {
  return git(repo, [
    "diff",
    "--name-only",
    "--no-renames",
    "--ignore-submodules=none",
    "-z",
    "--end-of-options",
    `${previous}..${head}`,
  ])
    .out.split("\0")
    .filter((path) => path.length > 0)
    .toSorted();
}

export interface DeltaReading {
  now: HeadReading;
  previous: HeadReading;
  delta: DeltaFacts;
}

/**
 * Compare the pull request at `head` with the pull request at `previous`, the
 * last reviewed head. All three revisions are full commit ids. Every hidden
 * blob a novel merge introduced counts once unless that exact (mode, sha) is in
 * the result tree; empty-file blob sharing, a mode-only chmod, and the same
 * blob at two paths are not special-cased (the path still appears in
 * changed_paths). A same-blob mode or type change counts as one line. Each
 * side of a hidden row is classified by (mode, type); a mismatch throws. A
 * path parsed from git output is display-only and is never fed back to git.
 */
export function readDelta(repo: string, base: string, previous: string, head: string): DeltaReading {
  if (previous !== base && mergeBase(repo, base, previous) === previous)
    throw new Error(
      `the last reviewed head ${previous} is an ancestor of base ${base}: it is not a comparison base of this pull request`,
    );
  const before = headPatch(repo, base, previous);
  const now = headPatch(repo, base, head);
  const beforeTree = treeOf(rawRows(repo, before.reading.merge_base, previous));
  const nowTree = treeOf(rawRows(repo, now.reading.merge_base, head));
  const identical = sameTree(beforeTree, nowTree);
  const merges = inspectMerges(repo, base, previous, head);
  const nonMerges = novelNonMerge(repo, base, previous, head, before.reading.merge_base, before.patch.id);
  const empty = identical && !merges.novel_merge && !nonMerges.novel;
  const novelPaths = [...new Set([...merges.novel_paths, ...nonMerges.paths])].toSorted();
  const visiblePaths = identical ? [] : diffPaths(repo, previous, head);
  const nowBlobs = new Set([...nowTree.values()].map((entry) => blobKey(entry.mode, entry.sha)));
  const countedBlobs = new Set<string>();
  let hiddenMergeLines = 0;
  for (const { mode, sha, lines } of merges.novel_path_lines) {
    const key = blobKey(mode, sha);
    if (sha === "" || nowBlobs.has(key) || countedBlobs.has(key)) continue;
    countedBlobs.add(key);
    hiddenMergeLines += lines;
  }
  return {
    now: now.reading,
    previous: before.reading,
    delta: {
      empty,
      pr_lines: before.patch.lines,
      added_lines: identical ? (empty ? 0 : hiddenMergeLines) : linesNotIn(now.patch, before.patch) + hiddenMergeLines,
      removed_lines: linesNotIn(before.patch, now.patch),
      rewritten_lines: linesRewritten(repo, base, before, now.reading, head),
      conflict_paths: merges.conflict_paths,
      path_identity: pathIdentity(beforeTree, nowTree),
      changed_paths: empty ? [] : [...new Set([...visiblePaths, ...novelPaths])].toSorted(),
    },
  };
}
