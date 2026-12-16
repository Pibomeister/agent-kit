/**
 * What makes two checkouts the same repository, independent of where either sits on disk.
 *
 * The identity is the normalised `origin` URL: the host in lower case, no scheme, user, default
 * port or `.git` suffix, so the ssh and https spellings of one remote are equal. A repository with
 * no origin, or whose origin is a local path (a no-mistakes gate repository clones the working
 * checkout), falls back to `root:<sha>`, its first root commit. A folder name never contributes.
 */
import { run } from "./proc.ts";

export interface RepoIdentity {
  /** The normalised origin, or `root:<sha>` when there is none. */
  id: string;
  /** The lexically first root commit reachable from HEAD, or from any ref when HEAD has none. */
  rootCommit: string | null;
}

/**
 * `url` as `host[:port]/path`, or null for a local path or anything that is not a network remote.
 * `git@host:owner/repo.git`, `ssh://git@host/owner/repo` and `https://host/owner/repo` are equal.
 */
export function normalizeOrigin(url: string): string | null {
  try {
    const trimmed = url.trim();
    // `C:\repo` or `C:/repo` is a Windows path, not the scp-like `host:path` form.
    if (trimmed === "" || /^[A-Za-z]:[\\/]/.test(trimmed)) return null;
    const remote = new URL(
      trimmed.includes("://") ? trimmed : trimmed.replace(/^((?:[^/@:]+@)?[^/:]+):(.+)$/, "ssh://$1/$2"),
    );
    if (!["https:", "http:", "ssh:", "git:"].includes(remote.protocol) || remote.hostname === "") return null;
    const path = remote.pathname
      .replace(/^\/+/, "/")
      .replace(/\/+$/, "")
      .replace(/\.git$/, "");
    if (path === "" || path === "/") return null;
    const port =
      (remote.protocol === "ssh:" && remote.port === "22") || (remote.protocol === "git:" && remote.port === "9418")
        ? ""
        : remote.port;
    return `${remote.hostname.toLowerCase()}${port === "" ? "" : `:${port}`}${path}`;
  } catch {
    return null;
  }
}

function git(dir: string, args: readonly string[]): string | null {
  const result = run(["git", "-C", dir, ...args], { timeoutMs: 10_000 });
  return result.code === 0 ? result.stdout.trim() : null;
}

function firstRoot(listing: string | null): string | null {
  const roots = (listing ?? "").split("\n").filter((line) => /^[0-9a-f]{40,64}$/.test(line));
  return roots.toSorted()[0] ?? null;
}

/**
 * The identity of the repository at `dir`: a main worktree, a linked worktree or a bare repository.
 * Spawns git, so it is for foreground use only. Null when git cannot read `dir` at all.
 */
export function repoIdentity(dir: string): RepoIdentity | null {
  const rootCommit =
    firstRoot(git(dir, ["rev-list", "--max-parents=0", "HEAD"])) ??
    firstRoot(git(dir, ["rev-list", "--max-parents=0", "--all"]));
  const origin = normalizeOrigin(git(dir, ["config", "--get", "remote.origin.url"]) ?? "");
  if (origin !== null) return { id: origin, rootCommit };
  return rootCommit === null ? null : { id: `root:${rootCommit}`, rootCommit };
}

/**
 * Whether two identities name one repository. Equal ids always do. A root-commit fallback also
 * matches a networked identity with the same root commit, which is how a gate repository whose
 * origin is a local path finds the checkout it was cloned from. Two different network origins
 * never match, even when they share a root commit, so a fork stays its own repository.
 */
export function sameRepository(a: RepoIdentity, b: RepoIdentity): boolean {
  if (a.id === b.id) return true;
  const fallback = a.id.startsWith("root:") || b.id.startsWith("root:");
  return fallback && a.rootCommit !== null && a.rootCommit === b.rootCommit;
}
