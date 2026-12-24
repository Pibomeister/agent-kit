import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { main } from "../../src/lifecycle/gate.ts";
import {
  judgeStop,
  parseHeads,
  parsePids,
  processAlive,
  runStopVerify,
  type StopObservers,
} from "../../src/lifecycle/stop-verify.ts";
import { processScratch } from "../helpers/process-tmp.ts";

const AT_STOP = "a".repeat(40);
const LATER = "b".repeat(40);
const head = { ref: "refs/heads/lane", expected: AT_STOP };

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/** A clone whose origin is a local bare repository holding branch `lane`; no network. */
function laneRepo() {
  const root = processScratch("ak-stop-verify-");
  const remote = join(root, "remote.git");
  const clone = join(root, "clone");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  git(root, "clone", "-q", remote, clone);
  git(clone, "checkout", "-q", "-b", "lane");
  writeFileSync(join(clone, "a.txt"), "one\n");
  git(clone, "add", "a.txt");
  git(clone, "commit", "-q", "-m", "one");
  git(clone, "push", "-q", "origin", "lane");
  return { clone, remote, sha: git(clone, "rev-parse", "HEAD") };
}

/** A pid that has exited and been reaped. */
function deadPid(): number {
  const child = spawnSync("true");
  if (child.pid === undefined) throw new Error("no pid for a finished child");
  return child.pid;
}

function observers(alive: boolean, observed: string): StopObservers {
  return { alive: () => alive, heads: (refs) => new Map(refs.map((ref) => [ref, observed])) };
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) } };
}

describe("stop verification judgement", () => {
  test("a gone pid and an unchanged head verify the stop", () => {
    const verdict = judgeStop({ processes: [{ pid: 7, alive: false }], heads: [{ ...head, observed: AT_STOP }] });
    expect(verdict.verified).toBe(true);
    expect(verdict.problems).toEqual([]);
    expect(verdict.confirmed).toEqual(["pid 7 is gone", `refs/heads/lane is still at ${AT_STOP.slice(0, 12)}`]);
  });

  test("a running pid refuses even when the head is unchanged", () => {
    const verdict = judgeStop({ processes: [{ pid: 7, alive: true }], heads: [{ ...head, observed: AT_STOP }] });
    expect(verdict.verified).toBe(false);
    expect(verdict.problems).toEqual(["pid 7 is still running"]);
  });

  test("a head that moved after the stop refuses even when the pid is gone", () => {
    const verdict = judgeStop({ processes: [{ pid: 7, alive: false }], heads: [{ ...head, observed: LATER }] });
    expect(verdict.verified).toBe(false);
    expect(verdict.problems[0]).toContain("moved after the stop");
  });

  test("a vanished branch, an unreadable remote, and a stop naming no pid or no head all refuse", () => {
    const gone = [{ pid: 7, alive: false }];
    expect(judgeStop({ processes: gone, heads: [{ ...head, observed: null }] }).problems[0]).toContain(
      "no longer exists",
    );
    expect(
      judgeStop({ processes: gone, heads: [{ ...head, observed: null, error: "unreachable" }] }).problems[0],
    ).toContain("cannot read refs/heads/lane");
    expect(judgeStop({ processes: gone, heads: [] }).verified).toBe(false);
    expect(judgeStop({ processes: [], heads: [{ ...head, observed: AT_STOP }] }).verified).toBe(false);
  });
});

describe("stop verification input", () => {
  test("pids are positive integers and heads are full shas", () => {
    expect(parsePids("12, 34")).toEqual([12, 34]);
    expect(() => parsePids("12,abc")).toThrow("positive integers");
    expect(() => parsePids("0")).toThrow("positive integers");
    expect(parseHeads(`lane=${AT_STOP.toUpperCase()}`)).toEqual([head]);
    expect(parseHeads(`refs/heads/x=${AT_STOP}`)[0]?.ref).toBe("refs/heads/x");
    expect(() => parseHeads("lane=abc1234")).toThrow("full commit sha");
    expect(() => parseHeads(AT_STOP)).toThrow("<branch>=<sha>");
    expect(() => parseHeads(`--upload-pack=x=${AT_STOP}`)).toThrow("<branch>=<sha>");
  });

  test("missing flags, bad values and an option-shaped remote are usage errors", () => {
    const pid = String(deadPid());
    for (const argv of [
      ["stop-verify", "--pid", pid],
      ["stop-verify", "--head", `lane=${AT_STOP}`],
      ["stop-verify", "--pid", "x", "--head", `lane=${AT_STOP}`],
      ["stop-verify", "--pid", pid, "--head", "lane=abc"],
      ["stop-verify", "--pid", pid, "--head", `lane=${AT_STOP}`, "--remote", "--upload-pack=touch"],
    ]) {
      const run = capture();
      expect(main(argv, run.io), argv.join(" ")).toBe(2);
    }
  });

  test("duplicate stop flags are usage errors even when the last targets would verify", () => {
    const repo = laneRepo();
    const valid = ["--pid", String(deadPid()), `--head=lane=${repo.sha}`];
    for (const flags of [
      [`--pid=${process.pid}`, ...valid],
      ["--head", `lane=${LATER}`, ...valid],
      [...valid, "--remote", "missing", "--remote=origin"],
      [...valid, "--project=missing", "--project", "."],
      [...valid, "--json", "--json"],
    ]) {
      const run = capture();
      expect(main(["stop-verify", ...flags], run.io, repo.clone), flags.join(" ")).toBe(2);
      expect(run.out).toEqual([]);
    }
  });

  test("the current process is alive and a reaped child is gone", () => {
    expect(processAlive(process.pid)).toBe(true);
    expect(processAlive(deadPid())).toBe(false);
  });
});

describe("ak lifecycle stop-verify against a real remote", () => {
  test("the normal case passes: the pid is gone and the branch is still at its stop head", () => {
    const repo = laneRepo();
    const run = capture();
    const code = main(["stop-verify", "--pid", String(deadPid()), "--head", `lane=${repo.sha}`], run.io, repo.clone);
    expect(run.err).toEqual([]);
    expect(code).toBe(0);
    expect(run.out.at(-1)).toContain("stop verified against origin");
  });

  test("a multi-branch stop uses one remote advertisement and checks each requested ref", () => {
    const repo = laneRepo();
    git(repo.clone, "push", "-q", "origin", "lane:other");
    git(repo.clone, "config", "remote.origin.uploadpack", "echo read >> advertisements && git-upload-pack");
    const run = capture();
    const heads = `other=${repo.sha},refs/heads/lane=${LATER},missing=${repo.sha}`;
    expect(main(["stop-verify", "--pid", String(deadPid()), "--head", heads], run.io, repo.clone)).toBe(1);
    expect(readFileSync(join(repo.clone, "advertisements"), "utf8")).toBe("read\n");
    expect(run.out).toContain(`verified: refs/heads/other is still at ${repo.sha.slice(0, 12)}`);
    expect(run.err.join("\n")).toContain("refs/heads/lane moved after the stop");
    expect(run.err.join("\n")).toContain("refs/heads/missing no longer exists");
  });

  test("a worker still running is refused", () => {
    const repo = laneRepo();
    const run = capture();
    const code = main(["stop-verify", "--pid", String(process.pid), "--head", `lane=${repo.sha}`], run.io, repo.clone);
    expect(code).toBe(1);
    expect(run.err).toContain(`refused: pid ${process.pid} is still running`);
    expect(run.err.at(-1)).toBe("stop not verified: do not report it as done");
  });

  test("a push after the stop is refused, and so is a deleted branch", () => {
    const repo = laneRepo();
    writeFileSync(join(repo.clone, "a.txt"), "two\n");
    git(repo.clone, "commit", "-q", "-am", "pushed after the stop");
    git(repo.clone, "push", "-q", "origin", "lane");
    const moved = capture();
    expect(main(["stop-verify", "--pid", String(deadPid()), "--head", `lane=${repo.sha}`], moved.io, repo.clone)).toBe(
      1,
    );
    expect(moved.err.join("\n")).toContain("refs/heads/lane moved after the stop");

    git(repo.clone, "push", "-q", "origin", "--delete", "lane");
    const deleted = capture();
    expect(
      main(["stop-verify", "--pid", String(deadPid()), "--head", `lane=${repo.sha}`, "--json"], deleted.io, repo.clone),
    ).toBe(1);
    const parsed: unknown = JSON.parse(deleted.out[0] ?? "null");
    expect(parsed).toMatchObject({ remote: "origin", verified: false });
    expect(JSON.stringify(parsed)).toContain("no longer exists on the remote");
  });

  test("a remote that cannot be read is refused rather than trusted", () => {
    const repo = laneRepo();
    const run = capture();
    const missing = join(processScratch("ak-stop-verify-missing-"), "absent.git");
    const code = main(
      ["stop-verify", "--pid", String(deadPid()), "--head", `lane=${repo.sha}`, "--remote", missing],
      run.io,
      repo.clone,
    );
    expect(code).toBe(1);
    expect(run.err.join("\n")).toContain("cannot read refs/heads/lane from the remote");
  });

  test("injected observers decide the exit code", () => {
    const args = { pid: "11", head: `lane=${AT_STOP}`, remote: undefined, json: false, project: "/unused" };
    expect(runStopVerify(capture().io, args, observers(false, AT_STOP))).toBe(0);
    expect(runStopVerify(capture().io, args, observers(true, AT_STOP))).toBe(1);
    expect(runStopVerify(capture().io, args, observers(false, LATER))).toBe(1);
  });
});
