/**
 * A git-versioned ledger directory: one commit per completed job, one lock per
 * ledger. A failed or rejected reflect, and a failed nightly, commit nothing;
 * the git-tracked rows they record ride in the next commit.
 *
 * Raw layers are never reverted. Wiki layers (pattern pages, memory, lessons,
 * guardrails) are revertible through git. That
 * asymmetry is the point: a rolled-back guardrail stays on record as having
 * been tried. A raw layer kept in the SQLite store (`RAW_STORE_FILE`) is never
 * committed at all: it is rewritten in place, and git would only copy it.
 */
import { randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, type RunResult } from "./proc.ts";
import { SECRET_REDACTIONS_FILE } from "./store.ts";
import type { CommitReceipt } from "./work.ts";

/** The ledger's raw SQLite store (`memory/raw-store.ts`). `commit` never stages it or its journal. */
export const RAW_STORE_FILE = "raw/learn.sqlite";

/** The review ledger's raw event log, appended by the prompt hook without the ledger lock. */
export const EVENTS_FILE = "raw/review-events.jsonl";

/** The memory ledger's per-session exposure rows, appended by the session-start hook without the lock. */
export const OUTCOMES_FILE = "raw/outcomes.jsonl";

/**
 * Raw records appended without the ledger lock, by hooks and the secret gate. `restore` never
 * rewinds them: a row appended while a judge call held the lock must survive its rollback.
 */
const UNLOCKED_APPENDS = [EVENTS_FILE, SECRET_REDACTIONS_FILE, OUTCOMES_FILE].map((path) => `:(exclude)${path}`);

/** The commit trailer that names the application a ledger commit carries. */
const APPLY_TRAILER = "Ak-Apply-Id";

/**
 * What a ledger commit stages: everything but locks, the rotated pipeline log and the raw store.
 * Lock files are excluded here as well as in `.gitignore`, because ledgers seeded before `.lock*` was
 * ignored still list only `.lock`, and a competing process's transient lock file must never be staged.
 */
const STAGED = [".", ":(exclude).lock*", ":(exclude)raw/.pipeline.1.log", `:(exclude)${RAW_STORE_FILE}*`];

/** `git add` exits 1 when a path it was named is gitignored, after staging everything else; only that report is benign. */
function staged(result: RunResult): boolean {
  return result.code === 0 || (result.code === 1 && result.stderr.trim().startsWith("The following paths are ignored"));
}

function firstLine(result: RunResult): string {
  const text = `${result.stderr}\n${result.stdout}`.trim();
  return (text.split("\n")[0] ?? "").slice(0, 300) || `git exited ${result.code}`;
}

export const GIT_ENV = {
  GIT_AUTHOR_NAME: "ak learn",
  GIT_AUTHOR_EMAIL: "ak-learn@local",
  GIT_COMMITTER_NAME: "ak learn",
  GIT_COMMITTER_EMAIL: "ak-learn@local",
};

export class Ledger {
  constructor(readonly dir: string) {}

  path(...parts: string[]): string {
    return join(this.dir, ...parts);
  }

  git(args: readonly string[], timeoutMs = 60_000) {
    return run(["git", ...args], { cwd: this.dir, timeoutMs, env: { ...process.env, ...GIT_ENV } });
  }

  /** `git` against a private index file, so the ledger's own index is never touched. */
  private gitIndexed(index: string, args: readonly string[]) {
    return run(["git", ...args], {
      cwd: this.dir,
      timeoutMs: 60_000,
      env: { ...process.env, ...GIT_ENV, GIT_INDEX_FILE: index },
    });
  }

  /**
   * The working tree as a commit would stage it, written as a git tree object, without touching the
   * index or HEAD. The `UNLOCKED_APPENDS` keep their HEAD content, so a hook's append does not change
   * it. Null when git cannot say. `restore` puts the tree back to it (ADR-0019).
   */
  snapshot(): string | null {
    const index = join(tmpdir(), `ak-ledger-index-${process.pid}-${randomBytes(6).toString("hex")}`);
    try {
      if (this.head() !== null && this.gitIndexed(index, ["read-tree", "HEAD"]).code !== 0) return null;
      if (!staged(this.gitIndexed(index, ["add", "-A", "--", ...STAGED, ...UNLOCKED_APPENDS]))) return null;
      const tree = this.gitIndexed(index, ["write-tree"]);
      return tree.code === 0 ? tree.stdout.trim() : null;
    } finally {
      rmSync(index, { force: true });
    }
  }

  /**
   * Put every staged path of the working tree back to `tree` (a `snapshot`): a path added since is
   * removed, a changed or removed one is written back. The index, HEAD, ignored files and the
   * `UNLOCKED_APPENDS` are left alone. True only when every other path then matches `tree`.
   */
  restore(tree: string): boolean {
    const current = this.snapshot();
    if (current === null) return false;
    if (current === tree) return true;
    const owned = ["--", ".", ...UNLOCKED_APPENDS];
    const diff = this.git(["diff", "--name-status", "--no-renames", "-z", tree, current, ...owned]);
    if (diff.code !== 0) return false;
    const fields = diff.stdout.split("\0").filter((field) => field !== "");
    const back: string[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const path = fields[i + 1] ?? "";
      if (fields[i] === "A") rmSync(join(this.dir, path), { force: true });
      else back.push(path);
    }
    // Written from a private index holding `tree`, so a lock on the ledger's own index cannot stop it.
    const index = join(tmpdir(), `ak-ledger-index-${process.pid}-${randomBytes(6).toString("hex")}`);
    try {
      if (this.gitIndexed(index, ["read-tree", tree]).code !== 0) return false;
      if (back.length > 0 && this.gitIndexed(index, ["checkout-index", "-f", "--", ...back]).code !== 0) return false;
    } finally {
      rmSync(index, { force: true });
    }
    const after = this.snapshot();
    return after !== null && this.git(["diff", "--quiet", tree, after, ...owned]).code === 0;
  }

  /**
   * The tree to roll effects back to: `tree`, a snapshot taken while HEAD was `head`, except that a
   * path a commit since `head` changed keeps that commit's content, so a rollback over a moved HEAD
   * takes back only what no commit carries. Null when `head` is not an ancestor of HEAD or git cannot say.
   */
  rollbackTarget(tree: string, head: string): string | null {
    const now = this.head();
    if (now === null) return null;
    if (now === head) return tree;
    if (this.git(["merge-base", "--is-ancestor", head, now]).code !== 0) return null;
    const diff = this.git(["diff", "--name-only", "--no-renames", "-z", head, now]);
    if (diff.code !== 0) return null;
    const paths = diff.stdout.split("\0").filter((path) => path !== "");
    const index = join(tmpdir(), `ak-ledger-index-${process.pid}-${randomBytes(6).toString("hex")}`);
    try {
      if (this.gitIndexed(index, ["read-tree", tree]).code !== 0) return null;
      for (const path of paths) {
        const entry = this.git(["ls-tree", "-z", now, "--", path]).stdout.split("\0")[0] ?? "";
        const match = /^(\d+) blob ([0-9a-f]+)\t/.exec(entry);
        const args =
          match === null
            ? ["update-index", "--force-remove", "--", path]
            : ["update-index", "--add", "--cacheinfo", `${match[1]},${match[2]},${path}`];
        if (this.gitIndexed(index, args).code !== 0) return null;
      }
      const written = this.gitIndexed(index, ["write-tree"]);
      return written.code === 0 ? written.stdout.trim() : null;
    } finally {
      rmSync(index, { force: true });
    }
  }

  /** The first parent of `sha`, or null. */
  parent(sha: string): string | null {
    const result = this.git(["rev-parse", "--verify", "--quiet", `${sha}^`]);
    return result.code === 0 ? result.stdout.trim() : null;
  }

  get initialized(): boolean {
    return existsSync(join(this.dir, ".git"));
  }

  /**
   * Create the directory, the git repository and any missing seed files, then
   * commit. Existing files are never overwritten, so this is safe on every run.
   */
  ensure(seed: Readonly<Record<string, string>>, message = "init ledger"): this {
    mkdirSync(this.dir, { recursive: true });
    const fresh = !this.initialized;
    if (fresh) this.git(["init", "-q"]);
    for (const [name, text] of Object.entries(seed)) {
      const target = join(this.dir, name);
      if (existsSync(target)) continue;
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, text);
    }
    if (fresh) this.commit(message);
    return this;
  }

  /**
   * Stage ledger files (`STAGED`), commit and return the new HEAD sha, or null when there was nothing
   * to commit. The review pipeline log's rotated generation and the raw store are excluded from
   * staging because ledgers seeded before they existed do not ignore them.
   */
  commit(message: string): string | null {
    const receipt = this.commitReceipt(message);
    return receipt.kind === "committed" ? receipt.sha : null;
  }

  /**
   * Stage, commit and verify, returning what happened (ADR-0019). `no_change` is returned only when
   * staging succeeded and git reports the index equal to HEAD; any failed git step is `failed` with
   * its stage, never a no-change. With `applyId` (and `also`), the commit carries one `Ak-Apply-Id:`
   * trailer per id, so an application interrupted after its commit is found again by `appliedCommit`.
   */
  commitReceipt(message: string, applyId: string | null = null, also: readonly string[] = []): CommitReceipt {
    // Whether anything is staged is decided by the diff below.
    const added = this.git(["add", "-A", "--", ...STAGED]);
    if (!staged(added)) return { kind: "failed", stage: "stage", reason: firstLine(added) };
    const before = this.head();
    // An unborn branch has no HEAD to compare against: anything staged is a change.
    const diff =
      before === null
        ? { code: 1, stdout: "", stderr: "", timedOut: false }
        : this.git(["diff", "--cached", "--quiet"]);
    if (diff.code === 0) return { kind: "no_change", head: before, verified_by: "index-clean" };
    if (diff.code !== 1) return { kind: "failed", stage: "diff", reason: firstLine(diff) };
    const ids = applyId === null ? also : [applyId, ...also];
    const body = ids.length === 0 ? message : `${message}\n\n${ids.map((id) => `${APPLY_TRAILER}: ${id}`).join("\n")}`;
    const result = this.git(["commit", "-q", "--no-gpg-sign", "-m", body]);
    if (result.code !== 0) return { kind: "failed", stage: "commit", reason: firstLine(result) };
    const after = this.head();
    if (after === null || after === before) return { kind: "failed", stage: "verify", reason: "HEAD did not move" };
    return { kind: "committed", sha: after, apply_id: applyId };
  }

  /** The commit that carries `applyId`'s trailer, or null when none does (or git cannot say). */
  appliedCommit(applyId: string): string | null {
    const result = this.git(["log", "--format=%H", "-F", `--grep=${APPLY_TRAILER}: ${applyId}`, "-n", "1"]);
    if (result.code !== 0) return null;
    const sha = result.stdout.trim();
    return sha === "" ? null : sha;
  }

  head(): string | null {
    const result = this.git(["rev-parse", "HEAD"]);
    return result.code === 0 ? result.stdout.trim() : null;
  }

  /**
   * What a `--to` that names no commit is told. A revision has no "nearest"
   * spelling worth computing, so the candidates are the commits a rollback
   * most often wants: the latest three, newest first.
   */
  unknownRevision(rev: string): string {
    const recent = this.git(["log", "-3", "--format=%h %s"])
      .stdout.split("\n")
      .filter((line) => line.trim() !== "");
    return `unknown revision ${rev}; ${recent.length === 0 ? "the ledger has no commits" : `latest: ${recent.join("; ")}`}`;
  }

  /**
   * `git revert --no-edit <sha>`. True only when git exits 0 and HEAD moved; false otherwise,
   * after aborting the revert.
   */
  revert(sha: string): boolean {
    const before = this.head();
    const result = this.git(["revert", "--no-edit", "--no-gpg-sign", sha]);
    if (result.code === 0 && this.head() !== before) return true;
    this.git(["revert", "--abort"]);
    return false;
  }

  /**
   * Take the ledger's exclusive lock without waiting. Returns a release
   * function, or null when another live run holds it; the loser exits quietly.
   *
   * The lock file carries the holder's pid. A lock whose pid is no longer alive
   * is stale and is taken over, which is what a crashed job leaves behind.
   */
  tryLock(name = ".lock"): (() => void) | null {
    mkdirSync(this.dir, { recursive: true });
    return acquireLock(join(this.dir, name));
  }
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** An unparseable lock younger than this may still be settling; older, it is stale. */
const UNPARSEABLE_GRACE_MS = 30_000;

function readLock(path: string): { text: string; mtimeMs: number } | null {
  try {
    return { text: readFileSync(path, "utf8"), mtimeMs: statSync(path).mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Take the lock at `path`, or return null when someone else holds it.
 *
 * The pid is written to a private file first and then hard-linked into place,
 * so the lock path never exists empty: a crash or a full disk leaves at most a
 * stray private file, never a lock nobody can read. A lock whose holder is dead,
 * or whose contents are not a pid and are older than a grace period (left by an
 * older version), is stale and is taken over.
 */
export function acquireLock(path: string): (() => void) | null {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const own = `${path}.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let linked = false;
    try {
      writeFileSync(own, String(process.pid));
      linkSync(own, path);
      linked = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        rmSync(own, { force: true });
        throw error;
      }
    } finally {
      rmSync(own, { force: true });
    }
    if (linked) {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        rmSync(path, { force: true });
      };
    }

    const seen = readLock(path);
    // Vanished between our link and our read: try again.
    if (seen === null) continue;
    const holder = /^\d+$/.test(seen.text.trim()) ? Number.parseInt(seen.text.trim(), 10) : null;
    if (holder !== null && alive(holder)) return null;
    if (holder === null && Date.now() - seen.mtimeMs < UNPARSEABLE_GRACE_MS) return null;
    // Take the stale lock over by renaming it aside, never by deleting the path:
    // two processes that both judged it stale would otherwise each delete
    // whatever lock is there, including the one the other just created.
    const aside = `${path}.stale-${process.pid}-${Date.now()}`;
    try {
      renameSync(path, aside);
    } catch {
      return null;
    }
    const moved = readLock(aside);
    if (moved === null || moved.text !== seen.text || moved.mtimeMs !== seen.mtimeMs) {
      // What was moved is not the lock judged stale: put it back and stand down.
      try {
        linkSync(aside, path);
      } catch {
        // Someone holds the path again; theirs stands.
      }
      rmSync(aside, { force: true });
      return null;
    }
    rmSync(aside, { force: true });
  }
  return null;
}
