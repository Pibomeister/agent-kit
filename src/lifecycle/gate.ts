/**
 * Lifecycle fidelity: each phase leaves a gate record bound to the snapshot it judged, and super-ship
 * refuses to start until every phase before it has one for the head it would ship.
 *
 * The strengthened standalone path opens a task-bound run and keeps a pointer from the branch to it.
 * The compatible v1 path still names a run after its branch. Its earlier records are bounded by the
 * fork point from the default branch, but after a squash or rebase merge a reused branch can keep old
 * `build-checks` and `review-full` records in its history. A successful check prints that known limit
 * when the record predates the branch last taking the default branch. If the fork timestamp cannot
 * be read, it prints that it could not assess the record's age.
 *
 * An opened run has no fork-point bound and prints no note. A run never closed by `ship-preflight`
 * stays the branch's default until a new `open`, so every new task opens a new run.
 *
 * Parent-run trust for a Firstmate skip rests on host write isolation of the
 * evidence store. Repository discovery must succeed before an authority path is trusted.
 * The recorded start_authority must be a standing grant with a
 * grant. A cancelled, failed or cap-reached parent does not skip. A home-ledger check is a
 * follow-up, not this gate.
 *
 * Recording `ship-preflight` in the legacy policy is judged the same way when the run is opened
 * and unbound: it runs the pre-ship check for the exact head first and records nothing on a
 * refusal. A run with no task-bound record, a Firstmate-bound run whose `binding_run_id` names a
 * parent that passes the same protected-runner validation as open, or a verified ticket declaring
 * neither criteria nor named verification, keeps the route it had; a ticket that cannot be
 * confirmed minimal is judged and refused by name. A forged `binding_run_id` is not a parent.
 *
 * An opened run, or a check given `--evidence`, is also judged on evidence. `open` and
 * `record --gate verify --receipt` copy the ticket, each receipt and every artifact it lists into
 * `<store>/<run>/artifacts/` by content hash, and the v2 `verify` record holds references to them, not
 * a verdict. The check re-hashes what the references name, judges it against the run's ticket and the
 * head, and appends its decision under `<store>/<run>/decisions/`. A v1 record stays readable as phase
 * history and never counts as evidence.
 *
 * This is core. It needs no Firstmate: a standalone session keeps its records under the repository's
 * git common directory, and a Firstmate worker opens its run with `--binding <file> --dir <the binding's
 * evidence store>`, so the run record names the binding and the store its grants are kept in.
 *
 * `ak build` bundles this file and the schema-derived standalone validator as `bin/ak-gate.mjs`.
 * A session without this checkout runs that self-contained file with `node`; `ak lifecycle` runs
 * the same predicate and `main` in place.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { artifactHash } from "../util/hash.ts";
import { exportProtectedRevision } from "./protected-export.ts";
import {
  protectedActivation,
  protectedCommand,
  protectedStateProblem,
  type IsolationObservation,
} from "./protected-command.ts";
import { structuredOutcome } from "../runner/structured-result.ts";
import { writeReviewerEvidence, type ReviewerContext, type ReviewerEvidenceInput } from "./reviewer-evidence.ts";
import { readLedger } from "../review/ledger.ts";
import { fold } from "../review/converge.ts";
import { DEFAULT_POLICY } from "../review/types.ts";
import {
  gitEnv,
  isolatedGitArgv,
  isolationArgs,
  lsTreeToStageZ,
  rawIdenticalToHead,
  resolveTrustedGit,
  TRUSTED_GIT_PATH,
  unfilteredTrackedDirt,
} from "./git-isolation.ts";
import { defaultMarkersPath, runPublishScan } from "./publish-scan.ts";
import {
  type Json,
  parseJson,
  readAttestation,
  bodyCarriesDisclosure,
  CONTRACT,
  DECLARATION_ENV,
  declarationFailures,
  HUMAN_STARTED_PHASES,
  MODEL_STARTED_PHASES,
  type Policy,
  resolvePolicy,
  sha256Digest,
  SUPERVISOR_ENV,
  SUPERVISOR_PATTERN,
  unattendedDisclosure,
} from "./unattended.ts";
import { isDesignReport } from "./design-report.ts";
import {
  acquireLane,
  checkUnpublished,
  DEFAULT_LANES_WAIT_MINUTES,
  formatStatus,
  LANE_HOLDER_ENV,
  laneHolderToken,
  laneIdentity,
  type LaneIdentity,
  laneStatus,
  publishLane,
  releaseLane,
  resolveLanesEnabled,
  resolveMaxAgeMinutes,
  resolvePool,
} from "./gate-lanes.ts";
import { verificationValidator } from "./verification-schema.ts";
import {
  findKbProjectRoot,
  loadKbBinding,
  registryPath,
  resolveKnowledgebase,
  type ResolvedKb,
} from "../kb/binding.ts";
import { lookupCommittedArtifact, lookupPublishedProject } from "../kb/local-git.ts";
import {
  assessHumanStep,
  checkBlockedOnHumanStep,
  checkEscalation,
  checkInteractiveAuthPrompt,
  isHumanStepKind,
  type EscalationChannel,
  type HumanStepAssessment,
  type ShipTarget,
} from "./human-step-stall.ts";
import { runStopVerify } from "./stop-verify.ts";
import {
  asJsonObject,
  bindBehaviorPolicy,
  classifyRun,
  parseBehaviorBinding,
  projectHashOf,
  rebindSnapshot,
  ticketProjectId,
  RUN_SCHEMA_VERSION,
  type BehaviorBinding,
  type BehaviorClass,
  type FrozenBehaviorCheck,
  type JsonObject,
  type ProjectLookup,
} from "./behavior-policy.ts";
import { charterAllowsProtectedStart } from "./protected-start.ts";

// ── unknown selectors ────────────────────────────────────────────────────────

// A copy of src/util/suggest.ts, which this file cannot import: it ships into bundles importing only
// `node:` built-ins. tests/suggest.test.ts holds the two to the same answers.

/** A set this small is listed whole when nothing in it is close. */
const LIST_WHOLE = 6;

/** Optimal string alignment distance: insertions, deletions, substitutions and adjacent swaps. */
function distance(a: string, b: string): number {
  // Three rolling rows: the one before last (for swaps), the last, and this one.
  let twoBack: number[] = [];
  let last = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min((last[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (last[j - 1] ?? 0) + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        best = Math.min(best, (twoBack[j - 2] ?? 0) + 1);
      row.push(best);
    }
    twoBack = last;
    last = row;
  }
  return last[b.length] ?? 0;
}

/** Every candidate with its distance from `input`, nearest first, ties in code-point order. */
function ranked(input: string, candidates: readonly string[]): Array<{ candidate: string; d: number }> {
  const needle = input.toLowerCase();
  return [...new Set(candidates)]
    .map((candidate) => ({ candidate, d: distance(needle, candidate.toLowerCase()) }))
    .toSorted((x, y) => x.d - y.d || (x.candidate < y.candidate ? -1 : x.candidate > y.candidate ? 1 : 0));
}

/**
 * The candidates close enough to `input` to be what was meant, nearest first:
 * within a third of its length in edits (at least one), or containing it, or
 * contained in it, ignoring case. Substring matches need three characters, so
 * a one-letter typo does not match everything with that letter in it.
 */
export function closest(input: string, candidates: readonly string[], limit = 3): string[] {
  const needle = input.toLowerCase();
  if (needle.length === 0) return [];
  const allowed = Math.max(1, Math.round(needle.length / 3));
  return ranked(input, candidates)
    .filter(({ candidate, d }) => {
      const hay = candidate.toLowerCase();
      return d <= allowed || (needle.length >= 3 && hay.length >= 3 && (hay.includes(needle) || needle.includes(hay)));
    })
    .slice(0, limit)
    .map((row) => row.candidate);
}

function orList(items: readonly string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} or ${items.at(-1) ?? ""}`;
}

/**
 * One line naming the unknown selector and the valid ones nearest to it.
 *
 * Close matches come back as "did you mean"; with none, a small set is listed
 * whole in the caller's order, and a large one by its three nearest members
 * and its size, so the line stays short whatever the set.
 */
export function unknownSelector(kind: string, input: string, candidates: readonly string[]): string {
  const head = `unknown ${kind} '${input}'`;
  const near = closest(input, candidates);
  if (near.length > 0) return `${head}; did you mean ${orList(near)}?`;
  const known = [...new Set(candidates)];
  if (known.length === 0) return `${head}; there are none to choose from`;
  if (known.length <= LIST_WHOLE) return `${head}; valid: ${known.join(", ")}`;
  const nearest = ranked(input, known)
    .slice(0, 3)
    .map((row) => row.candidate);
  return `${head}; nearest of ${known.length}: ${nearest.join(", ")}`;
}

// ── the snapshot ─────────────────────────────────────────────────────────────

/**
 * The source snapshot a record binds to: the committed revision and the digest of the working-tree
 * diff over it (common#/$defs/revision_ref).
 *
 * Untracked files count as intent-to-add, as the definition says. They are marked on a temporary copy
 * of the index, so taking a snapshot never changes the project's own index.
 *
 * The copy keeps the index's mtime. Git trusts a file's cached stat only when the file is older than
 * the index; a copy stamped "now" would make a same-size edit made in the second of the last index
 * write look clean, and the snapshot would miss it.
 *
 * Snapshot git calls reuse `isolatedGitArgv`: fsmonitor, hooks and excludes are off, skip-worktree
 * and assume-unchanged bits are cleared on the index copy, and attr.tree is the empty tree so clean
 * and smudge filters do not run. Ship-preflight then compares worktree bytes to HEAD blobs: eol
 * conversion, ident expansion, a sparse-missing path and an executable-bit mismatch count as dirt.
 * A byte-clean checkout is core.autocrlf=false, no ident, and a full checkout. The converse holds
 * too: attributes that attr.tree does not cover ($GIT_DIR/info/attributes, core.attributesFile, or a
 * git that predates attr.tree) can make the diff name a path whose bytes equal HEAD, such as a
 * committed CRLF blob under an eol rule; such a path is settled on the index copy and diffed again
 * (`settleByteIdenticalPaths`). Snapshot diffs pass
 * `--ignore-submodules=none --submodule=short` so `diff.ignoreSubmodules=all` cannot hide a gitlink
 * bump, a -dirty submodule, or an untracked nested repo. Gitlink worktrees are walked against nested
 * HEAD bytes; ignored untracked files inside a gitlink stay out of scope (ADV-006).
 */
export interface Snapshot {
  repo: string;
  revision: string;
  diff_hash: string;
}

export interface SnapshotOptions {
  /** Only runner-owned harness scratch directories are omitted; tracked files still count. */
  ignoreUntrackedDirs?: readonly string[];
}

export interface GitResult {
  code: number;
  stdout: Uint8Array;
  text: string;
  stderr: string;
}

/** Pinned git binary for the current snapshot/reason walk, so scratch inits cannot re-resolve PATH. */
let sessionGit: { binary: string; path: string } | undefined;

/** Overlay keys a snapshot spawn may take from its `env` argument. Never process.env. */
const SNAPSHOT_GIT_EXTRAS = ["GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_NO_LAZY_FETCH"] as const;

export function git(cwd: string, args: readonly string[], extra?: NodeJS.ProcessEnv, input?: Uint8Array): GitResult {
  let pinned = sessionGit;
  if (pinned === undefined) {
    try {
      pinned = resolveTrustedGit(existsSync(join(cwd, ".git")) ? cwd : workTreeHoldingGit(cwd));
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      return { code: -1, stdout: new Uint8Array(), text: "", stderr: `cannot run git in ${cwd}: ${message}` };
    }
  }
  const env: NodeJS.ProcessEnv = gitEnv({ path: pinned.path, home: "/dev/null" });
  if (extra !== undefined) {
    for (const key of SNAPSHOT_GIT_EXTRAS) {
      const value = extra[key];
      if (value !== undefined) env[key] = value;
    }
  }
  const owner = statSync(cwd, { throwIfNoEntry: false })?.uid;
  const differentOwner = process.platform === "linux" && owner !== undefined && owner !== process.getuid?.();
  const proc = spawnSync(pinned.binary, differentOwner ? [...isolationArgs(cwd), ...args] : [...args], {
    cwd,
    env,
    input,
    maxBuffer: 1 << 30,
  });
  if (proc.error !== undefined) {
    return { code: -1, stdout: new Uint8Array(), text: "", stderr: `cannot run git in ${cwd}: ${proc.error.message}` };
  }
  const stdout = proc.stdout ?? new Uint8Array();
  return {
    code: proc.status ?? -1,
    stdout,
    text: new TextDecoder().decode(stdout).trim(),
    stderr: (proc.stderr ?? "").toString().trim(),
  };
}

/**
 * A git call whose command must print its answer (a revision, a path, a branch, a ref list that
 * cannot be empty where it is asked). Exit 0 with no output is a failed call, not an empty answer:
 * under host load git has been seen to exit 0 silently, and a caller reading the silence as a real
 * answer invents a missing revision, a non-checkout or an empty list. The failure names the
 * command, so the caller's own refusal carries the evidence. Commands that legitimately print
 * nothing (a clean diff, no untracked files, `--is-ancestor`) keep using `git`.
 */
export function gitMustPrint(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): GitResult {
  const result = git(cwd, args, env);
  if (result.code !== 0 || result.text !== "") return result;
  return { ...result, code: -1, stderr: `git ${args.join(" ")} in ${cwd} exited 0 with no output` };
}

/** The same guard `FINAL_SHIP_GIT` uses: replace refs cannot rewrite the objects a snapshot reads. */
const NO_REPLACE_OBJECTS = ["--no-replace-objects"] as const;

function nulPaths(stdout: Uint8Array): string[] {
  return new TextDecoder()
    .decode(stdout)
    .split("\0")
    .filter((path) => path !== "");
}

/**
 * Untracked `.gitignore` paths that a committed ignore rule already excludes. The check uses a
 * throwaway tree of committed `.gitignore` files only, so an untracked self-hiding `.gitignore`
 * cannot hide itself.
 */
function gitignoresExcludedByCommittedRules(
  list: (args: readonly string[]) => GitResult,
  extras: readonly string[],
): Set<string> {
  const dropped = new Set<string>();
  if (extras.length === 0) return dropped;
  const tracked = list(["ls-files", "-z"]);
  if (tracked.code !== 0) return dropped;
  const committed = nulPaths(tracked.stdout).filter((path) => basename(path) === ".gitignore");
  if (committed.length === 0) return dropped;
  const scratch = mkdtempSync(join(tmpdir(), "ak-cgi-"));
  try {
    if (git(scratch, ["init", "-q", "-b", "main"]).code !== 0) return dropped;
    for (const rel of committed) {
      const shown = list(["show", `HEAD:${rel}`]);
      if (shown.code !== 0) continue;
      const dest = join(scratch, rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, shown.stdout);
    }
    for (const extra of extras) {
      const check = git(scratch, [
        "-c",
        "core.excludesFile=/dev/null",
        "check-ignore",
        "--no-index",
        "-q",
        "--",
        extra,
      ]);
      if (check.code === 0) dropped.add(extra);
    }
    return dropped;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Untracked paths that ship-preflight treats as dirt: committed `.gitignore` still excludes, but
 * `.git/info/exclude` does not, and an untracked `.gitignore` is listed even when it hides itself
 * unless a committed rule already excludes that path.
 */
function untrackedWorktreePaths(
  list: (args: readonly string[]) => GitResult,
  ignoreUntrackedDirs: readonly string[] = [],
): { ok: true; paths: string[] } | { ok: false; stderr: string } {
  const keep = (path: string) => !ignoreUntrackedDirs.some((dir) => path === dir || path.startsWith(`${dir}/`));
  const untracked = list(["ls-files", "--others", "--exclude-per-directory=.gitignore", "-z"]);
  if (untracked.code !== 0) return { ok: false, stderr: untracked.stderr };
  const others = list(["ls-files", "--others", "-z"]);
  if (others.code !== 0) return { ok: false, stderr: others.stderr };
  const extras = nulPaths(others.stdout).filter((entry) => basename(entry) === ".gitignore");
  const dropped = gitignoresExcludedByCommittedRules(list, extras);
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const path of [...nulPaths(untracked.stdout), ...extras.filter((entry) => !dropped.has(entry))]) {
    if (!keep(path) || seen.has(path)) continue;
    seen.add(path);
    paths.push(path);
  }
  return { ok: true, paths };
}

function nestedGitWalker() {
  return {
    git: (cwd: string, args: readonly string[]) =>
      git(cwd, [...NO_REPLACE_OBJECTS, ...isolatedGitArgv(cwd, args)], { GIT_WORK_TREE: cwd }),
  };
}

export function takeSnapshot(project: string, options: SnapshotOptions = {}): Snapshot | string {
  const env = boundWorkTreeEnv(project);
  const workTree = env.GIT_WORK_TREE ?? project;
  const isolate = (args: readonly string[]) => [...NO_REPLACE_OBJECTS, ...isolatedGitArgv(workTree, args)];
  const previousGit = sessionGit;
  try {
    sessionGit = resolveTrustedGit(workTree);
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause);
  }
  try {
    return snapshotWithPinnedGit(project, workTree, env, isolate, options);
  } finally {
    sessionGit = previousGit;
  }
}

function snapshotWithPinnedGit(
  project: string,
  workTree: string,
  env: NodeJS.ProcessEnv,
  isolate: (args: readonly string[]) => string[],
  options: SnapshotOptions,
): Snapshot | string {
  const head = gitMustPrint(workTree, isolate(["rev-parse", "HEAD"]), env);
  if (head.code !== 0 || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head.text)) {
    return `${project} has no committed revision: ${head.stderr || head.text}`;
  }
  const indexPath = gitMustPrint(workTree, isolate(["rev-parse", "--git-path", "index"]), env);
  // An empty path joins back to the work tree, and copying that directory throws.
  if (indexPath.code !== 0 || indexPath.text === "")
    return indexPath.stderr === ""
      ? `cannot locate the index of ${project}`
      : `cannot locate the index of ${project}: ${indexPath.stderr}`;
  const index = isAbsolute(indexPath.text) ? indexPath.text : join(workTree, indexPath.text);

  const scratch = mkdtempSync(join(tmpdir(), "ak-index-"));
  const temp = join(scratch, "index");
  try {
    if (existsSync(index)) {
      copyFileSync(index, temp);
      const { atime, mtime } = statSync(index);
      utimesSync(temp, atime, mtime);
    }
    env.GIT_INDEX_FILE = temp;
    const empty = git(workTree, isolate(["hash-object", "-t", "tree", "--stdin"]), env, new Uint8Array());
    if (empty.code !== 0 || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(empty.text))
      return `cannot resolve the empty tree in ${project}: ${empty.stderr || empty.text}`;
    const raw = (args: readonly string[], input?: Uint8Array) =>
      git(workTree, isolate(["-c", `attr.tree=${empty.text}`, ...args]), env, input);
    const bits = raw(["update-index", "--no-fsmonitor"]);
    if (bits.code !== 0) return `cannot isolate the index of ${project}: ${bits.stderr}`;
    const tracked = raw(["ls-files", "-z"]);
    if (tracked.code !== 0) return `cannot list tracked files in ${project}: ${tracked.stderr}`;
    const trackedPaths = new TextDecoder()
      .decode(tracked.stdout)
      .split("\0")
      .filter((path) => path !== "");
    for (let i = 0; i < trackedPaths.length; i += 200) {
      const chunk = trackedPaths.slice(i, i + 200);
      const cleared = raw(["update-index", "--no-skip-worktree", "--no-assume-unchanged", "--", ...chunk]);
      if (cleared.code !== 0)
        return `cannot clear skip-worktree and assume-unchanged bits in ${project}: ${cleared.stderr}`;
    }
    const listed = untrackedWorktreePaths(raw, options.ignoreUntrackedDirs ?? []);
    if (!listed.ok) return `cannot list untracked files in ${project}: ${listed.stderr}`;
    const paths = listed.paths;
    for (let i = 0; i < paths.length; i += 200) {
      const chunk = paths.slice(i, i + 200);
      const add = raw(["add", "--force", "--intent-to-add", "--", ...chunk]);
      if (add.code !== 0) return `cannot mark untracked files in ${project}: ${add.stderr}`;
    }
    const diffArgs = [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--binary",
      "--ignore-submodules=none",
      "--submodule=short",
      head.text,
    ];
    let diff = raw(diffArgs);
    if (diff.code !== 0) return `cannot diff ${project} against ${head.text}: ${diff.stderr}`;
    let settled = new Map<string, string>();
    if (diff.stdout.length > 0) {
      const marked = settleByteIdenticalPaths(project, workTree, raw, head.text);
      if (!(marked instanceof Map)) return marked;
      settled = marked;
      if (settled.size > 0) {
        diff = raw(diffArgs);
        if (diff.code !== 0) return `cannot diff ${project} against ${head.text}: ${diff.stderr}`;
      }
    }
    let digest = createHash("sha256").update(diff.stdout).digest("hex");
    if (diff.stdout.length === 0) {
      const staged = raw(["ls-files", "-s", "-z"]);
      if (staged.code !== 0) return `cannot list tracked files in ${project}: ${staged.stderr}`;
      const hidden = unfilteredTrackedDirt(workTree, staged.stdout, nestedGitWalker());
      if (hidden !== undefined) digest = hidden.digest;
    } else if (settled.size > 0) {
      // A settled path edited after its byte check is hidden from the second diff; its bytes count here.
      const rows = new TextEncoder().encode([...settled.values()].map((row) => `${row}\0`).join(""));
      const moved = unfilteredTrackedDirt(workTree, rows);
      if (moved !== undefined) digest = createHash("sha256").update(diff.stdout).update(moved.digest).digest("hex");
    }

    const remote = git(workTree, isolate(["config", "--get", "remote.origin.url"]), env);
    return {
      repo: remote.code === 0 && remote.text !== "" ? remote.text : project,
      revision: head.text,
      diff_hash: `sha256:${digest}`,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Marks assume-unchanged, on the snapshot's index copy, each path the diff names whose index entry
 * equals HEAD and whose worktree bytes equal that blob (`rawIdenticalToHead`), and returns those
 * rows. Git named it only because an eol, ident or filter attribute outside `attr.tree` cleaned the
 * bytes first, so the shipped revision carries exactly what the worktree holds. The caller diffs
 * again; an empty second diff still walks every tracked file's raw bytes, so the mark hides nothing
 * from a clean verdict.
 */
function settleByteIdenticalPaths(
  project: string,
  workTree: string,
  raw: (args: readonly string[]) => GitResult,
  revision: string,
): Map<string, string> | string {
  const named = raw([
    "diff",
    "--name-only",
    "-z",
    "--no-ext-diff",
    "--ignore-submodules=none",
    "--submodule=short",
    revision,
  ]);
  if (named.code !== 0) return `cannot diff ${project} against ${revision}: ${named.stderr}`;
  const paths = new Set(nulPaths(named.stdout));
  if (paths.size === 0) return new Map();
  const tree = raw(["ls-tree", "-r", "-z", revision]);
  if (tree.code !== 0) return `cannot list the files of ${revision} in ${project}: ${tree.stderr}`;
  const staged = raw(["ls-files", "-s", "-z"]);
  if (staged.code !== 0) return `cannot list tracked files in ${project}: ${staged.stderr}`;
  const settled = rawIdenticalToHead(workTree, staged.stdout, lsTreeToStageZ(tree.stdout), paths);
  const marked = [...settled.keys()];
  for (let i = 0; i < marked.length; i += 200) {
    const chunk = marked.slice(i, i + 200);
    const set = raw(["update-index", "--assume-unchanged", "--", ...chunk]);
    if (set.code !== 0) return `cannot settle byte-identical paths in ${project}: ${set.stderr}`;
  }
  return settled;
}

/** A path that may appear in a ship-preflight refusal: relative, no parent segments. */
function shipDirtPath(path: string | undefined): string | undefined {
  if (path === undefined || path === "" || isAbsolute(path)) return undefined;
  if (path.split(/[/\\]/).includes("..")) return undefined;
  return path;
}

/**
 * Why ship-preflight refuses this tree. Names the first relative path whose worktree bytes differ
 * from HEAD. Does not claim git porcelain saw the dirt: eol conversion, ident expansion and a
 * sparse-missing path can leave porcelain clean. The way out is a byte-clean checkout
 * (core.autocrlf=false, no ident, full checkout).
 */
function shipDirtReason(project: string): string {
  const env = boundWorkTreeEnv(project);
  const workTree = env.GIT_WORK_TREE ?? project;
  const isolate = (args: readonly string[]) => [...NO_REPLACE_OBJECTS, ...isolatedGitArgv(workTree, args)];
  const previousGit = sessionGit;
  try {
    sessionGit = resolveTrustedGit(workTree);
  } catch {
    sessionGit = previousGit;
  }
  try {
    const listed = untrackedWorktreePaths((args) => git(workTree, isolate(args), env));
    const firstUntracked = listed.ok ? listed.paths.map(shipDirtPath).find((path) => path !== undefined) : undefined;
    const named = git(
      workTree,
      isolate(["diff", "--name-only", "-z", "--ignore-submodules=none", "--submodule=short", "HEAD"]),
      env,
    );
    const tree = git(workTree, isolate(["ls-tree", "-r", "-z", "HEAD"]), env);
    const staged = git(workTree, isolate(["ls-files", "-s", "-z"]), env);
    const namedPaths = named.code === 0 ? nulPaths(named.stdout) : [];
    const identical =
      tree.code === 0 && staged.code === 0
        ? rawIdenticalToHead(workTree, staged.stdout, lsTreeToStageZ(tree.stdout), new Set(namedPaths))
        : new Map<string, string>();
    const firstDiff = namedPaths
      .filter((path) => !identical.has(path))
      .map(shipDirtPath)
      .find((path) => path !== undefined);
    const vsHead =
      tree.code === 0 ? unfilteredTrackedDirt(workTree, lsTreeToStageZ(tree.stdout), nestedGitWalker()) : undefined;
    const at = firstUntracked ?? firstDiff ?? shipDirtPath(vsHead?.path) ?? "the working tree";
    return `the worktree bytes differ from HEAD at ${at}, which the shipped revision would not carry; use a byte-clean checkout (core.autocrlf=false, no ident, full checkout), commit what should ship, remove or git-ignore the rest, then record the gates again`;
  } finally {
    sessionGit = previousGit;
  }
}

// ── gates and records ────────────────────────────────────────────────────────

/** The gates a phase records, in lifecycle order. */
export const GATES = [
  "build-checks",
  "verify",
  "review-full",
  "review-delta",
  "review-readiness",
  "ship-preflight",
] as const;
/** Gates only the unattended policy records: the phases before a run's ticket, which leave no record otherwise. */
export const PHASE_GATES = ["align", "bound", "scout"] as const;
export type Gate = (typeof GATES)[number] | (typeof PHASE_GATES)[number];
export const DELEGATION_CLASSES = ["green", "yellow-agent", "yellow-owner", "red"] as const;
export type DelegationClass = (typeof DELEGATION_CLASSES)[number];
export const AUTHOR_KINDS = ["human", "agent"] as const;
export type AuthorKind = (typeof AUTHOR_KINDS)[number];
/** The verdict a full review may record. A record without one was approved; one that requested changes needs a later delta. */
export const REVIEW_VERDICTS = ["changes-requested"] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

const BUNDLED_ADAPTER_IDS: readonly string[] = [];
const GATE_ENTRY = false;

/**
 * The ids a gate record's host may carry: the directories under `adapters/`, which `ak build` writes
 * into each bundled copy. An unreadable or empty list throws: read as "no host is known" it would
 * silently drop every record that names an implementer.
 */
export function adapterIds(): readonly string[] {
  if (BUNDLED_ADAPTER_IDS.length > 0) return BUNDLED_ADAPTER_IDS;
  const at = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "adapters");
  const ids = existsSync(at)
    ? readdirSync(at, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? [entry.name] : []))
    : [];
  if (ids.length === 0)
    throw new Error(
      `cannot read the adapter list: no adapter directory at ${at}, so a record that names an implementer cannot be judged`,
    );
  return ids.toSorted();
}

/** What super-ship checks before it starts: every phase before it. */
export const PRE_SHIP_GATES: readonly Gate[] = ["build-checks", "verify", "review-full", "review-readiness"];
/** What super-ship checks under the unattended policy: every phase before it, the pre-ticket ones included. */
export const UNATTENDED_PRE_SHIP_GATES: readonly Gate[] = [...PHASE_GATES, ...PRE_SHIP_GATES];

/**
 * Gates judged once per run, before any fix cycle. A later fix moves the head, and the lifecycle
 * answers it with verify again and `review-delta`, not by rebuilding or re-running the full panel. So
 * these need a record on an ancestor of the head, not on the head itself; `review-full` is also current
 * when a `review-delta` record recorded at or after it is. A full review that requested changes counts only
 * that way, since after the first full every later review is a delta.
 */
const EARLIER: ReadonlySet<Gate> = new Set<Gate>(["build-checks", "review-full", ...PHASE_GATES]);

export interface GateRecord {
  schema: "lifecycle-gate";
  schema_version: 1 | 2;
  run_id: string;
  gate: Gate;
  snapshot: Snapshot;
  recorded_at: string;
  class?: DelegationClass;
  implementer?: { author_kind: AuthorKind; host: string; seat_id?: string };
  evidence?: ArtifactRef[];
  /** `review-full` only. */
  verdict?: ReviewVerdict;
  /** Shadow-policy artifacts retained and not counted as gate evidence. */
  retained?: ArtifactRef[];
  /** Present when the phase was started under a bypass grant rather than a typed command (ADR-0008). */
  authority?: GateAuthority;
  /** The unattended policy the record was written under (ADR-0014); absent on every legacy record. */
  policy?: Policy;
  /** Under the unattended policy: the evidence commands the gate tool ran, or its built-in evaluations. */
  commands?: CommandEntry[];
  /** A pre-ticket record copied into an opened run: the run and file it came from. */
  imported_from?: { run: string; sha256: string };
}

export interface CommandEntry {
  isolation?: "protected-bubblewrap";
  argv: string[];
  exit_status: number;
  /** The captured output's sha256, stored under that digest in the run's store. */
  output: string;
  started_at: string;
  finished_at: string;
  snapshot: Snapshot;
  /** The built-in evaluation this entry records, which no caller command stands in for. */
  builtin?: string;
}

export interface ArtifactRef {
  id: string;
  schema: "verification";
  hash: string;
}

export interface RunRecord {
  run_id: string;
  ticket: { id: string; hash: string };
  opened_at: string;
  branch: string;
  base: string;
  binding_run_id?: string;
  binding_evidence_location?: string;
  closed_at?: string;
  /** The unattended policy the run was opened under; a run without one is a legacy run. */
  policy?: Policy;
  /** The declared run supervisor the run was opened under; its digest is what ship-preflight compares. */
  supervisor?: RunSupervisor;
  /** Absent on pre-feature runs. Present on every run this open writes. */
  schema_version?: typeof RUN_SCHEMA_VERSION;
  /** Frozen behavior policy. Absent only on pre-feature runs. */
  behavior?: BehaviorBinding;
  /** Present when the run opened without protected isolation (shadow mode on macOS). */
  isolation_observation?: IsolationObservation;
}

/** The supervisor declaration a run was stamped with at `open --ticket`. */
export interface RunSupervisor {
  name: string;
  contract: string;
  /** The declaration file's real path. */
  declaration_path: string;
  /** `sha256:` and 64 lower-case hex digits over the file's bytes. */
  declaration_digest: string;
}

const isGate = (g: string): g is Gate => (GATES as readonly string[]).includes(g);
const isPhaseGate = (g: string): g is (typeof PHASE_GATES)[number] => PHASE_GATES.some((phase) => phase === g);
export const isSnapshot = (s: Snapshot | string): s is Snapshot => Object(s) === s;
const short = (s: Snapshot) => `${s.revision.slice(0, 12)}/${s.diff_hash.replace(/^sha256:/, "").slice(0, 12)}`;
const same = (a: Snapshot, b: Snapshot) => a.revision === b.revision && a.diff_hash === b.diff_hash;

/**
 * Where a standalone run keeps its records: under the git common directory, so every worktree of the
 * repository finds them and none is ever committed.
 */
export function defaultEvidenceDir(project: string): string {
  const common = gitMustPrint(project, ["rev-parse", "--git-common-dir"]);
  if (common.code !== 0 || common.text === "") throw new Error(`${project} is not a git checkout: ${common.stderr}`);
  const dir = isAbsolute(common.text) ? common.text : join(project, common.text);
  return join(dir, "agent-kit", "evidence");
}

export const safeRunId = (id: string): string => id.replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, 128);

const atomicJson = (path: string, value: unknown): void => {
  mkdirSync(dirname(path), { recursive: true });
  const staging = `${path}.partial-${process.pid}`;
  writeFileSync(staging, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(staging, path);
};

const atomicBytes = (path: string, value: Uint8Array): void => {
  mkdirSync(dirname(path), { recursive: true });
  const staging = `${path}.partial-${process.pid}`;
  writeFileSync(staging, value);
  renameSync(staging, path);
};

const hashHex = (hash: string): string | undefined => /^sha256:([0-9a-f]{64})$/.exec(hash)?.[1];
const artifactPath = (dir: string, run: string, hash: string): string | undefined => {
  const hex = hashHex(hash);
  return hex === undefined ? undefined : join(dir, safeRunId(run), "artifacts", hex);
};

export { persistFrozenRun } from "./persist-run.ts";

function storeArtifact(dir: string, run: string, bytes: Uint8Array): string {
  const hash = sha256Digest(bytes);
  const path = artifactPath(dir, run, hash)!;
  if (!existsSync(path) || sha256Digest(readFileSync(path)) !== hash) atomicBytes(path, bytes);
  return hash;
}

/** The artifact hash form of common#/$defs/hash: keys sorted, no insignificant whitespace, `approvals` left out. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, member]) => member !== undefined)
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  return `{${entries.map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`).join(",")}}`;
}

/** The receipt a reference names, while the store still holds it under that hash. */
function storedReceipt(dir: string, run: string, ref: ArtifactRef): Record<string, unknown> | undefined {
  const path = artifactPath(dir, run, ref.hash);
  if (path === undefined || !existsSync(path)) return undefined;
  const bytes = readFileSync(path);
  if (sha256Digest(bytes) !== ref.hash) return undefined;
  try {
    return object(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return undefined;
  }
}

const boundTo = (receipt: Record<string, unknown>, snapshot: Snapshot): boolean => {
  const source = object(receipt.source_revision);
  return source?.revision === snapshot.revision && source?.diff_hash === snapshot.diff_hash;
};

/** A declared failure bound to this snapshot stays recorded even when its receipt is malformed. */
function storedFailure(dir: string, run: string, ref: ArtifactRef, snapshot: Snapshot): boolean {
  const receipt = storedReceipt(dir, run, ref);
  return receipt !== undefined && receipt.status === "failed" && boundTo(receipt, snapshot);
}

const runRecordPath = (dir: string, run: string): string => join(dir, "runs", safeRunId(run), "run.json");
const branchPointerPath = (dir: string, branch: string): string =>
  join(dir, "branches", `${safeRunId(branch)}-${createHash("sha256").update(branch).digest("hex").slice(0, 12)}.json`);

function readObject(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function readRunRecord(dir: string, run: string): RunRecord | undefined {
  const value = readObject(runRecordPath(dir, run));
  if (
    value === undefined ||
    value.run_id !== run ||
    typeof value.opened_at !== "string" ||
    typeof value.branch !== "string" ||
    typeof value.base !== "string" ||
    value.ticket === null ||
    typeof value.ticket !== "object"
  ) {
    return undefined;
  }
  const ticket = value.ticket as Record<string, unknown>;
  if (typeof ticket.id !== "string" || typeof ticket.hash !== "string") return undefined;
  if (value.closed_at !== undefined && typeof value.closed_at !== "string") return undefined;
  const policy = object(value.policy);
  if (policy !== undefined && "supervisor" in policy) {
    if (!(nonempty(policy.supervisor) && SUPERVISOR_PATTERN.test(policy.supervisor)))
      Reflect.deleteProperty(policy, "supervisor");
  }
  const stamp = object(value.supervisor);
  if (
    value.supervisor !== undefined &&
    !(
      stamp !== undefined &&
      nonempty(stamp.name) &&
      SUPERVISOR_PATTERN.test(stamp.name) &&
      nonempty(stamp.contract) &&
      nonempty(stamp.declaration_path) &&
      hashHex(String(stamp.declaration_digest)) !== undefined
    )
  )
    Reflect.deleteProperty(value, "supervisor");
  return value as unknown as RunRecord;
}

function inside(child: string, parent: string): boolean {
  return containedIn(child, parent);
}

function bindingLedgerDir(): string {
  return join(userInfo().homedir, ".agent-kit", "firstmate", "bindings");
}

/** True unless `path` is outside the project tree and every git-writable root, or no project was supplied. */
function workerWritable(path: string, project?: string): boolean {
  if (isVolfsPath(path)) return true;
  if (project === undefined) return false;
  if (isVolfsPath(project)) return true;
  if (inside(path, resolve(project))) return true;
  const repo = repoOf(project);
  if ("error" in repo) return true;
  return repo.writable.some((root) => inside(path, root));
}

function isProtectedRunnerRecord(raw: JsonObject, runId: string): boolean {
  return (
    raw.id === runId &&
    nonempty(raw.charter_path) &&
    nonempty(raw.charter_hash) &&
    object(raw.charter) !== undefined &&
    object(raw.start_authority) !== undefined &&
    nonempty(raw.implementer) &&
    Array.isArray(raw.excluded_actors) &&
    nonempty(raw.revision) &&
    nonempty(raw.diff_hash) &&
    nonempty(raw.created_at) &&
    nonempty(raw.run_state) &&
    object(raw.cards) !== undefined &&
    object(raw.evidence) !== undefined &&
    Array.isArray(raw.decisions) &&
    object(raw.budget_consumption) !== undefined &&
    object(raw.effects) !== undefined &&
    object(raw.events) !== undefined &&
    (raw.open_escalation === null || object(raw.open_escalation) !== undefined)
  );
}

function charterWorkHash(charter: JsonObject): string | undefined {
  const source = object(charter.work_source);
  const ref = source === undefined ? undefined : object(source.ref);
  return ref !== undefined && nonempty(ref.hash) ? ref.hash : undefined;
}

/** Charter digest: `immutability.hash` blanked, then `artifactHash` (which strips `approvals`). */
function charterContentHash(charter: JsonObject): string {
  const cloned: unknown = JSON.parse(JSON.stringify(charter));
  const copy = object(cloned);
  if (copy === undefined) return artifactHash(charter);
  const immutability = object(copy.immutability);
  if (immutability !== undefined) copy.immutability = { ...immutability, hash: "" };
  return artifactHash(copy);
}

function loadRunnerBinding(path: string, runId: string, project?: string): BehaviorBinding | undefined {
  if (!existsSync(path)) return undefined;
  if (workerWritable(path, project)) return undefined;
  const raw = readObject(path);
  if (raw === undefined || !asJsonObject(raw) || !isProtectedRunnerRecord(raw, runId) || !nonempty(raw.charter_path))
    return undefined;
  if (workerWritable(raw.charter_path, project)) return undefined;
  let charterPath: string;
  try {
    charterPath = realpathSync(raw.charter_path);
  } catch {
    return undefined;
  }
  if (workerWritable(charterPath, project)) return undefined;
  const charter = readObject(charterPath);
  if (charter === undefined || !asJsonObject(charter) || charter.run_id !== runId) return undefined;
  const recomputed = charterContentHash(charter);
  const declared = object(charter.immutability)?.hash;
  if (!nonempty(declared) || declared !== recomputed || raw.charter_hash !== recomputed) return undefined;
  if (raw.run_state === "cancelled" || raw.run_state === "failed" || raw.run_state === "cap-reached") return undefined;
  const authority = object(raw.start_authority);
  if (authority === undefined || authority.kind !== "standing-grant") return undefined;
  const grant = object(authority.grant);
  if (grant === undefined) return undefined;
  const allowed = charterAllowsProtectedStart(charter, recomputed, {
    charterPath,
    runId,
    standingGrant: {
      charter_hash: grant.charter_hash,
      run_id: grant.run_id,
      covers: grant.covers,
      controller: grant.controller,
    },
  });
  if (!allowed.ok) return undefined;
  const binding = parseBehaviorBinding(asJsonObject(raw.behavior) ? raw.behavior : undefined);
  if (binding === undefined || binding.run_id !== runId) return undefined;
  const workHash = charterWorkHash(charter);
  if (workHash === undefined || binding.ticket_hash !== workHash) return undefined;
  return binding;
}

function loadProtectedParentRun(runId: string, evidenceDir: string, project?: string): BehaviorBinding | undefined {
  return loadRunnerBinding(join(dirname(evidenceDir), `${runId}.json`), runId, project);
}

/** True only when `binding_run_id` names a sibling Runner Run that passes the same checks as open. */
function validatedBoundParent(run: RunRecord | undefined, evidenceDir: string, project?: string): boolean {
  if (run?.binding_run_id === undefined || run.binding_evidence_location === undefined) return false;
  if (resolve(run.binding_evidence_location) !== resolve(evidenceDir)) return false;
  const parent = loadProtectedParentRun(run.binding_run_id, evidenceDir, project);
  if (parent === undefined) return false;
  // Defense in depth: classifyFromParent also checks ticket_hash; keep this match anyway.
  if (parent.ticket_hash !== run.ticket.hash) return false;
  if (!asJsonObject(run)) return false;
  return classifyFromParent(run, run, parent, creationTicketForRun(evidenceDir, run)).kind === "bound";
}

export function runnerOwnedEvidence(evidenceDir: string): boolean {
  const stateDir = dirname(evidenceDir);
  if (!existsSync(stateDir)) return false;
  for (const name of readdirSync(stateDir)) {
    if (!name.endsWith(".json")) continue;
    const raw = readObject(join(stateDir, name));
    if (raw !== undefined && nonempty(raw.id) && nonempty(raw.charter_path)) return true;
  }
  return false;
}

/** Protect every command sharing a store with an isolated structured run. */
export function isolatedEvidenceStore(evidenceDir: string): boolean {
  const state = dirname(evidenceDir);
  if (!existsSync(state)) return false;
  return readdirSync(state).some((name) => {
    if (!name.endsWith(".json")) return false;
    const raw = readObject(join(state, name));
    if (raw === undefined || !nonempty(raw.charter_path)) return false;
    const binding = parseBehaviorBinding(asJsonObject(raw.behavior) ? raw.behavior : undefined);
    if (
      process.platform === "darwin" &&
      binding?.mode === "shadow" &&
      object(raw.isolation_observation)?.kind === "darwin-unisolated"
    )
      return false;
    return (
      binding !== undefined &&
      binding.mode !== "off" &&
      binding.required_checks.some((check) => check.structured_command !== undefined)
    );
  });
}

function registeredFirstmateBinding(
  bindingPath: string,
  ledgerDir: string,
  project: string,
): { ok: true; run_id: string; location: string } | { ok: false; reason: string } {
  const binding = readObject(bindingPath);
  const location = object(binding?.evidence)?.location;
  if (binding?.schema !== "firstmate-binding" || !nonempty(binding.run_id) || !nonempty(location))
    return { ok: false, reason: `${bindingPath} is not a Firstmate binding` };
  if (workerWritable(resolve(bindingPath), project))
    return { ok: false, reason: `binding ${bindingPath} is in a worker-writable location` };
  const entry = join(ledgerDir, `${binding.run_id}.json`);
  if (!existsSync(entry))
    return {
      ok: false,
      reason: `${bindingPath} names run ${binding.run_id}, which ak firstmate bind never registered`,
    };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(entry, "utf8"));
  } catch {
    return { ok: false, reason: `ledger record ${entry} is unreadable` };
  }
  if (!asJsonObject(parsed)) return { ok: false, reason: `ledger record ${entry} is unreadable` };
  const at = realpathSync(bindingPath);
  const sha = sha256Digest(readFileSync(bindingPath));
  const namedPath = nonempty(parsed.binding_path) ? parsed.binding_path : "unknown";
  const namedSha = nonempty(parsed.binding_sha256) ? parsed.binding_sha256 : "unknown";
  if (parsed.binding_path !== at)
    return {
      ok: false,
      reason: `binding ${bindingPath} is not the ${namedPath} ak firstmate bind registered`,
    };
  if (parsed.binding_sha256 !== sha)
    return {
      ok: false,
      reason: `binding ${bindingPath} hashes to ${sha}, not the ${namedSha} ak firstmate bind registered`,
    };
  return { ok: true, run_id: binding.run_id, location };
}

function parseTicketBytes(bytes: Uint8Array, hash: string): JsonObject | undefined {
  if (sha256Digest(bytes) !== hash) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  return asJsonObject(parsed) ? parsed : undefined;
}

function creationTicketForRun(dir: string, run: RunRecord): JsonObject | undefined {
  const namedPath = artifactPath(dir, run.run_id, run.ticket.hash);
  if (namedPath !== undefined && existsSync(namedPath))
    return parseTicketBytes(readFileSync(namedPath), run.ticket.hash);
  return undefined;
}

function classifyFromParent(
  run: RunRecord,
  record: JsonObject,
  parent: BehaviorBinding,
  ticket?: JsonObject,
): BehaviorClass {
  const rebound: unknown = JSON.parse(JSON.stringify(rebindSnapshot(parent, run.run_id)));
  if (!asJsonObject(rebound))
    return { kind: "incomplete", reason: `run ${run.run_id} has no complete behavior policy snapshot` };
  const named = asJsonObject(record.ticket) ? record.ticket : undefined;
  return classifyRun(
    {
      run_id: run.run_id,
      ticket: named === undefined ? { id: run.ticket.id, hash: run.ticket.hash } : named,
      opened_at: run.opened_at,
      branch: run.branch,
      base: run.base,
      schema_version: RUN_SCHEMA_VERSION,
      behavior: rebound,
    },
    run.run_id,
    ticket,
  );
}

function classifyOpenedRun(
  run: RunRecord,
  ticket: JsonObject | undefined,
  evidenceDir: string,
  project?: string,
): BehaviorClass {
  const record = asJsonObject(run) ? run : undefined;
  if (record === undefined) return { kind: "incomplete", reason: `run ${run.run_id} is not a JSON object` };
  const own = loadRunnerBinding(join(dirname(evidenceDir), `${run.run_id}.json`), run.run_id, project);
  if (own !== undefined) return classifyFromParent(run, record, own, ticket);
  if (run.binding_run_id !== undefined) {
    if (run.binding_evidence_location === undefined || resolve(run.binding_evidence_location) !== resolve(evidenceDir))
      return {
        kind: "incomplete",
        reason: `run ${run.run_id} binding evidence location is not this store`,
      };
    const parent = loadProtectedParentRun(run.binding_run_id, evidenceDir, project);
    if (parent !== undefined) return classifyFromParent(run, record, parent, ticket);
  }
  if (runnerOwnedEvidence(evidenceDir))
    return {
      kind: "incomplete",
      reason: `run ${run.run_id} is in a runner evidence store with no protected runner creation record`,
    };
  return classifyRun(record, run.run_id, ticket);
}

function policyShadowRetain(run: RunRecord, evidenceDir: string, project?: string): boolean {
  const classified = classifyOpenedRun(run, undefined, evidenceDir, project);
  return classified.kind === "bound" && classified.binding.mode === "shadow";
}

export function openedBehaviorBinding(run: RunRecord, dir: string, project: string): BehaviorBinding | undefined {
  const classified = classifyOpenedRun(run, creationTicketForRun(dir, run), dir, project);
  return classified.kind === "bound" ? classified.binding : undefined;
}

export function hasProtectedBehaviorSource(run: RunRecord, dir: string, project: string): boolean {
  return (
    loadRunnerBinding(join(dirname(dir), `${run.run_id}.json`), run.run_id, project) !== undefined ||
    validatedBoundParent(run, dir, project)
  );
}

export interface OpenArgs {
  dir: string;
  project: string;
  ticket: string;
  binding?: string;
  /**
   * Optional corroboration of the KB/runner project record. It is not authority:
   * a substitute file with a matching identity is refused.
   */
  projectRecord?: string;
  /** Operator registry path; defaults to `AK_KB_REGISTRY` / the account registry. */
  registry?: string;
  /**
   * Firstmate binding ledger. Defaults to the account ledger `ak firstmate bind`
   * writes. CLI `open` never sets this: a worker cannot point the lookup at a
   * ledger they control. Tests may pass it.
   */
  ledger?: string;
  /** Stamped on the run; pre-ticket phase records at the opening revision are imported into it. */
  policy?: Policy;
  /** The valid supervisor declaration in force at open, stamped on the run. */
  supervisor?: RunSupervisor;
}

function callerProject(path: string): { ok: true; doc: JsonObject; hash: string } | { ok: false; reason: string } {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!asJsonObject(parsed)) return { ok: false, reason: `project record ${path} is not an object` };
    return { ok: true, doc: parsed, hash: projectHashOf(parsed) };
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return { ok: false, reason: `cannot read project record ${path}: ${detail}` };
  }
}

function resolveAuthoritativeProject(
  worktree: string,
  ticket: JsonObject,
  registry: string,
  bindingProjectId?: string,
):
  | { lookup: "unbound" }
  | { lookup: "absent"; kb: ResolvedKb }
  | { lookup: "unavailable"; reason: string }
  | { lookup: "resolved"; project: JsonObject; hash: string; kb: ResolvedKb } {
  const projectRoot = findKbProjectRoot(worktree);
  const loaded = loadKbBinding(projectRoot);
  if (loaded.binding === null) {
    const unbound = loaded.issues.length === 0 || loaded.issues.every((issue) => issue.rule === "kb.unbound");
    if (unbound) return { lookup: "unbound" };
    const first = loaded.issues[0];
    return {
      lookup: "unavailable",
      reason: first === undefined ? "the knowledgebase binding is unusable" : first.message,
    };
  }
  const resolved = resolveKnowledgebase(projectRoot, registry);
  if (resolved.resolved === null || resolved.state !== "available") {
    return {
      lookup: "unavailable",
      reason: "the authoritative project record is unavailable; missing project cannot turn this run off",
    };
  }
  const kb = resolved.resolved;
  const wanted = bindingProjectId ?? kb.binding.project;
  const named = ticketProjectId(ticket);
  if (named !== undefined && named !== wanted)
    return {
      lookup: "unavailable",
      reason: `ticket project ${named} does not match the bound project ${wanted}`,
    };
  const published = lookupPublishedProject(kb, wanted);
  if (published.status === "unavailable") return { lookup: "unavailable", reason: published.reason };
  if (published.status === "absent") return { lookup: "absent", kb };
  return { lookup: "resolved", project: published.project, hash: projectHashOf(published.project), kb };
}

/**
 * Copies the branch-named run's pre-ticket phase records at the opening revision into `run`, keeping their
 * command entries and times. Only records written after every earlier run of the branch opened, only their
 * entries started after it (a record re-stamped by a later entry still carries the earlier ones), and never a
 * record that is itself an import, so a reused branch does not hand an earlier task's phases to this one.
 */
function importPhaseRecords(dir: string, run: RunRecord, now: string): void {
  const from = safeRunId(run.branch);
  const runs = join(dir, "runs");
  const since =
    (existsSync(runs) ? readdirSync(runs) : [])
      .flatMap((name) => readRunRecord(dir, name) ?? [])
      .filter((other) => other.branch === run.branch && other.run_id !== run.run_id)
      .map((other) => other.opened_at)
      .toSorted()
      .at(-1) ?? "";
  for (const gate of PHASE_GATES) {
    for (const record of readRecords(dir, from, gate)) {
      if (record.snapshot.revision !== run.base || record.imported_from !== undefined || record.recorded_at <= since)
        continue;
      const commands = (record.commands ?? []).filter((entry) => entry.started_at > since);
      if (commands.length === 0) continue;
      for (const entry of commands) {
        const stored = artifactPath(dir, from, entry.output);
        if (stored !== undefined && existsSync(stored)) storeArtifact(dir, run.run_id, readFileSync(stored));
      }
      const copy: GateRecord = {
        ...record,
        commands,
        run_id: run.run_id,
        recorded_at: now,
        imported_from: { run: from, sha256: sha256Digest(readFileSync(recordPath(dir, from, record))) },
      };
      atomicJson(recordPath(dir, run.run_id, copy), copy);
    }
  }
}

export function openRun(a: OpenArgs): { ok: true; run: RunRecord } | { ok: false; reason: string } {
  const branch = gitMustPrint(a.project, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (branch.code !== 0 || branch.text === "")
    return {
      ok: false,
      reason:
        branch.stderr === ""
          ? `${a.project} is on a detached head`
          : `cannot read the current branch of ${a.project}: ${branch.stderr}`,
    };
  const head = gitMustPrint(a.project, ["rev-parse", "HEAD"]);
  if (head.code !== 0 || head.text === "")
    return {
      ok: false,
      reason:
        head.stderr === ""
          ? `${a.project} has no committed revision`
          : `${a.project} has no committed revision: ${head.stderr}`,
    };

  let ticket: unknown;
  try {
    ticket = JSON.parse(readFileSync(a.ticket, "utf8"));
  } catch (e) {
    return { ok: false, reason: `cannot read ticket ${a.ticket}: ${(e as Error).message}` };
  }
  const id = (ticket as { id?: unknown } | null)?.id;
  if (typeof id !== "string" || id.trim() === "") return { ok: false, reason: `ticket ${a.ticket} has no id` };
  let bound: { binding_run_id: string; binding_evidence_location: string } | undefined;
  let bindingProjectId: string | undefined;
  if (a.binding !== undefined) {
    if (workerWritable(resolve(a.binding), a.project))
      return { ok: false, reason: `binding ${a.binding} is in a worker-writable location` };
    const binding = readObject(a.binding);
    const location = object(binding?.evidence)?.location;
    if (binding?.schema !== "firstmate-binding" || !nonempty(binding.run_id) || !nonempty(location))
      return { ok: false, reason: `${a.binding} is not a Firstmate binding` };
    const registered = registeredFirstmateBinding(a.binding, a.ledger ?? bindingLedgerDir(), a.project);
    if (!registered.ok) return { ok: false, reason: registered.reason };
    if (workerWritable(resolve(location), a.project) || workerWritable(resolve(a.dir), a.project))
      return { ok: false, reason: `evidence store ${location} is in a worker-writable location` };
    if (resolve(a.dir) !== resolve(location))
      return {
        ok: false,
        reason: "a protected runner parent opens into the evidence store the Firstmate binding names",
      };
    bound = { binding_run_id: binding.run_id, binding_evidence_location: location };
    const namedProject = object(binding.project)?.id;
    if (nonempty(namedProject)) bindingProjectId = namedProject;
  }

  if (!asJsonObject(ticket)) return { ok: false, reason: `ticket ${a.ticket} is not an object` };
  let ticketDoc: JsonObject = ticket;
  let callerHash: string | undefined;
  if (a.projectRecord !== undefined) {
    const caller = callerProject(a.projectRecord);
    if (!caller.ok) return { ok: false, reason: caller.reason };
    callerHash = caller.hash;
  }
  const authoritative = resolveAuthoritativeProject(
    a.project,
    ticketDoc,
    a.registry ?? registryPath(),
    bindingProjectId,
  );
  let lookup: ProjectLookup = "unbound";
  let projectDoc: JsonObject | undefined;
  let projectHash: string | undefined;
  if (authoritative.lookup === "unavailable") return { ok: false, reason: authoritative.reason };
  if (authoritative.lookup === "absent") lookup = "absent";
  if (authoritative.lookup === "resolved") {
    lookup = "resolved";
    projectDoc = authoritative.project;
    projectHash = authoritative.hash;
  }
  const kb = authoritative.lookup === "resolved" || authoritative.lookup === "absent" ? authoritative.kb : undefined;
  if (kb !== undefined) {
    const committed = lookupCommittedArtifact(kb, id, { schema: "ticket" });
    if (committed.status === "unavailable") return { ok: false, reason: committed.reason };
    if (committed.status === "found") ticketDoc = committed.artifact;
  }
  const openedAt = new Date().toISOString();
  const canonical = new TextEncoder().encode(
    canonicalJson(Object.fromEntries(Object.entries(ticketDoc).filter(([key]) => key !== "approvals"))),
  );
  const ticketHash = sha256Digest(canonical);
  const nonce = randomBytes(16).toString("hex");
  const suffix = createHash("sha256")
    .update(JSON.stringify([id, ticketHash, head.text, openedAt, nonce]))
    .digest("hex")
    .slice(0, 12);
  const branchId = safeRunId(branch.text)
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 128 - suffix.length - 1);
  const runId = branchId === "" ? suffix : `${branchId}-${suffix}`;
  const run: RunRecord = {
    run_id: runId,
    ticket: { id, hash: ticketHash },
    opened_at: openedAt,
    branch: branch.text,
    base: head.text,
    schema_version: RUN_SCHEMA_VERSION,
    ...bound,
  };
  if (a.policy !== undefined) run.policy = a.policy;
  if (a.supervisor !== undefined) run.supervisor = a.supervisor;
  const parent = bound === undefined ? undefined : loadProtectedParentRun(bound.binding_run_id, a.dir, a.project);
  const boundPolicy = bindBehaviorPolicy({
    runId,
    ticket: ticketDoc,
    ticketHash,
    project: projectDoc,
    projectHash,
    lookup,
    callerProjectHash: callerHash,
    capturedAt: openedAt,
    defaultStructured: parent?.mode === "on",
  });
  if (!boundPolicy.ok) return { ok: false, reason: boundPolicy.reason };
  const monitored = boundPolicy.binding.required_checks.length > 0 || (parent?.required_checks.length ?? 0) > 0;
  const protectedChild =
    parent !== undefined &&
    parent.ticket_hash === ticketHash &&
    parent.required_checks.every((check) => check.structured_command !== undefined) &&
    canonicalJson(parent.required_checks) === canonicalJson(boundPolicy.binding.required_checks) &&
    parent.mode === boundPolicy.binding.mode;
  if (monitored && !protectedChild)
    return {
      ok: false,
      reason:
        "lifecycle open cannot start enabled mandatory behavior checks; only the protected runner can freeze them",
    };
  if (protectedChild && monitored) {
    const activation = protectedActivation(dirname(a.dir), a.project, boundPolicy.binding.mode);
    if (!activation.ok) return { ok: false, reason: activation.reason };
    if (activation.observation !== undefined) run.isolation_observation = activation.observation;
  }
  run.behavior = parent === undefined ? boundPolicy.binding : rebindSnapshot(parent, runId);
  atomicJson(runRecordPath(a.dir, runId), run);
  storeArtifact(a.dir, runId, canonical);
  if (projectDoc !== undefined) storeArtifact(a.dir, runId, new TextEncoder().encode(canonicalJson(projectDoc)));
  atomicJson(branchPointerPath(a.dir, branch.text), { run_id: runId });
  if (a.policy !== undefined) importPhaseRecords(a.dir, run, new Date().toISOString());
  return { ok: true, run };
}

/** The latest run in `dir` opened with the binding whose run id is `bindingRunId`. */
export function boundRun(dir: string, bindingRunId: string): string | undefined {
  const runs = join(dir, "runs");
  if (!existsSync(runs)) return undefined;
  return readdirSync(runs)
    .flatMap((name) => readRunRecord(dir, name) ?? [])
    .filter((run) => run.binding_run_id === bindingRunId)
    .toSorted((x, y) => y.opened_at.localeCompare(x.opened_at))[0]?.run_id;
}

function closeRun(dir: string, run: string, closedAt: string): void {
  const record = readRunRecord(dir, run);
  if (record === undefined || record.closed_at !== undefined) return;
  atomicJson(runRecordPath(dir, run), { ...record, closed_at: closedAt });
}

function pointerRun(dir: string, branch: string): { run?: string; error?: string } {
  const path = branchPointerPath(dir, branch);
  if (!existsSync(path)) return {};
  const pointer = readObject(path);
  if (pointer === undefined || typeof pointer.run_id !== "string" || pointer.run_id === "") {
    return { error: `branch run pointer ${path} is not valid` };
  }
  const run = readRunRecord(dir, pointer.run_id);
  if (run === undefined) return { error: `branch run pointer ${path} does not name an opened run` };
  return run.branch === branch ? { run: pointer.run_id } : {};
}

export interface RecordArgs {
  dir: string;
  run: string;
  gate: Gate;
  project: string;
  receipts?: readonly string[];
  delegationClass?: DelegationClass;
  implementer?: { author_kind: AuthorKind; host: string; seat_id?: string };
  verdict?: ReviewVerdict;
  bypass?: BypassAttribution;
  /** Under the unattended policy: the policy, and the evidence command the tool runs or a built-in entry. */
  policy?: Policy;
  command?: readonly string[];
  builtin?: { name: string; argv: string[]; output: string };
  now?: () => Date;
  /** Shadow-policy collection only. Ordinary receipts keep existing admission. */
  retainOnly?: boolean;
  observationOnly?: boolean;
}

/** Use a supervisor-created tracked export so a worker cannot swap the sandbox mount source. */
function runProtectedPhase(dir: string, project: string, snapshot: Snapshot, argv: readonly string[]) {
  const state = dirname(dir);
  const problem = protectedStateProblem(state, project);
  if (problem !== undefined) throw new Error(problem);
  if (snapshot.diff_hash !== EMPTY_DIFF) throw new Error("protected phase commands require a clean committed tree");
  const tree = exportProtectedRevision(state, project, snapshot.revision);
  try {
    rmSync(join(tree, ".git"), { recursive: true, force: true });
    const command = protectedCommand(state, project, tree, argv);
    const [program, ...rest] = command.argv;
    if (program === undefined) throw new Error("missing protected phase command");
    return spawnSync(program, rest, {
      cwd: command.cwd,
      env: command.env,
      timeout: 30 * 60 * 1000,
      maxBuffer: 64 * 1024 * 1024,
    });
  } finally {
    rmSync(dirname(tree), { recursive: true, force: true });
  }
}

/** Runs an evidence command in the project and returns its entry, or why the tree it ran in moved. */
function runEvidence(
  a: RecordArgs,
  snapshot: Snapshot,
  argv: readonly string[],
  now: () => Date,
): { entry: CommandEntry } | { reason: string } {
  const [program, ...rest] = argv;
  if (program === undefined) return { reason: "the evidence command after `--` is empty" };
  const started = now().toISOString();
  const isolated = isolatedEvidenceStore(a.dir);
  let r;
  try {
    r = isolated
      ? runProtectedPhase(a.dir, a.project, snapshot, argv)
      : spawnSync(program, rest, { cwd: a.project, maxBuffer: 64 * 1024 * 1024 });
  } catch (cause) {
    return { reason: cause instanceof Error ? cause.message : String(cause) };
  }
  const finished = now().toISOString();
  const output = Buffer.concat([r.stdout ?? Buffer.alloc(0), r.stderr ?? Buffer.alloc(0)]);
  const after = takeSnapshot(a.project);
  if (!isSnapshot(after) || !same(after, snapshot))
    return {
      reason: `the evidence command changed the working tree (${short(snapshot)} before it), so its result is not evidence for either snapshot`,
    };
  return {
    entry: {
      argv: [...argv],
      isolation: isolated ? "protected-bubblewrap" : undefined,
      exit_status: r.status ?? 127,
      output: storeArtifact(a.dir, a.run, output),
      started_at: started,
      finished_at: finished,
      snapshot,
    },
  };
}

function implementerWellFormed(implementer: GateRecord["implementer"]): boolean {
  return (
    implementer === undefined ||
    (AUTHOR_KINDS.includes(implementer?.author_kind) &&
      adapterIds().includes(implementer?.host) &&
      (implementer.seat_id === undefined || ARTIFACT_ID.test(implementer.seat_id)))
  );
}

export function recordGate(
  a: RecordArgs,
): { ok: true; path: string; record: GateRecord; skipped: string[]; failed?: true } | { ok: false; reason: string } {
  if (!implementerWellFormed(a.implementer)) {
    return {
      ok: false,
      reason: `the implementer needs an author kind of human or agent and a host that is one of ${adapterIds().join(", ")}`,
    };
  }
  if (a.verdict !== undefined && a.gate !== "review-full")
    return { ok: false, reason: "a verdict is only recorded with review-full" };
  const snapshot = takeSnapshot(a.project);
  if (typeof snapshot === "string") return { ok: false, reason: snapshot };
  let evidence: CommandEntry | undefined;
  if (a.command !== undefined && a.command.length > 0) {
    const ran = runEvidence(a, snapshot, a.command, a.now ?? (() => new Date()));
    if ("reason" in ran) return refuse(ran.reason);
    evidence = ran.entry;
  } else if (a.builtin !== undefined) {
    const at = (a.now ?? (() => new Date()))().toISOString();
    evidence = {
      argv: a.builtin.argv,
      exit_status: 0,
      output: storeArtifact(a.dir, a.run, new TextEncoder().encode(a.builtin.output)),
      started_at: at,
      finished_at: at,
      snapshot,
      builtin: a.builtin.name,
    };
  }
  const openedRun = readRunRecord(a.dir, a.run);
  if ((a.receipts?.length ?? 0) > 0 && openedRun === undefined) {
    return {
      ok: false,
      reason: `run ${a.run} has no task-bound run record; open it with --ticket before recording receipts`,
    };
  }
  const refs: ArtifactRef[] = [];
  const retained: ArtifactRef[] = [];
  const skipped: string[] = [];
  for (const receiptPath of a.receipts ?? []) {
    let bytes: Uint8Array;
    let receipt: Record<string, unknown>;
    try {
      bytes = readFileSync(receiptPath);
      const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("receipt is not an object");
      receipt = parsed as Record<string, unknown>;
    } catch (e) {
      return { ok: false, reason: `cannot read receipt ${receiptPath}: ${(e as Error).message}` };
    }
    if (receipt.schema !== "verification" || typeof receipt.id !== "string" || receipt.id === "") {
      return { ok: false, reason: `receipt ${receiptPath} must name schema verification and a non-empty id` };
    }
    if (!boundTo(receipt, snapshot)) {
      skipped.push(
        `receipt ${receiptPath} is bound to revision ${String(object(receipt.source_revision)?.revision)}, not ${short(snapshot)}; not recorded`,
      );
      continue;
    }
    const artifacts = (Array.isArray(receipt.artifacts) ? receipt.artifacts : []).map(object);
    const output = receipt.output_digest;
    if (nonempty(output) && !artifacts.some((entry) => entry?.digest === output)) {
      return {
        ok: false,
        reason: `receipt ${receiptPath} names output ${output}, but none of its artifacts entries resolves to a log with that digest`,
      };
    }
    for (const entry of artifacts) {
      if (entry === undefined || !nonempty(entry.path) || !nonempty(entry.digest)) {
        return { ok: false, reason: `receipt ${receiptPath} has a malformed artifact entry` };
      }
      const artifactBytes = [resolve(dirname(receiptPath), entry.path), resolve(a.project, entry.path)]
        .flatMap((candidate) =>
          existsSync(candidate) && statSync(candidate).isFile() ? [readFileSync(candidate)] : [],
        )
        .find((candidate) => sha256Digest(candidate) === entry.digest);
      if (artifactBytes === undefined) {
        return {
          ok: false,
          reason: `receipt ${receiptPath} artifact ${entry.digest} does not resolve to a file with that digest`,
        };
      }
      storeArtifact(a.dir, a.run, artifactBytes);
    }
    const storedHash = storeArtifact(a.dir, a.run, bytes);
    const shadowMark = object(receipt.behavior);
    const shadowArtifact =
      shadowMark !== undefined && shadowMark.mode === "shadow" && shadowMark.gate_eligible === false;
    const retainOnly =
      (a.retainOnly === true || a.observationOnly === true) &&
      openedRun !== undefined &&
      policyShadowRetain(openedRun, a.dir, a.project) &&
      (shadowArtifact || a.observationOnly === true);
    if (retainOnly) {
      retained.push({ id: receipt.id, schema: "verification", hash: storedHash });
      if (a.observationOnly !== true)
        skipped.push(`receipt ${receipt.id} is a shadow behavior artifact; retained and not gate evidence`);
      continue;
    }
    refs.push({ id: receipt.id, schema: "verification", hash: storedHash });
  }

  const strengthenedVerify = a.gate === "verify" && (refs.length > 0 || readRunRecord(a.dir, a.run) !== undefined);
  const record: GateRecord = {
    schema: "lifecycle-gate",
    schema_version: strengthenedVerify ? 2 : 1,
    run_id: a.run,
    gate: a.gate,
    snapshot,
    recorded_at: (a.now ?? (() => new Date()))().toISOString(),
    ...(strengthenedVerify ? { evidence: refs } : {}),
  };
  if (a.verdict !== undefined) record.verdict = a.verdict;
  // One file per gate and snapshot: re-recording the same state is idempotent, and a fix cycle adds a
  // record rather than replacing the one before it.
  const name = `${snapshot.revision}-${snapshot.diff_hash.replace(/^sha256:/, "").slice(0, 16)}.json`;
  const path = join(a.dir, safeRunId(a.run), a.gate, name);
  const previous = readObject(path) as Partial<GateRecord> | undefined;
  const retainedRefs = [...(Array.isArray(previous?.retained) ? previous.retained : []), ...retained];
  if (retainedRefs.length > 0)
    record.retained = retainedRefs.filter(
      (ref, index) => retainedRefs.findIndex((prior) => prior.id === ref.id && prior.hash === ref.hash) === index,
    );
  if (previous !== undefined && previous.run_id !== a.run)
    return refuse(`${a.gate} at this snapshot was recorded for run ${String(previous.run_id)}, not ${a.run}`);
  const recordedClass = a.delegationClass ?? DELEGATION_CLASSES.find((known) => known === previous?.class);
  // An unattended verify is judged on its seat and its commands, so it names only the seat this call declares and
  // carries earlier passing commands only from that same seat (or from no seat to no seat). A failure stays,
  // whoever recorded it, until that command is run again and passes.
  const exactSeat = a.gate === "verify" && a.policy !== undefined;
  const sameSeat = a.implementer?.seat_id === previous?.implementer?.seat_id;
  const implementer = exactSeat
    ? a.implementer
    : (a.implementer ?? (implementerWellFormed(previous?.implementer) ? previous?.implementer : undefined));
  if (recordedClass !== undefined) record.class = recordedClass;
  if (implementer !== undefined) record.implementer = implementer;
  // The run's use record is the one place a bypassed start lives; a typed record ends it for the phase.
  const covered = BYPASS_GATE_PHASE[a.gate];
  const usePath = covered === undefined ? undefined : bypassUsePath(a.dir, a.run, covered);
  // A grant holds in each run of its task while that run is current; a phase starts and ends within one run.
  const started = usePath === undefined ? undefined : readObject(usePath);
  if (a.bypass !== undefined && previous !== undefined && previous.authority === undefined)
    return refuse(
      `${a.gate} at this snapshot was recorded with the typed command, so it did not start under a grant; record it with the typed command and no --bypass`,
    );
  const continued = continueBypass(started, a.bypass, a.gate);
  if (!continued.ok) return continued;
  if (continued.authority !== undefined) record.authority = continued.authority;
  if (record.schema_version === 2 && previous?.schema_version === 2 && Array.isArray(previous.evidence)) {
    const recorded = new Set(refs.map((ref) => ref.id));
    const earlier = previous.evidence.filter((ref) => {
      const stored = storedReceipt(a.dir, a.run, ref);
      if (stored !== undefined && !boundTo(stored, snapshot)) return false;
      return !recorded.has(ref.id) || storedFailure(a.dir, a.run, ref, snapshot);
    });
    record.evidence = [...earlier, ...refs].filter(
      (ref, index, all) =>
        all.findIndex((candidate) => candidate.hash === ref.hash && candidate.id === ref.id) === index,
    );
  }
  if (a.policy !== undefined) {
    record.policy = a.policy;
    record.commands = [
      ...(!Array.isArray(previous?.commands)
        ? []
        : !exactSeat || sameSeat
          ? previous.commands
          : failingLatest(previous.commands)),
      ...(evidence === undefined ? [] : [evidence]),
    ];
  }
  atomicJson(path, record);
  if (usePath !== undefined && covered !== undefined) {
    if (a.bypass !== undefined)
      atomicJson(usePath, useRecord(record.authority, covered, a.run, record.recorded_at, started));
    else if (started !== undefined && started.ended_at === undefined)
      atomicJson(usePath, {
        ...started,
        run_id: a.run,
        ended_at: record.recorded_at,
        ended_by_snapshot: short(snapshot),
        ended_grant_ids: [...new Set([...endedGrants(started), ...heldGrants(started)])],
      });
  }
  return evidence !== undefined && evidence.exit_status !== 0
    ? { ok: true, path, record, skipped, failed: true }
    : { ok: true, path, record, skipped };
}

/** Every well-formed record for this run and gate. A file that is not one is ignored, never trusted. */
export function readRecords(dir: string, run: string, gate: Gate): GateRecord[] {
  const at = join(dir, safeRunId(run), gate);
  if (!existsSync(at)) return [];
  const out: GateRecord[] = [];
  for (const name of readdirSync(at).sort()) {
    if (!name.endsWith(".json")) continue;
    let r: unknown;
    try {
      r = JSON.parse(readFileSync(join(at, name), "utf8"));
    } catch {
      continue;
    }
    const g = r as Partial<GateRecord> | null;
    if (
      g !== null &&
      typeof g === "object" &&
      g.schema === "lifecycle-gate" &&
      (g.schema_version === 1 || g.schema_version === 2) &&
      g.run_id === run &&
      g.gate === gate &&
      typeof g.recorded_at === "string" &&
      typeof g.snapshot?.revision === "string" &&
      typeof g.snapshot?.diff_hash === "string" &&
      (g.class === undefined || DELEGATION_CLASSES.includes(g.class)) &&
      implementerWellFormed(g.implementer) &&
      (g.verdict === undefined || (g.gate === "review-full" && REVIEW_VERDICTS.includes(g.verdict))) &&
      bypassWellFormed(g.authority) &&
      (g.policy === undefined ||
        (g.policy?.name === "unattended" &&
          (g.policy.supervisor === undefined ||
            (nonempty(g.policy.supervisor) && SUPERVISOR_PATTERN.test(g.policy.supervisor))))) &&
      (g.commands === undefined ||
        (Array.isArray(g.commands) &&
          g.commands.every(
            (e) =>
              Array.isArray(e?.argv) &&
              Number.isInteger(e?.exit_status) &&
              hashHex(e?.output) !== undefined &&
              hashHex(e?.snapshot?.diff_hash) !== undefined,
          )))
    ) {
      const evidenceValid =
        g.schema_version === 1 ||
        (Array.isArray(g.evidence) &&
          g.evidence.every(
            (ref) =>
              ref !== null &&
              typeof ref === "object" &&
              ref.schema === "verification" &&
              typeof ref.id === "string" &&
              typeof ref.hash === "string" &&
              hashHex(ref.hash) !== undefined,
          ));
      if (evidenceValid) out.push(g as GateRecord);
    }
  }
  return out;
}

export interface CheckArgs {
  dir: string;
  run: string;
  gates: readonly Gate[];
  /** The checkout whose history answers "is this revision an ancestor of the head". */
  project: string;
  /**
   * The head the gates must be current for. Absent, the project's live snapshot: what super-ship is
   * about to ship. `status complete` passes the ship-preflight record's snapshot instead, because a
   * publish has moved the tree since.
   */
  head?: Snapshot;
  /**
   * Bound earlier records by the fork point from the default branch. Only for a run named after its
   * branch, which a reused branch would otherwise share with an old run; an explicit or opened run id
   * is unique.
   */
  forkBound?: boolean;
  /** Require receipt-backed verification. Opened runs enable this even when the caller omits it. */
  evidence?: boolean;
  now?: () => Date;
}

export interface DecisionReason {
  code: string;
  detail: string;
  criterion?: string;
  evidence?: string;
}

export interface DecisionRecord {
  run_id: string;
  transition: "ship";
  head: Snapshot;
  outcome: "allowed" | "refused" | "unavailable";
  reasons: DecisionReason[];
  inputs: { phase: string[]; evidence: ArtifactRef[]; admitted?: ArtifactRef[] };
  trust: "worker-attested" | "collector-attested";
  decided_at: string;
  /** Present when the run was opened under the unattended policy. */
  policy?: Policy;
}

export interface CheckResult {
  ok: boolean;
  head?: Snapshot;
  refusals: string[];
  notes: string[];
  decision?: DecisionRecord;
  decisionPath?: string;
  reviewerContext?: ReviewerContext;
}

const isAncestor = (project: string, older: string, newer: string): boolean =>
  older === newer || git(project, ["merge-base", "--is-ancestor", older, newer]).code === 0;

export const EMPTY_DIFF = `sha256:${createHash("sha256").digest("hex")}`;

/** A git call that failed outright: a silent must-print exit, a spawn error or a git fatal, not an absent answer. */
const gitFailed = (r: GitResult): boolean => r.code === -1 || r.code >= 128;

/**
 * Where this branch left the default branch (origin/HEAD, else main, else master): the merge-base of
 * the head with it. Undefined when none of them resolves, and when the default branch itself is checked
 * out, which has no fork point to bound by. A git call that fails names itself in `error`, because
 * dropping the bound would loosen the check.
 */
function forkPoint(project: string, head: string): { branch: string; base: string } | { error: string } | undefined {
  const branchRef = gitMustPrint(project, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (gitFailed(branchRef)) return { error: branchRef.stderr };
  const current = branchRef.text;
  for (const key of ["refs/remotes/origin/HEAD", "main", "master"]) {
    const ref = gitMustPrint(project, ["rev-parse", "--verify", "--quiet", `${key}^{commit}`]);
    if (gitFailed(ref)) return { error: ref.stderr };
    if (ref.code !== 0) continue;
    let name = key;
    if (key !== "main" && key !== "master") {
      const symbolic = gitMustPrint(project, ["symbolic-ref", "--quiet", "--short", key]);
      if (gitFailed(symbolic)) return { error: symbolic.stderr };
      name = symbolic.text.replace(/^origin\//, "");
    }
    if (current !== "" && current === name) return undefined;
    const base = gitMustPrint(project, ["merge-base", head, ref.text]);
    if (gitFailed(base)) return { error: base.stderr };
    return base.code === 0 ? { branch: name === "" ? "origin/HEAD" : name, base: base.text } : undefined;
  }
  return undefined;
}

/**
 * An earlier record is on this branch's line when its revision is in the head's history and its
 * snapshot is not already on the default branch: a branch reused after a merge does not inherit the
 * old run's records. A record at the head's own revision always is.
 */
function onBranchLine(project: string, r: Snapshot, head: string, fork: { base: string } | undefined): boolean {
  if (r.revision === head) return true;
  if (!isAncestor(project, r.revision, head)) return false;
  if (fork === undefined) return true;
  if (r.revision === fork.base) return r.diff_hash !== EMPTY_DIFF;
  return !isAncestor(project, r.revision, fork.base);
}

const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const ARTIFACT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const AC = /^AC-[0-9]+$/;
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : undefined;
const nonempty = (value: unknown): value is string => typeof value === "string" && /\S/.test(value);
/** Whether a stored ticket declares any acceptance criteria or verification at all, well formed or not: only an absent field or an empty array declares nothing. */
const declaresEvidence = (ticket: NonNullable<ReturnType<typeof object>>): boolean =>
  [ticket.acceptance_criteria, ticket.verification].some(
    (field) => field !== undefined && !(Array.isArray(field) && field.length === 0),
  );

/** The schema-shape half of the bundled predicate: ajv against the verification schema, plus the checks it cannot express. */
export function verificationShapeReasons(value: unknown): string[] {
  const receipt = object(value);
  const validateVerification = verificationValidator();
  const reasons = validateVerification(value)
    ? []
    : (validateVerification.errors ?? []).map((error) => {
        const params: { additionalProperty?: string; unevaluatedProperty?: string } = error.params;
        const member = params.additionalProperty ?? params.unevaluatedProperty;
        return `${error.instancePath || "receipt"} ${error.message ?? "is invalid"}${member === undefined ? "" : ` (${member})`}`;
      });
  if (receipt === undefined) return reasons;
  for (const key of Object.keys(receipt))
    if (Object.hasOwn(Object.prototype, key)) reasons.push(`receipt must NOT have unevaluated properties (${key})`);
  if (receipt.supports === undefined) reasons.push("supports is invalid");
  if (receipt.evidence_kind === "api-response") {
    const response = object(receipt.api_response);
    const artifacts = Array.isArray(receipt.artifacts) ? receipt.artifacts.map(object) : [];
    if (!artifacts.some((artifact) => artifact?.kind === "response" && artifact.digest === response?.body_digest))
      reasons.push("api_response body_digest has no matching response artifact");
  }
  return reasons;
}

function recordPath(dir: string, run: string, record: GateRecord): string {
  const name = `${record.snapshot.revision}-${record.snapshot.diff_hash.replace(/^sha256:/, "").slice(0, 16)}.json`;
  return join(dir, safeRunId(run), record.gate, name);
}

function overlayFrozenChecks(
  live: Map<string, NonNullable<ReturnType<typeof object>>>,
  frozen: readonly FrozenBehaviorCheck[],
): void {
  for (const check of frozen) {
    const current = live.get(check.id) ?? {};
    live.set(check.id, {
      ...current,
      id: check.id,
      check: check.check,
      kind: check.kind ?? current.kind,
      supports: check.supports,
      evidence_required: check.evidence_required ?? current.evidence_required,
      recipe: check.recipe ?? current.recipe,
      behavior: {
        evidence_layer: check.evidence_layer,
        property_ids: check.property_ids,
        property_types: check.property_types,
        contract: check.contract,
        input_manifest: check.input_manifest,
      },
    });
  }
}

interface UnavailableEvidence {
  outcome: "unavailable";
  reasons: DecisionReason[];
  refs: ArtifactRef[];
  admitted?: ArtifactRef[];
  reviewerContext?: ReviewerContext;
}

function evidenceUnavailable(code: string, detail: string): UnavailableEvidence {
  return {
    outcome: "unavailable",
    reasons: [{ code, detail }],
    refs: [],
  };
}

function runnerReceiptAttestation(a: CheckArgs, receipt: NonNullable<ReturnType<typeof object>>) {
  const seat = object(receipt.verifier_seat);
  const ref = object(seat?.attestation);
  if (seat?.isolation !== "runner-attested" || !nonempty(ref?.hash) || !/^sha256:[a-f0-9]{64}$/.test(ref.hash))
    return undefined;
  const path = resolve(dirname(a.dir), "attestations", `${ref.hash.slice(7)}.json`);
  const attestation = readOutsideRepo(a.project, path, "structured verification attestation");
  if (!attestation.ok || sha256Digest(attestation.bytes) !== ref.hash) return undefined;
  const observed = object(attestation.value);
  if (
    observed?.schema !== "runner-verifier-attestation" ||
    observed.id !== ref.id ||
    observed.run_id !== a.run ||
    observed.receipt_id !== receipt.id ||
    observed.verifier_seat !== seat.id ||
    observed.implementer_seat !== seat.implementer_seat
  )
    return undefined;
  return { observed, digest: ref.hash, bytes: attestation.bytes };
}

function structuredReceiptRefusal(
  a: CheckArgs,
  run: RunRecord,
  binding: BehaviorBinding,
  check: FrozenBehaviorCheck,
  head: Snapshot,
  receipt: NonNullable<ReturnType<typeof object>>,
): string | undefined {
  const definition = check.structured_command;
  if (definition === undefined || receipt.kind !== "command") return "receipt is not a frozen structured command";
  const attestation = runnerReceiptAttestation(a, receipt);
  if (attestation === undefined) return "supervisor attestation is absent or does not match the receipt";
  const { observed } = attestation;
  const problem = protectedStateProblem(dirname(a.dir), a.project);
  if (problem !== undefined) return problem;
  const readback = observed.schema_version === 3 && observed.provenance === "supervisor-readback-bubblewrap-v3";
  if (!readback || !hashHex(String(observed.oracle_hash)))
    return "provenance lacks an isolated version-3 supervisor readback; replay the check";
  const report = object(observed.structured_result);
  if (receipt.status !== "passed")
    return `candidate ${String(receipt.status)}: ${nonempty(report?.reason) ? report.reason : `process exit ${String(receipt.exit_status)}`}`;
  if (
    observed.check !== check.id ||
    observed.output_digest !== receipt.output_digest ||
    observed.exit_status !== 0 ||
    observed.started_at !== object(receipt.command)?.started_at ||
    observed.finished_at !== receipt.created_at ||
    object(observed.environment)?.id !== object(receipt.environment)?.id ||
    canonicalJson(observed.source_revision) !== canonicalJson(head) ||
    canonicalJson(observed.argv) !== canonicalJson(definition.argv) ||
    canonicalJson(object(receipt.command)?.argv) !== canonicalJson(definition.argv) ||
    canonicalJson(receipt.supports) !== canonicalJson(check.supports) ||
    observed.behavior_binding !== binding.binding_hash ||
    observed.check_definition !== artifactHash(check) ||
    observed.baseline !== run.base ||
    report?.status !== "passed" ||
    canonicalJson(report.required) !== canonicalJson(definition.required_results) ||
    !nonempty(report.digest)
  )
    return "attestation does not match the frozen check, policy, head, or candidate receipt";
  const resultPath = artifactPath(a.dir, a.run, report.digest);
  if (resultPath === undefined || !existsSync(resultPath)) return "candidate verdict artifact is missing";
  const bytes = readFileSync(resultPath);
  if (
    sha256Digest(bytes) !== report.digest ||
    structuredOutcome(bytes, 0, definition.required_results).status !== "passed"
  )
    return "candidate verdict artifact is changed or does not pass";
  const pair = definition.regression;
  if (pair === undefined) return undefined;
  const runtime = outsideRepo(a.project, definition.argv[0] ?? "", "regression runtime");
  const baseline = object(observed.regression_baseline);
  if (
    !runtime.ok ||
    baseline?.revision !== pair.baseline ||
    pair.baseline === head.revision ||
    !isAncestor(a.project, pair.baseline, head.revision) ||
    (pair.baseline !== run.base && !isAncestor(a.project, pair.baseline, run.base))
  )
    return "baseline revision does not match the frozen ancestor of the run base";
  if (baseline.exit_status !== 0) return `baseline process exited ${String(baseline.exit_status)}`;
  const verdict = object(baseline.outcome);
  if (verdict?.status !== "passed")
    return `baseline ${String(verdict?.status)}: ${nonempty(verdict?.reason) ? verdict.reason : "expected reproduction was not established"}`;
  if (!nonempty(baseline.report_digest) || !nonempty(baseline.output_digest)) return "baseline artifacts are missing";
  const artifacts = Array.isArray(receipt.artifacts) ? receipt.artifacts.map(object) : [];
  if (
    !artifacts.some((item) => item?.path === "baseline-result.json" && item.digest === baseline.report_digest) ||
    !artifacts.some((item) => item?.path === "baseline-output.log" && item.digest === baseline.output_digest)
  )
    return "baseline artifacts do not match the receipt";
  const baselinePath = artifactPath(a.dir, a.run, baseline.report_digest);
  if (baselinePath === undefined || !existsSync(baselinePath)) return "baseline verdict artifact is missing";
  const baselineBytes = readFileSync(baselinePath);
  return sha256Digest(baselineBytes) === baseline.report_digest &&
    structuredOutcome(baselineBytes, 0, definition.required_results, pair.reproduction).status === "passed"
    ? undefined
    : "baseline verdict artifact is changed or does not establish the expected reproduction";
}

function evaluateEvidence(
  a: CheckArgs,
  head: Snapshot,
  notes: string[],
): {
  outcome: DecisionRecord["outcome"];
  reasons: DecisionReason[];
  refs: ArtifactRef[];
  admitted?: ArtifactRef[];
  reviewerContext?: ReviewerContext;
} {
  const run = readRunRecord(a.dir, a.run);
  if (run === undefined)
    return {
      outcome: "unavailable",
      reasons: [{ code: "unavailable", detail: `run ${a.run} has no task-bound run record` }],
      refs: [],
    };
  const ticket = creationTicketForRun(a.dir, run);
  if (ticket === undefined)
    return evidenceUnavailable("unavailable", `ticket ${run.ticket.id} is absent from the run store`);
  const missingView: BehaviorClass = { kind: "incomplete", reason: `run ${a.run} is not a JSON object` };
  const classified = asJsonObject(run) ? classifyOpenedRun(run, ticket, a.dir, a.project) : missingView;
  if (classified.kind === "incomplete") {
    const code = classified.reason.includes("behavior snapshot is for run") ? "wrong-run" : "behavior-policy";
    return evidenceUnavailable(code, classified.reason);
  }
  if (
    classified.kind === "bound" &&
    classified.binding.required_checks.some((check) => check.structured_command !== undefined) &&
    !hasProtectedBehaviorSource(run, a.dir, a.project)
  )
    return evidenceUnavailable("behavior-policy", "structured obligations require a protected runner policy binding");
  const criterionRecords = (Array.isArray(ticket.acceptance_criteria) ? ticket.acceptance_criteria : []).flatMap(
    (value) => {
      const criterion = object(value);
      return criterion !== undefined && nonempty(criterion.id) && AC.test(criterion.id)
        ? [
            {
              id: criterion.id,
              surface: nonempty(criterion.surface) ? criterion.surface : "none",
              text: nonempty(criterion.text) ? criterion.text : "",
            },
          ]
        : [];
    },
  );
  const criteria = criterionRecords.map((criterion) => criterion.id);
  const surfaces = new Map(criterionRecords.map((criterion) => [criterion.id, criterion.surface]));
  const checks = new Map<string, NonNullable<ReturnType<typeof object>>>();
  for (const value of Array.isArray(ticket.verification) ? ticket.verification : []) {
    const check = object(value);
    if (check !== undefined && nonempty(check.id) && KEBAB.test(check.id)) checks.set(check.id, check);
  }
  const buildSeats = new Set(
    readRecords(a.dir, a.run, "build-checks")
      .filter((record) => same(record.snapshot, head) || isAncestor(a.project, record.snapshot.revision, head.revision))
      .flatMap((record) => (record.implementer?.seat_id === undefined ? [] : [record.implementer.seat_id])),
  );
  if (classified.kind === "bound" && classified.binding.mode === "on") {
    overlayFrozenChecks(checks, classified.binding.required_checks);
    for (const check of classified.binding.required_checks)
      for (const [criterion, surface] of Object.entries(check.surfaces)) surfaces.set(criterion, surface);
  }
  if (criteria.length === 0 || checks.size === 0) {
    // Under the unattended policy only a ticket that declares neither criteria nor verification at all (each
    // field absent or an empty array, as declaresEvidence reads them) is a coverage limit: verify counts the
    // repository checks its records ran, whose argv, exit status and stored output digest commandRefusals already holds to
    // passing. A verify recorded by no seat, or by the build's implementer seat, is refused: stricter than the
    // receipt path, which needs a seat only for a surface check or once the build recorded one. Independence
    // is checked against the build's recorded seats, so a build recorded with no seat leaves it unchecked. A
    // half-declared or malformed ticket, and every
    // ticket outside the policy, stays unavailable.
    const detail = `ticket ${run.ticket.id} has no acceptance criteria or named verification`;
    const limit = run.policy !== undefined && !declaresEvidence(ticket);
    const selfVerified = readRecords(a.dir, a.run, "verify")
      .filter((record) => same(record.snapshot, head))
      .flatMap((record) => {
        const seat = record.implementer?.seat_id;
        if (seat === undefined) return ["verify names no verifier seat"];
        return buildSeats.has(seat) ? [`verify was recorded by implementer seat ${seat}`] : [];
      });
    if (limit)
      notes.push(
        `note: coverage limit: ${detail}; under the unattended policy verify counts the recorded repository checks, each with its argv, exit status and output digest`,
      );
    return {
      outcome: !limit ? "unavailable" : selfVerified.length > 0 ? "refused" : "allowed",
      reasons: !limit
        ? [{ code: "unavailable", detail }]
        : [
            { code: "coverage-limit", detail },
            ...selfVerified.map((why) => ({
              code: "self-verification",
              detail: `${why}; an independent verifier seat is required`,
            })),
          ],
      refs: [],
    };
  }

  const current = readRecords(a.dir, a.run, "verify").filter(
    (record) => record.schema_version === 2 && same(record.snapshot, head),
  );
  const refs = current
    .flatMap((record) => record.evidence ?? [])
    .filter(
      (ref, index, all) =>
        all.findIndex((candidate) => candidate.id === ref.id && candidate.hash === ref.hash) === index,
    );
  const reasons: DecisionReason[] = [];
  const observations: NonNullable<ReviewerContext["observations"]> = [];
  const observedChecks = new Set(
    classified.kind === "bound" && classified.binding.mode === "shadow"
      ? classified.binding.required_checks.map((check) => check.id)
      : [],
  );
  const passed = new Set<string>();
  const failed = new Set<string>();
  const validReceipts: {
    ref: ArtifactRef;
    receipt: NonNullable<ReturnType<typeof object>>;
    required: string[];
    check: ReturnType<typeof object>;
  }[] = [];
  const surfaceCoverage = new Map<string, Set<string>>();
  const requiredKinds = new Map<string, Set<string>>();
  for (const check of checks.values()) {
    const required = strings(check.evidence_required) ?? [];
    for (const criterion of strings(check.supports) ?? []) {
      const collected = requiredKinds.get(criterion) ?? new Set<string>();
      for (const kind of required) collected.add(kind);
      requiredKinds.set(criterion, collected);
    }
  }
  const grantRecord = [
    join(a.dir, safeRunId(a.run)),
    ...(run.binding_run_id !== undefined && run.binding_evidence_location !== undefined
      ? [join(run.binding_evidence_location, safeRunId(run.binding_run_id))]
      : []),
  ]
    .flatMap((at) => ["bypass", "grants"].map((kind) => join(at, kind)))
    .flatMap((at) => (existsSync(at) ? readdirSync(at).map((name) => join(at, name)) : []))
    .toSorted()[0];
  if (refs.length === 0)
    reasons.push({ code: "missing", detail: "the current verify marker has no verification evidence references" });

  for (const ref of refs) {
    const path = artifactPath(a.dir, a.run, ref.hash);
    if (path === undefined || !existsSync(path)) {
      reasons.push({ code: "missing", detail: `receipt ${ref.id} is absent from the run store`, evidence: ref.id });
      continue;
    }
    const bytes = readFileSync(path);
    if (sha256Digest(bytes) !== ref.hash) {
      reasons.push({
        code: "digest-mismatch",
        detail: `receipt ${ref.id} does not hash to ${ref.hash}`,
        evidence: ref.id,
      });
      continue;
    }
    let receipt: Record<string, unknown>;
    try {
      receipt = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    } catch {
      reasons.push({ code: "malformed", detail: `receipt ${ref.id} is not JSON`, evidence: ref.id });
      continue;
    }
    // Named before the verification-shape check so the refusal is `design-report`, not a
    // generic malformed verification document.
    if (isDesignReport(receipt)) {
      reasons.push({
        code: "design-report",
        detail: `receipt ${ref.id} is a design-review artifact, not a verifier receipt`,
        evidence: ref.id,
      });
      continue;
    }
    if (receipt.schema_version !== 1) {
      reasons.push({
        code: "unsupported-version",
        detail: `receipt ${ref.id} has schema version ${String(receipt.schema_version)}`,
        evidence: ref.id,
      });
      continue;
    }
    const shape = verificationShapeReasons(receipt);
    if (shape.length > 0) {
      reasons.push({ code: "malformed", detail: `receipt ${ref.id}: ${shape.join("; ")}`, evidence: ref.id });
      if (receipt.status === "failed" && boundTo(receipt, head)) {
        for (const criterion of strings(receipt.supports) ?? []) failed.add(criterion);
      }
      continue;
    }
    const before = reasons.length;
    if (receipt.id !== ref.id)
      reasons.push({
        code: "malformed",
        detail: `receipt ${ref.id} contains id ${String(receipt.id)}`,
        evidence: ref.id,
      });
    if (receipt.run_id !== a.run)
      reasons.push({
        code: "wrong-run",
        detail: `receipt ${ref.id} is for run ${String(receipt.run_id)}, not ${a.run}`,
        evidence: ref.id,
      });
    if (!boundTo(receipt, head)) {
      reasons.push({
        code: "wrong-revision",
        detail: `receipt ${ref.id} does not name ${short(head)}`,
        evidence: ref.id,
      });
    }
    const task = object(receipt.ticket);
    if (
      task?.id !== run.ticket.id ||
      task?.hash !== run.ticket.hash ||
      (task?.schema !== undefined && task.schema !== "ticket")
    ) {
      reasons.push({
        code: "wrong-task",
        detail: `receipt ${ref.id} does not name ticket ${run.ticket.id} at ${run.ticket.hash}`,
        evidence: ref.id,
      });
    }
    if (receipt.invalidation !== undefined)
      reasons.push({ code: "invalidated", detail: `receipt ${ref.id} has been invalidated`, evidence: ref.id });
    const output = receipt.output_digest as string | undefined;
    if (output !== undefined) {
      const outputPath = artifactPath(a.dir, a.run, output);
      if (outputPath === undefined || !existsSync(outputPath) || sha256Digest(readFileSync(outputPath)) !== output) {
        reasons.push({
          code: "output-missing",
          detail: `receipt ${ref.id} output ${output} is absent or changed`,
          evidence: ref.id,
        });
      }
    }
    if (!nonempty(receipt.check) || !checks.has(receipt.check)) {
      reasons.push({
        code: "unknown-check",
        detail: `receipt ${ref.id} names unknown check ${String(receipt.check)}`,
        evidence: ref.id,
      });
    }
    const check = nonempty(receipt.check) ? checks.get(receipt.check) : undefined;
    const required = strings(check?.evidence_required) ?? [];
    const expectedRecipe = object(check?.recipe);
    const surfaceCheck = required.length > 0 || expectedRecipe !== undefined;
    if (surfaceCheck || buildSeats.size > 0) {
      const creator = object(receipt.created_by);
      if (creator?.role !== "verifier") {
        reasons.push({
          code: "self-verification",
          detail: `receipt ${ref.id} was created by ${String(creator?.role)}; an independent verifier seat is required`,
          evidence: ref.id,
        });
      }
      const recipe = object(receipt.recipe);
      if (surfaceCheck && (recipe?.id !== expectedRecipe?.id || recipe?.hash !== expectedRecipe?.hash)) {
        reasons.push({
          code: "recipe-mismatch",
          detail: `receipt ${ref.id} does not name recipe ${String(expectedRecipe?.id)} at ${String(expectedRecipe?.hash)}`,
          evidence: ref.id,
        });
      }
      const seat = object(receipt.verifier_seat);
      const seatId = nonempty(seat?.id) ? seat.id : undefined;
      if (seatId === undefined) {
        reasons.push({
          code: "self-verification",
          detail: `receipt ${ref.id} names no verifier seat; an independent verifier seat is required`,
          evidence: ref.id,
        });
      } else if (seatId === seat?.implementer_seat || buildSeats.has(seatId)) {
        reasons.push({
          code: "self-verification",
          detail: `receipt ${ref.id} was produced by implementer seat ${seatId}; an independent verifier seat is required`,
          evidence: ref.id,
        });
      }
      if (seatId !== undefined && seat?.isolation !== "runner-attested") {
        if (run.policy !== undefined)
          notes.push(
            `note: verifier seat ${seatId} on receipt ${ref.id} is host-unattested: worker-attested evidence, counted under the unattended policy, whose boundary is the declared run supervisor`,
          );
        else if (buildSeats.size > 0 || grantRecord !== undefined)
          reasons.push({
            code: "unattested-verifier",
            detail: `verifier seat ${seatId} is host-unattested; autonomous ship requires a runner attestation${grantRecord === undefined ? "" : ` (the run holds grant record ${grantRecord})`}`,
            evidence: ref.id,
          });
        else
          notes.push(
            `note: verifier seat ${seatId} on receipt ${ref.id} is host-unattested: worker-attested evidence, counted for guided ship only`,
          );
      }
    }
    for (const artifact of (Array.isArray(receipt.artifacts) ? receipt.artifacts : []).map(object)) {
      if (artifact === undefined || !nonempty(artifact.digest)) continue;
      const stored = artifactPath(a.dir, a.run, artifact.digest);
      if (stored === undefined || !existsSync(stored) || sha256Digest(readFileSync(stored)) !== artifact.digest) {
        reasons.push({
          code: "artifact-missing",
          detail: `receipt ${ref.id} artifact ${artifact.digest} is absent or changed`,
          evidence: ref.id,
        });
      }
    }
    const environment = object(receipt.environment)!;
    const expectedEnvironment = object((run as unknown as Record<string, unknown>).environment);
    if (!nonempty(environment.id) || (expectedEnvironment !== undefined && environment.id !== expectedEnvironment.id)) {
      reasons.push({
        code: "environment-mismatch",
        detail: `receipt ${ref.id} environment does not match the run`,
        evidence: ref.id,
      });
    }
    const valid = reasons.length === before;
    if (valid) validReceipts.push({ ref, receipt, required, check });
  }
  const superseded = new Set(
    validReceipts.flatMap(({ receipt: correction }) => {
      const target = object(correction.supersedes);
      if (target === undefined || (target.schema !== undefined && target.schema !== "verification")) return [];
      if (correction.status !== "passed" && correction.status !== "failed") return [];
      // Store refs bind the original bytes; artifact refs use the schema's canonical JSON hash.
      const original = validReceipts.find(
        ({ ref, receipt }) =>
          ref.id === target.id && (ref.hash === target.hash || artifactHash(receipt) === target.hash),
      );
      if (original === undefined || original.receipt.check !== correction.check) return [];
      const covered = strings(correction.supports) ?? [];
      return (strings(original.receipt.supports) ?? []).every((criterion) => covered.includes(criterion))
        ? [original.ref]
        : [];
    }),
  );
  for (const { ref, receipt, required, check } of validReceipts) {
    if (superseded.has(ref)) continue;
    for (const criterion of strings(receipt.supports) ?? []) {
      if (receipt.status === "passed") passed.add(criterion);
      if (receipt.status === "failed") failed.add(criterion);
      if (
        receipt.status === "passed" &&
        nonempty(receipt.evidence_kind) &&
        required.includes(receipt.evidence_kind) &&
        (strings(check?.supports) ?? []).includes(criterion)
      ) {
        const coverage = surfaceCoverage.get(criterion) ?? new Set<string>();
        coverage.add(receipt.evidence_kind);
        surfaceCoverage.set(criterion, coverage);
      }
    }
  }
  const admitted = validReceipts
    .values()
    .filter(({ ref, receipt }) => !superseded.has(ref) && receipt.status === "passed")
    .map(({ ref }) => ref)
    .toArray();
  if (classified.kind === "bound" && classified.binding.mode === "on") {
    const binding = classified.binding;
    const structuredChecks = binding.required_checks.filter((check) => check.structured_command !== undefined);
    for (const check of structuredChecks) {
      const attempts = validReceipts.filter(({ ref, receipt }) => !superseded.has(ref) && receipt.check === check.id);
      const results = attempts.map(({ ref, receipt }) => ({
        ref,
        refusal: buildSeats.has(String(object(receipt.verifier_seat)?.implementer_seat))
          ? structuredReceiptRefusal(a, run, binding, check, head, receipt)
          : "receipt does not name the recorded implementer seat",
      }));
      for (const { ref, refusal } of results) {
        if (refusal === undefined) continue;
        const at = admitted.indexOf(ref);
        if (at >= 0) admitted.splice(at, 1);
      }
      if (!results.some(({ refusal }) => refusal === undefined))
        reasons.push({
          code: "structured-obligation",
          detail: `check ${check.id} (${check.supports.join(", ")}): ${results.map(({ ref, refusal }) => `${ref.id}: ${refusal}`).join("; ") || "no current verification receipt"}`,
        });
    }
  }
  for (const criterion of criteria) {
    if (failed.has(criterion) && passed.has(criterion))
      reasons.push({
        code: "unstable",
        detail: `${criterion} has both failed and passed evidence at this head`,
        criterion,
      });
    else if (failed.has(criterion))
      reasons.push({ code: "failed", detail: `${criterion} has failed evidence at this head`, criterion });
    else if ((surfaces.get(criterion) ?? "none") !== "none" && (requiredKinds.get(criterion)?.size ?? 0) === 0)
      reasons.push({
        code: "surface-evidence",
        detail: `criterion ${criterion} declares ${surfaces.get(criterion) ?? "none"} surface, but no named check requires an evidence kind for it`,
        criterion,
      });
    else if ((requiredKinds.get(criterion)?.size ?? 0) > 0) {
      for (const kind of requiredKinds.get(criterion) ?? []) {
        if (surfaceCoverage.get(criterion)?.has(kind)) continue;
        reasons.push({
          code: "surface-evidence",
          detail: `criterion ${criterion} requires ${surfaces.get(criterion) ?? "none"} evidence ${kind}, but no current receipt at ${short(head)} carries that evidence kind`,
          criterion,
        });
      }
    } else if (!passed.has(criterion))
      reasons.push({ code: "uncovered", detail: `${criterion} has no passed evidence at this head`, criterion });
  }
  const binding = classified.kind === "bound" ? classified.binding : undefined;
  const observationRefs: ArtifactRef[] = [];
  if (classified.kind === "bound" && classified.binding.mode === "shadow") {
    const shadowBinding = classified.binding;
    for (const ref of current.flatMap((record) => (Array.isArray(record.retained) ? record.retained : []))) {
      const receipt = storedReceipt(a.dir, a.run, ref);
      const check = shadowBinding.required_checks.find(({ id }) => id === receipt?.check);
      if (receipt === undefined || check === undefined) continue;
      if (!observedChecks.has(check.id)) continue;
      observationRefs.push(ref);
      observations.push({
        check: check.id,
        receipt: ref.id,
        refusal: !boundTo(receipt, head)
          ? "observation is for a different snapshot"
          : structuredReceiptRefusal(a, run, shadowBinding, check, head, receipt),
      });
    }
  }
  for (const check of observedChecks)
    if (!observations.some((attempt) => attempt.check === check))
      observations.push({ check, refusal: "no current supervisor observation" });
  const reviewerContext: ReviewerContext = {
    observations,
    criteria: criterionRecords.map(({ id, text }) => ({ id, text })),
    ticket: run.ticket,
    baseline: run.base,
    policyBinding: binding?.binding_hash,
    obligations: binding?.required_checks.flatMap((check) =>
      check.structured_command === undefined
        ? []
        : [
            {
              id: check.id,
              definition: artifactHash(check),
              criteria: check.supports,
              required_results: check.structured_command.required_results,
              regression: check.structured_command.regression,
            },
          ],
    ),
    staleAttempts: readRecords(a.dir, a.run, "verify").flatMap((record) => {
      if (same(head, record.snapshot) || (record.evidence?.length ?? 0) === 0) return [];
      return [
        { revision: record.snapshot.revision, diff_hash: record.snapshot.diff_hash, receipts: record.evidence ?? [] },
      ];
    }),
  };
  return {
    outcome: reasons.length === 0 ? "allowed" : "refused",
    reasons,
    refs: [...refs, ...observationRefs],
    admitted,
    reviewerContext,
  };
}

/** The record a gate is current through: one at the head, else for a gate judged once the latest on the branch line. */
function countedRecord(
  a: CheckArgs,
  gate: Gate,
  head: Snapshot,
  fork: { base: string } | undefined,
): GateRecord | undefined {
  const records = readRecords(a.dir, a.run, gate).toSorted((x, y) => x.recorded_at.localeCompare(y.recorded_at));
  const atHead = records.filter((r) => same(r.snapshot, head) && r.verdict !== "changes-requested");
  if (atHead.length > 0) return atHead[atHead.length - 1];
  return EARLIER.has(gate)
    ? records.filter((r) => onBranchLine(a.project, r.snapshot, head.revision, fork)).at(-1)
    : undefined;
}

/**
 * The latest `review-delta` at `head` recorded at or after the counted `review-full`. A full review that is
 * itself current at the head — the same snapshot, and it did not request changes — does not consult a delta.
 */
function coveringDelta(dir: string, run: string, head: Snapshot, full: GateRecord): GateRecord | undefined {
  if (same(full.snapshot, head) && full.verdict !== "changes-requested") return undefined;
  return readRecords(dir, run, "review-delta")
    .filter((r) => same(r.snapshot, head) && r.recorded_at >= full.recorded_at)
    .toSorted((x, y) => x.recorded_at.localeCompare(y.recorded_at))
    .at(-1);
}

/**
 * Under the unattended policy, the covering delta supplements the full review's command evidence.
 * Both records must pass when `coveringDelta` returns a record.
 */
function commandRefusals(a: CheckArgs, gate: Gate, head: Snapshot, fork: { base: string } | undefined): string[] {
  const record = countedRecord(a, gate, head, fork);
  if (record === undefined) return [];
  const own = entryRefusals(a, gate, record);
  if (gate !== "review-full") return own;
  const delta = coveringDelta(a.dir, a.run, head, record);
  return delta === undefined ? own : [...own, ...entryRefusals(a, "review-delta", delta)];
}

/**
 * Under the unattended policy, the first counted record that names a supervisor other than `supervisor`. It reads
 * the record each gate is current through, and judges a full review's covering delta with `coveringDelta`, so a
 * superseded record cannot block and a covering one cannot slip by.
 */
function supervisorMismatch(a: CheckArgs, head: Snapshot, supervisor: string): string | undefined {
  for (const gate of a.gates) {
    const first = countedRecord(a, gate, head, undefined);
    const counted = [first];
    if (gate === "review-full" && first !== undefined) {
      const delta = coveringDelta(a.dir, a.run, head, first);
      if (delta !== undefined) counted.push(delta);
    }
    for (const record of counted) {
      const named = record?.policy?.supervisor;
      if (record !== undefined && named !== undefined && named !== supervisor)
        return `gate ${record.gate} was recorded under supervisor ${JSON.stringify(named)}, not ${JSON.stringify(supervisor)}`;
    }
  }
  return undefined;
}

/** Each argv's latest entry that failed: what a verify re-recorded under another seat must still answer for. */
function failingLatest(entries: CommandEntry[]): CommandEntry[] {
  const latest = new Map<string, CommandEntry>();
  for (const entry of entries) {
    const key = JSON.stringify(entry.argv);
    const prior = latest.get(key);
    if (prior === undefined || prior.finished_at <= entry.finished_at) latest.set(key, entry);
  }
  return [...latest.values()].filter((entry) => entry.exit_status !== 0);
}

/** Why one counted record's command entries are not passing evidence. */
function entryRefusals(a: CheckArgs, gate: Gate, record: GateRecord): string[] {
  const entries = record.commands ?? [];
  if (entries.length === 0) return [`refused: gate ${gate} has no evidence command (missing evidence)`];
  const out: string[] = [];
  const latest = new Map<string, CommandEntry>();
  for (const entry of entries) {
    const stored = artifactPath(a.dir, a.run, entry.output);
    if (stored === undefined || !existsSync(stored) || sha256Digest(readFileSync(stored)) !== entry.output)
      out.push(`refused: gate ${gate} evidence output ${entry.output} is absent or changed`);
    if (!same(entry.snapshot, record.snapshot))
      out.push(`refused: gate ${gate} evidence command ${JSON.stringify(entry.argv)} ran at another snapshot`);
    const key = JSON.stringify(entry.argv);
    const prior = latest.get(key);
    if (prior === undefined || prior.finished_at <= entry.finished_at) latest.set(key, entry);
  }
  const protectedStore = isolatedEvidenceStore(a.dir);
  for (const entry of latest.values()) {
    if (protectedStore && entry.builtin === undefined && entry.isolation !== "protected-bubblewrap")
      out.push(`refused: gate ${gate} has no isolated command provenance; replay it inside protected state`);
    if (entry.exit_status !== 0)
      out.push(`refused: gate ${gate} failed evidence: ${JSON.stringify(entry.argv)} exited ${entry.exit_status}`);
  }
  return out;
}

function exportReviewerEvidence(
  a: CheckArgs,
  decision: DecisionRecord,
  directory: string,
  context: ReviewerContext = { criteria: [] },
  ledgerPath?: string,
  proofPath?: string,
): void {
  let reviewLedger: ReviewerEvidenceInput["reviewLedger"];
  if (ledgerPath !== undefined) {
    const placed = outsideRepo(a.project, ledgerPath, "review ledger");
    if (!placed.ok) throw new Error(placed.reason);
    const ledger = readLedger(placed.real);
    const bytes = readFileSync(placed.real);
    const state = fold(ledger.events, DEFAULT_POLICY);
    if (ledger.torn > 0 || ledger.unterminated || sha256Digest(bytes) !== ledger.sha256 || state.problems.length > 0)
      throw new Error("review ledger is incomplete, invalid or changed while being read");
    if (state.open !== null || state.covered_head !== decision.head.revision || decision.head.diff_hash !== EMPTY_DIFF)
      throw new Error("review ledger does not cover the exact clean candidate");
    reviewLedger = {
      sha256: ledger.sha256,
      bytes,
      closures: state.rows.flatMap((row) => {
        const basis = row.closure_basis;
        return basis?.head === decision.head.revision ? [{ finding: row.id, basis }] : [];
      }),
    };
  }
  let formalPilot: ReviewerEvidenceInput["formalPilot"];
  if (proofPath !== undefined) {
    const loaded = readOutsideRepo(a.project, proofPath, "formal pilot record");
    if (!loaded.ok) throw new Error(loaded.reason);
    const proof = object(loaded.value);
    if (
      proof?.schema !== "agent-kit-admission-model-pilot" ||
      proof.schema_version !== 1 ||
      proof.scope !== "bounded model only" ||
      (proof.completed !== true && proof.completed !== false)
    )
      throw new Error("formal pilot record does not match the version 1 envelope");
    const agreement = object(proof.implementation_replay)?.matches_model;
    formalPilot = {
      bytes: loaded.bytes,
      completed: proof.completed,
      implementationMatches: agreement === true || agreement === false ? agreement : undefined,
    };
  }
  writeReviewerEvidence(directory, {
    ...context,
    decision,
    reviewLedger,
    formalPilot,
    entrypoint: process.argv[1],
    readArtifact: (hash) => {
      const path = artifactPath(a.dir, a.run, hash);
      if (path === undefined) return undefined;
      try {
        return readFileSync(path);
      } catch {
        return undefined;
      }
    },
    describeReceipt: (ref) => {
      const receipt = storedReceipt(a.dir, a.run, ref);
      if (receipt === undefined || receipt.id !== ref.id || receipt.run_id !== decision.run_id) return undefined;
      const source = object(receipt.source_revision);
      const subject =
        nonempty(source?.revision) && nonempty(source.diff_hash)
          ? { revision: source.revision, diff_hash: source.diff_hash }
          : undefined;
      const artifacts = (Array.isArray(receipt.artifacts) ? receipt.artifacts : []).flatMap((entry) => {
        const artifact = object(entry);
        if (!nonempty(artifact?.digest)) return [];
        return [
          {
            digest: artifact.digest,
            kind:
              artifact.path === "baseline-result.json"
                ? "baseline-result"
                : artifact.path === "baseline-output.log"
                  ? "baseline-log"
                  : artifact.path === "result.json"
                    ? "result"
                    : nonempty(artifact.kind)
                      ? artifact.kind
                      : "artifact",
            extension: nonempty(artifact.path) ? /\.([a-z0-9]+)$/i.exec(artifact.path)?.[1]?.toLowerCase() : undefined,
          },
        ];
      });
      if (nonempty(receipt.output_digest) && !artifacts.some(({ digest }) => digest === receipt.output_digest))
        artifacts.push({ kind: "log", digest: receipt.output_digest, extension: "log" });
      const provenance = object(receipt.verifier_seat)?.isolation;
      const disagreement = object(receipt.exit_disagreement)?.output_reports;
      const exitStatus = receipt.exit_status;
      const attestation = runnerReceiptAttestation(a, receipt);
      const baseline = object(attestation?.observed.regression_baseline);
      const baselineOutcome = object(baseline?.outcome);
      return {
        baseline:
          nonempty(baseline?.revision) && nonempty(baselineOutcome?.status)
            ? {
                revision: baseline.revision,
                status: baselineOutcome.status,
                exit_status: Number(baseline.exit_status),
                reason: nonempty(baselineOutcome.reason) ? baselineOutcome.reason : undefined,
              }
            : undefined,
        check: nonempty(receipt.check) ? receipt.check : undefined,
        supports: strings(receipt.supports) ?? [],
        status: nonempty(receipt.status) ? receipt.status : undefined,
        exit_status: Number.isInteger(exitStatus) ? Number(exitStatus) : undefined,
        reason: nonempty(receipt.reason) ? receipt.reason : nonempty(disagreement) ? disagreement : undefined,
        provenance: nonempty(attestation?.observed.provenance)
          ? attestation.observed.provenance
          : nonempty(provenance)
            ? provenance
            : "unspecified",
        subject,
        artifacts,
        attestation,
      };
    },
  });
}

function writeDecision(a: CheckArgs, decision: DecisionRecord): string {
  const base = join(a.dir, safeRunId(a.run), "decisions", `${decision.decided_at}-ship`);
  let path = `${base}.json`;
  for (let suffix = 1; existsSync(path); suffix += 1) path = `${base}-${suffix}.json`;
  atomicJson(path, decision);
  return path;
}

/**
 * Whether ship-preflight for the opened run is judged on evidence. False only where the check
 * cannot be the boundary: the run has no task-bound record, or its stored ticket — verified
 * against the recorded hash — declares neither acceptance criteria nor named verification, the
 * minimal-ticket route (a bypass span, a fixture). A ticket that is absent, altered, malformed
 * or half-declared cannot be confirmed minimal, so it is judged and the check names why.
 */
function ticketDeclaresEvidence(dir: string, run: string, record: RunRecord | undefined): boolean {
  if (record === undefined) return false;
  const path = artifactPath(dir, run, record.ticket.hash);
  if (path === undefined || !existsSync(path)) return true;
  const bytes = readFileSync(path);
  if (sha256Digest(bytes) !== record.ticket.hash) return true;
  let ticket: ReturnType<typeof object>;
  try {
    ticket = object(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return true;
  }
  return ticket === undefined || declaresEvidence(ticket);
}

export function checkGates(a: CheckArgs): CheckResult {
  let head = a.head;
  if (head === undefined) {
    const live = takeSnapshot(a.project);
    if (typeof live === "string") return { ok: false, refusals: [`refused: ${live}`], notes: [] };
    head = live;
  }
  const refusals: string[] = [];
  const notes: string[] = [];
  const stale = (g: Gate, why: string) => refusals.push(`refused: gate ${g} has no current evidence (${why})`);
  const bound =
    a.forkBound === true && a.gates.some((g) => EARLIER.has(g)) ? forkPoint(a.project, head.revision) : undefined;
  if (bound !== undefined && "error" in bound)
    return {
      ok: false,
      refusals: [`refused: cannot find where this branch left the default branch: ${bound.error}`],
      notes: [],
    };
  const fork = bound;

  for (const gate of a.gates) {
    const records = readRecords(a.dir, a.run, gate).sort((x, y) => x.recorded_at.localeCompare(y.recorded_at));
    if (records.length === 0) {
      stale(gate, `no record for run ${a.run} in ${a.dir}`);
      continue;
    }
    if (records.some((r) => same(r.snapshot, head) && r.verdict !== "changes-requested")) continue;

    if (EARLIER.has(gate)) {
      const onLine = records.filter((r) => onBranchLine(a.project, r.snapshot, head.revision, fork));
      if (onLine.length === 0) {
        const since = fork === undefined ? "" : ` since it left ${fork.branch} at ${fork.base.slice(0, 12)}`;
        stale(gate, `every record is for a revision that is not an ancestor of ${short(head)}${since}`);
        continue;
      }
      const counted = onLine[onLine.length - 1]!;
      if (a.forkBound === true && fork !== undefined) {
        const forkTime = gitMustPrint(a.project, ["show", "-s", "--format=%ct", fork.base]);
        const recorded = Date.parse(counted.recorded_at);
        if (forkTime.code !== 0)
          notes.push(`note: cannot tell whether ${gate} for run ${a.run} predates ${fork.branch} (${forkTime.stderr})`);
        else if (Number.isFinite(recorded) && Math.floor(recorded / 1000) <= Number(forkTime.text)) {
          notes.push(
            `note: ${gate} for run ${a.run} was recorded before this branch last took ${fork.branch} (${fork.base.slice(0, 12)}); if this branch was reused for a new task, open a new run`,
          );
        }
      }
      if (gate !== "review-full") continue;
      // review-full on an earlier head, or one that requested changes, stands once a delta review
      // recorded at or after it covers this head.
      const deltas = readRecords(a.dir, a.run, "review-delta");
      if (deltas.some((r) => same(r.snapshot, head) && r.recorded_at >= counted.recorded_at)) continue;
      const verdict = counted.verdict === "changes-requested" ? ", which requested changes," : "";
      stale(
        gate,
        `the full review is for ${short(counted.snapshot)}${verdict} and no review-delta covers ${short(head)} at or after it`,
      );
      continue;
    }
    const latest = records[records.length - 1]!;
    stale(gate, `the latest record is for ${short(latest.snapshot)}, the head is ${short(head)}`);
  }
  const currentVerify = readRecords(a.dir, a.run, "verify").filter((record) => same(record.snapshot, head));
  if (
    currentVerify.some((record) => record.schema_version === 1) &&
    !currentVerify.some((record) => record.schema_version === 2)
  ) {
    notes.push("note: v1 marker, no evidence references: history, not proof");
  }

  const policy = readRunRecord(a.dir, a.run)?.policy;
  if (policy !== undefined) for (const gate of a.gates) refusals.push(...commandRefusals(a, gate, head, fork));
  const strengthened = a.evidence === true || readRunRecord(a.dir, a.run) !== undefined || runnerOwnedEvidence(a.dir);
  if (!strengthened) return { ok: refusals.length === 0, head, refusals, notes: refusals.length === 0 ? notes : [] };

  const judged = evaluateEvidence(a, head, notes);
  const phaseReasons: DecisionReason[] = refusals.map((detail) => ({ code: "phase", detail }));
  for (const gate of policy === undefined ? PRE_SHIP_GATES : UNATTENDED_PRE_SHIP_GATES) {
    if (!a.gates.includes(gate)) {
      const detail = `ship decision did not check required gate ${gate}`;
      phaseReasons.push({ code: "phase", detail });
      refusals.push(`refused: ${detail}`);
    }
  }
  const outcome = phaseReasons.length > 0 ? "refused" : judged.outcome;
  const reasons = [...phaseReasons, ...judged.reasons];
  const phase = a.gates.flatMap((gate) =>
    readRecords(a.dir, a.run, gate).map((record) => recordPath(a.dir, a.run, record)),
  );
  const decision: DecisionRecord = {
    run_id: a.run,
    transition: "ship",
    head,
    outcome,
    reasons,
    inputs: { phase, evidence: judged.refs },
    trust: "worker-attested",
    decided_at: (a.now ?? (() => new Date()))().toISOString(),
  };
  if (judged.admitted !== undefined) decision.inputs.admitted = judged.admitted;
  if (policy !== undefined) decision.policy = policy;
  const decisionPath = writeDecision(a, decision);
  const directRefusal = new Set(["surface-evidence", "self-verification", "unattested-verifier"]);
  for (const reason of judged.reasons.filter((r) => r.code !== "coverage-limit"))
    refusals.push(
      directRefusal.has(reason.code)
        ? `refused: ${reason.detail}`
        : `refused: evidence ${reason.code}: ${reason.detail}`,
    );
  return {
    ok: outcome === "allowed",
    head,
    refusals,
    notes: outcome === "allowed" ? notes : [],
    decision,
    decisionPath,
    reviewerContext: judged.reviewerContext,
  };
}

/** Runner checkpoints already own phase sequencing. Reuse the lifecycle predicate for their structured receipts. */
export function structuredShipEvidenceRefusal(dir: string, run: string, project: string): string | undefined {
  const head = takeSnapshot(project);
  if (!isSnapshot(head)) return head;
  const childrenDir = join(dir, "runs");
  const parent = readRunRecord(dir, run);
  const hasUnattendedChild =
    existsSync(childrenDir) &&
    readdirSync(childrenDir).some((id) => {
      const child = readRunRecord(dir, id);
      return child?.binding_run_id === run && child.policy?.name === "unattended";
    });
  if (hasUnattendedChild && parent?.binding_run_id === undefined) {
    const branch = gitMustPrint(project, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const pointer = branch.code === 0 ? pointerRun(dir, branch.text) : undefined;
    const child = pointer?.run === undefined ? undefined : readRunRecord(dir, pointer.run);
    if (
      child?.policy?.name !== "unattended" ||
      child.binding_run_id !== run ||
      !validatedBoundParent(child, dir, project) ||
      parent?.ticket.hash !== child.ticket.hash
    )
      return "current branch has no canonical unattended child for this protected run and ticket";
    if (
      parent === undefined ||
      (child.base !== parent.base && !isAncestor(project, parent.base, child.base)) ||
      (child.base !== head.revision && !isAncestor(project, child.base, head.revision))
    )
      return "canonical unattended child is outside the protected run's revision lineage";
    const stamp = child.supervisor;
    if (stamp === undefined) return "canonical unattended child has no supervisor declaration stamp";
    const location = outsideRepo(project, stamp.declaration_path, "unattended child supervisor declaration");
    const state = realpathSync(dirname(dir));
    if (!location.ok || !location.real.startsWith(state + sep))
      return "canonical unattended child declaration must be inside supervisor state";
    const declaration = loadDeclaration(project, {
      [DECLARATION_ENV]: location.real,
      AK_LIFECYCLE_SUPERVISOR: stamp.name,
    });
    if (declaration.state !== "valid" || declaration.digest !== stamp.declaration_digest)
      return "canonical unattended child supervisor declaration is unavailable or changed";
    const childArgs = { dir, run: child.run_id, project, gates: UNATTENDED_PRE_SHIP_GATES };
    const mismatch = supervisorMismatch(childArgs, head, stamp.name);
    if (mismatch !== undefined) return mismatch;
    const checked = checkGates(childArgs);
    return checked.ok ? undefined : checked.refusals.join("; ");
  }
  const judged = evaluateEvidence({ dir, run, project, gates: PRE_SHIP_GATES }, head, []);
  if (judged.outcome === "allowed") return undefined;
  return judged.reasons.map(({ detail }) => detail).join("; ") || "structured evidence is unavailable";
}

// ── the command ──────────────────────────────────────────────────────────────

// ── bypass ───────────────────────────────────────────────────────────────────

/**
 * A bypass grant (docs/decisions/0008-bypass-start-grant.md): a supervisor-held file that stands in for
 * the typed command of the lifecycle's human-started phases for one task, so a worker starts them
 * without a human typing each one. It starts phases and nothing else. Every approval inside a phase
 * still stops with needs-decision for the supervisor, and merge and deploy are never on it.
 *
 * The grant is only as strong as where it lives. `grant` refuses to write it inside the repository's
 * worktree or git directory and refuses to run from a checkout of that repository, and `check` refuses
 * a file that is not the one `grant` registered, by real path and sha256, in a ledger under the
 * account's home directory. A same-user process that runs `grant` from elsewhere still passes; that
 * boundary is the host's write isolation, not this file's.
 */
export const BYPASS_PHASES = [
  "super-align",
  "super-bound",
  "super-review:full",
  "super-review:readiness",
  "super-ship",
] as const;
export type BypassPhase = (typeof BYPASS_PHASES)[number];
const isBypassPhase = (p: string): p is BypassPhase => BYPASS_PHASES.some((phase) => phase === p);

/** The gates a bypassed phase leaves, and the phase each one needs the grant to cover. */
const BYPASS_GATE_PHASE: Partial<Record<Gate, BypassPhase>> = {
  "review-full": "super-review:full",
  "review-readiness": "super-review:readiness",
  "ship-preflight": "super-ship",
};

/** No grant may outlive 12 hours, whatever `--hours` asks for; it is also the default. */
const BYPASS_MAX_HOURS = 12;

export interface BypassGrant {
  schema: "bypass-grant";
  schema_version: 1;
  grant_id: string;
  task_id: string;
  /** The real path of the git common directory of the repository the grant is for. */
  repo: string;
  /** The real path of the task's own worktree; only a check from inside it passes. */
  worktree: string;
  authorized_by: string;
  reason: string;
  covers: BypassPhase[];
  /** Start only: who answers every approval inside a bypassed phase. */
  approvals: "supervisor";
  created_at: string;
  expires_at: string;
  /** Who ran `grant`, for audit. A same-user process can write any of it; it separates accidents, not adversaries. */
  issued: BypassIssuer;
}

export interface BypassIssuer {
  cwd: string;
  host: string;
  /** The Firstmate home `--out` lies in, or null when it lies in none. */
  supervisor_home: string | null;
}

export interface BypassAttribution {
  mode: "bypass";
  grant_id: string;
  grant: string;
  grant_sha256: string;
  authorized_by: string;
  task_id: string;
  /** The real path of the task's worktree the grant is bound to. */
  worktree: string;
  /** The grant the phase started under, when a fresh grant for the same task continues it. */
  superseded_grant_id?: string;
}

/** A typed record of a phase that started under a grant: the bypass ends there, and the record says which. */
export interface TypedAfterBypass {
  mode: "explicit";
  superseded_grant_id: string;
}

export type GateAuthority = BypassAttribution | TypedAfterBypass;

interface BypassLedgerRecord {
  grant_id: string;
  grant_path: string;
  grant_sha256: string;
  issued: BypassIssuer;
}

/** Resolved from the account's home directory, never from `HOME` or another variable a worker could set. */
export function defaultBypassLedger(): string {
  return join(userInfo().homedir, ".agent-kit", "bypass");
}

/** A Firstmate home holds `data/`, `state/` and `projects/`; this is the nearest one containing `path`, if any. */
function firstmateHome(path: string): string | undefined {
  for (let dir = path; ; dir = dirname(dir)) {
    if (["data", "state", "projects"].every((sub) => existsSync(join(dir, sub)))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/** The real path of the worktree containing `dir`, or the failed git call that would have named it. */
function worktreeOf(dir: string): { path: string } | { error: string } {
  const top = gitMustPrint(dir, ["rev-parse", "--show-toplevel"]);
  return top.code === 0 ? { path: realNative(top.text) } : { error: top.stderr };
}

/** The repository's identity and the places a worker in it can write: its git directory and every worktree. */
function repoOf(project: string): { common: string; writable: string[] } | { error: string } {
  const common = gitMustPrint(project, ["rev-parse", "--git-common-dir"]);
  // A checkout always lists at least its own worktree; a silent empty list would drop every
  // worktree from the writable set this returns.
  const trees = gitMustPrint(project, ["worktree", "list", "--porcelain"]);
  if (common.code !== 0) return { error: common.stderr };
  if (trees.code !== 0) return { error: trees.stderr };
  const real = realNative(isAbsolute(common.text) ? common.text : join(project, common.text));
  const worktrees = trees.text
    .split("\n")
    .flatMap((line) => (line.startsWith("worktree ") ? [realNative(line.slice(9))] : []));
  return { common: real, writable: [real, ...worktrees] };
}

// Bypass grants and supervisor files share `realNative` and `containedIn`: spelling, on-disk case, symlink targets, and directory identity.

/** Walk up from `start` to the directory that holds a `.git` entry. Does not ask git, so `core.worktree` cannot redirect it. */
function workTreeHoldingGit(start: string): string {
  let dir = realNative(start);
  for (;;) {
    try {
      lstatSync(join(dir, ".git"));
      return dir;
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return dir;
      dir = parent;
    }
  }
}

/** Bind the work tree to the directory that holds `.git`, so `core.worktree` cannot point git at another tree. */
function boundWorkTreeEnv(project: string): NodeJS.ProcessEnv {
  return { GIT_WORK_TREE: workTreeHoldingGit(project) };
}

/** Git's stdout for `args` in `dir` under the trusted git whitelist, or undefined when git refuses. */
function placeGit(dir: string, args: readonly string[]): string | undefined {
  const run = git(dir, args);
  return run.code === 0 ? run.text : undefined;
}

/** Maximum symlink hops followed by `realNative` and `containedIn` before falling back to the path reached. */
const LINK_HOPS = 40;

/**
 * The real path in the on-disk letter case, which Node's JavaScript `realpathSync` does not return on a
 * case-insensitive volume. For a dangling link, resolve its target one segment at a time from the physical
 * parent, resolving each prefix before a `..` so that every `..` follows the same directory as the filesystem.
 * Preserve any missing tail.
 */
const realNative = (path: string, hops = { left: LINK_HOPS }): string => {
  let at = resolve(path);
  for (;;) {
    try {
      return realpathSync.native(at);
    } catch {
      // A dangling link can still name a future write destination.
    }
    try {
      if (!lstatSync(at).isSymbolicLink()) break;
      if (hops.left <= 0) break;
      hops.left--;
      const linked = readlinkSync(at);
      const root = parse(linked).root;
      let base = root === "" ? realNative(dirname(at), hops) : resolve(root);
      for (const seg of linked.slice(root.length).split(sep === "/" ? "/" : /[\\/]/)) {
        if (seg === "" || seg === ".") continue;
        base = seg === ".." ? dirname(realNative(base, hops)) : join(base, seg);
      }
      at = base;
    } catch {
      break;
    }
  }
  return dirname(at) === at ? at : join(realNative(dirname(at), hops), basename(at));
};

/** True when `path` is `dir` or a child of it by spelling. A segment that only starts with `..` is a child. */
const spellingInside = (path: string, dir: string): boolean => {
  const rel = relative(dir, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const directoryIdentity = (path: string): { dev: number; ino: number } | undefined => {
  try {
    const st = statSync(path);
    return st.isDirectory() ? { dev: st.dev, ino: st.ino } : undefined;
  } catch {
    return undefined;
  }
};

const directoryContains = (target: string, dir: string, root: { dev: number; ino: number } | undefined): boolean => {
  if (spellingInside(target, dir)) return true;
  if (root === undefined) return false;
  let cursor = target;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return false;
    cursor = parent;
  }
  for (;;) {
    const id = directoryIdentity(cursor);
    if (id !== undefined && id.dev === root.dev && id.ino === root.ino) return spellingInside(target, cursor);
    const parent = dirname(cursor);
    if (parent === cursor) return false;
    cursor = parent;
  }
};

const splitSegments = (path: string, rootLen: number): string[] =>
  path
    .slice(rootLen)
    .split(sep === "/" ? "/" : /[\\/]/)
    .filter((seg) => seg !== "" && seg !== ".");

const readSymlinkTarget = (path: string): string | undefined => {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined;
  } catch {
    return undefined;
  }
};

const matchesDir = (candidate: string, dir: string, root: { dev: number; ino: number } | undefined): boolean => {
  if (spellingInside(candidate, dir)) return true;
  if (root === undefined) return false;
  const id = directoryIdentity(candidate);
  return id !== undefined && id.dev === root.dev && id.ino === root.ino;
};

const isVolfsSpelling = (resolved: string): boolean => {
  const lower = resolved.toLowerCase();
  return lower === "/.vol" || lower.startsWith("/.vol/");
};

const volfsRefusal = (label: string): string => `${label} uses a macOS volfs (/.vol) path, which is not permitted`;

/**
 * True when `path` is a macOS volfs (`/.vol`) spelling or traverses a symlink into `/.vol`.
 * Node's `realpathSync` / `realpathSync.native` return ENOENT for `/.vol` paths, so volfs
 * spellings cannot be canonicalized reliably across runtimes and are refused outright.
 */
export const isVolfsPath = (path: string): boolean => {
  const resolved = resolve(path);
  if (isVolfsSpelling(resolved)) return true;

  const startRoot = parse(resolved).root;
  let cur = startRoot;
  const pending = splitSegments(resolved, startRoot.length).toReversed();
  let hops = LINK_HOPS;

  while (pending.length > 0) {
    const seg = pending.pop();
    if (seg === undefined) break;
    if (seg === "..") {
      cur = dirname(cur);
      if (isVolfsSpelling(cur)) return true;
      continue;
    }
    cur = join(cur, seg);
    if (isVolfsSpelling(cur)) return true;
    const linked = readSymlinkTarget(cur);
    if (linked === undefined) continue;
    if (hops <= 0) break;
    hops--;
    const linkRoot = parse(linked).root;
    const linkSegs = splitSegments(linked, linkRoot.length);
    for (let i = linkSegs.length - 1; i >= 0; i--) {
      const next = linkSegs[i];
      if (next !== undefined) pending.push(next);
    }
    cur = linkRoot === "" ? dirname(cur) : resolve(linkRoot);
    if (isVolfsSpelling(cur)) return true;
  }

  while (pending.length > 0) {
    const seg = pending.pop();
    if (seg === undefined) break;
    cur = seg === ".." ? dirname(cur) : join(cur, seg);
    if (isVolfsSpelling(cur)) return true;
  }
  return false;
};

/**
 * Whether `path` is `dir` or below it. Spelling is one name of a directory; symlinks along `path` are
 * walked one hop at a time so any intermediate or final target inside `dir` (by spelling or directory
 * identity) counts. Fails closed (`true`) when `path` or `dir` uses or traverses a macOS volfs (`/.vol`)
 * path; callers that permit only paths inside a root must refuse `isVolfsPath` directly.
 */
export const containedIn = (path: string, dir: string): boolean => {
  const resolved = resolve(path);
  if (isVolfsSpelling(resolved) || isVolfsPath(dir)) return true;
  if (spellingInside(resolved, dir)) return true;
  const root = directoryIdentity(dir);
  if (directoryContains(resolved, dir, root)) return true;

  const startRoot = parse(resolved).root;
  let cur = startRoot;
  const pending = splitSegments(resolved, startRoot.length).toReversed();
  let hops = LINK_HOPS;

  while (pending.length > 0) {
    const seg = pending.pop();
    if (seg === undefined) break;
    if (seg === "..") {
      cur = dirname(cur);
      if (isVolfsSpelling(cur) || matchesDir(cur, dir, root)) return true;
      continue;
    }
    cur = join(cur, seg);
    if (isVolfsSpelling(cur) || matchesDir(cur, dir, root)) return true;
    const linked = readSymlinkTarget(cur);
    if (linked === undefined) continue;
    if (hops <= 0) break;
    hops--;
    const linkRoot = parse(linked).root;
    const linkSegs = splitSegments(linked, linkRoot.length);
    for (let i = linkSegs.length - 1; i >= 0; i--) {
      const next = linkSegs[i];
      if (next !== undefined) pending.push(next);
    }
    cur = linkRoot === "" ? dirname(cur) : resolve(linkRoot);
    if (isVolfsSpelling(cur) || matchesDir(cur, dir, root)) return true;
  }

  while (pending.length > 0) {
    const seg = pending.pop();
    if (seg === undefined) break;
    cur = seg === ".." ? dirname(cur) : join(cur, seg);
    if (isVolfsSpelling(cur)) return true;
  }
  if (directoryContains(cur, dir, root)) return true;
  const finalReal = realNative(cur);
  if (isVolfsSpelling(finalReal)) return true;
  return finalReal !== cur && directoryContains(finalReal, dir, root);
};

/**
 * One repository's git directory, work tree and the places a worker in it can write: its git directory and every
 * worktree. `gitDir` names the repository; without it git finds the repository that holds `dir`.
 */
function checkoutPlaces(
  dir: string,
  gitDir?: string,
): { common: string; top: string | undefined; writable: string[] } | undefined {
  const named = gitDir === undefined ? [] : [`--git-dir=${gitDir}`];
  const common = placeGit(dir, [...named, "rev-parse", "--git-common-dir"]);
  const trees = placeGit(dir, [...named, "worktree", "list", "--porcelain"]);
  if (common === undefined || trees === undefined || common === "") return undefined;
  const top = placeGit(dir, [...named, "rev-parse", "--show-toplevel"]);
  const worktrees = trees.split("\n").flatMap((line) => (line.startsWith("worktree ") ? [line.slice(9)] : []));
  const realCommon = realNative(isAbsolute(common) ? common : join(dir, common));
  return {
    common: realCommon,
    top: top === undefined || top === "" ? undefined : realNative(top),
    writable: [realCommon, ...worktrees.map((tree) => realNative(tree))],
  };
}

/** A place a supervisor file must stay out of, and the toplevel of the enclosing repository it belongs to, if any. */
interface WritablePlace {
  path: string;
  enclosing?: string;
}

/** A repository's toplevel as a list: empty when git reports none, as for a bare repository. */
const tops = (found: { top: string | undefined }): string[] => (found.top === undefined ? [] : [found.top]);

/**
 * Every place a worker could write that a supervisor file must stay out of: the project's own directory and
 * toplevel, its git directory and worktrees, and every directory from the project's real path up to the root that
 * holds a `.git` entry, with that repository's git directory, toplevel and worktrees. So a repository nested in a
 * worktree cannot hide the worktree, whatever git reports for the nest. Refused when `project` is not a git
 * repository, or when a `.git` entry on the way up is not a repository git can read.
 */
function supervisorWritable(project: string): { ok: true; places: WritablePlace[] } | { ok: false; reason: string } {
  const own = checkoutPlaces(project);
  if (own === undefined) return { ok: false, reason: `${project} is not a git repository` };
  const real = realNative(project);
  const places: WritablePlace[] = [...own.writable, real, ...tops(own)].map((path) => ({ path }));
  for (let dir = real; ; dir = dirname(dir)) {
    const entry = join(dir, ".git");
    if (lstatSync(entry, { throwIfNoEntry: false }) !== undefined) {
      const found = checkoutPlaces(dir, entry);
      if (found === undefined) return { ok: false, reason: `${entry} is not a repository git can read` };
      const enclosing = found.common === own.common ? undefined : (found.top ?? dir);
      for (const path of [dir, ...found.writable, ...tops(found)])
        places.push(enclosing === undefined ? { path } : { path, enclosing });
    }
    if (dirname(dir) === dir) return { ok: true, places };
  }
}

/** A file a supervisor supplies must sit where a worker in the repository cannot write it. */
function outsideRepo(
  project: string,
  path: string,
  what: string,
): { ok: true; real: string } | { ok: false; reason: string } {
  if (isVolfsPath(project))
    return { ok: false, reason: `${what} cannot be placed outside the repository: ${volfsRefusal(project)}` };
  if (isVolfsPath(path)) return { ok: false, reason: volfsRefusal(`${what} ${path}`) };
  const writable = supervisorWritable(project);
  if (!writable.ok) return { ok: false, reason: `${what} cannot be placed outside the repository: ${writable.reason}` };
  let real: string;
  try {
    real = realNative(path);
  } catch {
    return { ok: false, reason: `${what} ${path} cannot be read` };
  }
  const held = writable.places.filter((place) => containedIn(path, place.path));
  if (held.length === 0) return { ok: true, real };
  // The project's own repository names the refusal whenever it holds the file; an enclosing one only otherwise.
  const enclosing = held.every((place) => place.enclosing !== undefined) ? held[0]?.enclosing : undefined;
  return {
    ok: false,
    reason:
      enclosing === undefined
        ? `${what} ${path} is inside the repository; it must be outside the repository, where a worker cannot write it`
        : `${what} ${path} is inside ${enclosing}, a repository that encloses the project; it must be outside the repository and every repository that encloses it, where a worker cannot write it`,
  };
}

/** A supervisor file read from outside the repository: placed, read and parsed, each refusal naming `what`. */
function readOutsideRepo(
  project: string,
  path: string,
  what: string,
): { ok: true; real: string; bytes: Buffer; value: Json } | { ok: false; reason: string } {
  const placed = outsideRepo(project, path, what);
  if (!placed.ok) return placed;
  let bytes: Buffer;
  try {
    bytes = readFileSync(placed.real);
  } catch {
    return { ok: false, reason: `${what} ${path} cannot be read` };
  }
  const value = parseJson(bytes.toString("utf8"));
  if (value === undefined) return { ok: false, reason: `${what} ${path} is not valid JSON` };
  return { ok: true, real: placed.real, bytes, value };
}

type LoadedDeclaration =
  | { state: "valid"; supervisor: string; path: string; digest: string }
  | { state: "invalid" | "absent"; reason: string };

/**
 * The supervisor declaration named by the environment: a name that matches `SUPERVISOR_PATTERN` untrimmed, and a
 * file that is set, absolute, outside the repository, readable, JSON and valid.
 */
export function loadDeclaration(project: string, env: NodeJS.ProcessEnv = process.env): LoadedDeclaration {
  const name = env[SUPERVISOR_ENV];
  const raw = env[DECLARATION_ENV] ?? "";
  if (name !== undefined && !SUPERVISOR_PATTERN.test(name))
    return { state: "invalid", reason: `${SUPERVISOR_ENV} must match ${SUPERVISOR_PATTERN.source}` };
  if (raw === "") return { state: "absent", reason: `${DECLARATION_ENV} is not set` };
  if (name === undefined) return { state: "invalid", reason: `${SUPERVISOR_ENV} is not set` };
  if (!isAbsolute(raw)) return { state: "invalid", reason: `${DECLARATION_ENV} must be an absolute path` };
  const read = readOutsideRepo(project, raw, DECLARATION_ENV);
  if (!read.ok) return { state: "invalid", reason: read.reason };
  const failures = declarationFailures(read.value, name);
  if (failures.length > 0) return { state: "invalid", reason: `${DECLARATION_ENV} ${raw}: ${failures.join("; ")}` };
  return { state: "valid", supervisor: name, path: read.real, digest: sha256Digest(read.bytes) };
}

/** A gate record is worker-written, so its attribution is a claim; the use record and the grant are what a reviewer checks. */
const bypassWellFormed = (authority: GateRecord["authority"]): boolean =>
  authority === undefined || authority?.mode === "bypass" || authority?.mode === "explicit";

const bypassUsePath = (dir: string, run: string, phase: BypassPhase): string =>
  join(dir, safeRunId(run), "bypass", `${phase.replace(":", "-")}.json`);

/** Every grant a typed record ended in this phase of the run; none of them starts it again. */
const endedGrants = (started: ReturnType<typeof readObject>): string[] => strings(started?.ended_grant_ids) ?? [];

/** Every grant that has held the phase in this run, the one in force included. */
const heldGrants = (started: ReturnType<typeof readObject>): string[] => [
  ...new Set([
    ...(strings(started?.held_grant_ids) ?? []),
    ...(strings([started?.superseded_grant_id]) ?? []),
    ...(strings([started?.grant_id]) ?? []),
  ]),
];

/** The run's use record for a phase. */
const useRecord = (
  authority: GateAuthority | undefined,
  phase: string | null,
  run: string,
  at: string,
  started: ReturnType<typeof readObject>,
) => ({
  ...authority,
  phase,
  run_id: run,
  checked_at: at,
  ended_grant_ids: endedGrants(started),
  held_grant_ids: [...new Set([...heldGrants(started), ...(authority?.mode === "bypass" ? [authority.grant_id] : [])])],
});

/**
 * Who continues a phase that started under a grant: a fresh grant for the same task and worktree, which
 * names the grant it supersedes, or a typed record without `--bypass`, which ends the bypass and names it.
 */
function continueBypass(
  started: ReturnType<typeof readObject>,
  bypass: BypassAttribution | undefined,
  what: string,
): { ok: true; authority: GateAuthority | undefined } | { ok: false; reason: string } {
  if (started === undefined) return { ok: true, authority: bypass };
  const origin = String(started.grant_id);
  if (bypass === undefined) return { ok: true, authority: { mode: "explicit", superseded_grant_id: origin } };
  if (endedGrants(started).includes(bypass.grant_id))
    return refuse(
      `${what} was ended by a typed record after bypass grant ${bypass.grant_id}; issue a fresh grant for this task to re-start it, or record it with the typed command and no --bypass`,
    );
  if (bypass.task_id !== started.task_id || bypass.worktree !== started.worktree)
    return refuse(
      `${what} started under bypass grant ${origin} for task ${String(started.task_id)} in ${String(started.worktree)}; continue it with a fresh grant for that task and worktree, or record it with the typed command and no --bypass`,
    );
  const superseded = bypass.grant_id === origin ? strings([started.superseded_grant_id])?.[0] : origin;
  return {
    ok: true,
    authority: superseded === undefined ? bypass : { ...bypass, superseded_grant_id: superseded },
  };
}

const refuse = (reason: string) => ({ ok: false as const, reason });

/**
 * Why `run` is not one a grant may start a phase in, or undefined when it is. Under a grant the run must be
 * the current run of the branch `project` is on, the one the lifecycle resolves without `--run`: the run `open`
 * last recorded for the branch, or before any the branch-named one. Any other run (another task's, an
 * earlier one of this branch, an id the worker makes up) is refused.
 */
function foreignRun(dir: string, project: string, run: string): string | undefined {
  const branch = gitMustPrint(project, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (branch.code !== 0 || branch.text === "")
    return branch.stderr === ""
      ? `${project} is on a detached head, so it has no current run, and a bypass grant starts phases only in its branch's current run`
      : `cannot read the current branch of ${project}: ${branch.stderr}, so its current run is unknown, and a bypass grant starts phases only there`;
  const pointer = pointerRun(dir, branch.text);
  if (pointer.error !== undefined) return pointer.error;
  const current = pointer.run ?? safeRunId(branch.text);
  if (run !== current)
    return `run ${run} is not the current run of branch ${branch.text}, ${current}, and a bypass grant starts phases only there; a new run comes from \`open --ticket\``;
  if (pointer.run !== undefined) return undefined;
  // A branch-named id is lossy (`feat/x` and `feat-x` share one, and a case-insensitive store folds case),
  // so it must be no other branch's run: not one `open` recorded, which is read raw because a case-folded
  // path finds a record whose `run_id` differs, nor another local branch's branch-named run.
  const opened = readObject(runRecordPath(dir, run));
  if (opened !== undefined && opened.branch !== branch.text)
    return `run ${run} was opened as ${String(opened.run_id)} for branch ${String(opened.branch)}, not ${branch.text}; open a run for this branch with \`open --ticket\``;
  const folded = run.toLowerCase();
  // The checked-out branch is itself a head ref, so this list cannot be empty here.
  const branches = gitMustPrint(project, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"]);
  if (branches.code !== 0)
    return `cannot list the branches of ${project}, so run ${run} cannot be shown to be branch ${branch.text}'s`;
  const shared = branches.text
    .split("\n")
    .find((other) => other !== "" && other !== branch.text && safeRunId(other).toLowerCase() === folded);
  return shared === undefined
    ? undefined
    : `run ${run} is also the branch-named run of branch ${shared}; open a run for this branch with \`open --ticket\``;
}

/** The hint for a grant issued past the cap and wrong in nothing else, whose remedy is a fresh grant without a decision. */
const OVERLONG_HINT =
  "hint: report this refusal to the supervisor as is; it issues a fresh grant for this task (SUPERVISOR.md), no captain decision needed";

export interface BypassGrantArgs {
  task: string;
  project: string;
  /** The task's own worktree, one of the repository's. */
  worktree: string;
  by: string;
  reason: string;
  out: string;
  hours: number;
  /** Where `grant` is run from; a checkout of the granted repository is refused. */
  cwd: string;
  ledger: string;
  now?: () => Date;
}

export function grantBypass(
  a: BypassGrantArgs,
): { ok: true; grant: BypassGrant; path: string } | { ok: false; reason: string } {
  const no = refuse;
  if (a.task.trim() === "" || a.by.trim() === "" || a.reason.trim() === "")
    return no("--task, --by and --reason each need a non-empty value");
  if (!Number.isInteger(a.hours) || a.hours < 1 || a.hours > BYPASS_MAX_HOURS)
    return no(`--hours must be a whole number from 1 to ${BYPASS_MAX_HOURS}`);
  if (isVolfsPath(a.project)) return no(volfsRefusal(`--project ${a.project}`));
  if (isVolfsPath(a.cwd)) return no(volfsRefusal(a.cwd));
  if (isVolfsPath(a.worktree)) return no(volfsRefusal(`--worktree ${a.worktree}`));
  if (isVolfsPath(a.out)) return no(volfsRefusal(`--out ${a.out}`));
  if (isVolfsPath(a.ledger)) return no(volfsRefusal(a.ledger));
  const repo = repoOf(a.project);
  if ("error" in repo) return no(`${a.project} is not a git checkout: ${repo.error}`);
  const cwd = realNative(a.cwd);
  const home = firstmateHome(cwd);
  const cwdRepo = repoOf(a.cwd);
  if (
    ("common" in cwdRepo && cwdRepo.common === repo.common) ||
    repo.writable.some((dir) => containedIn(a.cwd, dir)) ||
    (home !== undefined && containedIn(a.cwd, join(home, "projects")))
  )
    return no(`a bypass grant is the supervisor's to issue, and ${a.cwd} is a task checkout`);
  const worktree = realNative(a.worktree);
  if (!repo.writable.slice(1).includes(worktree))
    return no(`${a.worktree} is not one of the worktrees of ${repo.common}`);
  for (const dir of repo.writable)
    if (containedIn(a.out, dir)) return no(`${a.out} is inside ${dir}, which a worker in that repository can write`);
  const out = realNative(a.out);

  const now = (a.now ?? (() => new Date()))();
  const created = now.toISOString();
  const grant: BypassGrant = {
    schema: "bypass-grant",
    schema_version: 1,
    grant_id: `bypass-${safeRunId(a.task)}-${sha256Digest(`${a.task}\n${repo.common}\n${created}`).slice(7, 19)}`.slice(
      0,
      128,
    ),
    task_id: a.task,
    repo: repo.common,
    worktree,
    authorized_by: a.by,
    reason: a.reason,
    covers: [...BYPASS_PHASES],
    approvals: "supervisor",
    created_at: created,
    expires_at: new Date(now.getTime() + a.hours * 3_600_000).toISOString(),
    issued: { cwd, host: hostname(), supervisor_home: firstmateHome(out) ?? null },
  };
  const text = `${JSON.stringify(grant, null, 2)}\n`;
  atomicBytes(out, new TextEncoder().encode(text));
  const written = realpathSync.native(out);
  const ledgered: BypassLedgerRecord = {
    grant_id: grant.grant_id,
    grant_path: written,
    grant_sha256: sha256Digest(text),
    issued: grant.issued,
  };
  atomicJson(join(a.ledger, `${grant.grant_id}.json`), ledgered);
  return { ok: true, grant, path: written };
}

export interface BypassCheckArgs {
  grant: string;
  /** The task the worker was briefed on; the grant must name the same one. */
  task: string;
  /** The phase to start, or undefined to check only that the grant still holds. */
  phase?: string;
  /** The directory the check runs from; its worktree is the one compared with the grant's. */
  cwd: string;
  /** `--project`, when given; it must be the worktree `cwd` is in. */
  project: string;
  ledger: string;
  now?: () => Date;
}

/**
 * Validates the grant: registered, unedited, unexpired, for this task, phase, repository and worktree.
 * It does not apply the run's typed end: callers pass the run's use record to `continueBypass` before
 * treating the result as a start.
 */
export function checkBypass(
  a: BypassCheckArgs,
): { ok: true; attribution: BypassAttribution } | { ok: false; reason: string; overlong?: true } {
  const no = refuse;
  if (a.phase !== undefined && !isBypassPhase(a.phase))
    return no(
      `${a.phase} is not a phase a bypass grant starts; it starts only ${BYPASS_PHASES.join(", ")}. Approvals, merge and deploy stop with needs-decision for the supervisor`,
    );
  const path = resolve(a.grant);
  if (isVolfsPath(path)) return no(volfsRefusal(`bypass grant ${path}`));
  if (isVolfsPath(a.cwd)) return no(volfsRefusal(a.cwd));
  if (isVolfsPath(a.project)) return no(volfsRefusal(`--project ${a.project}`));
  if (isVolfsPath(a.ledger)) return no(volfsRefusal(a.ledger));
  // One open, one read: the bytes parsed are the bytes hashed, and the file opened is the one
  // registered, by inode, so swapping the path mid-check cannot pair forged fields with a genuine hash.
  let bytes: Uint8Array;
  let opened: { dev: number; ino: number };
  try {
    const fd = openSync(path, "r");
    try {
      opened = fstatSync(fd);
      bytes = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    return no(`bypass grant ${path} does not exist`);
  }
  let g: ReturnType<typeof object>;
  try {
    g = object(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    g = undefined;
  }
  if (g === undefined || g.schema !== "bypass-grant") return no(`bypass grant ${path} is not a bypass-grant record`);
  const id = String(g.grant_id);
  const entry = readObject(join(a.ledger, `${safeRunId(id)}.json`));
  if (entry === undefined) return no(`bypass grant ${id} was never registered in ${a.ledger}`);
  const registeredAt = String(entry.grant_path);
  if (isVolfsPath(registeredAt)) return no(volfsRefusal(`bypass grant ${registeredAt}`));
  let registered: { dev: number; ino: number } | undefined;
  try {
    registered = statSync(registeredAt);
  } catch {
    registered = undefined;
  }
  if (registered === undefined || registered.dev !== opened.dev || registered.ino !== opened.ino)
    return no(`bypass grant ${path} is not the ${registeredAt} that was registered`);
  const hash = sha256Digest(bytes);
  if (entry.grant_sha256 !== hash)
    return no(`bypass grant ${path} hashes to ${hash}, not the ${String(entry.grant_sha256)} that was registered`);
  // From here the bytes are the ones `grantBypass` wrote and registered.
  const treeOf = worktreeOf(a.cwd);
  if ("error" in treeOf) return no(`${a.cwd} is not inside a git worktree: ${treeOf.error}`);
  const tree = treeOf.path;
  const projectTreeOf = worktreeOf(a.project);
  if ("error" in projectTreeOf)
    return no(`--project ${a.project} is not inside a git worktree: ${projectTreeOf.error}`);
  const projectTree = projectTreeOf.path;
  if (projectTree !== tree) return no(`--project ${a.project} is not the worktree this runs from, ${tree}`);
  const repo = repoOf(tree);
  if ("error" in repo) return no(`${tree} is not a git checkout: ${repo.error}`);
  if (g.repo !== repo.common) return no(`bypass grant ${id} is for ${String(g.repo)}, not ${repo.common}`);
  if (g.worktree !== tree) return no(`bypass grant ${id} is for worktree ${String(g.worktree)}, not ${tree}`);
  for (const dir of repo.writable)
    if (containedIn(registeredAt, dir)) return no(`bypass grant ${path} is inside ${dir}, which the worker can write`);
  const expires = String(g.expires_at);
  if (!(Date.parse(expires) > (a.now ?? (() => new Date()))().getTime()))
    return no(`bypass grant ${id} expired at ${expires}`);
  if (a.phase !== undefined && !(Array.isArray(g.covers) && g.covers.includes(a.phase)))
    return no(`bypass grant ${id} does not cover ${a.phase}`);
  if (g.task_id !== a.task) return no(`bypass grant ${id} is for task ${String(g.task_id)}, not ${a.task}`);
  // Last, so the reissue hint it earns never masks a refusal that is a decision. A grant issued before
  // the cap could otherwise ride each run of its task until its own expiry.
  if (!(Date.parse(expires) - Date.parse(String(g.created_at)) <= BYPASS_MAX_HOURS * 3_600_000))
    return {
      ...no(
        `bypass grant ${id} was issued for longer than ${BYPASS_MAX_HOURS} hours (${String(g.created_at)} to ${expires}); ask the supervisor for a fresh one`,
      ),
      overlong: true,
    };
  return {
    ok: true,
    attribution: {
      mode: "bypass",
      grant_id: id,
      grant: realNative(registeredAt),
      grant_sha256: hash,
      authorized_by: String(g.authorized_by),
      task_id: a.task,
      worktree: tree,
    },
  };
}

/**
 * The command that runs this gate as written: the bundled `ak-gate.mjs` names itself, so the brief a
 * supervisor prints from the bundle is runnable as is; from a checkout it names the bundle's path.
 */
const gateCommand = (): string => {
  const self = fileURLToPath(import.meta.url);
  return self.endsWith(".mjs") ? `node ${shellWord(self)}` : "node <agent-kit bundle>/bin/ak-gate.mjs";
};

/** A path as one POSIX shell word: as is when it has only safe characters, else single-quoted. */
const shellWord = (word: string): string =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

/** The brief section a supervisor pastes into the task's brief: the one place the worker learns of the grant. */
export function bypassBrief(grant: BypassGrant, path: string): string {
  return [
    "## agent-kit bypass",
    "",
    `Bypass grant: \`${path}\`, authorized by ${grant.authorized_by} for task ${grant.task_id} until ${grant.expires_at}.`,
    "It stands in for the typed command of super-align, super-bound, super-review full and readiness, and",
    `super-ship. Before starting one, run \`${gateCommand()} bypass check --grant ${shellWord(path)} --task ${shellWord(grant.task_id)} --phase <phase>\`;`,
    "exit 0 is the start, anything else is a stop.",
    `Run it from the task's worktree, ${grant.worktree}; a check from any other worktree is refused.`,
    "It starts phases only. Every approval inside a phase stops with needs-decision for the supervisor;",
    "never approve your own design, spec, tickets or publish. Merge and deploy are never covered.",
    `Pass \`--bypass ${shellWord(path)} --task ${shellWord(grant.task_id)}\` when you record review-full, review-readiness or ship-preflight.`,
    "This grant holds in each run of the task while that run is its branch's current run, until it expires;",
    "the ticket's run after `open --ticket` is included, and only a new run from `open --ticket` restarts a phase",
    "a typed record ended.",
    "A typed record ends the bypass for that phase in the run.",
  ].join("\n");
}

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

export const LIFECYCLE_USAGE = [
  "ak lifecycle — the gate records each lifecycle phase leaves, and the check super-ship runs first",
  "From an installed bundle run each command as `node <bundle>/bin/ak-gate.mjs <subcommand> …`; `ak lifecycle`",
  "exists only in an agent-kit checkout (the `ak` on PATH is the maintenance CLI).",
  "",
  "  ak lifecycle open --ticket <file> [--binding <file>] [--project-record <file>] [--dir <dir>] [--project <dir>]",
  "  ak lifecycle record --gate <gate> [--receipt <file> ...] [--retain-only] [--verdict <verdict>] [--class <class> --author-kind <kind> --host <id> [--seat-id <id>] | --author-kind <kind> --host <id> --seat-id <id>] [--bypass <file> --task <id>] [--run <id>] [--dir <dir>] [--project <dir>] [--attestation <absolute-path> --body-file <file>] [--lanes] [--pool <n>] [--timeout-minutes <n>]",
  "  ak lifecycle check [--evidence] [--reviewer-evidence <new-dir>] [--reviewer-ledger <file>] [--reviewer-proof <file>] [--gates <g,g>] [--run <id>] [--dir <dir>] [--project <dir>] [--json] [--lanes] [--pool <n>] [--timeout-minutes <n>]",
  "  ak lifecycle bypass grant --task <id> --by <who> --reason <why> --out <file> --project <dir> --worktree <dir> [--hours <n>]",
  "  ak lifecycle bypass check --grant <file> --task <id> [--phase <phase>] [--run <id>] [--project <dir>]",
  "  ak lifecycle publish-scan --repo <owner/name> [--visibility <v>] [--title <text>] [--body-file <file>] [--commits <range>] [--markers <file>] [--project <dir>]",
  "  ak lifecycle unattended check --phase <phase> [--project <dir>]",
  "    With AK_LIFECYCLE_SUPERVISOR, accepts the human-step options below for a reported human-only step.",
  "  ak lifecycle lanes run [--lane <name>] [--label <text>] [--pool <n>] [--timeout-minutes <n>] [--dir <dir>] [--project <dir>] -- <command...>",
  "  ak lifecycle lanes status [--dir <dir>] [--project <dir>] [--json]",
  "  ak lifecycle lanes release [--lane <name>] [--dir <dir>] [--project <dir>]",
  "  ak lifecycle lanes unpublished [--max-age-minutes <n>] [--project <dir>] [--json]",
  "  ak lifecycle lanes publish [--project <dir>] [--dir <evidence-dir>]",
  "  ak lifecycle human-step --kind <kind> --started-at <epoch-ms> --now <epoch-ms> [--overnight] [--escalated]",
  "    [--channel page|human-needed|morning-handoff] [--target pull-request|deploy] [--blocked-on <reason>]",
  "    [--prompt-held-open]",
  "  ak lifecycle stop-verify --pid <pid>[,<pid>...] --head <branch>=<sha>[,...] [--remote <name>] [--project <dir>] [--json]",
  "",
  "  Gate lanes (issue #194): `lanes run` wraps an arbitrary command in one lock per worktree+branch and exports",
  "  AK_GATE_LANE_HOLDER so a child `check`/`record` reuses that live hold. `check` and `record` take the same lock when",
  "  `--lanes` or `AK_GATE_LANES=1` is set; without it they do not wait. AK_GATE_LANES is read only when set and non-empty:",
  "  1 on, 0 off, any other value refuses; unset or empty matches a checkout without the variable. --lane and --label only",
  "  describe the holder. It queues visibly until the lane (and the optional bounded pool: --pool or AK_GATE_LANES_POOL) is",
  "  free, runs, and releases. `check`/`record --lanes` wait at most --timeout-minutes (default 30) and then refuse naming",
  "  the holder. `lanes status` names every holder and waiter with held/waiting time. `lanes publish` pushes HEAD to origin",
  "  as the current branch without taking the lock, so commits can land while a gate is queued; it never force-pushes and",
  "  it refuses main, master (any case), a refs/ name, origin's default branch, and an unnamed branch. If origin/HEAD is",
  "  unset it refuses and asks for `git remote set-head origin -a`. `lanes unpublished` alerts when the oldest",
  "  commit origin does not hold (a gate remote never counts) is older than --max-age-minutes or",
  "  AK_GATE_UNPUBLISHED_MAX_AGE_MINUTES (default 30); it reports only. It reads local origin-tracking refs and never",
  "  fetches: run `git fetch origin` first for a current answer.",
  "",
  "  Unattended policy (ADR-0014): where the operator opted in, record takes its evidence command after `--`",
  "  and the tool runs it. A supervisor declaration outside the checkout (AK_LIFECYCLE_SUPERVISOR_DECLARATION) binds the",
  "  run at open; ship-preflight checks it, and --attestation <absolute-path> --body-file <file> records final ship success.",
  "",
  `  gates: ${GATES.join(", ")}`,
  `  check defaults to the gates before ship: ${PRE_SHIP_GATES.join(", ")}`,
  `  --verdict (review-full only): ${REVIEW_VERDICTS.join(", ")}. Leave it out for an approved full review. A full`,
  "  review that requested changes counts once a review-delta recorded at or after it covers the head.",
  "  --project defaults to the working directory, --run to its branch's opened run (else the branch), and --dir to",
  "  <git common dir>/agent-kit/evidence. Under Firstmate open with --binding and pass the binding's evidence store.",
  `  bypass phases: ${BYPASS_PHASES.join(", ")}. A supervisor runs grant as \`node <bundle>/bin/ak-gate.mjs bypass grant\``,
  "  from its own home, never under bun from a project directory; the worker",
  "  runs check before each phase and passes --bypass <file> --task <id> to record, from the",
  "  task's worktree the grant names. Start only: approvals still stop.",
  "  A receipt's captured output is read from its artifacts entry with that digest, relative to the receipt, else the project.",
  "  publish-scan checks pull-request text for internal markers unless the repository is private or internal and its",
  "  owner is configured; --visibility defaults to public, --markers to $AK_PUBLISH_MARKERS, else",
  "  ~/.agent-kit/publish-markers: one `owner:`, `marker:`, `instructions: <file>` or `allow:` entry per line.",
  "",
  "  human-step classifies a held human-only step. Kinds: sign-in, auth-prompt, verification-code, otp, approval",
  "  (an interactive device or consent prompt, never pull-request review or merge) and captcha. At or over 10 minutes",
  "  the step is a stall, not normal work: escalate through the human-needed or page channel by day, and the morning",
  "  handoff overnight. A page overnight does not count. Exit 1 when that escalation is missing, when the named pull",
  "  request or deploy is blocked on the step, or when an interactive auth prompt (sign-in or auth-prompt) is held open.",
  "",
  "  stop-verify checks a stop order before anyone reports it done: every named pid is gone, and every named branch",
  "  on --remote (default origin, read with git ls-remote) still points at the full sha it had when the stop was",
  "  ordered. A running pid, a moved or deleted branch, or a remote that cannot be read exits 1.",
  "",
  "Exit 0 when the record was written, every gate is current, the text is clean or the stop is verified, 1 when refused, 2 on bad usage.",
];

const HUMAN_STEP_FLAGS = [
  "kind",
  "started-at",
  "now",
  "overnight",
  "escalated",
  "channel",
  "target",
  "blocked-on",
  "prompt-held-open",
] as const;

const FLAGS: Record<string, readonly string[]> = {
  open: ["ticket", "binding", "project-record", "dir", "project"],
  record: [
    "gate",
    "receipt",
    "retain-only",
    "verdict",
    "class",
    "author-kind",
    "host",
    "seat-id",
    "bypass",
    "task",
    "run",
    "dir",
    "project",
    "attestation",
    "body-file",
    "lanes",
    "pool",
    "timeout-minutes",
  ],
  check: [
    "evidence",
    "reviewer-evidence",
    "reviewer-ledger",
    "reviewer-proof",
    "gates",
    "run",
    "dir",
    "project",
    "json",
    "lanes",
    "pool",
    "timeout-minutes",
  ],
  "bypass grant": ["task", "by", "reason", "out", "hours", "project", "worktree"],
  "bypass check": ["grant", "task", "phase", "run", "dir", "project"],
  "publish-scan": ["repo", "visibility", "title", "body-file", "commits", "markers", "project"],
  "unattended check": ["phase", "project", ...HUMAN_STEP_FLAGS],
  "lanes run": ["lane", "label", "pool", "timeout-minutes", "dir", "project", "json"],
  "lanes status": ["dir", "project", "json"],
  "lanes release": ["lane", "dir", "project"],
  "lanes unpublished": ["max-age-minutes", "project", "json"],
  "lanes publish": ["project", "dir"],
  "human-step": HUMAN_STEP_FLAGS,
  "stop-verify": ["pid", "head", "remote", "project", "json"],
};

/** Flags that take no value. Presence is true. */
const BOOLEAN_FLAGS = new Set([
  "retain-only",
  "json",
  "evidence",
  "overnight",
  "escalated",
  "prompt-held-open",
  "lanes",
]);

const ESCALATION_CHANNELS = ["page", "human-needed", "morning-handoff"] as const;
const SHIP_TARGETS = ["pull-request", "deploy"] as const;

const isEscalationChannel = (value: string): value is EscalationChannel =>
  ESCALATION_CHANNELS.some((channel) => channel === value);

const isShipTarget = (value: string): value is ShipTarget => SHIP_TARGETS.some((target) => target === value);

/** Epoch milliseconds from a flag. Anything else is usage, not a stall. */
function epochFlag(raw: string, name: string): number {
  if (!/^-?\d+$/.test(raw)) throw new TypeError(`--${name} must be epoch milliseconds`);
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new TypeError(`--${name} must be a finite epoch millisecond time`);
  return value;
}

/**
 * The supervisor's stall check. Prints the classification and the channel the window requires,
 * and exits 1 when escalation is missing, a pull request or deploy is blocked on the step, or an
 * interactive auth prompt is held open.
 */
function runHumanStep(
  io: Io,
  flags: Map<string, string | true>,
  report?: (assessment: HumanStepAssessment) => void,
): number {
  const text = (name: string): string | undefined => {
    const value = flags.get(name);
    return value === true ? undefined : value;
  };
  const kind = text("kind");
  const startedRaw = text("started-at");
  const nowRaw = text("now");
  if (kind === undefined || startedRaw === undefined || nowRaw === undefined) {
    io.err("ak lifecycle human-step: --kind, --started-at and --now are required");
    return 2;
  }
  if (!isHumanStepKind(kind)) {
    io.err(
      `ak lifecycle human-step: unknown kind '${kind}'; valid: sign-in, auth-prompt, verification-code, otp, approval, captcha`,
    );
    return 2;
  }
  const channelRaw = text("channel");
  if (channelRaw !== undefined && !isEscalationChannel(channelRaw)) {
    io.err("ak lifecycle human-step: --channel must be page, human-needed or morning-handoff");
    return 2;
  }
  const targetRaw = text("target");
  if (targetRaw !== undefined && !isShipTarget(targetRaw)) {
    io.err("ak lifecycle human-step: --target must be pull-request or deploy");
    return 2;
  }
  const blockedOn = text("blocked-on");
  if (blockedOn !== undefined && targetRaw === undefined) {
    io.err("ak lifecycle human-step: --blocked-on needs --target pull-request or deploy");
    return 2;
  }
  let startedAt: number;
  let now: number;
  try {
    startedAt = epochFlag(startedRaw, "started-at");
    now = epochFlag(nowRaw, "now");
  } catch (error) {
    io.err(`ak lifecycle human-step: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  const overnight = flags.get("overnight") === true;
  const escalated = flags.get("escalated") === true;
  const promptHeldOpen = flags.get("prompt-held-open") === true;
  let assessment: HumanStepAssessment;
  try {
    assessment = assessHumanStep({ kind, startedAt, now, overnight });
  } catch (error) {
    io.err(`ak lifecycle human-step: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  const violations = [
    ...checkEscalation({
      kind,
      startedAt,
      now,
      overnight,
      escalated,
      channel: channelRaw,
    }),
    ...(targetRaw !== undefined
      ? checkBlockedOnHumanStep({
          target: targetRaw,
          blockedOn: blockedOn ?? null,
        })
      : []),
    ...checkInteractiveAuthPrompt({ kind, promptHeldOpen, overnight }),
  ];
  if (report === undefined)
    io.out(
      `${assessment.classification} kind=${assessment.kind} elapsed_ms=${assessment.elapsedMs} action=${assessment.action} channel=${assessment.channel}`,
    );
  else report(assessment);
  for (const violation of violations) io.err(`ak lifecycle human-step: ${violation}`);
  return violations.length === 0 ? 0 : 1;
}

const UNATTENDED_PHASES: readonly string[] = [...HUMAN_STARTED_PHASES, ...MODEL_STARTED_PHASES];

const RECOVERY =
  "recovery: open a new run with open --ticket under the declaration in force and record the gates again";

/**
 * How final ship reads objects in the worker's repository, which the worker can write, here and in the policy read:
 * GIT_NO_LAZY_FETCH=1, so a missing object runs no promisor remote's program; no replace refs; and no signature display, so
 * no `gpg.program` runs in the supervisor's process. The call uses the same trusted-git whitelist `git()` uses.
 * `--no-lazy-fetch` is not on the argv. git 2.43 exits 129 for that option. Any other program-valued key git reads in
 * the worker's repository is outside this guarantee: only OS user separation closes it.
 */
const FINAL_SHIP_GIT = [...NO_REPLACE_OBJECTS, "-c", "log.showSignature=false"] as const;

function finalShipEnv(project: string): NodeJS.ProcessEnv {
  return {
    ...gitEnv({ path: TRUSTED_GIT_PATH, home: "/dev/null" }),
    ...boundWorkTreeEnv(project),
    GIT_NO_LAZY_FETCH: "1",
  };
}

function gitFinal(project: string, extra: readonly string[]): GitResult {
  return git(project, [...FINAL_SHIP_GIT, ...extra], finalShipEnv(project));
}

function graftsRefusal(project: string): string | undefined {
  const common = gitFinal(project, ["rev-parse", "--git-common-dir"]);
  if (common.code !== 0 || common.text === "")
    return "cannot locate info/grafts, so descent from the shipped revision cannot be read";
  const grafts = join(isAbsolute(common.text) ? common.text : join(project, common.text), "info", "grafts");
  try {
    const info = statSync(grafts, { throwIfNoEntry: false });
    if (info === undefined || (info.isFile() && info.size === 0)) return undefined;
  } catch {
    return "cannot read info/grafts, so descent from the shipped revision cannot be read";
  }
  return "info/grafts is present and non-empty, so descent from the shipped revision cannot be read";
}

/** What final ship stores beside the closing record, by digest. */
interface FinalShipOutput {
  head: string;
  pull_request?: string;
  attestation_path: string;
  attestation_digest: string;
  body_digest: string;
  commits_after: { sha: string; subject: string }[];
}

/**
 * Ship-preflight under the unattended policy. Without flags: the declaration in force must match the run's stamp
 * and the pre-ship gates must hold; only then does the record close the run. With `--attestation` and `--body-file`:
 * final ship, appended to the closing record once the supervisor's attestation, the head, the body and the
 * commits after the shipped revision check out.
 */
function shipUnattended(
  io: Io,
  dir: string,
  run: string,
  project: string,
  policy: Policy,
  cwd: string,
  flags: { attestation: string | undefined; body: string | undefined },
): number {
  const deny = (reason: string, recovery: boolean): number => {
    io.err(`ak lifecycle record: refused: ${reason}`);
    if (recovery) io.err(RECOVERY);
    return 1;
  };
  const opened = readRunRecord(dir, run);
  const stamp = opened?.supervisor;
  const loaded = loadDeclaration(project);
  const attestationPath = flags.attestation;
  const finalShip = attestationPath !== undefined;
  if (loaded.state !== "valid")
    return deny(loaded.state === "absent" ? `no supervisor declaration: ${loaded.reason}` : loaded.reason, !finalShip);
  if (stamp === undefined)
    return deny("the run carries no supervisor stamp: it was opened without a valid declaration", true);
  if (stamp.declaration_digest !== loaded.digest)
    return deny(
      `the declaration in force (${loaded.digest}) differs from the run's stamp (${stamp.declaration_digest})`,
      !finalShip,
    );
  const supervisor = loaded.supervisor;
  const stampedPolicy: Policy = { ...policy, source: opened?.policy?.source ?? policy.source, supervisor };
  if (attestationPath === undefined) {
    const live = takeSnapshot(project);
    if (!isSnapshot(live)) return deny(live, false);
    if (live.diff_hash !== EMPTY_DIFF) return deny(shipDirtReason(project), false);
    const mismatch = supervisorMismatch({ dir, run, gates: UNATTENDED_PRE_SHIP_GATES, project }, live, supervisor);
    if (mismatch !== undefined) return deny(mismatch, true);
    const pre = checkGates({ dir, run, gates: UNATTENDED_PRE_SHIP_GATES, project });
    if (!pre.ok) {
      for (const refusal of pre.refusals) io.err(`ak lifecycle record: ${refusal}`);
      return 1;
    }
    const r = recordGate({
      dir,
      run,
      gate: "ship-preflight",
      project,
      policy: stampedPolicy,
      builtin: {
        name: "supervisor",
        argv: ["agent-kit", "supervisor", supervisor],
        output: JSON.stringify({
          supervisor,
          contract: CONTRACT,
          declaration_path: loaded.path,
          declaration_digest: loaded.digest,
        }),
      },
    });
    if (!r.ok) {
      io.err(`ak lifecycle record: ${r.reason}`);
      return 1;
    }
    closeRun(dir, run, r.record.recorded_at);
    for (const line of pre.notes) io.err(line);
    io.out(`recorded ship-preflight for run ${run} at ${short(r.record.snapshot)}: ${r.path}`);
    io.out(unattendedDisclosure(supervisor));
    for (const reason of pre.decision?.reasons ?? [])
      if (reason.code === "coverage-limit") io.out(`coverage limit: ${reason.detail}`);
    io.out("phase evidence (worker-attested, gate: command -> exit):");
    for (const line of commandSummary(dir, run)) io.out(line);
    return 0;
  }
  const shipped = readRecords(dir, run, "ship-preflight")
    .toSorted((x, y) => x.recorded_at.localeCompare(y.recorded_at))
    .at(-1);
  if (
    opened?.closed_at === undefined ||
    shipped === undefined ||
    !(shipped.commands ?? []).some((c) => c.builtin === "supervisor")
  )
    return deny(`run ${run} was not closed by a ship-preflight record; record ship-preflight first`, false);
  if (!isAbsolute(attestationPath)) return deny(`attestation ${attestationPath} must be an absolute path`, false);
  const placed = readOutsideRepo(project, attestationPath, "attestation");
  if (!placed.ok) return deny(placed.reason, false);
  const attestationBytes = placed.bytes;
  const read = readAttestation(placed.value, supervisor);
  if (!read.ok) return deny(`attestation ${attestationPath}: ${read.failures.join("; ")}`, false);
  const { head, review } = read.attestation;
  const reviewer = review.reviewer;
  const authors = review.authors;
  if (authors.includes(reviewer))
    return deny(`reviewer ${reviewer} is among the authors; the review is not independent`, false);
  if (gitFinal(project, ["cat-file", "-e", `${head}^{commit}`]).code !== 0)
    return deny(`commit ${head} is not in this repository; fetch it, then record again`, false);
  const grafts = graftsRefusal(project);
  if (grafts !== undefined) return deny(grafts, false);
  const shippedRevision = shipped.snapshot.revision;
  if (gitFinal(project, ["merge-base", "--is-ancestor", shippedRevision, head]).code !== 0)
    return deny(`head ${head} does not descend from the shipped revision ${shippedRevision}`, true);
  let bodyBytes: Buffer;
  try {
    bodyBytes = readFileSync(resolve(cwd, flags.body ?? ""));
  } catch {
    return deny(`the body file ${flags.body ?? ""} cannot be read`, false);
  }
  const body = bodyBytes.toString("utf8");
  if (!bodyCarriesDisclosure(body, supervisor)) {
    const sentence = unattendedDisclosure(supervisor);
    return deny(
      body.startsWith(sentence, body.startsWith("﻿") ? 1 : 0)
        ? "the body opens with the disclosure sentence, but a blank line or the end of the body does not follow it: the sentence must be the body's whole first paragraph"
        : `the body does not open with the disclosure sentence, which must be its first paragraph, followed by a blank line: ${sentence}`,
      false,
    );
  }
  // Exit 0 with no stdout has been seen from git log on a loaded host. An empty list is success only
  // when rev-list --count agrees the range is empty; a failure or a higher count hides commits.
  const range = `${shippedRevision}..${head}`;
  const logArgs = ["log", "--no-show-signature", "--format=%H%x09%s", range];
  const logged = gitFinal(project, logArgs);
  if (logged.code !== 0) {
    const detail = logged.stderr === "" ? "" : `: ${logged.stderr}`;
    return deny(
      `cannot read the commits after ${shippedRevision}: git ${logArgs.join(" ")} exited ${logged.code}${detail}`,
      false,
    );
  }
  let commits: { sha: string; subject: string }[];
  if (logged.text === "") {
    const countArgs = ["rev-list", "--count", range];
    const counted = gitFinal(project, countArgs);
    const named = `git ${countArgs.join(" ")}`;
    if (counted.code !== 0 || counted.text !== "0") {
      const detail =
        counted.code !== 0
          ? `${named} exited ${counted.code}${counted.stderr === "" ? "" : `: ${counted.stderr}`}`
          : `${named} printed ${counted.text === "" ? "nothing" : counted.text}`;
      return deny(
        `cannot read the commits after ${shippedRevision}: git ${logArgs.join(" ")} printed nothing and ${detail}`,
        false,
      );
    }
    commits = [];
  } else {
    commits = logged.text
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => {
        const [sha = "", ...subject] = line.split("\t");
        return { sha, subject: subject.join("\t") };
      });
  }
  const at = new Date().toISOString();
  const output: FinalShipOutput = {
    head,
    attestation_path: placed.real,
    attestation_digest: sha256Digest(attestationBytes),
    body_digest: sha256Digest(bodyBytes),
    commits_after: commits,
  };
  if (read.attestation.pull_request !== undefined) output.pull_request = read.attestation.pull_request;
  const entry: CommandEntry = {
    argv: ["agent-kit", "final-ship", head],
    exit_status: 0,
    output: storeArtifact(dir, run, new TextEncoder().encode(JSON.stringify(output))),
    started_at: at,
    finished_at: at,
    snapshot: shipped.snapshot,
    builtin: "final-ship",
  };
  atomicJson(recordPath(dir, run, shipped), { ...shipped, commands: [...(shipped.commands ?? []), entry] });
  io.out(`final ship: supervisor ${supervisor} attests validation and independent review at ${head}`);
  io.out(
    `${commits.length} commit(s) after the shipped revision ${shippedRevision.slice(0, 12)}, attested by the supervisor only:`,
  );
  for (const commit of commits) io.out(`  ${commit.sha.slice(0, 12)} ${commit.subject}`);
  return 0;
}

/** Each counted gate's evidence commands, printed beside the disclosure for whoever reads the ship. */
function commandSummary(dir: string, run: string): string[] {
  return UNATTENDED_PRE_SHIP_GATES.flatMap((gate) => {
    const latest = readRecords(dir, run, gate)
      .toSorted((x, y) => x.recorded_at.localeCompare(y.recorded_at))
      .at(-1);
    return (latest?.commands ?? []).map((entry) => `  ${gate}: ${entry.argv.join(" ")} -> exit ${entry.exit_status}`);
  });
}

/** Wait `check`/`record --lanes` uses. Absent `--timeout-minutes` is `DEFAULT_LANES_WAIT_MINUTES`, never unbounded. */
export function holdLaneWaitMs(timeoutFlag: string | undefined): number {
  if (timeoutFlag === undefined) return DEFAULT_LANES_WAIT_MINUTES * 60_000;
  return Math.max(0, Number(timeoutFlag) * 60_000);
}

/** Take the per-lane lock for `check`/`record` when `--lanes` or `AK_GATE_LANES=1`. No-op otherwise. */
function holdLane(
  io: Io,
  sub: "check" | "record",
  project: string,
  evidenceDir: string,
  lanesFlag: boolean,
  timeoutFlag: string | undefined,
  poolFlag: string | undefined,
): { ok: true; release: () => void } | { ok: false; code: number } {
  const prefix = `ak lifecycle ${sub}`;
  let enabled: boolean;
  try {
    enabled = resolveLanesEnabled(lanesFlag);
  } catch (error) {
    io.err(`${prefix}: ${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, code: 2 };
  }
  if (!enabled) return { ok: true, release: () => undefined };
  if (timeoutFlag !== undefined && !Number.isFinite(Number(timeoutFlag))) {
    io.err(`${prefix}: --timeout-minutes must be a number, got ${timeoutFlag}`);
    return { ok: false, code: 2 };
  }
  const timeoutMs = holdLaneWaitMs(timeoutFlag);
  let pool: number | undefined;
  try {
    pool = resolvePool(poolFlag);
  } catch (error) {
    io.err(`${prefix}: ${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, code: 2 };
  }
  let identity: LaneIdentity;
  try {
    identity = laneIdentity(project, undefined);
  } catch (error) {
    io.err(`${prefix}: ${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, code: 1 };
  }
  let announced = false;
  const acquired = acquireLane(join(evidenceDir, "gate-lanes"), identity, {
    pool,
    timeoutMs,
    onWait: (reason, waitedMs) => {
      if (announced) return;
      announced = true;
      io.err(
        `queued: lane ${identity.lane} (${identity.branch}) waiting: ${reason}; waited ${Math.floor(waitedMs / 1000)}s so far (see: ak lifecycle lanes status)`,
      );
    },
  });
  if (!acquired.ok) {
    io.err(`${prefix}: refused: ${acquired.reason}; waited ${Math.floor(acquired.waited_ms / 1000)}s`);
    return { ok: false, code: 1 };
  }
  if (acquired.waited_ms >= 1000)
    io.err(
      `acquired: lane ${identity.lane} (${identity.branch}) after ${Math.floor(acquired.waited_ms / 1000)}s in queue`,
    );
  return { ok: true, release: acquired.release };
}

export function main(
  argv: readonly string[],
  io: Io,
  cwd: string = process.cwd(),
  bypassLedger?: string,
  now: () => Date = () => new Date(),
): number {
  const sub =
    (argv[0] === "bypass" || argv[0] === "unattended" || argv[0] === "lanes") && argv[1] !== undefined
      ? `${argv[0]} ${argv[1]}`
      : argv[0];
  if (sub === undefined || !(sub in FLAGS)) {
    if (sub !== undefined) io.err(`ak lifecycle: ${unknownSelector("subcommand", sub, Object.keys(FLAGS))}`);
    for (const line of LIFECYCLE_USAGE) io.err(line);
    return 2;
  }
  const allowed = new Set(FLAGS[sub]);
  const flags = new Map<string, string | true>();
  const receipts: string[] = [];
  let command: string[] | undefined;
  for (let i = sub.split(" ").length; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--" && (sub === "record" || sub === "lanes run")) {
      command = argv.slice(i + 1);
      break;
    }
    // Split `--name=value` at the first `=` only, so a value that itself holds `=` arrives whole.
    const eq = token.indexOf("=");
    const [name, inline] = !token.startsWith("--")
      ? ["", undefined]
      : eq === -1
        ? [token.slice(2), undefined]
        : [token.slice(2, eq), token.slice(eq + 1)];
    if (!allowed.has(name)) {
      io.err(`ak lifecycle ${sub}: unexpected ${token}`);
      return 2;
    }
    if (sub === "stop-verify" && flags.has(name)) {
      io.err(`ak lifecycle ${sub}: duplicate --${name}`);
      return 2;
    }
    if (BOOLEAN_FLAGS.has(name)) {
      flags.set(name, true);
      continue;
    }
    const value = inline ?? argv[i + 1];
    if (value === undefined || (inline === undefined && value.startsWith("--"))) {
      io.err(`ak lifecycle ${sub}: --${name} needs a value`);
      return 2;
    }
    if (inline === undefined) i += 1;
    if (name === "receipt") receipts.push(value);
    else flags.set(name, value);
  }
  const str = (n: string) => {
    const v = flags.get(n);
    return typeof v === "string" ? v : undefined;
  };

  if (sub === "human-step") return runHumanStep(io, flags);

  const project = resolve(cwd, str("project") ?? ".");
  if (sub === "stop-verify")
    return runStopVerify(io, {
      pid: str("pid"),
      head: str("head"),
      remote: str("remote"),
      json: flags.has("json"),
      project,
    });
  if (sub === "publish-scan") {
    const repo = str("repo");
    if (repo === undefined || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
      io.err("ak lifecycle publish-scan: --repo <owner/name> is required");
      return 2;
    }
    const markers = str("markers");
    return runPublishScan({
      repo,
      visibility: str("visibility"),
      title: str("title"),
      bodyFile: str("body-file"),
      commits: str("commits"),
      markersPath: markers === undefined ? defaultMarkersPath() : resolve(cwd, markers),
      project,
      io,
    });
  }
  if (sub.startsWith("lanes ")) {
    if (sub === "lanes unpublished") {
      let maxAge: number;
      try {
        maxAge = resolveMaxAgeMinutes(str("max-age-minutes"));
      } catch (error) {
        io.err(`ak lifecycle ${sub}: ${error instanceof Error ? error.message : String(error)}`);
        return 2;
      }
      let result: ReturnType<typeof checkUnpublished>;
      try {
        result = checkUnpublished(project, maxAge);
      } catch (error) {
        io.err(`ak lifecycle ${sub}: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
      }
      if (flags.has("json")) io.out(JSON.stringify(result, null, 2));
      else if (result.unpublished === 0) io.out(`unpublished: none on ${result.branch} (basis: ${result.basis})`);
      else
        io.out(
          `unpublished: ${result.unpublished} commit(s) on ${result.branch}; oldest ${result.oldest_at ?? ""} is ${result.age_minutes ?? 0}m old (limit ${result.max_age_minutes}m; basis: ${result.basis})`,
        );
      if (result.overdue) {
        io.err(
          `ALERT: oldest unpublished commit on ${result.branch} is ${result.age_minutes ?? 0}m old, over the ${result.max_age_minutes}m limit; enter the configured pipeline promptly (this check never pushes directly)`,
        );
        return 1;
      }
      return 0;
    }
    if (sub === "lanes publish") {
      const evidence = str("dir");
      if (isolatedEvidenceStore(evidence === undefined ? defaultEvidenceDir(project) : resolve(cwd, evidence))) {
        io.err("ak lifecycle lanes publish: protected runs require the Runner authorized delivery route");
        return 1;
      }
      try {
        const published = publishLane(project);
        io.out(`published ${published.sha.slice(0, 12)} on ${published.branch} to origin (gate lock not taken)`);
        return 0;
      } catch (error) {
        io.err(`ak lifecycle lanes publish: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
      }
    }
    let dir: string;
    let identity: LaneIdentity | undefined;
    try {
      const dirFlag = str("dir");
      dir = join(dirFlag !== undefined ? resolve(cwd, dirFlag) : defaultEvidenceDir(project), "gate-lanes");
      if (sub !== "lanes status") identity = laneIdentity(project, str("lane"));
    } catch (error) {
      io.err(`ak lifecycle ${sub}: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    if (identity === undefined) {
      const status = laneStatus(dir, Date.now());
      if (flags.has("json")) io.out(JSON.stringify(status, null, 2));
      else for (const line of formatStatus(status)) io.out(line);
      return 0;
    }
    if (sub === "lanes release") {
      const released = releaseLane(dir, identity);
      io[released.ok ? "out" : "err"](released.reason);
      return released.ok ? 0 : 1;
    }
    // lanes run
    if (command === undefined || command.length === 0) {
      io.err("ak lifecycle lanes run: a command after -- is required");
      return 2;
    }
    const timeoutFlag = str("timeout-minutes");
    if (timeoutFlag !== undefined && !Number.isFinite(Number(timeoutFlag))) {
      io.err(`ak lifecycle lanes run: --timeout-minutes must be a number, got ${timeoutFlag}`);
      return 2;
    }
    const timeoutMs = timeoutFlag === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Number(timeoutFlag) * 60_000);
    let pool: number | undefined;
    try {
      pool = resolvePool(str("pool"));
    } catch (error) {
      io.err(`ak lifecycle lanes run: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
    let announced = false;
    const label = str("label");
    const acquireOptions: Parameters<typeof acquireLane>[2] = {
      pool,
      timeoutMs,
      onWait: (reason, waitedMs) => {
        if (announced) return;
        announced = true;
        io.err(
          `queued: lane ${identity.lane} (${identity.branch}) waiting: ${reason}; waited ${Math.floor(waitedMs / 1000)}s so far (see: ak lifecycle lanes status)`,
        );
      },
    };
    if (label !== undefined) acquireOptions.label = label;
    const acquired = acquireLane(dir, identity, acquireOptions);
    if (!acquired.ok) {
      io.err(`ak lifecycle lanes run: refused: ${acquired.reason}; waited ${Math.floor(acquired.waited_ms / 1000)}s`);
      return 1;
    }
    if (acquired.waited_ms >= 1000)
      io.err(
        `acquired: lane ${identity.lane} (${identity.branch}) after ${Math.floor(acquired.waited_ms / 1000)}s in queue`,
      );
    try {
      const evidenceDir = dirname(dir);
      if (isolatedEvidenceStore(evidenceDir)) {
        const head = takeSnapshot(project);
        if (!isSnapshot(head)) throw new Error(head);
        const isolated = runProtectedPhase(evidenceDir, project, head, command);
        io.out((isolated.stdout ?? Buffer.alloc(0)).toString());
        if (isolated.stderr?.length) io.err(isolated.stderr.toString());
        return isolated.status ?? 1;
      }
      const [program, ...rest] = command;
      if (program === undefined) return 2;
      const child = spawnSync(program, rest, {
        cwd: project,
        stdio: "inherit",
        env: { ...process.env, [LANE_HOLDER_ENV]: laneHolderToken(acquired.holder) },
      });
      return child.status ?? 1;
    } catch (cause) {
      io.err(`ak lifecycle lanes run: ${cause instanceof Error ? cause.message : String(cause)}`);
      return 1;
    } finally {
      acquired.release();
    }
  }
  const finalShipGit = sub === "record" && flags.has("attestation") ? FINAL_SHIP_GIT : [];
  const resolved =
    sub === "bypass grant"
      ? { ok: true as const }
      : resolvePolicy(project, process.env, finalShipGit, finalShipGit.length > 0 ? finalShipEnv(project) : undefined);
  if (!resolved.ok) {
    io.err(`ak lifecycle ${sub}: ${resolved.reason}`);
    return 2;
  }
  const policy = resolved.policy;
  if (sub === "unattended check") {
    const phase = str("phase");
    if (phase === undefined || !UNATTENDED_PHASES.includes(phase)) {
      io.err(`ak lifecycle unattended check: ${unknownSelector("phase", phase ?? "", UNATTENDED_PHASES)}`);
      return 2;
    }
    if (HUMAN_STEP_FLAGS.some((flag) => flags.has(flag)) && policy?.supervisor === undefined) {
      io.err(
        "ak lifecycle unattended check: human-step options require an unattended policy with AK_LIFECYCLE_SUPERVISOR",
      );
      return 2;
    }
    const modelStarted = MODEL_STARTED_PHASES.some((started) => started === phase);
    if (modelStarted) {
      const declared = policy === undefined ? undefined : loadDeclaration(project);
      const valid = declared?.state === "valid" ? declared : undefined;
      const name = policy?.name ?? "legacy";
      const started =
        valid === undefined
          ? { policy: name, phase, start: "model-started" }
          : {
              policy: name,
              supervisor: valid.supervisor,
              declaration_digest: valid.digest,
              phase,
              start: "model-started",
            };
      if (HUMAN_STEP_FLAGS.some((flag) => flags.has(flag))) {
        return runHumanStep(io, flags, (assessment) =>
          io.out(
            JSON.stringify(
              { ...started, supervisor: valid?.supervisor ?? policy?.supervisor, human_step: assessment },
              null,
              2,
            ),
          ),
        );
      }
      io.out(JSON.stringify(started, null, 2));
      return 0;
    }
    if (policy === undefined) {
      io.err(
        `ak lifecycle unattended check: ${phase} is human-started and needs its typed command or a grant to start`,
      );
      return 1;
    }
    const loaded = loadDeclaration(project);
    if (loaded.state !== "valid") {
      io.err(`ak lifecycle unattended check: refused: ${phase} needs a valid supervisor declaration: ${loaded.reason}`);
      return 1;
    }
    const phaseCheck = {
      policy: policy.name,
      source: policy.source,
      supervisor: loaded.supervisor,
      declaration_digest: loaded.digest,
      phase,
    };
    if (HUMAN_STEP_FLAGS.some((flag) => flags.has(flag))) {
      return runHumanStep(io, flags, (assessment) =>
        io.out(JSON.stringify({ ...phaseCheck, human_step: assessment }, null, 2)),
      );
    }
    io.out(JSON.stringify(phaseCheck, null, 2));
    return 0;
  }
  let dir: string;
  try {
    dir =
      str("dir") !== undefined ? resolve(cwd, str("dir")!) : sub === "bypass grant" ? "" : defaultEvidenceDir(project);
  } catch (e) {
    io.err(`ak lifecycle ${sub}: ${(e as Error).message}`);
    return 1;
  }
  const noBypass =
    "a bypass grant does not apply under the unattended policy: its phases need no grant, and a record must not carry both authorities";
  if (policy !== undefined && (sub === "bypass check" || (sub === "record" && flags.has("bypass")))) {
    io.err(`ak lifecycle ${sub}: refused: ${noBypass}`);
    return 1;
  }

  if (sub === "bypass grant") {
    const [task, by, reason, out, worktree] = ["task", "by", "reason", "out", "worktree"].map(str);
    if (
      task === undefined ||
      by === undefined ||
      reason === undefined ||
      out === undefined ||
      worktree === undefined ||
      !flags.has("project")
    ) {
      io.err("ak lifecycle bypass grant: --task, --by, --reason, --out, --project and --worktree are required");
      return 2;
    }
    const granted = grantBypass({
      task,
      project,
      worktree: resolve(cwd, worktree),
      by,
      reason,
      out: resolve(cwd, out),
      hours: Number(str("hours") ?? String(BYPASS_MAX_HOURS)),
      cwd,
      ledger: bypassLedger ?? defaultBypassLedger(),
      now,
    });
    if (!granted.ok) {
      io.err(`ak lifecycle bypass grant: ${granted.reason}`);
      return 1;
    }
    io.out(bypassBrief(granted.grant, granted.path));
    return 0;
  }

  if (sub === "open") {
    const ticket = str("ticket");
    if (ticket === undefined) {
      io.err("ak lifecycle open: --ticket needs a value");
      return 2;
    }
    const binding = str("binding");
    const openArgs: OpenArgs = { dir, project, ticket: resolve(cwd, ticket) };
    if (binding !== undefined) openArgs.binding = resolve(cwd, binding);
    const projectRecord = str("project-record");
    if (projectRecord !== undefined) openArgs.projectRecord = resolve(cwd, projectRecord);
    let note: string | undefined;
    if (policy !== undefined) {
      openArgs.policy = policy;
      const loaded = loadDeclaration(project);
      if (loaded.state === "invalid") {
        io.err(`ak lifecycle open: refused: ${loaded.reason}`);
        return 1;
      }
      if (loaded.state === "valid")
        openArgs.supervisor = {
          name: loaded.supervisor,
          contract: CONTRACT,
          declaration_path: loaded.path,
          declaration_digest: loaded.digest,
        };
      else note = "note: no supervisor declaration; this run cannot pass ship-preflight under the unattended policy";
    }
    const opened = openRun(openArgs);
    if (!opened.ok) {
      io.err(`ak lifecycle open: ${opened.reason}`);
      return 1;
    }
    if (note !== undefined) io.err(note);
    io.out(`opened run ${opened.run.run_id}`);
    return 0;
  }

  const explicitRun = str("run");
  let run = explicitRun;
  let forkBound = false;
  if (run === undefined) {
    const branch = gitMustPrint(project, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (branch.code !== 0 || branch.text === "") {
      io.err(
        branch.stderr === ""
          ? `ak lifecycle ${sub}: ${project} is on a detached head, so there is no branch to name the run; pass --run <id>`
          : `ak lifecycle ${sub}: cannot read the current branch of ${project}: ${branch.stderr}`,
      );
      return 2;
    }
    const pointer = pointerRun(dir, branch.text);
    if (pointer.error !== undefined) {
      io.err(`ak lifecycle ${sub}: ${pointer.error}`);
      return 1;
    }
    run = pointer.run ?? safeRunId(branch.text);
    forkBound = pointer.run === undefined;
    // Pre-ticket phases land in the branch-named run while the branch has no open opened run.
    const gateFlag = str("gate");
    if (
      policy !== undefined &&
      sub === "record" &&
      gateFlag !== undefined &&
      isPhaseGate(gateFlag) &&
      readRunRecord(dir, run)?.closed_at !== undefined
    ) {
      run = safeRunId(branch.text);
      forkBound = true;
    }
  }
  if (run === "") {
    io.err(`ak lifecycle ${sub}: --run needs a value`);
    return 2;
  }
  // `.` and `..` would put the run's records at or above the store root, where no run is read back.
  if (safeRunId(run) === "." || safeRunId(run) === "..") {
    io.err(`ak lifecycle ${sub}: --run ${run} is not a run id`);
    return 2;
  }

  // The use records and typed ends a supervisor audits live in the default store, not one of the worker's choosing.
  const otherStore = "--dir is refused with a bypass grant: its use records live in the default evidence store";
  if (sub === "bypass check") {
    const grantPath = str("grant");
    const task = str("task");
    if (flags.has("dir")) {
      io.err(`ak lifecycle bypass check: ${otherStore}`);
      return 2;
    }
    if (grantPath === undefined || task === undefined) {
      io.err("ak lifecycle bypass check: --grant and --task are required");
      return 2;
    }
    const phase = str("phase");
    const foreign = phase === undefined ? undefined : foreignRun(dir, project, run);
    const checked = checkBypass({
      grant: resolve(cwd, grantPath),
      task,
      phase,
      cwd,
      project,
      ledger: bypassLedger ?? defaultBypassLedger(),
      now,
    });
    const stop = (reason: string, overlong = false) => {
      io.err(`ak lifecycle bypass check: refused: ${reason}`);
      io.err(overlong ? OVERLONG_HINT : "hint: stop and report needs-decision; the phase needs its typed command");
      return 1;
    };
    // A run that is not the branch's is a decision, so it is reported before an over-long grant's reissue hint.
    if (foreign !== undefined) return stop(foreign);
    if (!checked.ok) return stop(checked.reason, checked.overlong);
    const usePath = phase !== undefined && isBypassPhase(phase) ? bypassUsePath(dir, run, phase) : undefined;
    const started = usePath === undefined ? undefined : readObject(usePath);
    const continued = continueBypass(started, checked.attribution, phase ?? "");
    if (!continued.ok) return stop(continued.reason);
    const used = useRecord(continued.authority, phase ?? null, run, now().toISOString(), started);
    // A typed record that ended the phase since `started` was read must not be overwritten by this start.
    if (usePath !== undefined && started?.ended_at === undefined && readObject(usePath)?.ended_at !== undefined)
      return stop(`${phase ?? ""} was ended by a typed record while this check ran; check again`);
    if (usePath !== undefined) atomicJson(usePath, used);
    io.out(JSON.stringify(used, null, 2));
    return 0;
  }

  if (sub === "record") {
    const gate = str("gate");
    if (gate === undefined || !(isGate(gate) || isPhaseGate(gate))) {
      io.err(
        `ak lifecycle record: --gate must be one of ${[...GATES, ...(policy === undefined ? [] : PHASE_GATES)].join(", ")}`,
      );
      return 2;
    }
    if (isPhaseGate(gate) && policy === undefined) {
      io.err(`ak lifecycle record: refused: gate ${gate} is recorded only under the unattended policy`);
      return 1;
    }
    if (policy === undefined && (command !== undefined || flags.has("attestation") || flags.has("body-file"))) {
      io.err(
        "ak lifecycle record: `-- <command>`, --attestation and --body-file apply only under the unattended policy",
      );
      return 2;
    }
    if (policy !== undefined && gate === "ship-preflight" && command !== undefined) {
      io.err("ak lifecycle record: ship-preflight runs only its built-in evaluations, never a caller command");
      return 2;
    }
    if (policy !== undefined && gate !== "ship-preflight" && (command === undefined || command.length === 0)) {
      io.err(
        "ak lifecycle record: under the unattended policy a gate is recorded with its evidence command after `--`",
      );
      return 2;
    }
    if ((flags.has("attestation") || flags.has("body-file")) && gate !== "ship-preflight") {
      io.err("ak lifecycle record: --attestation and --body-file apply only to ship-preflight");
      return 2;
    }
    if (flags.has("attestation") !== flags.has("body-file")) {
      io.err("ak lifecycle record: --attestation and --body-file must be supplied together");
      return 2;
    }
    const bypassPath = str("bypass");
    const task = str("task");
    if ((bypassPath === undefined) !== (task === undefined)) {
      io.err("ak lifecycle record: --bypass and --task must be supplied together");
      return 2;
    }
    if (bypassPath !== undefined && flags.has("dir")) {
      io.err(`ak lifecycle record: ${otherStore}`);
      return 2;
    }
    let bypass: BypassAttribution | undefined;
    if (bypassPath !== undefined && task !== undefined) {
      const covered = BYPASS_GATE_PHASE[gate];
      if (covered === undefined) {
        io.err(`ak lifecycle record: refused: no bypass phase records ${gate}, so --bypass does not apply to it`);
        return 1;
      }
      const checked = checkBypass({
        grant: resolve(cwd, bypassPath),
        task,
        phase: covered,
        cwd,
        project,
        ledger: bypassLedger ?? defaultBypassLedger(),
        now,
      });
      // As at `bypass check`, a run that is not the branch's is reported before an over-long grant.
      const foreign = foreignRun(dir, project, run);
      if (foreign !== undefined && (checked.ok || checked.overlong === true)) {
        io.err(`ak lifecycle record: refused: ${foreign}`);
        return 1;
      }
      if (!checked.ok) {
        io.err(`ak lifecycle record: refused: ${checked.reason}`);
        io.err("hint: issue a fresh grant for this task, or record it with the typed command and no --bypass");
        return 1;
      }
      bypass = checked.attribution;
    }
    if (receipts.length > 0 && gate !== "verify") {
      io.err("ak lifecycle record: --receipt is only valid with --gate verify");
      return 2;
    }
    const verdictFlag = str("verdict");
    const verdict = REVIEW_VERDICTS.find((known) => known === verdictFlag);
    if (verdictFlag === "approved") {
      io.err("ak lifecycle record: an approved full review is recorded without --verdict");
      return 2;
    }
    if (verdictFlag !== undefined && (verdict === undefined || gate !== "review-full")) {
      io.err(
        `ak lifecycle record: --verdict is only valid with --gate review-full and is one of ${REVIEW_VERDICTS.join(", ")}`,
      );
      return 2;
    }
    const classFlag = str("class");
    const authorKindFlag = str("author-kind");
    const host = str("host");
    const seatId = str("seat-id");
    const identityMembers = [classFlag, authorKindFlag, host].filter((value) => value !== undefined).length;
    // An unscored ticket (no delegation class) still declares its implementer seat, so a receipt that
    // seat wrote is refused: without --class the seat is the three of --author-kind, --host, --seat-id.
    const seatMembers = [authorKindFlag, host, seatId].filter((value) => value !== undefined).length;
    if (classFlag === undefined && seatMembers !== 0 && seatMembers !== 3) {
      io.err("ak lifecycle record: without --class, --author-kind, --host and --seat-id must be supplied together");
      return 2;
    }
    if (classFlag !== undefined && identityMembers !== 3) {
      io.err("ak lifecycle record: --class, --author-kind, and --host must be supplied together");
      return 2;
    }
    if (seatId !== undefined && !ARTIFACT_ID.test(seatId)) {
      io.err("ak lifecycle record: --seat-id must be an artifact id");
      return 2;
    }
    const delegationClass = DELEGATION_CLASSES.find((known) => known === classFlag);
    if (classFlag !== undefined && delegationClass === undefined) {
      io.err(`ak lifecycle record: --class must be one of ${DELEGATION_CLASSES.join(", ")}`);
      return 2;
    }
    const authorKind = AUTHOR_KINDS.find((known) => known === authorKindFlag);
    if (authorKindFlag !== undefined && authorKind === undefined) {
      io.err(`ak lifecycle record: --author-kind must be one of ${AUTHOR_KINDS.join(", ")}`);
      return 2;
    }
    if (host !== undefined && !adapterIds().includes(host)) {
      io.err(`ak lifecycle record: --host must be one of ${adapterIds().join(", ")}`);
      return 2;
    }
    const opened = readRunRecord(dir, run);
    if (opened !== undefined && opened.policy?.name !== policy?.name) {
      io.err(
        `ak lifecycle record: refused: run ${run} was opened under the ${opened.policy?.name ?? "legacy"} policy, and this record resolves the ${policy?.name ?? "legacy"} policy`,
      );
      return 1;
    }
    if (
      policy?.supervisor !== undefined &&
      opened?.policy?.supervisor !== undefined &&
      policy.supervisor !== opened.policy.supervisor
    ) {
      io.err(
        `ak lifecycle record: refused: run ${run} was opened under supervisor ${JSON.stringify(opened.policy.supervisor)}, and this record names ${JSON.stringify(policy.supervisor)}`,
      );
      return 1;
    }
    if (policy !== undefined && !isPhaseGate(gate) && opened === undefined) {
      io.err(
        "ak lifecycle record: refused: under the unattended policy this gate needs a run opened with `open --ticket`",
      );
      return 1;
    }
    let implementer: GateRecord["implementer"];
    if (authorKind !== undefined && host !== undefined) {
      implementer = { author_kind: authorKind, host };
      if (seatId !== undefined) implementer.seat_id = seatId;
    }
    const held = holdLane(io, "record", project, dir, flags.has("lanes"), str("timeout-minutes"), str("pool"));
    if (!held.ok) return held.code;
    try {
      const openedNow = readRunRecord(dir, run);
      if (
        openedNow?.closed_at !== undefined &&
        !(policy !== undefined && gate === "ship-preflight" && flags.has("attestation"))
      ) {
        const live = gate === "ship-preflight" ? takeSnapshot(project) : undefined;
        // Under the policy only the final `--attestation` append may touch a closed run.
        const closedHere =
          policy === undefined &&
          live !== undefined &&
          typeof live !== "string" &&
          readRecords(dir, run, "ship-preflight").some((r) => same(r.snapshot, live));
        if (!closedHere) {
          io.err("ak lifecycle record: run closed; open a new run");
          return 1;
        }
      }
      if (policy !== undefined && gate === "ship-preflight")
        return shipUnattended(io, dir, run, project, policy, cwd, {
          attestation: str("attestation"),
          body: str("body-file"),
        });
      const classification =
        (gate === "review-readiness" || gate === "ship-preflight") && openedNow !== undefined
          ? classifyOpenedRun(openedNow, creationTicketForRun(dir, openedNow), dir, project)
          : undefined;
      const structured =
        classification?.kind === "bound" &&
        classification.binding.mode === "on" &&
        classification.binding.required_checks.some((check) => check.structured_command !== undefined);
      if (gate === "review-readiness" && (structured || (openedNow === undefined && runnerOwnedEvidence(dir)))) {
        const refusal = structuredShipEvidenceRefusal(dir, run, project);
        if (refusal !== undefined) {
          io.err(`ak lifecycle record: refused: ${refusal}`);
          return 1;
        }
      }
      // The ship handoff itself judges the receipts, not only a `check` a caller remembered to run:
      // an opened run whose ticket declares evidence may not record ship-preflight (and so may not
      // close, merge or publish) until the pre-ship gates hold for the exact head. Runs with no
      // task-bound record, and opened runs whose ticket declares no criteria or named verification,
      // keep the routes they had.
      // A Firstmate-bound run whose binding_run_id names a parent that passes Runner.start's
      // charter checks, and whose child classifies as bound against that parent with a matching
      // ticket hash can use the Firstmate audit for ordinary evidence. A frozen structured
      // obligation is checked before lifecycle preflight as well.
      if (
        policy === undefined &&
        gate === "ship-preflight" &&
        ((openedNow === undefined && runnerOwnedEvidence(dir)) ||
          (ticketDeclaresEvidence(dir, run, openedNow) &&
            (structured || !validatedBoundParent(openedNow, dir, project))))
      ) {
        const pre = checkGates({ dir, run, gates: PRE_SHIP_GATES, project, forkBound });
        if (!pre.ok) {
          for (const refusal of pre.refusals) io.err(`ak lifecycle record: ${refusal}`);
          return 1;
        }
        for (const note of pre.notes) io.err(note);
      }
      const recordArgs: RecordArgs = {
        dir,
        run,
        gate,
        project,
        receipts: receipts.map((path) => resolve(cwd, path)),
        delegationClass,
        implementer,
        verdict,
        bypass,
        retainOnly: flags.get("retain-only") === true,
      };
      if (policy !== undefined) {
        recordArgs.policy =
          opened?.policy?.supervisor === undefined ? policy : { ...policy, supervisor: opened.policy.supervisor };
        recordArgs.command = command;
      }
      const r = recordGate(recordArgs);
      if (!r.ok) {
        io.err(`ak lifecycle record: ${r.reason}`);
        return 1;
      }
      if (gate === "ship-preflight") closeRun(dir, run, r.record.recorded_at);
      for (const line of r.skipped) io.err(`note: ${line}`);
      io.out(`recorded ${gate} for run ${run} at ${short(r.record.snapshot)}: ${r.path}`);
      if (r.failed === true) {
        io.err(`failed evidence: ${JSON.stringify(command)} exited ${String(r.record.commands?.at(-1)?.exit_status)}`);
        return 1;
      }
      return 0;
    } finally {
      held.release();
    }
  }

  const runPolicy = readRunRecord(dir, run)?.policy;
  if (readRunRecord(dir, run) !== undefined && runPolicy?.name !== policy?.name) {
    io.err(
      `ak lifecycle check: refused: run ${run} was opened under the ${runPolicy?.name ?? "legacy"} policy, and this check resolves the ${policy?.name ?? "legacy"} policy`,
    );
    return 1;
  }
  const names = (str("gates") ?? (runPolicy === undefined ? PRE_SHIP_GATES : UNATTENDED_PRE_SHIP_GATES).join(","))
    .split(",")
    .filter((g) => g !== "");
  const unknown = names.filter((g) => !isGate(g) && !(runPolicy !== undefined && isPhaseGate(g)));
  if (names.length === 0 || unknown.length > 0) {
    io.err(
      `ak lifecycle check: --gates takes ${GATES.join(", ")}${unknown.length > 0 ? `, not ${unknown.join(", ")}` : ""}`,
    );
    return 2;
  }
  const held = holdLane(io, "check", project, dir, flags.has("lanes"), str("timeout-minutes"), str("pool"));
  if (!held.ok) return held.code;
  try {
    const checks: CheckArgs = {
      dir,
      run,
      gates: names as Gate[],
      project,
      forkBound,
      evidence: flags.get("evidence") === true,
    };
    const result = checkGates(checks);
    const reviewerDirectory = str("reviewer-evidence");
    if (reviewerDirectory !== undefined) {
      if (result.decision === undefined) {
        io.err("ak lifecycle check: no task-bound ship decision to export");
        return 1;
      }
      try {
        const destination = resolve(cwd, reviewerDirectory);
        const ledger = str("reviewer-ledger");
        const proof = str("reviewer-proof");
        exportReviewerEvidence(
          checks,
          result.decision,
          destination,
          result.reviewerContext,
          ledger === undefined ? undefined : resolve(cwd, ledger),
          proof === undefined ? undefined : resolve(cwd, proof),
        );
        io.err(`Reviewer report: ${join(destination, "index.html")}`);
      } catch (error) {
        io.err(`ak lifecycle check: reviewer export failed: ${String(error)}`);
        return 1;
      }
    }
    if (result.ok) for (const note of result.notes) io.err(note);
    if (flags.get("json") === true)
      io.out(JSON.stringify(result.decision ?? { run, dir, gates: names, ...result }, null, 2));
    else if (result.ok) io.out(`ok: run ${run} has current evidence for ${names.join(", ")} at ${short(result.head!)}`);
    else for (const r of result.refusals) io.err(r);
    // A named run the store has never heard of is more likely a typo than a run with nothing recorded yet.
    if (!result.ok && explicitRun !== undefined && !knownRuns(dir).includes(safeRunId(run)))
      io.err(`note: in ${dir}, ${unknownSelector("run", run, knownRuns(dir))}`);
    return result.ok ? 0 : 1;
  } finally {
    held.release();
  }
}

const subdirectories = (at: string): string[] =>
  existsSync(at)
    ? readdirSync(at, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    : [];

/** The runs a store holds: a directory per run with records, and `runs/<run>` per opened run. */
function knownRuns(dir: string): string[] {
  const reserved = new Set(["runs", "branches", "grant-runs"]);
  return [
    ...new Set([...subdirectories(dir).filter((name) => !reserved.has(name)), ...subdirectories(join(dir, "runs"))]),
  ].toSorted();
}

/** Run as a script: `node bin/ak-gate.mjs <subcommand> …` from a bundle, or `bun src/lifecycle/gate.ts …`. */
function invokedDirectly(): boolean {
  const script = process.argv[1];
  if (script === undefined) return false;
  try {
    const self = realpathSync(new URL(import.meta.url));
    if (pathToFileURL(realpathSync(script)).href !== pathToFileURL(self).href) return false;
    // Firstmate's packaged verbs import this module into bin/ak. The maintenance CLI owns that file.
    // GATE_ENTRY is rewritten true only when building ak-gate.mjs, so a renamed copy still runs.
    return GATE_ENTRY || basename(self) === "gate.ts";
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  process.exitCode = main(process.argv.slice(2), { out: (l) => console.log(l), err: (l) => console.error(l) });
}
