import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  CLEANUP_APPLY_REFUSED,
  CLEANUP_USAGE,
  procLiveCwds,
  runCleanup,
  type CleanupOptions,
} from "../../src/cleanup/cli.ts";
import { parseJson } from "../helpers/json.ts";
import { processScratch } from "../helpers/process-tmp.ts";

const OWNED = {
  tool: "ak",
  class: "ak-temp",
  run_id: "run-1",
  created_at: "2020-01-01T00:00:00.000Z",
};

const FUTURE = Date.now() + 48 * 60 * 60 * 1000;

const liveChildren: Array<ReturnType<typeof Bun.spawn>> = [];
afterEach(() => {
  for (const child of liveChildren.splice(0)) child.kill();
});

interface SpawnedGit {
  status: number;
  stdout: string;
  stderr: string;
}

function git(cwd: string, args: readonly string[]): SpawnedGit {
  const spawned = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  return { status: spawned.status ?? 1, stdout: spawned.stdout ?? "", stderr: spawned.stderr ?? "" };
}

function gitOk(cwd: string, args: readonly string[]): string {
  const spawned = git(cwd, args);
  if (spawned.status !== 0) throw new Error(`${args.join(" ")}\n${spawned.stderr}`);
  return spawned.stdout;
}

function initRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const init = spawnSync("git", ["init", "-q", dir], { encoding: "utf8" });
  if (init.status !== 0) throw new Error(init.stderr);
  gitOk(dir, ["config", "user.name", "t"]);
  gitOk(dir, ["config", "user.email", "t@t"]);
  writeFileSync(join(dir, ".gitignore"), ".work/\n");
  gitOk(dir, ["add", ".gitignore"]);
  gitOk(dir, ["commit", "-qm", "init"]);
  gitOk(dir, ["checkout", "-B", "main"]);
  const sha = gitOk(dir, ["rev-parse", "HEAD"]).trim();
  gitOk(dir, ["update-ref", "refs/remotes/origin/main", sha]);
  gitOk(dir, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  return sha;
}

function writeOwned(dir: string, extra: Record<string, string> = {}): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".ak-owned"), JSON.stringify({ ...OWNED, ...extra }));
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) },
    text: () => out.join("\n"),
  };
}

function run(argv: readonly string[], partial: Partial<CleanupOptions> & Pick<CleanupOptions, "cwd">) {
  const cap = capture();
  const code = runCleanup(argv, {
    io: cap.io,
    nowMs: FUTURE,
    liveCwds: () => [],
    ghPr: () => "none",
    stdinTty: false,
    stdoutTty: false,
    ...partial,
  });
  return { code, out: cap.out, err: cap.err, text: cap.text() };
}

function fixture() {
  const root = processScratch("ak-cleanup-");
  const repo = join(root, "repo");
  const tmp = join(root, "tmp");
  const trees = join(root, "trees");
  mkdirSync(tmp);
  mkdirSync(trees);
  const sha = initRepo(repo);
  return { root, repo, tmp, trees, sha };
}

function addWorktree(repo: string, path: string, branch: string, startPoint: string, owned: boolean): void {
  gitOk(repo, ["branch", branch, startPoint]);
  gitOk(repo, ["worktree", "add", path, branch]);
  if (owned) writeOwned(path, { class: "git-worktree" });
}

describe("ak cleanup dry-run", () => {
  test("prints class, path, reason and hold reason and writes nothing", () => {
    const fx = fixture();
    const stale = join(fx.tmp, "ak-review-stale");
    writeOwned(stale);
    const young = join(fx.tmp, "ak-cgi-young");
    mkdirSync(young);
    const ownedTree = join(fx.trees, "owned");
    addWorktree(fx.repo, ownedTree, "owned", fx.sha, true);
    const unowned = join(fx.trees, "unowned");
    addWorktree(fx.repo, unowned, "fm-unowned", fx.sha, false);
    const { code, text, err } = run([], { cwd: fx.repo, tmpdir: fx.tmp, nowMs: Date.now() });
    expect({ code, err }).toEqual({ code: 0, err: [] });
    expect(text).toContain("ak cleanup: dry-run (nothing deleted)");
    expect(text).toContain(`remove  ak-temp  ${stale}`);
    expect(text).toContain(`hold  ak-temp  ${young}`);
    expect(text).toContain("hold=too-recent");
    expect(text).toContain(`remove  git-worktree  ${ownedTree}`);
    expect(text).toContain(`hold  git-worktree  ${unowned}`);
    expect(text).toContain("hold=unowned");
    expect(text).toContain(`hold  git-worktree  ${fx.repo}`);
    expect(text).toContain("hold=main-tree");
    expect(text).toContain("skip  orca  -  not implemented in this slice (fail closed)");
    expect(text).toContain("skip  herdr");
    expect(text).toContain("skip  tmux");
    expect(text).toContain("skip  chrome");
    expect(existsSync(stale)).toBe(true);
    expect(existsSync(ownedTree)).toBe(true);
  });
});

describe("ak cleanup never deletes live or unmerged work", () => {
  test("a live process cwd is held", () => {
    const fx = fixture();
    const live = join(fx.tmp, "ak-review-live");
    writeOwned(live);
    const child = Bun.spawn(["sleep", "30"], { cwd: live, stdout: "ignore", stderr: "ignore" });
    liveChildren.push(child);
    const { code, text } = run([], {
      cwd: fx.repo,
      tmpdir: fx.tmp,
      liveCwds: () => [live],
    });
    expect(code).toBe(0);
    expect(text).toContain(`hold  ak-temp  ${live}`);
    expect(text).toContain("hold=live");
    expect(existsSync(live)).toBe(true);
  });

  test("a recent heartbeat is held", () => {
    const fx = fixture();
    const dir = join(fx.tmp, "ak-index-beat");
    writeOwned(dir, { heartbeat_at: new Date(FUTURE - 1000).toISOString() });
    const { text } = run([], { cwd: fx.repo, tmpdir: fx.tmp });
    expect(text).toContain(`hold  ak-temp  ${dir}`);
    expect(text).toContain("hold=live");
  });

  test("unmerged commits are held", () => {
    const fx = fixture();
    const wt = join(fx.trees, "unmerged");
    addWorktree(fx.repo, wt, "unmerged", fx.sha, true);
    gitOk(wt, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "ahead"]);
    const { text } = run([], { cwd: fx.repo, tmpdir: fx.tmp });
    expect(text).toContain(`hold  git-worktree  ${wt}`);
    expect(text).toContain("hold=unmerged");
  });

  test("a dirty tree is held", () => {
    const fx = fixture();
    const wt = join(fx.trees, "dirty");
    addWorktree(fx.repo, wt, "dirty", fx.sha, true);
    writeFileSync(join(wt, "dirt.txt"), "no\n");
    const { text } = run([], { cwd: fx.repo, tmpdir: fx.tmp });
    expect(text).toContain(`hold  git-worktree  ${wt}`);
    expect(text).toContain("hold=dirty");
  });

  test("a stash is held", () => {
    const fx = fixture();
    const wt = join(fx.trees, "stash");
    addWorktree(fx.repo, wt, "stash", fx.sha, true);
    writeFileSync(join(wt, "stashed.txt"), "s\n");
    gitOk(wt, ["add", "stashed.txt"]);
    gitOk(wt, ["stash", "push", "-m", "wip"]);
    const { text } = run([], { cwd: fx.repo, tmpdir: fx.tmp });
    expect(text).toContain(`hold  git-worktree  ${wt}`);
    expect(text).toContain("hold=stash");
  });

  test("an open pull request is held", () => {
    const fx = fixture();
    const wt = join(fx.trees, "pr");
    addWorktree(fx.repo, wt, "pr-branch", fx.sha, true);
    const { text } = run([], {
      cwd: fx.repo,
      tmpdir: fx.tmp,
      ghPr: (head) => (head === "pr-branch" ? "open" : "none"),
    });
    expect(text).toContain(`hold  git-worktree  ${wt}`);
    expect(text).toContain("hold=open-pr");
  });

  test("gh failure is held", () => {
    const fx = fixture();
    const wt = join(fx.trees, "ghfail");
    addWorktree(fx.repo, wt, "gh-fail", fx.sha, true);
    const { text } = run([], { cwd: fx.repo, tmpdir: fx.tmp, ghPr: () => "failed" });
    expect(text).toContain(`hold  git-worktree  ${wt}`);
    expect(text).toContain("hold=gh-failure");
  });
});

describe("ak cleanup --apply", () => {
  test("non-tty --apply is refused and deletes nothing", () => {
    const fx = fixture();
    const stale = join(fx.tmp, "ak-review-stale");
    writeOwned(stale);
    const receipt = join(fx.root, "receipt.jsonl");
    const { code, err } = run(["--apply", "--receipt", receipt], {
      cwd: fx.repo,
      tmpdir: fx.tmp,
      stdinTty: false,
      stdoutTty: false,
    });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain(CLEANUP_APPLY_REFUSED);
    expect(existsSync(stale)).toBe(true);
    expect(existsSync(receipt)).toBe(false);
  });

  test("tty apply writes a receipt, deletes the removable row, and a second run reports absent", () => {
    const fx = fixture();
    const stale = join(fx.tmp, "ak-council-gone");
    writeOwned(stale);
    const keep = join(fx.tmp, "ak-review-live");
    writeOwned(keep);
    const work = join(fx.repo, ".work", "old");
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "x"), "x\n");
    const orca = join(fx.tmp, "orca-cache");
    mkdirSync(orca);
    const receipt = join(fx.root, "receipt.jsonl");
    const first = run(["--apply", "--receipt", receipt], {
      cwd: fx.repo,
      tmpdir: fx.tmp,
      stdinTty: true,
      stdoutTty: true,
      liveCwds: () => [keep],
    });
    expect(first.code).toBe(0);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(keep)).toBe(true);
    expect(existsSync(work)).toBe(false);
    expect(existsSync(orca)).toBe(true);
    const lines = readFileSync(receipt, "utf8").trim().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(parseJson(lines[0] ?? "{}")).toMatchObject({
      class: "ak-temp",
      path: stale,
      dry_run: false,
      command: `rm -rf -- ${stale}`,
    });
    const second = run(["--apply", "--receipt", receipt], {
      cwd: fx.repo,
      tmpdir: fx.tmp,
      stdinTty: true,
      stdoutTty: true,
      liveCwds: () => [keep],
    });
    expect(second.code).toBe(0);
    expect(second.text).toContain(`absent  ak-temp  ${stale}`);
  });

  test("a symlink out of the parent is refused and the target stays", () => {
    const fx = fixture();
    const outside = join(fx.root, "secret");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "keep\n");
    const link = join(fx.tmp, "ak-review-escape");
    symlinkSync(outside, link);
    const receipt = join(fx.root, "receipt.jsonl");
    const { code, text } = run(["--apply", "--receipt", receipt], {
      cwd: fx.repo,
      tmpdir: fx.tmp,
      stdinTty: true,
      stdoutTty: true,
    });
    expect(code).toBe(0);
    expect(text).toContain(`hold  ak-temp  ${link}`);
    expect(text).toContain("hold=path-escape");
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep\n");
    expect(existsSync(receipt) ? readFileSync(receipt, "utf8").trim() : "").toBe("");
  });
});

function ttyApply(fx: ReturnType<typeof fixture>, extra: Partial<CleanupOptions> = {}): ReturnType<typeof run> {
  return run(["--apply", "--receipt", join(fx.root, "receipt.jsonl")], {
    cwd: fx.repo,
    tmpdir: fx.tmp,
    stdinTty: true,
    stdoutTty: true,
    ...extra,
  });
}

function incompleteLiveCwds(): CleanupOptions["liveCwds"] {
  return () => ({ paths: [], complete: false });
}

const runningAsRoot = process.getuid !== undefined && process.getuid() === 0;

describe("ak cleanup review round 1", () => {
  test("F1 a symlinked .work does not delete the foreign tree", () => {
    const fx = fixture();
    const victim = join(fx.root, "victim-home", "precious");
    mkdirSync(victim, { recursive: true });
    writeFileSync(join(victim, "KEEP.txt"), "keep\n");
    symlinkSync(join(fx.root, "victim-home"), join(fx.repo, ".work"));
    const result = ttyApply(fx);
    expect(result.text).toContain(`hold  work-dir  ${join(fx.repo, ".work")}`);
    expect(result.text).toContain("hold=path-escape");
    expect(existsSync(join(victim, "KEEP.txt"))).toBe(true);
    expect(readFileSync(join(victim, "KEEP.txt"), "utf8")).toBe("keep\n");
    expect(result.code).toBe(0);
  });

  // This case reads the child's cwd back through /proc, which only Linux has.
  test.skipIf(process.platform !== "linux")("F2 a live cwd under a TMPDIR symlink is held using /proc", () => {
    const fx = fixture();
    const realTmp = fx.tmp;
    const linkTmp = join(fx.root, "tmp-link");
    symlinkSync(realTmp, linkTmp);
    const live = join(realTmp, "ak-review-liveproc");
    writeOwned(live);
    const child = Bun.spawn(["sleep", "30"], { cwd: live, stdout: "ignore", stderr: "ignore" });
    liveChildren.push(child);
    const procCwd = readlinkSync(`/proc/${child.pid}/cwd`);
    expect(procCwd).toBe(realpathSync(live));
    const cap = capture();
    const code = runCleanup(["--apply", "--receipt", join(fx.root, "receipt.jsonl")], {
      cwd: fx.repo,
      tmpdir: linkTmp,
      io: cap.io,
      nowMs: FUTURE,
      stdinTty: true,
      stdoutTty: true,
      ghPr: () => "none",
    });
    expect(code).toBe(0);
    expect(cap.text()).toContain(`hold  ak-temp  ${join(linkTmp, "ak-review-liveproc")}`);
    expect(cap.text()).toContain("hold=live");
    expect(existsSync(live)).toBe(true);
  });

  test("F3 an ignored secret.env holds the worktree dirty", () => {
    const fx = fixture();
    writeFileSync(join(fx.repo, ".gitignore"), ".work/\nsecret.env\n");
    gitOk(fx.repo, ["add", ".gitignore"]);
    gitOk(fx.repo, ["commit", "-qm", "ignore secret"]);
    const sha = gitOk(fx.repo, ["rev-parse", "HEAD"]).trim();
    gitOk(fx.repo, ["update-ref", "refs/remotes/origin/main", sha]);
    const wt = join(fx.trees, "ignored-secret");
    addWorktree(fx.repo, wt, "ignored-secret", sha, true);
    writeFileSync(join(wt, "secret.env"), "SECRET\n");
    const result = ttyApply(fx);
    expect(result.text).toContain(`hold  git-worktree  ${wt}`);
    expect(result.text).toContain("hold=dirty");
    expect(existsSync(join(wt, "secret.env"))).toBe(true);
    expect(readFileSync(join(wt, "secret.env"), "utf8")).toBe("SECRET\n");
    expect(existsSync(wt)).toBe(true);
  });

  test("F3 an untracked file holds the worktree dirty", () => {
    const fx = fixture();
    const wt = join(fx.trees, "untracked");
    addWorktree(fx.repo, wt, "untracked", fx.sha, true);
    writeFileSync(join(wt, "notes.txt"), "no\n");
    const result = ttyApply(fx);
    expect(result.text).toContain(`hold  git-worktree  ${wt}`);
    expect(result.text).toContain("hold=dirty");
    expect(existsSync(join(wt, "notes.txt"))).toBe(true);
  });

  test("T1 a clean merged owned worktree is removed and receipt-written", () => {
    const fx = fixture();
    const wt = join(fx.trees, "owned-clean");
    addWorktree(fx.repo, wt, "owned-clean", fx.sha, true);
    const result = ttyApply(fx);
    expect(result.code).toBe(0);
    expect(existsSync(wt)).toBe(false);
    expect(result.text).toContain(`deleted  git-worktree  ${wt}`);
    const lines = readFileSync(join(fx.root, "receipt.jsonl"), "utf8").trim().split("\n");
    expect(parseJson(lines[0] ?? "{}")).toMatchObject({
      class: "git-worktree",
      path: wt,
      dry_run: false,
      command: `git worktree remove -- ${wt}`,
    });
  });

  test("F4 TMPDIR inside a git work tree refuses ak-temp on apply", () => {
    const fx = fixture();
    const stale = join(fx.repo, "ak-review-inrepo");
    writeOwned(stale);
    const result = ttyApply(fx, { tmpdir: fx.repo });
    expect(result.code).toBe(2);
    expect(result.err.join("\n")).toContain("tmpdir is unsafe");
    expect(existsSync(stale)).toBe(true);
  });

  test("F4 TMPDIR equal to HOME refuses ak-temp on apply", () => {
    const fx = fixture();
    const home = join(fx.root, "home");
    mkdirSync(home);
    const stale = join(home, "ak-review-home");
    writeOwned(stale);
    const previous = process.env.HOME;
    process.env.HOME = home;
    try {
      const result = ttyApply(fx, { tmpdir: home });
      expect(result.code).toBe(2);
      expect(result.err.join("\n")).toContain("tmpdir is unsafe");
      expect(existsSync(stale)).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
    }
  });

  test("F5 a chrome/orca marker on a worktree is unowned and kept", () => {
    const fx = fixture();
    const wt = join(fx.trees, "fake-owned");
    addWorktree(fx.repo, wt, "fake-owned", fx.sha, false);
    writeFileSync(
      join(wt, ".ak-owned"),
      JSON.stringify({ tool: "chrome", class: "orca", run_id: "x", created_at: "2020-01-01T00:00:00.000Z" }),
    );
    const result = ttyApply(fx);
    expect(result.text).toContain(`hold  git-worktree  ${wt}`);
    expect(result.text).toContain("hold=unowned");
    expect(existsSync(wt)).toBe(true);
  });

  test("F5 extra marker keys and a non-ISO created_at are unowned", () => {
    const fx = fixture();
    const extra = join(fx.tmp, "ak-review-extra");
    writeOwned(extra, { extra: "1" });
    const badDate = join(fx.tmp, "ak-review-date");
    mkdirSync(badDate, { recursive: true });
    writeFileSync(
      join(badDate, ".ak-owned"),
      JSON.stringify({ tool: "ak-review", class: "ak-temp", run_id: "x", created_at: "yesterday" }),
    );
    const result = ttyApply(fx);
    expect(result.text).toContain(`hold  ak-temp  ${extra}`);
    expect(result.text).toContain(`hold  ak-temp  ${badDate}`);
    expect(result.text).toContain("hold=unowned");
    expect(existsSync(extra)).toBe(true);
    expect(existsSync(badDate)).toBe(true);
  });

  test("F6 gh exit 0 with empty stdout holds gh-failure", () => {
    const fx = fixture();
    const wt = join(fx.trees, "gh-empty");
    addWorktree(fx.repo, wt, "gh-empty", fx.sha, true);
    const bin = join(fx.root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), "#!/bin/sh\necho auth >&2\nexit 0\n");
    chmodSync(join(bin, "gh"), 0o755);
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous ?? ""}`;
    try {
      const cap = capture();
      const code = runCleanup(["--apply", "--receipt", join(fx.root, "receipt.jsonl")], {
        cwd: fx.repo,
        tmpdir: fx.tmp,
        io: cap.io,
        nowMs: FUTURE,
        stdinTty: true,
        stdoutTty: true,
        liveCwds: () => [],
      });
      expect(code).toBe(0);
      expect(cap.text()).toContain(`hold  git-worktree  ${wt}`);
      expect(cap.text()).toContain("hold=gh-failure");
      expect(existsSync(wt)).toBe(true);
    } finally {
      process.env.PATH = previous;
    }
  });

  test("F8 a tracked .work entry is held", () => {
    const fx = fixture();
    const keep = join(fx.repo, ".work", "keep-me");
    mkdirSync(keep, { recursive: true });
    writeFileSync(join(keep, "x"), "x\n");
    gitOk(fx.repo, ["add", "-f", ".work/keep-me"]);
    gitOk(fx.repo, ["commit", "-qm", "track keep-me"]);
    const result = ttyApply(fx);
    expect(result.text).toContain(`hold  work-dir  ${keep}`);
    expect(result.text).toContain("hold=tracked");
    expect(existsSync(keep)).toBe(true);
  });

  test("F8 a not-ignored .work entry is held", () => {
    const fx = fixture();
    writeFileSync(join(fx.repo, ".gitignore"), ".work/*.tmp\n");
    gitOk(fx.repo, ["add", ".gitignore"]);
    gitOk(fx.repo, ["commit", "-qm", "narrow ignore"]);
    const keep = join(fx.repo, ".work", "keep-me");
    mkdirSync(keep, { recursive: true });
    writeFileSync(join(keep, "x"), "x\n");
    const result = ttyApply(fx);
    expect(result.text).toContain(`hold  work-dir  ${keep}`);
    expect(result.text).toContain("hold=not-ignored");
    expect(existsSync(keep)).toBe(true);
  });

  test("F9 a receipt inside the target is held", () => {
    const fx = fixture();
    const stale = join(fx.tmp, "ak-review-receipt");
    writeOwned(stale);
    const receipt = join(stale, "receipt.jsonl");
    const result = run(["--apply", "--receipt", receipt], {
      cwd: fx.repo,
      tmpdir: fx.tmp,
      stdinTty: true,
      stdoutTty: true,
    });
    expect(result.text).toContain(`hold  ak-temp  ${stale}`);
    expect(result.text).toContain("hold=receipt-inside-target");
    expect(existsSync(stale)).toBe(true);
    expect(existsSync(join(stale, ".ak-owned"))).toBe(true);
  });

  test("F10 usage names the human tty gate and not autopilot", () => {
    const { code, text } = run(["--help"], { cwd: fixture().repo });
    expect(code).toBe(0);
    expect(text).toContain("human tty");
    expect(text).not.toContain("autopilot");
    expect(CLEANUP_USAGE.join("\n")).not.toContain("autopilot");
  });

  test("F11 .work entries named chrome and ORCA are held", () => {
    const fx = fixture();
    for (const name of ["chrome", "ORCA"]) {
      const dir = join(fx.repo, ".work", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "x"), "x\n");
    }
    const result = ttyApply(fx);
    expect(result.text).toContain(`hold  work-dir  ${join(fx.repo, ".work", "chrome")}`);
    expect(result.text).toContain(`hold  work-dir  ${join(fx.repo, ".work", "ORCA")}`);
    expect(result.text).toContain("hold=reserved-name");
    expect(existsSync(join(fx.repo, ".work", "chrome"))).toBe(true);
    expect(existsSync(join(fx.repo, ".work", "ORCA"))).toBe(true);
  });

  test("T3 a detached HEAD worktree holds because open-pr cannot be proved", () => {
    const fx = fixture();
    const wt = join(fx.trees, "detached");
    gitOk(fx.repo, ["worktree", "add", "--detach", wt, fx.sha]);
    writeOwned(wt, { class: "git-worktree" });
    const result = ttyApply(fx);
    expect(result.text).toContain(`hold  git-worktree  ${wt}`);
    expect(result.text).toContain("hold=open-pr");
    expect(existsSync(wt)).toBe(true);
  });
});

describe("ak cleanup review round 2", () => {
  test.skipIf(runningAsRoot)(
    "N1 restores .ak-owned when git worktree remove fails (skipped as uid 0: chmod 555 does not block)",
    () => {
      const fx = fixture();
      const wt = join(fx.trees, "owned-locked");
      addWorktree(fx.repo, wt, "owned-locked", fx.sha, true);
      const marker = join(wt, ".ak-owned");
      const bytes = readFileSync(marker);
      chmodSync(fx.trees, 0o555);
      try {
        const result = ttyApply(fx);
        expect(result.code).toBe(1);
        expect(existsSync(wt)).toBe(true);
        expect(existsSync(marker)).toBe(true);
        expect(readFileSync(marker)).toEqual(bytes);
        const receipt = existsSync(join(fx.root, "receipt.jsonl"))
          ? readFileSync(join(fx.root, "receipt.jsonl"), "utf8")
          : "";
        expect(receipt).not.toContain(wt);
        chmodSync(fx.trees, 0o755);
        const dry = run([], { cwd: fx.repo, tmpdir: fx.tmp });
        expect(existsSync(marker)).toBe(true);
        expect(readFileSync(marker)).toEqual(bytes);
        if (dry.text.includes(`git-worktree  ${wt}`)) {
          expect(dry.text).toContain(`remove  git-worktree  ${wt}`);
        }
      } finally {
        chmodSync(fx.trees, 0o755);
      }
    },
  );

  test("C2-T an incomplete live-cwd list holds leftover paths unsure and deletes nothing", () => {
    const fx = fixture();
    const stale = join(fx.tmp, "ak-review-stale");
    writeOwned(stale);
    const work = join(fx.repo, ".work", "old");
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "x"), "x\n");
    const wt = join(fx.trees, "owned-unsure");
    addWorktree(fx.repo, wt, "owned-unsure", fx.sha, true);
    const result = ttyApply(fx, { liveCwds: incompleteLiveCwds() });
    expect(result.code).toBe(0);
    expect(result.text).toContain(`hold  ak-temp  ${stale}`);
    expect(result.text).toContain(`hold  work-dir  ${work}`);
    expect(result.text).toContain(`hold  git-worktree  ${wt}`);
    expect(result.text).toContain("hold=unsure-liveness");
    expect(existsSync(stale)).toBe(true);
    expect(existsSync(work)).toBe(true);
    expect(existsSync(wt)).toBe(true);
    const receipt = existsSync(join(fx.root, "receipt.jsonl"))
      ? readFileSync(join(fx.root, "receipt.jsonl"), "utf8")
      : "";
    expect(receipt.trim()).toBe("");
  });

  test("C2-T a complete live-cwd list removes the same leftover fixtures", () => {
    const fx = fixture();
    const stale = join(fx.tmp, "ak-review-stale");
    writeOwned(stale);
    const work = join(fx.repo, ".work", "old");
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "x"), "x\n");
    const wt = join(fx.trees, "owned-complete");
    addWorktree(fx.repo, wt, "owned-complete", fx.sha, true);
    const result = ttyApply(fx, { liveCwds: () => [] });
    expect(result.code).toBe(0);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(work)).toBe(false);
    expect(existsSync(wt)).toBe(false);
    expect(result.text).toContain(`deleted  ak-temp  ${stale}`);
    expect(result.text).toContain(`deleted  work-dir  ${work}`);
    expect(result.text).toContain(`deleted  git-worktree  ${wt}`);
  });

  test("F5 created_at yesterday with tool ak and class ak-temp is unowned", () => {
    const fx = fixture();
    const dir = join(fx.tmp, "ak-review-yesterday");
    writeOwned(dir, { created_at: "yesterday" });
    const result = ttyApply(fx);
    expect(result.text).toContain(`hold  ak-temp  ${dir}`);
    expect(result.text).toContain("hold=unowned");
    expect(existsSync(dir)).toBe(true);
  });

  test("F5 tool-only wrong is unowned", () => {
    const fx = fixture();
    const wt = join(fx.trees, "tool-wrong");
    addWorktree(fx.repo, wt, "tool-wrong", fx.sha, false);
    writeFileSync(
      join(wt, ".ak-owned"),
      JSON.stringify({ tool: "chrome", class: "git-worktree", run_id: "x", created_at: "2020-01-01T00:00:00.000Z" }),
    );
    const result = ttyApply(fx);
    expect(result.text).toContain(`hold  git-worktree  ${wt}`);
    expect(result.text).toContain("hold=unowned");
    expect(existsSync(wt)).toBe(true);
  });

  test("F5 class-only wrong is unowned", () => {
    const fx = fixture();
    const wt = join(fx.trees, "class-wrong");
    addWorktree(fx.repo, wt, "class-wrong", fx.sha, false);
    writeFileSync(
      join(wt, ".ak-owned"),
      JSON.stringify({ tool: "ak", class: "orca", run_id: "x", created_at: "2020-01-01T00:00:00.000Z" }),
    );
    const result = ttyApply(fx);
    expect(result.text).toContain(`hold  git-worktree  ${wt}`);
    expect(result.text).toContain("hold=unowned");
    expect(existsSync(wt)).toBe(true);
  });

  test("C2-T procLiveCwds reads a fake proc root", () => {
    const live = processScratch("proc-live-");
    const liveReal = realpathSync(live);
    const readable = processScratch("fake-proc-a-");
    mkdirSync(join(readable, "42"));
    symlinkSync(liveReal, join(readable, "42", "cwd"));
    writeFileSync(join(readable, "cpuinfo"), "x\n");
    mkdirSync(join(readable, "self"));
    expect(procLiveCwds(readable)).toEqual({ paths: [liveReal], complete: true });

    const incomplete = processScratch("fake-proc-b-");
    mkdirSync(join(incomplete, "7"));
    symlinkSync(liveReal, join(incomplete, "7", "cwd"));
    mkdirSync(join(incomplete, "8"));
    mkdirSync(join(incomplete, "8", "cwd"));
    expect(procLiveCwds(incomplete)).toEqual({ paths: [liveReal], complete: false });

    const missingCwd = processScratch("fake-proc-c-");
    mkdirSync(join(missingCwd, "9"));
    symlinkSync(liveReal, join(missingCwd, "9", "cwd"));
    mkdirSync(join(missingCwd, "10"));
    expect(procLiveCwds(missingCwd)).toEqual({ paths: [liveReal], complete: true });
  });

  test("C2-T a fake procRoot drives apply through procLiveCwds", () => {
    const live = processScratch("proc-apply-live-");
    const liveReal = realpathSync(live);
    const incomplete = processScratch("fake-proc-apply-b-");
    mkdirSync(join(incomplete, "7"));
    symlinkSync(liveReal, join(incomplete, "7", "cwd"));
    mkdirSync(join(incomplete, "8"));
    mkdirSync(join(incomplete, "8", "cwd"));
    const held = fixture();
    const staleHold = join(held.tmp, "ak-review-stale");
    writeOwned(staleHold);
    const holdResult = ttyApply(held, { liveCwds: undefined, procRoot: incomplete });
    expect(holdResult.code).toBe(0);
    expect(holdResult.text).toContain(`hold  ak-temp  ${staleHold}`);
    expect(holdResult.text).toContain("hold=unsure-liveness");
    expect(existsSync(staleHold)).toBe(true);

    const readable = processScratch("fake-proc-apply-a-");
    mkdirSync(join(readable, "42"));
    symlinkSync(liveReal, join(readable, "42", "cwd"));
    const removed = fixture();
    const staleRemove = join(removed.tmp, "ak-review-stale");
    writeOwned(staleRemove);
    const removeResult = ttyApply(removed, { liveCwds: undefined, procRoot: readable });
    expect(removeResult.code).toBe(0);
    expect(existsSync(staleRemove)).toBe(false);
    expect(removeResult.text).toContain(`deleted  ak-temp  ${staleRemove}`);
  });

  test("F1 a .work symlink inside the git toplevel is held", () => {
    const fx = fixture();
    const inner = join(fx.repo, "inside-work");
    mkdirSync(inner);
    writeFileSync(join(inner, "KEEP.txt"), "keep\n");
    symlinkSync(inner, join(fx.repo, ".work"));
    const result = ttyApply(fx);
    expect(result.text).toContain(`hold  work-dir  ${join(fx.repo, ".work")}`);
    expect(result.text).toContain("hold=path-escape");
    expect(existsSync(join(inner, "KEEP.txt"))).toBe(true);
    expect(readFileSync(join(inner, "KEEP.txt"), "utf8")).toBe("keep\n");
  });
});
