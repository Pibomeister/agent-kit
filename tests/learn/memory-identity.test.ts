/**
 * Repository identity: a second checkout of a registered repository, by clone or by a gate
 * worktree of a bare repository, uses the registered root's ledgers instead of being refused;
 * repositories that only share a folder name stay apart.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeOrigin, repoIdentity, sameRepository } from "../../src/learn/core/identity.ts";
import { run } from "../../src/learn/core/proc.ts";
import { projectFolderName, tickLogPath } from "../../src/learn/core/paths.ts";
import { readText } from "../../src/learn/core/store.ts";
import { ensureMemoryLedger, memoryDir, writeLesson } from "../../src/learn/memory/ledger.ts";
import {
  discoverProjects,
  readRegistry,
  readWorktrees,
  registerRoot,
  registerSession,
} from "../../src/learn/memory/registry.ts";
import { sessionStartBlock } from "../../src/learn/memory/session-context.ts";
import { gitRepo, projectScratch, removeProjectScratch, testContext } from "./helpers.ts";

afterAll(removeProjectScratch);

function git(dir: string, ...args: string[]): void {
  const result = run(["git", "-C", dir, ...args]);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
}

function checkout(dir: string, origin?: string): string {
  const root = gitRepo(dir);
  if (origin !== undefined) git(root, "remote", "add", "origin", origin);
  return root;
}

function seedLesson(ctx: ReturnType<typeof testContext>, root: string, statement: string): void {
  const ledger = ensureMemoryLedger(memoryDir(ctx.config, root));
  writeFileSync(ledger.path("memory.md"), "## Current state\n- seeded [obs:1]\n");
  writeLesson(
    ledger.path("lessons", "ls-001.md"),
    { id: "ls-001", statement, status: "confirmed", confidence: "0.90" },
    "\n",
  );
}

describe("normalizeOrigin", () => {
  test("ssh, scp-like and https spellings of one remote are equal; the host is lower-cased", () => {
    const forms = [
      "git@GitHub.com:Acme/shop.git",
      "ssh://git@github.com/Acme/shop",
      "ssh://git@github.com:22/Acme/shop.git",
      "https://github.com/Acme/shop.git",
      "https://user@github.com/Acme/shop/",
    ];
    expect(new Set(forms.map(normalizeOrigin))).toEqual(new Set(["github.com/Acme/shop"]));
  });

  test("an scp-like absolute path and its ssh URL name the same self-hosted remote", () => {
    const forms = ["git@git.example.com:/srv/shop.git", "ssh://git@git.example.com/srv/shop.git"];
    expect(new Set(forms.map(normalizeOrigin))).toEqual(new Set(["git.example.com/srv/shop"]));
  });

  test("a local path or a file URL is not a network identity", () => {
    for (const local of ["/Users/x/shop", "../shop", "file:///Users/x/shop", "C:\\repos\\shop", ""])
      expect(normalizeOrigin(local)).toBeNull();
  });
});

describe("repoIdentity", () => {
  test("a checkout without an origin falls back to its root commit; one with a local origin does too", () => {
    const base = projectScratch();
    const plain = checkout(join(base, "plain"));
    const identity = repoIdentity(plain);
    expect(identity?.id).toMatch(/^root:[0-9a-f]{40}$/);
    const local = checkout(join(base, "local"), plain);
    expect(repoIdentity(local)).toEqual(identity);
  });

  test("different network origins never match, even with one root commit", () => {
    const base = projectScratch();
    const a = repoIdentity(checkout(join(base, "a", "shop"), "git@github.com:acme/shop.git"));
    const b = repoIdentity(checkout(join(base, "b", "shop"), "git@github.com:other/shop.git"));
    if (a === null || b === null) throw new Error("both checkouts have an identity");
    expect(a.rootCommit).toBe(b.rootCommit ?? "");
    expect(sameRepository(a, b)).toBe(false);
  });
});

describe("registerSession", () => {
  test("two clones of one origin resolve to one ledger, with no registry warning", () => {
    const base = projectScratch();
    const first = checkout(join(base, "work", "shop"), "git@github.com:acme/shop.git");
    const second = checkout(join(base, "mate", "shop"), "https://github.com/acme/shop");
    const ctx = testContext({ cwd: first });
    expect(registerSession(ctx.config, first).ledgerRoot).toBe(first);
    seedLesson(ctx, first, "clone shared lesson");
    const place = registerSession(ctx.config, second);
    expect(place).toMatchObject({ ledgerRoot: first, refusal: null, warnings: [] });
    expect(readWorktrees(ctx.config)[second]).toBe(first);
    expect(Object.values(readRegistry(ctx.config)).map((entry) => entry.root)).toEqual([first]);
    const block = sessionStartBlock({ ...ctx, cwd: second });
    expect(block).toContain("- clone shared lesson [ls-001]");
    const warnings: string[] = [];
    discoverProjects(ctx.config, [{ project: "shop", cwd: second, last_seen: Date.now() }], (w) => warnings.push(w));
    expect(warnings).toEqual([]);
    expect(readText(tickLogPath(ctx.config))).not.toContain("registry warning");
  });

  test("an entry registered before identities were recorded is identified once and matched", () => {
    const base = projectScratch();
    const first = checkout(join(base, "work", "shop"), "git@github.com:acme/shop.git");
    const second = checkout(join(base, "mate", "shop-two"), "git@github.com:acme/shop.git");
    const ctx = testContext({ cwd: first });
    registerRoot(ctx.config, first);
    expect(readRegistry(ctx.config)[projectFolderName(first)]?.identity).toBeUndefined();
    expect(registerSession(ctx.config, second).ledgerRoot).toBe(first);
    expect(readRegistry(ctx.config)[projectFolderName(first)]?.identity).toBe("github.com/acme/shop");
  });

  test("a gate worktree of a bare repository whose origin is a local path resolves to the source ledger", () => {
    const base = projectScratch();
    const source = checkout(join(base, "work", "shop"), "git@github.com:acme/shop.git");
    const bare = join(base, ".no-mistakes", "repos", "abc123.git");
    mkdirSync(join(base, ".no-mistakes", "repos"), { recursive: true });
    git(base, "clone", "-q", "--bare", source, bare);
    const worktree = join(base, ".no-mistakes", "worktrees", "abc123-1");
    git(bare, "worktree", "add", "-q", "--detach", worktree, "HEAD");
    expect(repoIdentity(bare)?.id).toMatch(/^root:/);
    const ctx = testContext({ cwd: source });
    sessionStartBlock(ctx);
    seedLesson(ctx, source, "gate worktree lesson");
    const block = sessionStartBlock({ ...ctx, cwd: realpathSync(worktree) });
    expect(block).toContain("- gate worktree lesson [ls-001]");
    expect(readText(tickLogPath(ctx.config))).not.toContain("registry warning");
  });

  test("a folder whose repository was replaced is re-identified, so a clone of the old one is not mapped to it", () => {
    const base = projectScratch();
    const spot = join(base, "work", "shop");
    const ctx = testContext({ cwd: checkout(spot, "git@github.com:acme/shop.git") });
    registerSession(ctx.config, spot);
    rmSync(spot, { recursive: true, force: true });
    const replaced = checkout(spot, "git@github.com:other/shop.git");
    expect(registerSession(ctx.config, replaced).ledgerRoot).toBe(replaced);
    expect(readRegistry(ctx.config)[projectFolderName(replaced)]?.identity).toBe("github.com/other/shop");
    const acme = checkout(join(base, "mate", "shop-acme"), "git@github.com:acme/shop.git");
    expect(registerSession(ctx.config, acme).ledgerRoot).toBe(acme);
  });

  test("two unrelated repositories with the same folder name stay separate", () => {
    const base = projectScratch();
    const first = checkout(join(base, "p", "shop"), "git@github.com:acme/shop.git");
    const other = checkout(join(base, "q", "shop"), "git@github.com:other/shop.git");
    const ctx = testContext({ cwd: first });
    registerSession(ctx.config, first);
    seedLesson(ctx, first, "acme only lesson");
    const place = registerSession(ctx.config, other);
    expect(place.ledgerRoot).toBe(other);
    expect(readWorktrees(ctx.config)[other]).toBeUndefined();
    expect(sessionStartBlock({ ...ctx, cwd: other })).not.toContain("acme only lesson");
  });

  test("an unrelated repository cloned where a mapped second clone stood keeps its own ledgers", () => {
    const base = projectScratch();
    const first = checkout(join(base, "work", "shop"), "git@github.com:acme/shop.git");
    const spot = join(base, "mate", "shop");
    const second = checkout(spot, "https://github.com/acme/shop");
    const ctx = testContext({ cwd: first });
    registerSession(ctx.config, first);
    seedLesson(ctx, first, "acme only lesson");
    expect(registerSession(ctx.config, second).ledgerRoot).toBe(first);
    rmSync(spot, { recursive: true, force: true });
    const other = checkout(spot, "git@github.com:other/tool.git");
    expect(registerSession(ctx.config, other).ledgerRoot).toBe(other);
    expect(readWorktrees(ctx.config)[other]).toBeUndefined();
    expect(sessionStartBlock({ ...ctx, cwd: other })).not.toContain("acme only lesson");
  });

  test("a root registered under its own path keeps its own ledgers", () => {
    const base = projectScratch();
    const first = checkout(join(base, "a", "shop"), "git@github.com:acme/shop.git");
    const second = checkout(join(base, "b", "shop-copy"), "git@github.com:acme/shop.git");
    const ctx = testContext({ cwd: first });
    registerRoot(ctx.config, second);
    registerRoot(ctx.config, first);
    expect(registerSession(ctx.config, second).ledgerRoot).toBe(second);
  });
});
