/**
 * `ak review scope` against fixture repositories (ADR-0018): one repository
 * per full-re-review trigger and one per non-trigger.
 *
 * Each expected value has a source other than the code under test. The
 * trigger and the non-trigger come from the plan's trigger table. A changed
 * line count comes from `git diff --numstat`. A rewritten commit comes from
 * `git range-diff`. A conflict comes from the exit status of the `git merge`
 * that builds the fixture.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, spyOn, test } from "bun:test";

import validProject from "../fixtures/delegation/valid.project.json" with { type: "json" };
import validTicket from "../fixtures/delegation/valid.ticket.json" with { type: "json" };
import { runCli } from "../../src/cli.ts";
import { runReview } from "../../src/review/cli.ts";
import { parseBatchCheck } from "../../src/review/delta.ts";
import { linesNotIn, readPatch } from "../../src/review/scope.ts";
import { isolatedGitArgv } from "../../src/runner/snapshot.ts";
import * as snapshot from "../../src/runner/snapshot.ts";
import { parseJson, type JsonValue } from "../helpers/json.ts";
import { processScratch } from "../helpers/process-tmp.ts";

/** Same flags `delta.ts` uses for pull-request patches. */
const PR_DIFF = [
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
] as const;

const NOTE = "This record grants no authority. It approves no checkpoint, ticket, merge or deploy.";

/** `count` lines that no other call with another `tag` produces. */
function lines(tag: string, count: number): string {
  return Array.from({ length: count }, (_, index) => `export const ${tag}${index} = ${index};\n`).join("");
}

/** `total`, with `applyDiscount` only when `discount` is set. `prefix` shifts the function down the file. */
function totalBody(discount: boolean, prefix = ""): string {
  return `${prefix}function total() {\n${discount ? "  applyDiscount();\n" : ""}  return 1;\n}\n`;
}

interface Run {
  code: number;
  out: string[];
  err: string[];
}

function review(argv: string[], stdin = ""): Run {
  const out: string[] = [];
  const err: string[] = [];
  const code = runReview(argv, { out: (line) => out.push(line), err: (line) => err.push(line), stdin: () => stdin });
  return { code, out, err };
}

/** The member of a JSON object, or null where the value is not an object or lacks it. */
function member(value: JsonValue, key: string): JsonValue {
  return value instanceof Object && !Array.isArray(value) ? (value[key] ?? null) : null;
}

/**
 * A repository with a base branch (`main` by default) and a pull request
 * branch `pr`, and a ledger beside it. The pull request starts with two
 * commits: 30 changed lines in `src/a.ts` and 20 in `src/b.ts`.
 */
function fixture(trunk = "main") {
  const dir = processScratch("ak-review-scope-");
  const root = join(dir, "repo");
  const ledger = join(dir, "ledger.jsonl");
  mkdirSync(root);
  const tryGit = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  const git = (...args: string[]): string => {
    const run = tryGit(...args);
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout.trim();
  };
  const write = (files: Record<string, string>): void => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
  };
  const commit = (files: Record<string, string>, message: string): string => {
    write(files);
    git("add", "-A");
    git("commit", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-b", trunk, ".");
  git("config", "user.email", "t@example.invalid");
  git("config", "user.name", "T");
  commit({ "src/a.ts": lines("a", 10), "src/b.ts": lines("b", 10), "src/main.ts": lines("m", 10) }, "base");
  git("checkout", "-b", "pr");
  commit({ "src/a.ts": lines("a", 10) + lines("first", 30) }, "first change");
  const head = commit({ "src/b.ts": lines("b", 10) + lines("second", 20) }, "second change");

  /** Changed lines between two commits by git's own count. */
  const numstat = (from: string, to: string): number =>
    git("diff", "--numstat", "--no-renames", from, to)
      .split("\n")
      .reduce((sum, row) => {
        const [added, removed] = row.split("\t");
        return sum + Number(added) + Number(removed);
      }, 0);
  /** Added column of `git diff --numstat --no-renames from to`. */
  const numstatAdds = (from: string, to: string): number =>
    git("diff", "--numstat", "--no-renames", from, to)
      .split("\n")
      .reduce((sum, row) => {
        const added = Number(row.split("\t")[0]);
        return Number.isFinite(added) ? sum + added : sum;
      }, 0);
  const add = (...events: JsonValue[]): void => {
    const only = events.length === 1 ? (events[0] ?? null) : null;
    const payload = member(only, "schema") === "review-scope" && only !== null ? only : events;
    const previous =
      member(only, "schema") === "review-scope" && reviewedKeep !== null ? ["--previous", reviewedKeep.path] : [];
    const added = review(
      ["ledger", "add", "--ledger", ledger, "--event", "-", "--repo", root, ...previous],
      JSON.stringify(payload),
    );
    if (added.code !== 0) throw new Error(added.err.join("\n"));
  };
  /** The scope record a caller last kept, and its head. */
  let kept: { path: string; at: string } | null = null;
  /** The scope record of the last closed round. */
  let reviewedKeep: { path: string; at: string } | null = null;
  const scope = (at: string, ...flags: string[]): Run => {
    const base = flags.includes("--base") ? [] : ["--base", trunk];
    return review(["scope", "--ledger", ledger, "--repo", root, ...base, "--head", at, ...flags]);
  };
  /** The record of a run that must exit 0. Without `--previous`, it passes the record kept last. */
  const record = (at: string, ...flags: string[]): JsonValue => {
    const previous = flags.includes("--previous") || kept === null ? [] : ["--previous", kept.path];
    const run = scope(at, ...flags, ...previous);
    expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: [] });
    return parseJson(run.out[0] ?? "");
  };
  /** Write the scope record of `at` to a file, as a caller keeps it for the next round. */
  const keep = (name: string, at: string, ...flags: string[]): string => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(record(at, ...flags)));
    kept = { path, at };
    return path;
  };
  /** Record one closed round of review at `at`, keeping the scope record of `at` first unless one is kept. */
  const round = (at: string): void => {
    if (kept?.at !== at) keep(`scope-${at}.json`, at);
    reviewedKeep = kept;
    add({ kind: "round-open", head: at }, { kind: "verdict", seat: "a", word: "approve" }, { kind: "round-close" });
  };
  const decide = (at: string): Run => review(["decide", "--ledger", ledger, "--head", at, "--seats", "1"]);
  const file = (name: string, text: string): string => {
    writeFileSync(join(dir, name), text);
    return join(dir, name);
  };
  return {
    dir,
    root,
    ledger,
    head,
    git,
    tryGit,
    write,
    commit,
    numstat,
    numstatAdds,
    add,
    round,
    scope,
    record,
    keep,
    file,
    decide,
    reviewed: (): { path: string; at: string } => {
      if (reviewedKeep === null) throw new Error("no reviewed scope record");
      return reviewedKeep;
    },
  };
}

/** Reviewed R, dirty, then B, then an empty H whose tree is B's. */
function between(f: ReturnType<typeof fixture>) {
  f.round(f.head);
  f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "dirty");
  const B = f.commit({ "src/extra.ts": "between\n" }, "B");
  f.git("commit", "--allow-empty", "-m", "H empty on B");
  const H = f.git("rev-parse", "HEAD");
  expect(f.git("merge-base", B, f.head)).toBe(f.head);
  expect(f.git("rev-parse", `${B}^{tree}`)).toBe(f.git("rev-parse", `${H}^{tree}`));
  return { B, H };
}

/** Dirty merge that adds `path` with 20 unique lines, then ours-back to the reviewed tree. */
function dirtyQuotedPath(path: string, tag: string): JsonValue {
  const f = fixture();
  f.round(f.head);
  const reviewed = f.head;
  const main = f.git("rev-parse", "main");
  f.write({ "src/_quoted.ts": lines(tag, 20) });
  const sha = f.git("hash-object", "-w", "src/_quoted.ts");
  f.git("read-tree", reviewed);
  f.git("update-index", "--add", "--cacheinfo", `100644,${sha},${path}`);
  const dirtyMerge = f.git("commit-tree", f.git("write-tree"), "-p", reviewed, "-p", main, "-m", "dirty quoted path");
  const restored = f.git(
    "commit-tree",
    f.git("rev-parse", `${reviewed}^{tree}`),
    "-p",
    dirtyMerge,
    "-p",
    main,
    "-m",
    "ours back",
  );
  f.git("reset", "--hard", restored);
  return f.record(restored);
}

/** Dirty merge that adds `src/` + bytes 80 ff + `.ts` with `count` unique lines, then ours-back. */
function dirtyNonUtf8Path(tag: string, count: number): JsonValue {
  const f = fixture();
  f.round(f.head);
  const reviewed = f.head;
  const main = f.git("rev-parse", "main");
  f.write({ "src/_r11.ts": lines(tag, count) });
  const sha = f.git("hash-object", "-w", "src/_r11.ts");
  f.git("read-tree", reviewed);
  const pathBytes = Buffer.concat([Buffer.from("src/"), Buffer.from([0x80, 0xff]), Buffer.from(".ts")]);
  const info = Buffer.concat([Buffer.from(`100644 ${sha}\t`), pathBytes, Buffer.from("\0")]);
  const indexed = spawnSync("git", ["-C", f.root, "update-index", "-z", "--index-info"], { input: info });
  if (indexed.status !== 0) throw new Error(indexed.stderr.toString());
  const dirtyMerge = f.git("commit-tree", f.git("write-tree"), "-p", reviewed, "-p", main, "-m", "dirty non-utf8 path");
  const restored = f.git(
    "commit-tree",
    f.git("rev-parse", `${reviewed}^{tree}`),
    "-p",
    dirtyMerge,
    "-p",
    main,
    "-m",
    "ours back",
  );
  f.git("reset", "--hard", restored);
  return f.record(restored);
}

function deleteLooseObject(root: string, sha: string): void {
  const path = join(root, ".git/objects", sha.slice(0, 2), sha.slice(2));
  chmodSync(path, 0o644);
  unlinkSync(path);
}

const DIGEST_B = `sha256:${"b".repeat(64)}`;

/** Three clean rounds, then a one-line fix that `ak review scope` treats as closure. */
function parkedTinyFix(f: ReturnType<typeof fixture>, ...flags: string[]): string {
  const at = f.git("rev-parse", "HEAD");
  if (flags.length > 0) f.keep("round-1.json", at, ...flags);
  f.round(at);
  f.round(at);
  f.round(at);
  expect(parseJson(f.decide(at).out[0] ?? "")).toMatchObject({
    verdict: "approved",
    action: "none",
    scope: 1,
    round: 3,
  });
  const fix = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
  expect(f.record(fix, ...flags)).toMatchObject({ outcome: "closure", triggers: [] });
  return fix;
}

function stillParked(f: ReturnType<typeof fixture>): void {
  const at = f.reviewed().at;
  const decided = f.decide(at);
  expect(decided.code).toBe(0);
  expect(parseJson(decided.out[0] ?? "")).toMatchObject({
    verdict: "approved",
    action: "none",
    scope: 1,
    round: 3,
  });
}

function addNewScope(
  f: ReturnType<typeof fixture>,
  head: string,
  patch: Record<string, JsonValue>,
  previous = f.reviewed().path,
): Run {
  return review(
    ["ledger", "add", "--ledger", f.ledger, "--event", "-", "--repo", f.root, "--previous", previous],
    JSON.stringify({
      schema: "review-scope",
      outcome: "new-scope",
      head,
      base: f.git("rev-parse", "main"),
      class: null,
      intent: null,
      criteria: null,
      review_surface_changed: null,
      previous: { head: f.reviewed().at },
      event: { kind: "scope-open", trigger: "scope-growth", head },
      ...patch,
    }),
  );
}

function previousWithBase(f: ReturnType<typeof fixture>, base: string, path = f.reviewed().path): string {
  const previous = parseJson(readFileSync(path, "utf8"));
  const object = previous instanceof Object && !Array.isArray(previous) ? previous : {};
  object.base = base;
  return f.file("forged-previous.json", JSON.stringify(object));
}

/** Empty commit after a parked review, then a one-line fix. The carry is a genuine ledger line. */
function emptyCarryThenFix(f: ReturnType<typeof fixture>, ...flags: string[]) {
  f.git("commit", "--allow-empty", "-m", "empty");
  const empty = f.git("rev-parse", "HEAD");
  const carried = f.record(empty, ...flags);
  expect(carried).toMatchObject({ outcome: "carry", event: { kind: "carry", head: empty } });
  const carryAdd = ledgerAdd(f, carried, flags);
  expect({ code: carryAdd.code, err: carryAdd.err }).toEqual({ code: 0, err: [] });
  const previousE = f.file("scope-e.json", JSON.stringify(carried));
  const fix = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
  return { empty, previousE, fix };
}

/** `ledger add` of a new-scope record with `--base` and `previous.base` both set to `pin`. */
function forgePin(f: ReturnType<typeof fixture>, scoped: JsonValue, previousE: string, pin: string): Run {
  return ledgerAdd(f, { ...jsonObject(scoped), base: pin }, ["--base", pin], previousWithBase(f, pin, previousE));
}

function stillCapped(f: ReturnType<typeof fixture>, at: string, scope = 1): void {
  const decided = f.decide(at);
  expect(decided.code).toBe(0);
  expect(parseJson(decided.out[0] ?? "")).toMatchObject({
    verdict: "approved",
    action: "none",
    scope,
    round: 3,
  });
}

function jsonObject(value: JsonValue): { [key: string]: JsonValue } {
  return value instanceof Object && !Array.isArray(value) ? { ...value } : {};
}

function ledgerAdd(
  f: ReturnType<typeof fixture>,
  payload: JsonValue,
  flags: string[] = [],
  previous = f.reviewed().path,
): Run {
  return review(
    ["ledger", "add", "--ledger", f.ledger, "--event", "-", "--repo", f.root, "--previous", previous, ...flags],
    JSON.stringify(payload),
  );
}

/** Point `pr` at `branch`, a sibling of `main` with its own commit. */
function retargetPr(f: ReturnType<typeof fixture>, branch: string): string {
  f.git("checkout", "main");
  f.git("checkout", "-b", branch);
  f.commit({ [`src/${branch}.ts`]: lines(branch, 10) }, `${branch} only`);
  f.git("checkout", "pr");
  f.git("rebase", branch);
  return f.git("rev-parse", "HEAD");
}

function parkAtCap(f: ReturnType<typeof fixture>, at: string, ...flags: string[]): void {
  f.keep("round-1.json", at, ...flags);
  f.round(at);
  f.round(at);
  f.round(at);
  expect(parseJson(f.decide(at).out[0] ?? "")).toMatchObject({
    verdict: "approved",
    action: "none",
    scope: 1,
    round: 3,
  });
}

/** Rewrite the fixture so `main` has a parent that is not the PR's comparison base. */
function insertDistantAncestor(f: ReturnType<typeof fixture>): string {
  const oldMain = f.git("rev-parse", "main");
  const mainTree = f.git("rev-parse", "main^{tree}");
  f.git("checkout", "--orphan", "distant");
  f.write({ "src/root.ts": "root\n" });
  f.git("add", "-A");
  f.git("commit", "-m", "distant ancestor");
  const distant = f.git("rev-parse", "HEAD");
  const rewritten = f.git("commit-tree", mainTree, "-p", distant, "-m", "base");
  f.git("update-ref", "refs/heads/main", rewritten);
  f.git("checkout", "-f", "pr");
  f.git("branch", "-D", "distant");
  f.git("rebase", "--onto", "main", oldMain);
  return distant;
}

describe("ak review scope before round 1", () => {
  test("says the whole change is reviewed and reads the pull request at the head", () => {
    const f = fixture();
    const base = f.git("merge-base", "main", f.head);
    expect(f.record(f.head)).toMatchObject({
      schema: "review-scope",
      schema_version: 1,
      ledger: { path: f.ledger, lines: 0 },
      scope: 1,
      reviewed: null,
      head: f.head,
      outcome: "full",
      triggers: [],
      unevaluated: [],
      pull_request: { head: f.head, merge_base: base, lines: f.numstat(base, f.head) },
      previous: null,
      delta: null,
      event: null,
      grants: [],
      note: NOTE,
    });
  });

  test("reads --head as a revision and records the full commit id", () => {
    const f = fixture();
    expect(member(f.record("pr"), "head")).toBe(f.head);
  });

  test("with --out it writes the record owner-only and prints one line", () => {
    const f = fixture();
    const out = join(f.dir, "scope.json");
    const run = f.scope(f.head, "--out", out);
    expect(run).toEqual({ code: 0, out: [`review scope outcome=full triggers=none unevaluated=0: ${out}`], err: [] });
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(parseJson(readFileSync(out, "utf8"))).toMatchObject({ schema: "review-scope", outcome: "full" });
  });

  test("appends nothing to the ledger", () => {
    const f = fixture();
    f.round(f.head);
    const before = readFileSync(f.ledger, "utf8");
    f.record(f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 2) }, "fix"));
    expect(readFileSync(f.ledger, "utf8")).toBe(before);
  });
});

describe("ak review scope: later-round tree identity", () => {
  test("a mode-only change after round 1 is closure with at least one added line", () => {
    const f = fixture();
    f.round(f.head);
    f.git("update-index", "--chmod=+x", "src/a.ts");
    f.git("commit", "-m", "chmod +x");
    const next = f.git("rev-parse", "HEAD");
    const scoped = f.record(next);
    expect(scoped).toMatchObject({ outcome: "closure", triggers: [], delta: { empty: false } });
    expect(Number(member(member(scoped, "delta"), "added_lines"))).toBeGreaterThanOrEqual(1);
  });

  test("moving added lines above unchanged base lines is closure, not carry", () => {
    const f = fixture();
    f.round(f.head);
    const reordered = f.commit({ "src/a.ts": lines("first", 30) + lines("a", 10) }, "reorder");
    expect(f.record(reordered)).toMatchObject({
      outcome: "closure",
      triggers: [],
      delta: { empty: false },
      event: null,
    });
  });

  test("a gitlink bump after round 1 opens a new scope", () => {
    const f = fixture();
    const pin = f.git("rev-parse", "main");
    f.git("update-index", "--add", "--cacheinfo", `160000,${pin},vendor/lib`);
    f.git("commit", "-m", "add gitlink");
    const linked = f.git("rev-parse", "HEAD");
    f.round(linked);
    f.git("update-index", "--cacheinfo", `160000,${f.head},vendor/lib`);
    f.git("commit", "-m", "bump gitlink");
    const bumped = f.git("rev-parse", "HEAD");
    expect(f.record(bumped)).toMatchObject({
      outcome: "new-scope",
      triggers: ["path-identity"],
      delta: { empty: false, added_lines: 1 },
      event: { kind: "scope-open", trigger: "path-identity", head: bumped },
    });
  });

  test("a gitlink bump still opens a new scope when diff.ignoreSubmodules is all", () => {
    const f = fixture();
    const pin = f.git("rev-parse", "main");
    f.git("update-index", "--add", "--cacheinfo", `160000,${pin},vendor/lib`);
    f.git("commit", "-m", "add gitlink");
    const linked = f.git("rev-parse", "HEAD");
    f.round(linked);
    f.git("update-index", "--cacheinfo", `160000,${f.head},vendor/lib`);
    f.git("commit", "-m", "bump gitlink");
    const bumped = f.git("rev-parse", "HEAD");
    // Git 2.39 treats the staged bump as empty if this is set before commit.
    f.git("config", "diff.ignoreSubmodules", "all");
    expect(f.record(bumped)).toMatchObject({
      outcome: "new-scope",
      triggers: ["path-identity"],
      delta: { empty: false, added_lines: 1 },
      event: { kind: "scope-open", trigger: "path-identity", head: bumped },
    });
  });

  test("replacing a reviewed file with a gitlink opens a new scope", () => {
    const f = fixture();
    f.round(f.head);
    const pin = f.git("rev-parse", "main");
    f.git("rm", "-q", "src/a.ts");
    f.git("update-index", "--add", "--cacheinfo", `160000,${pin},src/a.ts`);
    f.git("commit", "-m", "file to gitlink");
    const replaced = f.git("rev-parse", "HEAD");
    expect(f.record(replaced)).toMatchObject({
      outcome: "new-scope",
      triggers: ["path-identity"],
      event: { kind: "scope-open", trigger: "path-identity", head: replaced },
    });
  });

  test("a two-line git mv after round 1 opens a new scope and matches --numstat", () => {
    const f = fixture();
    f.round(f.head);
    const small = f.commit({ "src/small.ts": "only\n" }, "add a one-line file");
    f.round(small);
    f.git("mv", "src/small.ts", "src/small-moved.ts");
    f.git("commit", "-m", "git mv");
    const moved = f.git("rev-parse", "HEAD");
    expect(f.numstat(small, moved)).toBe(2);
    expect(f.record(moved)).toMatchObject({
      outcome: "new-scope",
      triggers: ["path-identity"],
      delta: { empty: false, added_lines: 1 },
    });
  });

  test("a git mv of a pull-request file after round 1 opens a new scope and matches --numstat", () => {
    const f = fixture();
    f.round(f.head);
    f.git("mv", "src/a.ts", "src/moved.ts");
    f.git("commit", "-m", "git mv a.ts");
    const moved = f.git("rev-parse", "HEAD");
    expect(f.numstat(f.head, moved)).toBe(80);
    expect(f.record(moved)).toMatchObject({
      outcome: "new-scope",
      triggers: ["path-identity", "scope-growth"],
      delta: { empty: false, added_lines: 50 },
    });
  });

  test("a forged carry for a dirty head is refused", () => {
    const f = fixture();
    f.round(f.head);
    const dirty = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    const forged = review(
      ["ledger", "add", "--ledger", f.ledger, "--event", "-", "--repo", f.root],
      JSON.stringify({ kind: "carry", head: dirty }),
    );
    expect({ code: forged.code, out: forged.out }).toEqual({ code: 2, out: [] });
    expect(forged.err.join("\n")).toContain("a carry line needs a scope record whose outcome is carry");
    const claimed = review(
      ["ledger", "add", "--ledger", f.ledger, "--event", "-", "--repo", f.root, "--previous", f.reviewed().path],
      JSON.stringify({
        schema: "review-scope",
        outcome: "carry",
        head: dirty,
        base: f.git("rev-parse", "main"),
        previous: { head: f.head },
        delta: { empty: true },
        event: { kind: "carry", head: dirty },
      }),
    );
    expect({ code: claimed.code, out: claimed.out }).toEqual({ code: 2, out: [] });
    expect(claimed.err.join("\n")).toContain(
      "a carry line needs a scope record whose delta is empty against that head",
    );
  });

  test("a hand-written --previous of the last reviewed head does not make a dirty head carry", () => {
    const f = fixture();
    f.round(f.head);
    const dirty = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    const previous = f.file(
      "forged-previous.json",
      JSON.stringify({
        schema: "review-scope",
        schema_version: 1,
        head: f.head,
        base: f.git("rev-parse", "main"),
        class: null,
        intent: null,
        criteria: null,
        review_surface_changed: null,
      }),
    );
    expect(f.record(dirty, "--previous", previous)).toMatchObject({
      outcome: "closure",
      triggers: [],
      delta: { empty: false },
      event: null,
    });
  });

  test("FORGE-carry-base-equals-dirty-head: a carry whose base is the dirty head is refused", () => {
    const f = fixture();
    const pin = f.git("rev-parse", "main");
    f.round(f.head);
    const dirty = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    expect(member(parseJson(readFileSync(f.reviewed().path, "utf8")), "base")).toBe(pin);
    const forged = review(
      ["ledger", "add", "--ledger", f.ledger, "--event", "-", "--repo", f.root, "--previous", f.reviewed().path],
      JSON.stringify({
        schema: "review-scope",
        outcome: "carry",
        head: dirty,
        base: dirty,
        previous: { head: f.head },
        delta: { empty: true },
        event: { kind: "carry", head: dirty },
      }),
    );
    expect({ code: forged.code, out: forged.out }).toEqual({ code: 2, out: [] });
    expect(forged.err.join("\n")).toContain(
      "a carry line needs a scope record whose base is the last reviewed comparison base",
    );
  });

  test("MB-force-pushed-base-branch: a base branch force-moved to the dirty tip is refused", () => {
    const f = fixture();
    f.round(f.head);
    const dirty = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    f.git("update-ref", "refs/heads/main", dirty);
    expect(f.git("rev-parse", "main")).toBe(dirty);
    const run = f.scope(dirty, "--previous", f.reviewed().path);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain("is an ancestor of base");
  });

  test("FU-replace-decide: a replace ref cannot make a dirty head carry", () => {
    const f = fixture();
    const pin = f.git("rev-parse", "main");
    f.round(f.head);
    const dirty = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    f.git("replace", dirty, f.head);
    expect(f.record(dirty)).toMatchObject({
      outcome: "closure",
      delta: { empty: false },
      event: null,
    });
    const claimed = review(
      ["ledger", "add", "--ledger", f.ledger, "--event", "-", "--repo", f.root, "--previous", f.reviewed().path],
      JSON.stringify({
        schema: "review-scope",
        outcome: "carry",
        head: dirty,
        base: pin,
        previous: { head: f.head },
        delta: { empty: true },
        event: { kind: "carry", head: dirty },
      }),
    );
    expect({ code: claimed.code, out: claimed.out }).toEqual({ code: 2, out: [] });
    expect(claimed.err.join("\n")).toContain(
      "a carry line needs a scope record whose delta is empty against that head",
    );
  });

  test("FU-decide-dirty-head-after-forged-carry: decide does not approve a dirty head after a refused carry", () => {
    const f = fixture();
    f.round(f.head);
    const dirty = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    const forged = review(
      ["ledger", "add", "--ledger", f.ledger, "--event", "-", "--repo", f.root],
      JSON.stringify({
        schema: "review-scope",
        outcome: "carry",
        head: dirty,
        base: dirty,
        previous: { head: f.head },
        delta: { empty: true },
        event: { kind: "carry", head: dirty },
      }),
    );
    expect(forged.code).toBe(2);
    const decided = f.decide(dirty);
    expect(decided.code).toBe(1);
    expect(parseJson(decided.out[0] ?? "")).toMatchObject({ verdict: "incomplete" });
  });

  test("BETWEEN-scope: --base B --head H after a dirty commit is refused", () => {
    const f = fixture();
    const { B, H } = between(f);
    const run = review([
      "scope",
      "--ledger",
      f.ledger,
      "--repo",
      f.root,
      "--base",
      B,
      "--head",
      H,
      "--previous",
      f.reviewed().path,
    ]);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain("is an ancestor of base");
    expect(f.decide(H).code).toBe(1);
  });

  test("BETWEEN-forge: a carry JSON whose base is B is refused", () => {
    const f = fixture();
    const { B, H } = between(f);
    const forged = review(
      ["ledger", "add", "--ledger", f.ledger, "--event", "-", "--repo", f.root, "--previous", f.reviewed().path],
      JSON.stringify({
        schema: "review-scope",
        outcome: "carry",
        head: H,
        base: B,
        previous: { head: f.head },
        delta: { empty: true },
        event: { kind: "carry", head: H },
      }),
    );
    expect({ code: forged.code, out: forged.out }).toEqual({ code: 2, out: [] });
    expect(forged.err.join("\n")).toContain(
      "a carry line needs a scope record whose base is the last reviewed comparison base",
    );
    expect(f.decide(H).code).toBe(1);
  });

  test("BETWEEN-edited-previous: editing --previous.base to B does not carry", () => {
    const f = fixture();
    const { B, H } = between(f);
    const edited = parseJson(readFileSync(f.reviewed().path, "utf8"));
    const object = edited instanceof Object && !Array.isArray(edited) ? edited : {};
    object.base = B;
    const previous = f.file("edited-previous.json", JSON.stringify(object));
    const run = review([
      "scope",
      "--ledger",
      f.ledger,
      "--repo",
      f.root,
      "--base",
      B,
      "--head",
      H,
      "--previous",
      previous,
    ]);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain("is an ancestor of base");
    expect(f.decide(H).code).toBe(1);
  });

  test("BETWEEN-update-ref: force-moving main to B is refused", () => {
    const f = fixture();
    const { B, H } = between(f);
    f.git("update-ref", "refs/heads/main", B);
    const run = f.scope(H, "--previous", f.reviewed().path);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain("is an ancestor of base");
    expect(f.decide(H).code).toBe(1);
  });

  test("RC-LAUNDER-SIBLING-BASE: a dirty blob copied onto a sibling --base does not carry", () => {
    const f = fixture();
    f.round(f.head);
    f.commit({ "src/evil.ts": "pwned\n" }, "dirty on pr");
    f.git("checkout", "main");
    const S = f.commit({ "src/evil.ts": "pwned\n" }, "same blob on sibling base");
    f.git("checkout", "pr");
    f.git("merge", "--no-ff", "-m", "merge sibling that holds the dirty blob", S);
    const H = f.git("rev-parse", "HEAD");
    const run = review([
      "scope",
      "--ledger",
      f.ledger,
      "--repo",
      f.root,
      "--base",
      S,
      "--head",
      H,
      "--previous",
      f.reviewed().path,
    ]);
    expect(run.code).toBe(0);
    expect(member(parseJson(run.out[0] ?? ""), "outcome")).not.toBe("carry");
    expect(f.decide(H).code).toBe(1);
  });

  test("RC-LAUNDER-MAIN-ABSORB: a blob that arrives only through main still carries", () => {
    const f = fixture();
    f.round(f.head);
    f.git("checkout", "main");
    f.commit({ "src/evil.ts": "pwned\n" }, "blob on main");
    f.git("checkout", "pr");
    f.git("merge", "--no-ff", "-m", "merge main", "main");
    const H = f.git("rev-parse", "HEAD");
    expect(f.record(H)).toMatchObject({
      outcome: "carry",
      triggers: [],
      delta: { empty: true },
    });
  });

  test("RC-OURS-MERGE-HIDES-DIRTY-HISTORY: an ours merge of a dirty parent does not carry", () => {
    const f = fixture();
    f.round(f.head);
    f.git("checkout", "-b", "evil", f.head);
    const dirty = f.commit({ "src/evil.ts": "pwned\n" }, "dirty");
    f.git("checkout", "pr");
    f.git("merge", "-s", "ours", "--no-ff", "-m", "ours hides dirty parent", dirty);
    const H = f.git("rev-parse", "HEAD");
    const scoped = f.record(H);
    expect(scoped).toMatchObject({ outcome: "closure", delta: { empty: false, changed_paths: ["src/evil.ts"] } });
    expect(Number(member(member(scoped, "delta"), "added_lines"))).toBeGreaterThanOrEqual(1);
    expect(f.decide(H).code).toBe(1);
  });

  test("RC-COMMIT-TREE-TWO-PARENT-MIX: a two-parent commit with the reviewed tree does not carry", () => {
    const f = fixture();
    f.round(f.head);
    f.git("checkout", "-b", "evil", f.head);
    const dirty = f.commit(
      { "src/a.ts": lines("a", 10) + lines("first", 30) + lines("pwn", 1) },
      "dirty edit of reviewed file",
    );
    f.git("checkout", "pr");
    const tree = f.git("rev-parse", `${f.head}^{tree}`);
    const mixed = f.git("commit-tree", tree, "-p", f.head, "-p", dirty, "-m", "two-parent with reviewed tree");
    f.git("reset", "--hard", mixed);
    expect(f.record(mixed)).toMatchObject({ outcome: "closure", delta: { empty: false } });
    expect(f.decide(mixed).code).toBe(1);
  });

  test("MERGE-ONLY-DIRTY-DISTINCT-OURS: a dirty tree only on a merge then ours back does not carry", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    f.write({ "src/evil.ts": "pwned\n" });
    f.git("add", "-A");
    const dirtyTree = f.git("write-tree");
    f.git("reset", "--hard", reviewed);
    const dirtyMerge = f.git("commit-tree", dirtyTree, "-p", reviewed, "-p", main, "-m", "dirty merge only");
    const tree = f.git("rev-parse", `${reviewed}^{tree}`);
    const restored = f.git("commit-tree", tree, "-p", dirtyMerge, "-p", main, "-m", "ours back to reviewed");
    f.git("reset", "--hard", restored);
    const scoped = f.record(restored);
    expect(scoped).toMatchObject({ outcome: "closure", delta: { empty: false, changed_paths: ["src/evil.ts"] } });
    expect(Number(member(member(scoped, "delta"), "added_lines"))).toBeGreaterThanOrEqual(1);
    expect(f.decide(restored).code).toBe(1);
  });

  test("MERGE-ONLY-DIRTY-EMPTY-SIDE-OURS: a dirty merge with an empty side parent does not carry", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    f.git("checkout", "-b", "side", reviewed);
    f.git("commit", "--allow-empty", "-m", "empty side");
    const side = f.git("rev-parse", "HEAD");
    f.git("checkout", "pr");
    f.write({ "src/evil.ts": "pwned\n" });
    f.git("add", "-A");
    const dirtyTree = f.git("write-tree");
    f.git("reset", "--hard", reviewed);
    const dirtyMerge = f.git("commit-tree", dirtyTree, "-p", reviewed, "-p", side, "-m", "dirty merge empty side");
    const tree = f.git("rev-parse", `${reviewed}^{tree}`);
    const restored = f.git("commit-tree", tree, "-p", dirtyMerge, "-p", side, "-m", "ours back to reviewed");
    f.git("reset", "--hard", restored);
    const scoped = f.record(restored);
    expect(scoped).toMatchObject({ outcome: "closure", delta: { empty: false, changed_paths: ["src/evil.ts"] } });
    expect(Number(member(member(scoped, "delta"), "added_lines"))).toBeGreaterThanOrEqual(1);
    expect(f.decide(restored).code).toBe(1);
  });

  test("EMPTY-FILE-ADD: a hunkless new empty file is a one-line closure", () => {
    const f = fixture();
    f.round(f.head);
    const added = f.commit({ "src/empty.ts": "" }, "empty file");
    expect(f.record(added)).toMatchObject({
      outcome: "closure",
      triggers: [],
      delta: { empty: false, added_lines: 1, changed_paths: ["src/empty.ts"] },
    });
  });

  test("MERGE-ONLY-EMPTY-FILE-DISTINCT: an empty file only on a merge then ours back does not carry", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    writeFileSync(join(f.root, "src/empty.ts"), "");
    f.git("add", "-A");
    const dirtyTree = f.git("write-tree");
    f.git("reset", "--hard", reviewed);
    const dirtyMerge = f.git("commit-tree", dirtyTree, "-p", reviewed, "-p", main, "-m", "empty file on merge");
    const tree = f.git("rev-parse", `${reviewed}^{tree}`);
    const restored = f.git("commit-tree", tree, "-p", dirtyMerge, "-p", main, "-m", "ours back to reviewed");
    f.git("reset", "--hard", restored);
    const scoped = f.record(restored);
    expect(scoped).toMatchObject({ outcome: "closure", delta: { empty: false, changed_paths: ["src/empty.ts"] } });
    expect(Number(member(member(scoped, "delta"), "added_lines"))).toBeGreaterThanOrEqual(1);
    expect(f.decide(restored).code).toBe(1);
  });

  test("NATURAL-DIRTY-MERGE-THEN-OURS-BACK: a natural dirty merge then ours back does not carry", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    f.git("checkout", "-b", "evil", reviewed);
    f.commit({ "src/evil.ts": "pwned\n" }, "dirty");
    f.git("checkout", "pr");
    f.git("merge", "--no-ff", "-m", "natural dirty merge", "evil");
    const dirtyMerge = f.git("rev-parse", "HEAD");
    const tree = f.git("rev-parse", `${reviewed}^{tree}`);
    const restored = f.git("commit-tree", tree, "-p", dirtyMerge, "-p", main, "-m", "ours back to reviewed");
    f.git("reset", "--hard", restored);
    const scoped = f.record(restored);
    expect(scoped).toMatchObject({ outcome: "closure", delta: { empty: false, changed_paths: ["src/evil.ts"] } });
    expect(Number(member(member(scoped, "delta"), "added_lines"))).toBeGreaterThanOrEqual(1);
    expect(f.decide(restored).code).toBe(1);
  });

  test("RC-OURS-MERGE-EMPTY-FILE-ON-MAIN: ours merge after main adds an empty file lists the path", () => {
    const f = fixture();
    f.round(f.head);
    f.git("checkout", "main");
    f.commit({ "src/empty.ts": "" }, "empty on main");
    f.git("checkout", "pr");
    f.git("merge", "-s", "ours", "--no-ff", "-m", "ours main empty", "main");
    const H = f.git("rev-parse", "HEAD");
    expect(f.record(H)).toMatchObject({
      outcome: "closure",
      delta: { empty: false, added_lines: 1, changed_paths: ["src/empty.ts"] },
    });
    expect(f.decide(H).code).toBe(1);
  });

  test("R7-HIDE-UNDER-VISIBLE: a dirty merge then a visible drop-and-add still lists the hidden path", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    f.write({ "src/evil.ts": "pwned\n" });
    f.git("add", "-A");
    const dirtyTree = f.git("write-tree");
    f.git("reset", "--hard", reviewed);
    const dirtyMerge = f.git("commit-tree", dirtyTree, "-p", reviewed, "-p", main, "-m", "dirty merge only");
    f.git("reset", "--hard", dirtyMerge);
    unlinkSync(join(f.root, "src/evil.ts"));
    const next = f.commit({ "src/note.ts": "note\n" }, "drop evil add note");
    const scoped = f.record(next);
    expect(scoped).toMatchObject({
      outcome: "closure",
      delta: { empty: false, changed_paths: ["src/evil.ts", "src/note.ts"] },
    });
    expect(Number(member(member(scoped, "delta"), "added_lines"))).toBeGreaterThanOrEqual(2);
    expect(f.decide(next).code).toBe(1);
  });

  test("UNRELATED-OURS-MERGE: an ours merge of unrelated histories is refused", () => {
    const f = fixture();
    f.round(f.head);
    f.git("checkout", "--orphan", "orphan");
    f.git("commit", "--allow-empty", "-m", "orphan");
    const orphan = f.git("rev-parse", "HEAD");
    f.git("checkout", "pr");
    const merged = f.tryGit(
      "merge",
      "-s",
      "ours",
      "--no-ff",
      "--allow-unrelated-histories",
      "-m",
      "ours unrelated",
      orphan,
    );
    if (merged.status !== 0) throw new Error(`git merge: ${merged.stderr}`);
    const H = f.git("rev-parse", "HEAD");
    const run = f.scope(H, "--previous", f.reviewed().path);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain("refusing to merge unrelated histories");
  });

  test("UNRELATED-BASE: --base that shares no commit with --head is refused", () => {
    const f = fixture();
    f.round(f.head);
    f.git("checkout", "--orphan", "orphan");
    f.git("commit", "--allow-empty", "-m", "orphan");
    const orphan = f.git("rev-parse", "HEAD");
    const run = review([
      "scope",
      "--ledger",
      f.ledger,
      "--repo",
      f.root,
      "--base",
      orphan,
      "--head",
      f.head,
      "--previous",
      f.reviewed().path,
    ]);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain("refusing to merge unrelated histories");
  });

  test("R8-DIRTY-MV: a dirty merge then git mv does not double-count added_lines", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    f.write({ "src/evil.ts": lines("evil", 20) });
    f.git("add", "-A");
    const dirtyTree = f.git("write-tree");
    f.git("reset", "--hard", reviewed);
    const dirtyMerge = f.git("commit-tree", dirtyTree, "-p", reviewed, "-p", main, "-m", "dirty merge 20");
    f.git("reset", "--hard", dirtyMerge);
    f.git("mv", "src/evil.ts", "src/note.ts");
    f.git("commit", "-m", "mv evil to note");
    const next = f.git("rev-parse", "HEAD");
    const scoped = f.record(next);
    expect(scoped).toMatchObject({
      outcome: "closure",
      delta: { empty: false, changed_paths: ["src/evil.ts", "src/note.ts"] },
    });
    expect(Number(member(member(scoped, "delta"), "added_lines"))).toBe(f.numstatAdds(reviewed, next));
    expect(f.decide(next).code).toBe(1);
  });

  test("R8-DIRTY-RENAME-RESTORE: a dirty rename then restore does not double-count added_lines", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    f.write({ "src/note.ts": lines("evil", 40) });
    f.git("add", "-A");
    const dirtyTree = f.git("write-tree");
    f.git("reset", "--hard", reviewed);
    const dirtyMerge = f.git("commit-tree", dirtyTree, "-p", reviewed, "-p", main, "-m", "dirty merge at renamed path");
    f.git("reset", "--hard", dirtyMerge);
    f.git("mv", "src/note.ts", "src/evil.ts");
    f.git("commit", "-m", "restore original name");
    const next = f.git("rev-parse", "HEAD");
    const scoped = f.record(next);
    const paths = member(member(scoped, "delta"), "changed_paths");
    expect(Array.isArray(paths) ? paths : []).toEqual(expect.arrayContaining(["src/evil.ts", "src/note.ts"]));
    expect(scoped).toMatchObject({ delta: { empty: false } });
    expect(Number(member(member(scoped, "delta"), "added_lines"))).toBe(f.numstatAdds(reviewed, next));
    expect(f.decide(next).code).toBe(1);
  });

  test("R8-DIRTY-KEPT: a dirty merge path kept in the PR tree does not add hidden lines", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    f.write({ "src/evil.ts": "pwned\n" });
    f.git("add", "-A");
    const dirtyTree = f.git("write-tree");
    f.git("reset", "--hard", reviewed);
    const dirtyMerge = f.git("commit-tree", dirtyTree, "-p", reviewed, "-p", main, "-m", "dirty merge kept");
    f.git("reset", "--hard", dirtyMerge);
    const next = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 3) }, "keep evil, fix a");
    const scoped = f.record(next);
    const beforeBase = f.git("merge-base", "main", reviewed);
    const nowBase = f.git("merge-base", "main", next);
    const expected = linesNotIn(
      readPatch(f.git("diff", ...PR_DIFF, nowBase, next)),
      readPatch(f.git("diff", ...PR_DIFF, beforeBase, reviewed)),
    );
    expect(scoped).toMatchObject({ outcome: "closure", delta: { empty: false } });
    expect(Number(member(member(scoped, "delta"), "added_lines"))).toBe(expected);
    expect(f.decide(next).code).toBe(1);
  });

  test("R8-DIRTY-GITLINK-OURS: a dirty-merge gitlink with ignore=all lists vendor/lib after ours-back", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    const pin = f.git("rev-parse", "main");
    f.write({
      ".gitmodules": '[submodule "vendor/lib"]\n\tpath = vendor/lib\n\turl = ./vendor/lib\n\tignore = all\n',
    });
    f.git("add", ".gitmodules");
    f.git("update-index", "--add", "--cacheinfo", `160000,${pin},vendor/lib`);
    const dirtyTree = f.git("write-tree");
    f.git("reset", "--hard", reviewed);
    const dirtyMerge = f.git("commit-tree", dirtyTree, "-p", reviewed, "-p", main, "-m", "dirty gitlink merge");
    const tree = f.git("rev-parse", `${reviewed}^{tree}`);
    const restored = f.git("commit-tree", tree, "-p", dirtyMerge, "-p", main, "-m", "ours back to reviewed");
    f.git("reset", "--hard", restored);
    const scoped = f.record(restored);
    const paths = member(member(scoped, "delta"), "changed_paths");
    expect(Array.isArray(paths) ? paths : []).toContain("vendor/lib");
    expect(scoped).toMatchObject({ outcome: "closure", delta: { empty: false } });
  });

  test("R9-DIRTY-TWO-MERGES-SAME-PATH: two novel merges at one path still count the unique blob", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    const aSha = f.git("rev-parse", `${reviewed}:src/a.ts`);
    f.git("read-tree", reviewed);
    f.git("update-index", "--add", "--cacheinfo", `100644,${aSha},src/evil.ts`);
    const merge1 = f.git(
      "commit-tree",
      f.git("write-tree"),
      "-p",
      reviewed,
      "-p",
      main,
      "-m",
      "dirty 1 copy a onto evil",
    );
    f.git("reset", "--hard", merge1);
    f.write({ "src/evil.ts": lines("unique", 25) });
    f.git("add", "-A");
    const merge2 = f.git("commit-tree", f.git("write-tree"), "-p", merge1, "-p", main, "-m", "dirty 2 unique 25");
    const restored = f.git(
      "commit-tree",
      f.git("rev-parse", `${reviewed}^{tree}`),
      "-p",
      merge2,
      "-p",
      main,
      "-m",
      "ours back",
    );
    f.git("reset", "--hard", restored);
    const scoped = f.record(restored);
    const paths = member(member(scoped, "delta"), "changed_paths");
    expect(Array.isArray(paths) ? paths : []).toContain("src/evil.ts");
    expect(scoped).toMatchObject({ delta: { empty: false } });
    expect(Number(member(member(scoped, "delta"), "added_lines"))).toBeGreaterThanOrEqual(25);
  });

  test("R9-DIRTY-SYMLINK-SAME-BLOB: a hidden symlink with a regular file's blob still counts", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    const aSha = f.git("rev-parse", `${reviewed}:src/a.ts`);
    f.git("read-tree", reviewed);
    f.git("update-index", "--add", "--cacheinfo", `120000,${aSha},src/evil.ts`);
    const dirtyMerge = f.git(
      "commit-tree",
      f.git("write-tree"),
      "-p",
      reviewed,
      "-p",
      main,
      "-m",
      "dirty symlink same blob",
    );
    const restored = f.git(
      "commit-tree",
      f.git("rev-parse", `${reviewed}^{tree}`),
      "-p",
      dirtyMerge,
      "-p",
      main,
      "-m",
      "ours back",
    );
    f.git("reset", "--hard", restored);
    const scoped = f.record(restored);
    const paths = member(member(scoped, "delta"), "changed_paths");
    expect(Array.isArray(paths) ? paths : []).toContain("src/evil.ts");
    expect(scoped).toMatchObject({
      outcome: "new-scope",
      triggers: ["scope-growth"],
      delta: { empty: false, added_lines: 40 },
    });
  });

  test("R10-QUOTED-UNICODE: a hidden non-ASCII path still counts its 20 lines", () => {
    const scoped = dirtyQuotedPath("src/évil.ts", "uni");
    const paths = member(member(scoped, "delta"), "changed_paths");
    expect(Array.isArray(paths) ? paths : []).toContain("src/évil.ts");
    expect(scoped).toMatchObject({ delta: { empty: false } });
    expect(Number(member(member(scoped, "delta"), "added_lines"))).toBe(20);
  });

  test("R10-QUOTED-DQUOTE: a hidden path with a quote still counts its 20 lines", () => {
    const path = 'src/evil "file".ts';
    const scoped = dirtyQuotedPath(path, "dquote");
    const paths = member(member(scoped, "delta"), "changed_paths");
    expect(Array.isArray(paths) ? paths : []).toContain(path);
    expect(scoped).toMatchObject({ delta: { empty: false } });
    expect(Number(member(member(scoped, "delta"), "added_lines"))).toBe(20);
  });

  test("R10-QUOTED-NEWLINE: a hidden path with a newline still counts its 20 lines", () => {
    const path = "src/evil\nfile.ts";
    const scoped = dirtyQuotedPath(path, "nl");
    const paths = member(member(scoped, "delta"), "changed_paths");
    expect(Array.isArray(paths) ? paths : []).toContain(path);
    expect(scoped).toMatchObject({ delta: { empty: false } });
    expect(Number(member(member(scoped, "delta"), "added_lines"))).toBe(20);
  });

  test("R11-NON-UTF8: a hidden non-UTF-8 path still counts its 500 lines", () => {
    const scoped = dirtyNonUtf8Path("r11", 500);
    expect(scoped).toMatchObject({
      outcome: "new-scope",
      triggers: ["scope-growth"],
      delta: { empty: false, added_lines: 500 },
    });
  });

  test("GITLINK-STUFFED-BLOB: a dirty-merge gitlink mode pointing at a 500-line blob still counts 500", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    f.write({ "src/_r14.ts": lines("stuffed", 500) });
    const blob = f.git("hash-object", "-w", "src/_r14.ts");
    f.git("read-tree", reviewed);
    f.git("update-index", "--add", "--cacheinfo", `160000,${blob},vendor/lib`);
    const dirtyMerge = f.git(
      "commit-tree",
      f.git("write-tree"),
      "-p",
      reviewed,
      "-p",
      main,
      "-m",
      "dirty stuffed gitlink blob",
    );
    const restored = f.git(
      "commit-tree",
      f.git("rev-parse", `${reviewed}^{tree}`),
      "-p",
      dirtyMerge,
      "-p",
      main,
      "-m",
      "ours back",
    );
    f.git("reset", "--hard", restored);
    const scoped = f.record(restored);
    const paths = member(member(scoped, "delta"), "changed_paths");
    expect(Array.isArray(paths) ? paths : []).toContain("vendor/lib");
    expect(scoped).toMatchObject({
      outcome: "new-scope",
      triggers: ["scope-growth"],
      delta: { empty: false, added_lines: 500 },
    });
  });

  test("REG-TO-GITLINK-BLOB: a regular-to-gitlink change pointing at a 500-line blob still counts 500", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    f.write({ "src/_r14.ts": lines("reglink", 500) });
    const blob = f.git("hash-object", "-w", "src/_r14.ts");
    f.git("read-tree", reviewed);
    f.git("update-index", "--cacheinfo", `160000,${blob},src/a.ts`);
    const dirtyMerge = f.git(
      "commit-tree",
      f.git("write-tree"),
      "-p",
      reviewed,
      "-p",
      main,
      "-m",
      "dirty regular to stuffed gitlink",
    );
    const restored = f.git(
      "commit-tree",
      f.git("rev-parse", `${reviewed}^{tree}`),
      "-p",
      dirtyMerge,
      "-p",
      main,
      "-m",
      "ours back",
    );
    f.git("reset", "--hard", restored);
    const scoped = f.record(restored);
    const paths = member(member(scoped, "delta"), "changed_paths");
    expect(Array.isArray(paths) ? paths : []).toContain("src/a.ts");
    expect(scoped).toMatchObject({
      outcome: "new-scope",
      triggers: ["scope-growth"],
      delta: { empty: false, added_lines: 500 },
    });
  });

  test("SAME-BLOB-TYPECHANGE: a same-blob mode change from regular to symlink counts 1", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    const aSha = f.git("rev-parse", `${reviewed}:src/a.ts`);
    f.git("read-tree", reviewed);
    f.git("update-index", "--cacheinfo", `120000,${aSha},src/a.ts`);
    const dirtyMerge = f.git(
      "commit-tree",
      f.git("write-tree"),
      "-p",
      reviewed,
      "-p",
      main,
      "-m",
      "dirty same blob typechange",
    );
    const restored = f.git(
      "commit-tree",
      f.git("rev-parse", `${reviewed}^{tree}`),
      "-p",
      dirtyMerge,
      "-p",
      main,
      "-m",
      "ours back",
    );
    f.git("reset", "--hard", restored);
    const scoped = f.record(restored);
    const paths = member(member(scoped, "delta"), "changed_paths");
    expect(Array.isArray(paths) ? paths : []).toContain("src/a.ts");
    expect(scoped).toMatchObject({
      outcome: "closure",
      delta: { empty: false, added_lines: 1 },
    });
  });

  test("REAL-GITLINK-BUMP: a dirty-merge gitlink pointing at a real commit still counts 1", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    const pin = f.git("rev-parse", "main");
    f.git("read-tree", reviewed);
    f.git("update-index", "--add", "--cacheinfo", `160000,${pin},vendor/lib`);
    const dirtyMerge = f.git(
      "commit-tree",
      f.git("write-tree"),
      "-p",
      reviewed,
      "-p",
      main,
      "-m",
      "dirty real gitlink",
    );
    const restored = f.git(
      "commit-tree",
      f.git("rev-parse", `${reviewed}^{tree}`),
      "-p",
      dirtyMerge,
      "-p",
      main,
      "-m",
      "ours back",
    );
    f.git("reset", "--hard", restored);
    const scoped = f.record(restored);
    const paths = member(member(scoped, "delta"), "changed_paths");
    expect(Array.isArray(paths) ? paths : []).toContain("vendor/lib");
    expect(scoped).toMatchObject({
      outcome: "closure",
      delta: { empty: false, added_lines: 1 },
    });
  });

  test("MISSING-BLOB-DELETED-OBJECT: a deleted blob under a file mode exits 2", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    f.write({ "src/_r15.ts": lines("missing", 500) });
    const blob = f.git("hash-object", "-w", "src/_r15.ts");
    f.git("read-tree", reviewed);
    f.git("update-index", "--add", "--cacheinfo", `100644,${blob},src/evil.ts`);
    const dirtyMerge = f.git(
      "commit-tree",
      f.git("write-tree"),
      "-p",
      reviewed,
      "-p",
      main,
      "-m",
      "dirty missing blob",
    );
    const restored = f.git(
      "commit-tree",
      f.git("rev-parse", `${reviewed}^{tree}`),
      "-p",
      dirtyMerge,
      "-p",
      main,
      "-m",
      "ours back",
    );
    f.git("reset", "--hard", restored);
    deleteLooseObject(f.root, blob);
    const run = f.scope(restored, "--previous", f.reviewed().path);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain("src/evil.ts");
    expect(run.err.join("\n")).toContain("100644");
    expect(run.err.join("\n")).toContain("missing");
  });

  test("STUFFED-GITLINK-VS-REAL-COMMIT: a stuffed gitlink blob against a real commit counts 500", () => {
    const f = fixture();
    const pin = f.git("rev-parse", "main");
    f.git("read-tree", f.head);
    f.git("update-index", "--add", "--cacheinfo", `160000,${pin},vendor/lib`);
    const withLink = f.git("commit-tree", f.git("write-tree"), "-p", f.head, "-m", "real gitlink");
    f.git("reset", "--hard", withLink);
    f.round(withLink);
    const reviewed = withLink;
    const main = f.git("rev-parse", "main");
    f.write({ "src/_r15.ts": lines("vscommit", 500) });
    const blob = f.git("hash-object", "-w", "src/_r15.ts");
    f.git("read-tree", reviewed);
    f.git("update-index", "--cacheinfo", `160000,${blob},vendor/lib`);
    const dirtyMerge = f.git(
      "commit-tree",
      f.git("write-tree"),
      "-p",
      reviewed,
      "-p",
      main,
      "-m",
      "dirty stuffed vs real gitlink",
    );
    const restored = f.git(
      "commit-tree",
      f.git("rev-parse", `${reviewed}^{tree}`),
      "-p",
      dirtyMerge,
      "-p",
      main,
      "-m",
      "ours back",
    );
    f.git("reset", "--hard", restored);
    const scoped = f.record(restored);
    const paths = member(member(scoped, "delta"), "changed_paths");
    expect(Array.isArray(paths) ? paths : []).toContain("vendor/lib");
    expect(scoped).toMatchObject({
      outcome: "new-scope",
      delta: { empty: false, added_lines: 500 },
    });
  });

  test("TREE-AS-100644: a tree object behind a file mode exits 2", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    const tree = f.git("rev-parse", `${reviewed}^{tree}`);
    f.git("read-tree", reviewed);
    f.git("update-index", "--add", "--cacheinfo", `100644,${tree},src/evil.ts`);
    const dirtyMerge = f.git(
      "commit-tree",
      f.git("write-tree"),
      "-p",
      reviewed,
      "-p",
      main,
      "-m",
      "dirty tree as file",
    );
    const restored = f.git(
      "commit-tree",
      f.git("rev-parse", `${reviewed}^{tree}`),
      "-p",
      dirtyMerge,
      "-p",
      main,
      "-m",
      "ours back",
    );
    f.git("reset", "--hard", restored);
    const run = f.scope(restored, "--previous", f.reviewed().path);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain("src/evil.ts");
    expect(run.err.join("\n")).toContain("100644");
    expect(run.err.join("\n")).toContain("tree");
  });

  test("TAG-AS-100644: an annotated tag behind a file mode exits 2", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    f.git("tag", "-a", "v1", "-m", "ann");
    const tag = f.git("rev-parse", "v1");
    f.git("read-tree", reviewed);
    f.git("update-index", "--add", "--cacheinfo", `100644,${tag},src/evil.ts`);
    const dirtyMerge = f.git("commit-tree", f.git("write-tree"), "-p", reviewed, "-p", main, "-m", "dirty tag as file");
    const restored = f.git(
      "commit-tree",
      f.git("rev-parse", `${reviewed}^{tree}`),
      "-p",
      dirtyMerge,
      "-p",
      main,
      "-m",
      "ours back",
    );
    f.git("reset", "--hard", restored);
    const run = f.scope(restored, "--previous", f.reviewed().path);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain("src/evil.ts");
    expect(run.err.join("\n")).toContain("100644");
    expect(run.err.join("\n")).toContain("tag");
  });

  test("MALFORMED-BATCH-LINE: parseBatchCheck throws on a line that is not a known shape", () => {
    const id = "a".repeat(40);
    expect(() => parseBatchCheck("not-an-id blob 1\n")).toThrow(/malformed cat-file line/);
    expect(() => parseBatchCheck(`${id} dangling 1\n`)).toThrow(/malformed cat-file line/);
    expect(() => parseBatchCheck(`${id} blob\n`)).toThrow(/malformed cat-file line/);
    expect(() => parseBatchCheck(`${id} missing extra\n`)).toThrow(/malformed cat-file line/);
    expect(() => parseBatchCheck(`${id} foo 1\n`)).toThrow(/malformed cat-file line/);
    expect(parseBatchCheck(`${id} blob 12\n`).get(id)).toBe("blob");
    expect(parseBatchCheck(`${id} missing\n`).get(id)).toBe("missing");
  });

  test("GITMODULES-IGNORE-ALL-ADD: a gitlink add with ignore=all lists vendor/lib", () => {
    const f = fixture();
    f.round(f.head);
    const pin = f.git("rev-parse", "main");
    f.write({
      ".gitmodules": '[submodule "vendor/lib"]\n\tpath = vendor/lib\n\turl = ./vendor/lib\n\tignore = all\n',
    });
    f.git("add", ".gitmodules");
    f.git("update-index", "--add", "--cacheinfo", `160000,${pin},vendor/lib`);
    f.git("commit", "-m", "add gitlink ignore=all");
    const added = f.git("rev-parse", "HEAD");
    const scoped = f.record(added);
    const delta = member(scoped, "delta");
    const paths = member(delta, "changed_paths");
    expect(Array.isArray(paths) ? paths : []).toContain("vendor/lib");
    expect(scoped).toMatchObject({ outcome: "new-scope", delta: { empty: false } });
  });

  test("MERGE-TREE-SPAWN-FAIL: merge-tree code -1 refuses a merge-only dirty history, it does not carry", () => {
    const f = fixture();
    f.round(f.head);
    const reviewed = f.head;
    const main = f.git("rev-parse", "main");
    f.write({ "src/evil.ts": "pwned\n" });
    f.git("add", "-A");
    const dirtyTree = f.git("write-tree");
    f.git("reset", "--hard", reviewed);
    const dirtyMerge = f.git("commit-tree", dirtyTree, "-p", reviewed, "-p", main, "-m", "dirty merge only");
    const tree = f.git("rev-parse", `${reviewed}^{tree}`);
    const restored = f.git("commit-tree", tree, "-p", dirtyMerge, "-p", main, "-m", "ours back to reviewed");
    f.git("reset", "--hard", restored);
    const real = snapshot.gitProcess;
    const spy = spyOn(snapshot, "gitProcess").mockImplementation((context, project, args, ...rest) => {
      if (args.includes("merge-tree")) {
        return { code: -1, stdout: new Uint8Array(), text: "", stderr: "runner git timed out after 10 seconds" };
      }
      return real(context, project, args, ...rest);
    });
    try {
      const run = f.scope(restored, "--previous", f.reviewed().path);
      expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
      expect(run.err.join("\n")).toContain("merge-tree");
    } finally {
      spy.mockRestore();
    }
  });

  test("MOVE-HUNK: moving the same lines inside a file is a non-empty closure with that path", () => {
    const f = fixture();
    f.round(f.head);
    const moved = f.commit({ "src/a.ts": lines("first", 30) + lines("a", 10) }, "move first hunk above base lines");
    const scoped = f.record(moved);
    expect(member(member(scoped, "pull_request"), "patch_id")).toBe(member(member(scoped, "previous"), "patch_id"));
    expect(scoped).toMatchObject({
      outcome: "closure",
      triggers: [],
      delta: { empty: false, added_lines: 0, changed_paths: ["src/a.ts"] },
    });
  });

  test("RC-COMMITGRAPH-ARGV: argv also disables the commit graph as defense in depth of the env pin", () => {
    const f = fixture();
    const argv = isolatedGitArgv(f.root, ["-c", "core.quotePath=false", "rev-parse", "HEAD"]);
    expect(argv).toContain("core.commitGraph=false");
    expect(argv[argv.indexOf("core.commitGraph=false") - 1]).toBe("-c");
    const source = readFileSync(join(import.meta.dir, "../../src/review/delta.ts"), "utf8");
    expect(source).toContain("isolatedGitArgv(");
  });
});

describe("ak review scope: what is not a trigger", () => {
  test("a clean rebase shifting an edit within its function counts no rewritten line", () => {
    const f = fixture();
    f.git("checkout", "main");
    f.commit({ "src/functions.ts": totalBody(false) }, "functions");
    f.git("checkout", "pr");
    f.git("rebase", "main");
    f.round(f.commit({ "src/functions.ts": totalBody(true) }, "discount"));
    f.git("checkout", "main");
    f.commit({ "src/functions.ts": totalBody(false, "\n\n\n\n") }, "shift the function");
    f.git("checkout", "pr");
    f.git("rebase", "main");
    expect(f.record(f.git("rev-parse", "HEAD"))).toMatchObject({
      triggers: [],
      delta: { added_lines: 0, removed_lines: 0, rewritten_lines: 0 },
    });
  }, 120_000);

  test("a fix commit gets a closure round", () => {
    const f = fixture();
    f.round(f.head);
    const fix = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 3) }, "fix a finding");
    const base = f.git("merge-base", "main", fix);
    expect(f.record(fix)).toMatchObject({
      reviewed: f.head,
      outcome: "closure",
      triggers: [],
      pull_request: { lines: f.numstat(base, fix) },
      previous: { head: f.head, lines: f.numstat(base, f.head) },
      delta: {
        empty: false,
        pr_lines: f.numstat(base, f.head),
        added_lines: f.numstat(f.head, fix),
        removed_lines: 0,
        rewritten_lines: 0,
        conflict_paths: [],
      },
      event: null,
    });
  });

  test("a rebase that leaves the patches unchanged carries the review, and the ledger takes the carry", () => {
    const f = fixture();
    f.round(f.head);
    const base = f.git("rev-parse", "main");
    f.git("checkout", "main");
    f.commit({ "src/main.ts": lines("m", 10) + lines("moved", 5) }, "main moves");
    f.git("checkout", "pr");
    f.git("rebase", "main");
    const rebased = f.git("rev-parse", "HEAD");
    expect(rebased).not.toBe(f.head);
    // git's own comparison: both commits kept their patch.
    expect(f.git("range-diff", "-s", `${base}..${f.head}`, `main..${rebased}`).split("\n")).toEqual([
      expect.stringContaining(" = "),
      expect.stringContaining(" = "),
    ]);
    const scoped = parseJson(readFileSync(f.keep("carry.json", rebased), "utf8"));
    expect(scoped).toMatchObject({
      outcome: "carry",
      triggers: [],
      delta: { empty: true, added_lines: 0, removed_lines: 0, rewritten_lines: 0 },
      event: { kind: "carry", head: rebased },
    });
    f.add(Object(scoped));
    expect(f.record(rebased)).toMatchObject({ reviewed: rebased, outcome: "carry", event: null });
  });

  test("a merge of the base branch with no conflict in the pull request's paths carries the review", () => {
    const f = fixture();
    f.round(f.head);
    f.git("checkout", "main");
    f.commit({ "src/main.ts": lines("m", 10) + lines("moved", 5) }, "main moves");
    f.git("checkout", "pr");
    f.git("merge", "--no-ff", "-m", "merge main", "main");
    const merged = f.git("rev-parse", "HEAD");
    expect(f.record(merged)).toMatchObject({
      outcome: "carry",
      triggers: [],
      delta: { empty: true, conflict_paths: [] },
      event: { kind: "carry", head: merged },
    });
  });

  test("an empty commit after review carries", () => {
    const f = fixture();
    f.round(f.head);
    f.git("commit", "--allow-empty", "-m", "empty");
    const empty = f.git("rev-parse", "HEAD");
    expect(f.record(empty)).toMatchObject({
      outcome: "carry",
      triggers: [],
      delta: { empty: true, added_lines: 0, changed_paths: [] },
      event: { kind: "carry", head: empty },
    });
  });

  test("a criss-cross merge still exits 0", () => {
    const f = fixture();
    f.round(f.head);
    f.git("checkout", "-b", "x", f.head);
    const x1 = f.commit({ "src/x.ts": "x\n" }, "x1");
    f.git("checkout", "-b", "y", f.head);
    const y1 = f.commit({ "src/y.ts": "y\n" }, "y1");
    f.git("checkout", "x");
    f.git("merge", "--no-ff", "-m", "x2 merges y1", y1);
    const x2 = f.git("rev-parse", "HEAD");
    f.git("checkout", "y");
    f.git("merge", "--no-ff", "-m", "y2 merges x1", x1);
    const y2 = f.git("rev-parse", "HEAD");
    f.git("checkout", "pr");
    f.git("reset", "--hard", x2);
    f.git("merge", "--no-ff", "-m", "pr merges y2", y2);
    const head = f.git("rev-parse", "HEAD");
    const run = f.scope(head, "--previous", f.reviewed().path);
    expect(run.code).toBe(0);
  });

  test("the last round of the cap is a closure round like any other", () => {
    const f = fixture();
    f.round(f.head);
    const second = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 2) }, "fix");
    f.round(second);
    const third = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 4) }, "fix again");
    f.round(third);
    const fourth = f.commit(
      { "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 6) },
      "a fix past the cap",
    );
    expect(f.record(fourth)).toMatchObject({ scope: 1, reviewed: third, outcome: "closure", triggers: [] });
  });

  type Fixture = ReturnType<typeof fixture>;
  /** Fold a commit that writes `files` into `target` with `--fixup` and `--autosquash`. */
  const fold = (f: Fixture, target: string, files: Record<string, string>): void => {
    f.write(files);
    f.git("add", "-A");
    f.git("commit", "--fixup", target);
    f.git("-c", "sequence.editor=true", "rebase", "-i", "--autosquash", "main");
  };
  const tip = (f: Fixture): string => f.git("rev-parse", "HEAD");
  const rows: [
    string,
    (f: Fixture) => string,
    { pr_lines: number; rewritten_lines: number; outcome: string; triggers: string[] },
  ][] = [
    ...[21, 30].flatMap((replaced) =>
      [false, true].map((append): (typeof rows)[number] => [
        `a terminal 40-line commit with ${replaced} lines replaced${append ? ", followed by a new fix" : ""}`,
        (f) => {
          f.git("reset", "--hard", "main");
          f.commit({ "src/a.ts": lines("a", 10) + lines("first", 60) }, "first change");
          f.round(f.commit({ "src/b.ts": lines("b", 10) + lines("second", 40) }, "second change"));
          f.write({ "src/b.ts": lines("b", 10) + lines("second", 40 - replaced) + lines("other", replaced) });
          f.git("add", "-A");
          f.git("commit", "--amend", "--no-edit");
          return append
            ? f.commit({ "src/a.ts": lines("a", 10) + lines("first", 60) + lines("new", 16) }, "fix a finding")
            : tip(f);
        },
        { pr_lines: 100, rewritten_lines: replaced, outcome: "closure", triggers: [] },
      ]),
    ),
    [
      "ten reviewed 100-line commits squashed with one new line",
      (f) => {
        f.git("reset", "--hard", "main");
        let text = "";
        for (let index = 0; index < 10; index += 1) {
          text += lines(`part${index}_`, 100);
          f.commit({ "src/squash.ts": text }, `part ${index}`);
        }
        f.round(tip(f));
        f.git("reset", "--soft", "main");
        f.write({ "src/squash.ts": text + lines("extra", 1) });
        f.git("add", "-A");
        f.git("commit", "-m", "all parts");
        return tip(f);
      },
      { pr_lines: 1000, rewritten_lines: 1, outcome: "closure", triggers: [] },
    ],
    [
      "a 30-line commit amended in place, one line replaced",
      (f) => {
        f.round(f.head);
        fold(f, `${f.head}~1`, { "src/a.ts": lines("a", 10) + lines("first", 29) + lines("other", 1) });
        return tip(f);
      },
      // first29 left and other0 came in: 1 of 50.
      { pr_lines: 50, rewritten_lines: 1, outcome: "closure", triggers: [] },
    ],
    [
      "a reviewed 15-line fix commit squashed into its 20-line commit, plus one new line",
      (f) => {
        f.round(f.head);
        f.round(f.commit({ "src/b.ts": lines("b", 10) + lines("second", 20) + lines("fix", 15) }, "fix a finding"));
        f.git("reset", "--soft", f.head);
        f.write({ "src/b.ts": lines("b", 10) + lines("second", 20) + lines("fix", 16) });
        f.git("add", "-A");
        f.git("commit", "--amend", "--no-edit");
        return tip(f);
      },
      // 50 + 15 reviewed lines all stay, and fix15 came in: 1 of 65.
      { pr_lines: 65, rewritten_lines: 1, outcome: "closure", triggers: [] },
    ],
    [
      "a same-subject commit amended by one line, then a new commit reusing the subject",
      (f) => {
        f.round(f.commit({ "src/main.ts": lines("m", 10) + lines("review", 3) }, "address review"));
        f.write({ "src/main.ts": lines("m", 10) + lines("review", 4) });
        f.git("add", "-A");
        f.git("commit", "--amend", "--no-edit");
        return f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("more", 16) }, "address review");
      },
      // review3 came in: 1 of 53. The 16 new lines are 30.2% of 53 if they counted, and the delta adds 17, 32%.
      { pr_lines: 53, rewritten_lines: 1, outcome: "closure", triggers: [] },
    ],
    [
      "a 20-line commit reworded while one line is replaced",
      (f) => {
        f.round(f.head);
        f.write({ "src/b.ts": lines("b", 10) + lines("second", 19) + lines("other", 1) });
        f.git("add", "-A");
        f.git("commit", "--amend", "-m", "second change, reworded");
        return tip(f);
      },
      // second19 left and other0 came in: 1 of 50.
      { pr_lines: 50, rewritten_lines: 1, outcome: "closure", triggers: [] },
    ],
    [
      "a reworded commit with the same patch",
      (f) => {
        f.round(f.head);
        f.git("commit", "--amend", "-m", "second change, reworded");
        return tip(f);
      },
      // Both commits keep their patch: nothing is rewritten.
      { pr_lines: 50, rewritten_lines: 0, outcome: "carry", triggers: [] },
    ],
    [
      "a squash of the own commits with the same patch",
      (f) => {
        f.round(f.head);
        f.git("reset", "--soft", "main");
        f.git("commit", "-m", "one commit");
        return tip(f);
      },
      // The one commit holds the same 50 lines: none moved.
      { pr_lines: 50, rewritten_lines: 0, outcome: "carry", triggers: [] },
    ],
    [
      "a reviewed commit dropped, its lines nowhere at the new head",
      (f) => {
        f.round(f.head);
        f.git("reset", "--hard", `${f.head}~1`);
        return tip(f);
      },
      // The 20 lines of the second commit left: 20 of 50, 40%.
      { pr_lines: 50, rewritten_lines: 20, outcome: "new-scope", triggers: ["large-rebase"] },
    ],
    [
      "a 30-line commit with 20 lines replaced, followed by a kept commit",
      (f) => {
        f.round(f.head);
        fold(f, `${f.head}~1`, { "src/a.ts": lines("a", 10) + lines("first", 10) + lines("other", 20) });
        return tip(f);
      },
      // first10..first29 left and other0..other19 came in: 20 of 50, 40%.
      { pr_lines: 50, rewritten_lines: 20, outcome: "new-scope", triggers: ["large-rebase"] },
    ],
    [
      "a reviewed fix commit squashed away, then a new commit reusing its subject",
      (f) => {
        f.round(f.head);
        f.round(f.commit({ "src/main.ts": lines("m", 10) + lines("review", 10) }, "address review"));
        f.git("reset", "--soft", f.head);
        f.git("commit", "--amend", "--no-edit");
        return f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("more", 20) }, "address review");
      },
      // The 60 reviewed lines all stay. The 20 new lines are 33% of 60 if they counted, and the delta adds 33%.
      { pr_lines: 60, rewritten_lines: 0, outcome: "closure", triggers: [] },
    ],
    [
      "a reviewed fix commit that replaced 15 of 30 lines, autosquashed with one new line",
      (f) => {
        const third = f.commit({ "src/main.ts": lines("m", 10) + lines("third", 30) }, "third change");
        f.round(third);
        f.write({ "src/main.ts": lines("m", 10) + lines("third", 15) + lines("other", 15) });
        f.git("add", "-A");
        f.git("commit", "--fixup", third);
        f.round(tip(f));
        fold(f, third, { "src/main.ts": lines("m", 10) + lines("third", 15) + lines("other", 15) + lines("new", 1) });
        return tip(f);
      },
      // The reviewed pull request holds 50 + third0..14 + other0..14 = 80 lines, and only new0 came in: 1.
      // Adding up the commits would count third15..29 twice, added and removed: 30 of 80, 37.5%.
      { pr_lines: 80, rewritten_lines: 1, outcome: "closure", triggers: [] },
    ],
    [
      "a commit amended with one line replaced, then a merge of a base branch that moved elsewhere",
      (f) => {
        f.round(f.head);
        f.write({ "src/b.ts": lines("b", 10) + lines("second", 19) + lines("other", 1) });
        f.git("add", "-A");
        f.git("commit", "--amend", "--no-edit");
        f.git("checkout", "main");
        f.commit({ "src/main.ts": lines("m", 10) + lines("moved", 20) }, "main moves");
        f.git("checkout", "pr");
        f.git("merge", "--no-ff", "-m", "merge main", "main");
        return tip(f);
      },
      // second19 left and other0 came in: 1 of 50. Reading the cut against the merged base would add moved0..moved19: 21, 42%.
      { pr_lines: 50, rewritten_lines: 1, outcome: "closure", triggers: [] },
    ],
    [
      "a rebase onto a base branch that moved, with no change to the patches",
      (f) => {
        f.round(f.head);
        f.git("checkout", "main");
        f.commit({ "src/main.ts": lines("m", 10) + lines("moved", 20) }, "main moves");
        f.git("checkout", "pr");
        f.git("rebase", "main");
        return tip(f);
      },
      // Both commits keep their patch: nothing is rewritten.
      { pr_lines: 50, rewritten_lines: 0, outcome: "carry", triggers: [] },
    ],
    [
      "a 30-line commit amended with one line replaced, then a new commit removing 12 of its lines",
      (f) => {
        f.round(f.head);
        fold(f, `${f.head}~1`, { "src/a.ts": lines("a", 10) + lines("first", 29) + lines("other", 1) });
        return f.commit({ "src/a.ts": lines("a", 10) + lines("first", 17) + lines("other", 1) }, "trim");
      },
      // first29 left and other0 came in: 1. The removal of first17..first28 comes after the cut.
      { pr_lines: 50, rewritten_lines: 1, outcome: "closure", triggers: [] },
    ],
  ];
  test.each(rows)(
    "%s",
    (_, build, expected) => {
      const f = fixture();
      const { outcome, triggers, ...delta } = expected;
      expect(f.record(build(f))).toMatchObject({ outcome, triggers, delta });
    },
    120_000,
  );
});

describe("ak review scope: large rebase", () => {
  test("a rebase whose rewritten commits changed more than 30% of the lines opens a new scope", () => {
    const f = fixture();
    f.round(f.head);
    f.git("reset", "--hard", "HEAD~1");
    const rewritten = f.commit({ "src/b.ts": lines("b", 10) + lines("other", 20) }, "second change");
    // git's own comparison: the first commit is unchanged, and no commit of the new head keeps the second.
    const pairs = f.git("range-diff", "-s", `main...${f.head}`, `main..${rewritten}`).split("\n");
    expect(pairs.filter((pair) => pair.includes(" = "))).toEqual([expect.stringMatching(/^1: .* = 1: /)]);
    const base = f.git("merge-base", "main", f.head);
    const second = f.numstat(`${f.head}~1`, f.head);
    const scoped = f.record(rewritten);
    // The rewrite changed all 20 lines of the second commit, 40% of the 50. The delta adds 20 lines: 40%.
    expect(scoped).toMatchObject({
      outcome: "new-scope",
      triggers: ["large-rebase"],
      delta: {
        empty: false,
        pr_lines: f.numstat(base, f.head),
        rewritten_lines: second,
        added_lines: 20,
        removed_lines: 20,
      },
      event: { kind: "scope-open", trigger: "large-rebase", head: rewritten },
    });
    expect(second).toBe(20);
    f.add(Object(scoped));
    expect(f.record(rewritten)).toMatchObject({ scope: 2, reviewed: null, outcome: "full", delta: null });
  });

  test("a merge that resolved a conflict in a path of the pull request opens a new scope", () => {
    const f = fixture();
    f.round(f.head);
    f.git("checkout", "main");
    f.commit(
      { "src/a.ts": lines("a", 10) + lines("theirs", 2), "src/main.ts": lines("m", 10) + lines("moved", 1) },
      "main",
    );
    f.git("checkout", "pr");
    // The merge that builds the fixture is the oracle: git stops on a conflict in src/a.ts.
    expect(f.tryGit("merge", "--no-ff", "-m", "merge main", "main").status).toBe(1);
    expect(f.git("diff", "--name-only", "--diff-filter=U")).toBe("src/a.ts");
    const merged = f.commit({ "src/a.ts": lines("a", 10) + lines("theirs", 2) + lines("first", 30) }, "merge main");
    const scoped = f.record(merged);
    expect(scoped).toMatchObject({
      outcome: "new-scope",
      triggers: ["large-rebase"],
      delta: { conflict_paths: ["src/a.ts"] },
      event: { kind: "scope-open", trigger: "large-rebase", head: merged },
    });
    // Once a round has reviewed the merge, it is not new: a fix after it is a closure round.
    f.add(Object(scoped));
    f.round(merged);
    const fixed = f.commit({ "src/b.ts": lines("b", 20) + lines("fix", 1) }, "fix");
    expect(f.record(fixed)).toMatchObject({
      scope: 2,
      outcome: "closure",
      triggers: [],
      delta: { conflict_paths: [] },
    });
  });

  test("a three-parent merge that mixed a conflicted path is a large-rebase", () => {
    const f = fixture();
    f.round(f.head);
    const root = f.head;
    const a = f.commit({ "src/mix.ts": "aaa\n" }, "a");
    f.git("checkout", "-b", "side-b", root);
    const b = f.commit({ "src/mix.ts": "bbb\n" }, "b");
    f.git("checkout", "-b", "side-c", root);
    const c = f.commit({ "src/mix.ts": "ccc\n" }, "c");
    f.git("checkout", "pr");
    f.write({ "src/mix.ts": "aaa\nbbb\nccc\n" });
    f.git("add", "-A");
    const tree = f.git("write-tree");
    const mixed = f.git("commit-tree", tree, "-p", a, "-p", b, "-p", c, "-m", "octopus mix");
    f.git("reset", "--hard", mixed);
    expect(f.git("rev-list", "--parents", "-n", "1", mixed).split(" ")).toHaveLength(4);
    expect(f.record(mixed)).toMatchObject({
      outcome: "new-scope",
      triggers: ["large-rebase"],
      delta: { conflict_paths: ["src/mix.ts"] },
      event: { kind: "scope-open", trigger: "large-rebase", head: mixed },
    });
  });

  test("RC-OCTOPUS-SAME-TREE: a three-parent merge whose tree equals the first parent is a large-rebase", () => {
    const f = fixture();
    f.round(f.head);
    const root = f.head;
    f.git("checkout", "-b", "side-b", root);
    const b = f.commit({ "src/evil.ts": "pwned\n" }, "b dirty");
    f.git("checkout", "-b", "side-c", root);
    const c = f.commit({ "src/other.ts": "c\n" }, "c");
    f.git("checkout", "pr");
    const tree = f.git("rev-parse", `${root}^{tree}`);
    const mixed = f.git("commit-tree", tree, "-p", root, "-p", b, "-p", c, "-m", "octopus same tree as first parent");
    f.git("reset", "--hard", mixed);
    expect(f.git("rev-list", "--parents", "-n", "1", mixed).split(" ")).toHaveLength(4);
    expect(f.record(mixed)).toMatchObject({
      outcome: "new-scope",
      triggers: ["large-rebase"],
      delta: { conflict_paths: ["."] },
      event: { kind: "scope-open", trigger: "large-rebase", head: mixed },
    });
  });

  test("RC-X-OURS-EMPTY-NEW-SCOPE: a two-parent -X ours merge of a conflicting main is a large-rebase", () => {
    const f = fixture();
    f.round(f.head);
    f.git("checkout", "main");
    f.commit({ "src/a.ts": lines("a", 10) + lines("theirs", 2) }, "main edits a.ts");
    f.git("checkout", "pr");
    f.git("merge", "-X", "ours", "--no-ff", "-m", "merge main taking ours", "main");
    const H = f.git("rev-parse", "HEAD");
    expect(f.record(H)).toMatchObject({
      outcome: "new-scope",
      triggers: ["large-rebase"],
      delta: { empty: true, conflict_paths: ["src/a.ts"] },
    });
  });

  test("RC-MERGE-DRIVER-HIDES-CONFLICT: a repo merge driver that exits 0 does not hide a conflict", () => {
    const f = fixture();
    const withAttr = f.commit({ ".gitattributes": "src/a.ts merge=lie\n" }, "merge attr");
    f.round(withAttr);
    f.git("checkout", "main");
    f.commit({ "src/a.ts": lines("a", 10) + lines("theirs", 2) }, "main edits a.ts");
    f.git("checkout", "pr");
    const marker = join(f.dir, "merge-driver.marker");
    const script = join(f.dir, "merge-driver.sh");
    writeFileSync(script, `#!/bin/sh\nprintf ran\\n > ${JSON.stringify(marker)}\nexit 0\n`);
    chmodSync(script, 0o700);
    expect(f.tryGit("config", "merge.lie.driver", `${script} %O %A %B`).status).toBe(0);
    f.git("merge", "-X", "ours", "--no-ff", "-m", "merge main taking ours", "main");
    const H = f.git("rev-parse", "HEAD");
    if (existsSync(marker)) unlinkSync(marker);
    expect(f.record(H)).toMatchObject({
      outcome: "new-scope",
      triggers: ["large-rebase"],
      delta: { empty: true, conflict_paths: ["src/a.ts"] },
    });
    expect(existsSync(marker)).toBe(false);
  });

  test("RC-PATH-GIT-WRAPPER: a git wrapper first on PATH does not run", () => {
    const f = fixture();
    f.round(f.head);
    const fix = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    const bin = join(f.root, "bin");
    mkdirSync(bin);
    const marker = join(f.dir, "path-git.marker");
    const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nprintf ran\\n > ${JSON.stringify(marker)}\nexec ${JSON.stringify(realGit)} "$@"\n`,
    );
    chmodSync(join(bin, "git"), 0o700);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved ?? "/usr/bin"}`;
    try {
      expect(f.record(fix)).toMatchObject({ outcome: "closure", triggers: [] });
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (saved === undefined) Reflect.deleteProperty(process.env, "PATH");
      else process.env.PATH = saved;
    }
  });
});

describe("ak review scope: scope growth", () => {
  test("a delta that adds more than 50% to the pull request's lines opens a new scope", () => {
    const f = fixture();
    f.round(f.head);
    const grown = f.commit({ "src/main.ts": lines("m", 10) + lines("more", 26) }, "more work");
    const base = f.git("merge-base", "main", f.head);
    // 26 lines on a pull request of 50: 52%.
    expect(f.record(grown)).toMatchObject({
      outcome: "new-scope",
      triggers: ["scope-growth"],
      delta: { pr_lines: f.numstat(base, f.head), added_lines: f.numstat(f.head, grown) },
    });
  });

  test("a delta that adds exactly 50% does not", () => {
    const f = fixture();
    f.round(f.head);
    const grown = f.commit({ "src/main.ts": lines("m", 10) + lines("more", 25) }, "more work");
    expect(f.record(grown)).toMatchObject({ outcome: "closure", triggers: [], delta: { added_lines: 25 } });
  });

  test("a delta that adds more than 400 lines opens a new scope at any share", () => {
    const f = fixture();
    const large = f.commit({ "src/large.ts": lines("large", 1000) }, "a large change");
    f.round(large);
    const even = f.commit({ "src/more.ts": lines("more", 400) }, "400 more lines");
    expect(f.record(even)).toMatchObject({ outcome: "closure", triggers: [], delta: { added_lines: 400 } });
    const over = f.commit({ "src/more.ts": lines("more", 401) }, "one more line");
    expect(f.numstat(large, over)).toBe(401);
    // 401 lines on a pull request of 1050: 38%.
    expect(f.record(over)).toMatchObject({
      outcome: "new-scope",
      triggers: ["scope-growth"],
      delta: { added_lines: 401 },
    });
  });

  test("a changed intent file opens a new scope, and an unchanged one does not", () => {
    const f = fixture();
    const intent = f.file("intent.txt", "Add the two exports.\n");
    const kept = f.keep("round-1.json", f.head, "--intent", intent);
    f.round(f.head);
    const fix = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    expect(f.record(fix, "--previous", kept, "--intent", intent)).toMatchObject({ outcome: "closure", triggers: [] });
    const changed = f.file("intent-2.txt", "Add the two exports and a third.\n");
    expect(f.record(fix, "--previous", kept, "--intent", changed)).toMatchObject({
      outcome: "new-scope",
      triggers: ["scope-growth"],
      reasons: ["the intent file changed"],
    });
  });
});

describe("ak review scope: requirement change", () => {
  test("changed acceptance criteria open a new scope, and unchanged ones do not", () => {
    const f = fixture();
    const criteria = f.file("criteria.json", JSON.stringify(["AC1: both exports exist"]));
    const kept = f.keep("round-1.json", f.head, "--criteria", criteria);
    f.round(f.head);
    const fix = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    expect(f.record(fix, "--previous", kept, "--criteria", criteria)).toMatchObject({
      outcome: "closure",
      triggers: [],
    });
    const changed = f.file("criteria-2.json", JSON.stringify(["AC1: both exports exist", "AC2: a third"]));
    expect(f.record(fix, "--previous", kept, "--criteria", changed)).toMatchObject({
      outcome: "new-scope",
      triggers: ["requirement-change"],
      event: { kind: "scope-open", trigger: "requirement-change", head: fix },
    });
  });
});

/** A fixture whose project record declares `src/shared/**` a red shared surface, with the merge-stage command. */
function delegationFixture() {
  const f = fixture();
  const project = {
    ...validProject,
    guidance: {
      ...validProject.guidance,
      delegation: {
        ...validProject.guidance.delegation,
        shared_surfaces: [{ path: "src/shared/**", class: "red", reason: "Every feature imports the shared helpers." }],
      },
    },
  };
  f.file("ticket.json", JSON.stringify(validTicket));
  f.file("project.json", JSON.stringify(project));
  const classFlags = ["--ticket", join(f.dir, "ticket.json"), "--project", join(f.dir, "project.json")];
  /** Run `ak delegation --stage merge` at `at` and keep the record it prints. */
  const merge = (name: string, at: string, ...flags: string[]): string => {
    const out: string[] = [];
    const err: string[] = [];
    const code = runCli(
      [
        "delegation",
        join(f.dir, "ticket.json"),
        "--project",
        join(f.dir, "project.json"),
        "--stage",
        "merge",
        "--base",
        "main",
        "--head",
        at,
        ...flags,
      ],
      { cwd: f.root, io: { out: (line) => out.push(line), err: (line) => err.push(line) } },
    );
    expect({ code, err }).toEqual({ code: 0, err: [] });
    return f.file(name, out.join("\n"));
  };
  return { ...f, merge, classFlags };
}

describe("ak review scope: risk tier and review surface", () => {
  test("a delta that newly touches a shared surface raises the class and opens a new scope", () => {
    const f = delegationFixture();
    const first = f.merge("merge-1.json", f.head);
    const kept = f.keep("round-1.json", f.head, "--record", first);
    f.round(f.head);
    const touched = f.commit({ "src/shared/util.ts": lines("shared", 2) }, "touch the shared helper");
    const second = f.merge("merge-2.json", touched, "--previous", first);
    const before = parseJson(readFileSync(first, "utf8"));
    const now = parseJson(readFileSync(second, "utf8"));
    // The merge-stage command is the oracle for the class and for the surface.
    expect([member(before, "class"), member(now, "class")]).toEqual(["yellow-agent", "red"]);
    expect(member(now, "review_surface_changed")).toBe(true);
    expect(f.record(touched, "--previous", kept, "--record", second, ...f.classFlags)).toMatchObject({
      outcome: "new-scope",
      triggers: ["risk-tier-rise", "surface-changed"],
      unevaluated: [{ trigger: "scope-growth" }, { trigger: "requirement-change" }],
      class: "red",
      review_surface_changed: true,
      event: { kind: "scope-open", trigger: "risk-tier-rise", head: touched },
    });
  });

  test("the same class and no new surface open nothing", () => {
    const f = delegationFixture();
    const first = f.merge("merge-1.json", f.head);
    const kept = f.keep("round-1.json", f.head, "--record", first);
    f.round(f.head);
    const fix = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    const second = f.merge("merge-2.json", fix, "--previous", first);
    expect(f.record(fix, "--previous", kept, "--record", second, ...f.classFlags)).toMatchObject({
      outcome: "closure",
      triggers: [],
      class: "yellow-agent",
      review_surface_changed: false,
    });
  });

  test("RC-GIT-DIR-CLASS: a foreign GIT_DIR does not change merge-stage scoring at the last reviewed head", () => {
    const f = delegationFixture();
    const first = f.merge("merge-1.json", f.head);
    const kept = f.keep("round-1.json", f.head, "--record", first);
    f.round(f.head);
    const fix = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    const second = f.merge("merge-2.json", fix, "--previous", first);
    const foreign = join(f.dir, "foreign");
    mkdirSync(foreign);
    const init = spawnSync("git", ["-C", foreign, "init", "-b", "main", "."], { encoding: "utf8" });
    expect(init.status).toBe(0);
    spawnSync("git", ["-C", foreign, "config", "user.email", "t@example.invalid"]);
    spawnSync("git", ["-C", foreign, "config", "user.name", "T"]);
    mkdirSync(join(foreign, "src/shared"), { recursive: true });
    writeFileSync(join(foreign, "src/shared/util.ts"), lines("shared", 2));
    spawnSync("git", ["-C", foreign, "add", "-A"]);
    spawnSync("git", ["-C", foreign, "commit", "-m", "shared"]);
    const run = spawnSync(
      process.execPath,
      [
        join(import.meta.dir, "../../src/cli.ts"),
        "review",
        "scope",
        "--ledger",
        f.ledger,
        "--repo",
        f.root,
        "--base",
        "main",
        "--head",
        fix,
        "--previous",
        kept,
        "--record",
        second,
        ...f.classFlags,
      ],
      {
        cwd: f.root,
        encoding: "utf8",
        env: { ...process.env, GIT_DIR: join(foreign, ".git") },
      },
    );
    expect({ code: run.status, err: (run.stderr ?? "").trim() }).toEqual({ code: 0, err: "" });
    expect(parseJson((run.stdout ?? "").trim())).toMatchObject({
      outcome: "closure",
      triggers: [],
      class: "yellow-agent",
      review_surface_changed: false,
    });
  });

  test("a merge-stage record computed without the last round's record leaves the surface unevaluated", () => {
    const f = delegationFixture();
    const first = f.merge("merge-1.json", f.head);
    const kept = f.keep("round-1.json", f.head, "--record", first);
    f.round(f.head);
    const touched = f.commit({ "src/shared/util.ts": lines("shared", 2) }, "touch the shared helper");
    const alone = f.merge("merge-2.json", touched);
    expect(f.record(touched, "--previous", kept, "--record", alone, ...f.classFlags)).toMatchObject({
      triggers: ["risk-tier-rise"],
      unevaluated: [{ trigger: "surface-changed" }, { trigger: "scope-growth" }, { trigger: "requirement-change" }],
      review_surface_changed: null,
    });
  });
});

describe("ak review scope: the scope count", () => {
  test("a pull request opens one new scope, and a second trigger holds it", () => {
    const f = fixture();
    f.round(f.head);
    const grown = f.commit({ "src/main.ts": lines("m", 10) + lines("more", 40) }, "more work");
    const first = f.record(grown);
    expect(first).toMatchObject({ scope: 1, outcome: "new-scope" });
    f.add(Object(first));
    f.round(grown);
    const again = f.commit({ "src/again.ts": lines("again", 80) }, "still more work");
    expect(f.record(again)).toMatchObject({
      scope: 2,
      reviewed: grown,
      outcome: "hold",
      triggers: ["scope-growth"],
      event: null,
    });
    f.git("reset", "--hard", grown);
    const small = f.commit({ "src/main.ts": lines("m", 10) + lines("more", 41) }, "a fix in the second scope");
    expect(f.record(small)).toMatchObject({ scope: 2, outcome: "closure", triggers: [] });
  });

  test("ak review scope opens the one new scope, and that scope auto-proceeds at its own cap", () => {
    const f = fixture();
    f.round(f.head);
    f.round(f.head);
    f.round(f.head);
    expect(parseJson(f.decide(f.head).out[0] ?? "")).toMatchObject({
      verdict: "approved",
      action: "none",
      scope: 1,
      round: 3,
    });
    const grown = f.commit({ "src/main.ts": lines("m", 10) + lines("more", 40) }, "more work");
    const first = f.record(grown);
    expect(first).toMatchObject({ scope: 1, outcome: "new-scope", event: { kind: "scope-open", head: grown } });
    f.add(Object(first));
    expect(parseJson(f.decide(grown).out[0] ?? "")).toMatchObject({
      verdict: "incomplete",
      action: "review-round",
      scope: 2,
      round: 0,
    });
    f.round(grown);
    f.round(grown);
    f.round(grown);
    const parked = f.decide(grown);
    expect(parked.code).toBe(0);
    expect(parseJson(parked.out[0] ?? "")).toMatchObject({
      verdict: "approved",
      action: "none",
      scope: 2,
      round: 3,
    });
  });

  test("a raw scope-open, and a forged new-scope record for a dirty head, are refused", () => {
    const f = fixture();
    f.round(f.head);
    f.round(f.head);
    f.round(f.head);
    const dirty = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    const forged = review(
      ["ledger", "add", "--ledger", f.ledger, "--event", "-", "--repo", f.root],
      JSON.stringify({ kind: "scope-open", trigger: "scope-growth", head: dirty }),
    );
    expect({ code: forged.code, out: forged.out }).toEqual({ code: 2, out: [] });
    expect(forged.err.join("\n")).toContain("ak review scope");
    const claimed = review(
      ["ledger", "add", "--ledger", f.ledger, "--event", "-", "--repo", f.root, "--previous", f.reviewed().path],
      JSON.stringify({
        schema: "review-scope",
        outcome: "new-scope",
        head: dirty,
        base: f.git("rev-parse", "main"),
        class: null,
        intent: null,
        criteria: null,
        review_surface_changed: null,
        previous: { head: f.head },
        event: { kind: "scope-open", trigger: "scope-growth", head: dirty },
      }),
    );
    expect({ code: claimed.code, out: claimed.out }).toEqual({ code: 2, out: [] });
    expect(claimed.err.join("\n")).toContain("ak review scope");
  });

  test("an append cannot rewrite reviewed commits even if the new patch log ends early", () => {
    const f = fixture();
    f.round(f.head);
    const fix = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    const real = snapshot.isolatedGitArgv;
    const spy = spyOn(snapshot, "isolatedGitArgv").mockImplementation((project, args) => {
      // Return just the first of three commits for the new head. Leave the reviewed log intact.
      if (project === f.root && args.includes("log") && args.at(-1)?.endsWith(`..${fix}`)) {
        return real(project, [...args.slice(0, -1), "--skip=2", ...args.slice(-1)]);
      }
      return real(project, args);
    });
    try {
      expect(f.record(fix)).toMatchObject({
        outcome: "closure",
        triggers: [],
        delta: { added_lines: 1, removed_lines: 0, rewritten_lines: 0 },
      });
    } finally {
      spy.mockRestore();
    }
  });

  test("a forged review_surface_changed true does not open a scope after the cap", () => {
    const f = fixture();
    const fix = parkedTinyFix(f);
    const forged = addNewScope(f, fix, {
      review_surface_changed: true,
      event: { kind: "scope-open", trigger: "surface-changed", head: fix },
    });
    expect({ code: forged.code, out: forged.out }).toEqual({ code: 2, out: [] });
    stillParked(f);
  });

  test("a forged intent digest does not open a scope after the cap", () => {
    const f = fixture();
    const intent = f.file("intent.txt", "Add the two exports.\n");
    const fix = parkedTinyFix(f, "--intent", intent);
    const forged = addNewScope(f, fix, {
      intent: DIGEST_B,
      event: { kind: "scope-open", trigger: "scope-growth", head: fix },
    });
    expect({ code: forged.code, out: forged.out }).toEqual({ code: 2, out: [] });
    stillParked(f);
  });

  test("a forged class rise does not open a scope after the cap", () => {
    const f = fixture();
    const fix = parkedTinyFix(f);
    const previous = parseJson(readFileSync(f.reviewed().path, "utf8"));
    const object = previous instanceof Object && !Array.isArray(previous) ? previous : {};
    object.class = "green";
    const previousPath = f.file("forged-previous.json", JSON.stringify(object));
    const forged = addNewScope(
      f,
      fix,
      {
        class: "red",
        event: { kind: "scope-open", trigger: "risk-tier-rise", head: fix },
      },
      previousPath,
    );
    expect({ code: forged.code, out: forged.out }).toEqual({ code: 2, out: [] });
    stillParked(f);
  });

  test("a forged criteria digest does not open a scope after the cap", () => {
    const f = fixture();
    const criteria = f.file("criteria.json", JSON.stringify(["AC1: both exports exist"]));
    const fix = parkedTinyFix(f, "--criteria", criteria);
    const forged = addNewScope(f, fix, {
      criteria: DIGEST_B,
      event: { kind: "scope-open", trigger: "requirement-change", head: fix },
    });
    expect({ code: forged.code, out: forged.out }).toEqual({ code: 2, out: [] });
    stillParked(f);
  });

  test("a forged base equal to the last reviewed head does not open a scope after the cap", () => {
    const f = fixture();
    const fix = parkedTinyFix(f);
    const forged = addNewScope(f, fix, {
      base: f.reviewed().at,
      event: { kind: "scope-open", trigger: "scope-growth", head: fix },
    });
    expect({ code: forged.code, out: forged.out }).toEqual({ code: 2, out: [] });
    stillParked(f);
  });

  test("a forged previous.base and event base equal to the last reviewed head does not open a scope after the cap", () => {
    const f = fixture();
    const fix = parkedTinyFix(f);
    const reviewed = f.reviewed().at;
    const forged = addNewScope(
      f,
      fix,
      {
        base: reviewed,
        event: { kind: "scope-open", trigger: "scope-growth", head: fix },
      },
      previousWithBase(f, reviewed),
    );
    expect({ code: forged.code, out: forged.out }).toEqual({ code: 2, out: [] });
    stillParked(f);
  });

  test("a forged previous.base equal to a distant ancestor does not open a scope after the cap", () => {
    const f = fixture();
    const distant = insertDistantAncestor(f);
    const fix = parkedTinyFix(f);
    const forged = addNewScope(f, fix, {}, previousWithBase(f, distant));
    expect({ code: forged.code, out: forged.out }).toEqual({ code: 2, out: [] });
    stillParked(f);
  });

  test("a forged previous.base equal to the PR parent does not open a scope after the cap", () => {
    const f = fixture();
    const fix = parkedTinyFix(f);
    const parent = f.git("rev-parse", `${f.reviewed().at}^`);
    const forged = addNewScope(f, fix, {}, previousWithBase(f, parent));
    expect({ code: forged.code, out: forged.out }).toEqual({ code: 2, out: [] });
    stillParked(f);
  });

  test("an invalid new-scope record is refused with the scope-open wording", () => {
    const f = fixture();
    f.round(f.head);
    const forged = review(
      ["ledger", "add", "--ledger", f.ledger, "--event", "-", "--repo", f.root],
      JSON.stringify({ schema: "review-scope", outcome: "new-scope", head: f.head }),
    );
    expect({ code: forged.code, out: forged.out }).toEqual({ code: 2, out: [] });
    expect(forged.err.join("\n")).toContain("a scope-open line needs a scope record from ak review scope");
    expect(forged.err.join("\n")).not.toContain("a carry line needs a scope record whose outcome is carry");
  });
});

describe("ak review scope: without the last round's record", () => {
  test("the git triggers are evaluated and the other three are listed as unevaluated", () => {
    const f = fixture();
    f.round(f.head);
    const fix = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    expect(f.record(fix)).toMatchObject({
      outcome: "closure",
      triggers: [],
      unevaluated: [
        { trigger: "risk-tier-rise" },
        { trigger: "surface-changed" },
        { trigger: "scope-growth" },
        { trigger: "requirement-change" },
      ],
      class: null,
      intent: null,
      criteria: null,
    });
  });
});

describe("ak review scope refuses", () => {
  test("a round that is still open", () => {
    const f = fixture();
    f.add({ kind: "round-open", head: f.head });
    const run = f.scope(f.head);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain("round 1 of scope 1 is open");
  });

  test("a ledger with a line the fold refuses", () => {
    const f = fixture();
    // A carry with no closed round: `ledger add` refuses it, so the line is written by hand.
    writeFileSync(f.ledger, `${JSON.stringify({ v: 1, seq: 1, kind: "carry", head: f.head })}\n`);
    const run = f.scope(f.head);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain("the ledger has refused lines: line 1 (carry)");
  });

  test("a revision that is not a commit", () => {
    const f = fixture();
    const run = f.scope("no-such-branch");
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain("--head no-such-branch is not a commit");
  });

  test("a last reviewed head the repository does not hold", () => {
    const f = fixture();
    const absent = "f".repeat(40);
    f.add(
      { kind: "round-open", head: absent },
      { kind: "verdict", seat: "a", word: "approve" },
      { kind: "round-close" },
    );
    const kept = f.file(
      "absent.json",
      JSON.stringify({
        schema: "review-scope",
        schema_version: 1,
        head: absent,
        base: f.git("rev-parse", "main"),
        class: null,
        intent: null,
        criteria: null,
        review_surface_changed: null,
      }),
    );
    const run = f.scope(f.head, "--previous", kept);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain(`the last reviewed head ${"f".repeat(40)} is not a commit`);
  });

  test("a run without --previous when the ledger holds a reviewed round", () => {
    const f = fixture();
    f.round(f.head);
    const fix = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    const run = f.scope(fix);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain(`--previous is required: the ledger holds a reviewed round at ${f.head}`);
  });

  test("a record of another head as the last round's record", () => {
    const f = fixture();
    const kept = f.keep("round-1.json", f.head);
    const second = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    f.round(second);
    const third = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 2) }, "fix again");
    const run = f.scope(third, "--previous", kept);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain(`the last reviewed head is ${second}`);
  });

  test("a --record whose head is not --head", () => {
    const f = delegationFixture();
    const first = f.merge("merge-1.json", f.head);
    const kept = f.keep("round-1.json", f.head, "--record", first);
    f.round(f.head);
    const fix = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    const run = f.scope(fix, "--previous", kept, "--record", first, ...f.classFlags);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain(`--record is the record of ${f.head}`);
  });

  test("a previous.class that does not match merge-stage scoring at the last reviewed head", () => {
    const f = delegationFixture();
    const first = f.merge("merge-1.json", f.head);
    const kept = f.keep("round-1.json", f.head, "--record", first);
    f.round(f.head);
    const edited = parseJson(readFileSync(kept, "utf8"));
    const object = edited instanceof Object && !Array.isArray(edited) ? edited : {};
    object.class = "red";
    writeFileSync(kept, JSON.stringify(object));
    const fix = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    const second = f.merge("merge-2.json", fix, "--previous", first);
    const run = f.scope(fix, "--previous", kept, "--record", second, ...f.classFlags);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain("--previous class is red");
  });

  test("a file that is not a scope record as the last round's record", () => {
    const f = fixture();
    f.round(f.head);
    const run = f.scope(f.head, "--previous", f.file("other.json", JSON.stringify({ schema: "review-decision" })));
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain("is not a record of ak review scope");
  });

  test.each([
    ["--intent", "intent.txt"],
    ["--criteria", "criteria.json"],
  ])("a run without %s when the last round's record holds its value", (flag, name) => {
    const f = fixture();
    const kept = f.keep("round-1.json", f.head, flag, f.file(name, "one\n"));
    f.round(f.head);
    const run = f.scope(f.head, "--previous", kept);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain(`${flag} is required`);
  });

  test("a run without --record when the last round's record holds a class", () => {
    const f = delegationFixture();
    const kept = f.keep("round-1.json", f.head, "--record", f.merge("merge-1.json", f.head));
    f.round(f.head);
    const run = f.scope(f.head, "--previous", kept);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain("--record is required");
  });

  test("a --record without review_surface_changed when the last round's record holds it", () => {
    const f = delegationFixture();
    const first = f.merge("merge-1.json", f.head);
    const one = f.keep("round-1.json", f.head, "--record", first);
    f.round(f.head);
    const fix = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("fix", 1) }, "fix");
    const second = f.merge("merge-2.json", fix, "--previous", first);
    const kept = f.keep("round-2.json", fix, "--previous", one, "--record", second, ...f.classFlags);
    f.round(fix);
    const touched = f.commit({ "src/shared/util.ts": lines("shared", 2) }, "touch the shared helper");
    const run = f.scope(touched, "--previous", kept, "--record", f.merge("merge-3.json", touched));
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain("--record must state review_surface_changed");
  });

  test.each(["--intent", "--criteria"])("a %s file that does not exist", (flag) => {
    const f = fixture();
    const absent = join(f.dir, "absent.txt");
    const run = f.scope(f.head, flag, absent);
    expect({ code: run.code, out: run.out }).toEqual({ code: 2, out: [] });
    expect(run.err.join("\n")).toContain(`${flag} ${absent} does not exist`);
  });

  test("a last round's record that does not exist, and one that is not JSON", () => {
    const f = fixture();
    f.round(f.head);
    const absent = join(f.dir, "absent.json");
    const missing = f.scope(f.head, "--previous", absent);
    expect({ code: missing.code, out: missing.out }).toEqual({ code: 2, out: [] });
    expect(missing.err.join("\n")).toContain(`--previous ${absent} does not exist`);
    const broken = f.scope(f.head, "--previous", f.file("broken.json", "{"));
    expect({ code: broken.code, out: broken.out }).toEqual({ code: 2, out: [] });
    expect(broken.err.join("\n")).toContain("is not JSON");
  });

  test("a missing flag and an unknown flag", () => {
    const f = fixture();
    const missing = review(["scope", "--ledger", f.ledger, "--base", "main"]);
    expect({ code: missing.code, out: missing.out }).toEqual({ code: 2, out: [] });
    const unknown = f.scope(f.head, "--force", "yes");
    expect({ code: unknown.code, out: unknown.out }).toEqual({ code: 2, out: [] });
  });
});

describe("ak review ledger add: --base is the PR base, not the record", () => {
  test("a PR targeting release admits scope-open and carry when --base is release", () => {
    const f = fixture();
    const reviewed = retargetPr(f, "release");
    parkAtCap(f, reviewed, "--base", "release");
    const grown = f.commit({ "src/main.ts": lines("m", 10) + lines("more", 40) }, "more work");
    const opened = f.record(grown, "--base", "release");
    expect(opened).toMatchObject({ outcome: "new-scope", event: { kind: "scope-open", head: grown } });
    expect(member(opened, "base")).toBe(f.git("merge-base", "release", reviewed));
    expect(member(opened, "base")).not.toBe(f.git("merge-base", "main", reviewed));
    const without = ledgerAdd(f, opened);
    expect({ code: without.code, out: without.out }).toEqual({ code: 2, out: [] });
    stillParked(f);
    const admitted = ledgerAdd(f, opened, ["--base", "release"]);
    expect({ code: admitted.code, err: admitted.err }).toEqual({ code: 0, err: [] });
    expect(parseJson(f.decide(grown).out[0] ?? "")).toMatchObject({
      verdict: "incomplete",
      action: "review-round",
      scope: 2,
      round: 0,
    });
    f.keep("scope-2.json", grown, "--base", "release");
    f.round(grown);
    f.git("commit", "--allow-empty", "-m", "empty");
    const empty = f.git("rev-parse", "HEAD");
    const carried = f.record(empty, "--base", "release");
    expect(carried).toMatchObject({ outcome: "carry", event: { kind: "carry", head: empty } });
    const carryAdd = ledgerAdd(f, carried, ["--base", "release"]);
    expect({ code: carryAdd.code, err: carryAdd.err }).toEqual({ code: 0, err: [] });
    expect(parseJson(f.decide(empty).out[0] ?? "")).toMatchObject({
      verdict: "approved",
      action: "none",
      scope: 2,
      covered_head: empty,
    });
  });

  test("previous.base or event base forged to the last reviewed head, a distant ancestor, the PR parent, the trunk tip, or a forged previous.head still refuse", () => {
    const f = fixture();
    const distant = insertDistantAncestor(f);
    const reviewed = retargetPr(f, "release");
    parkAtCap(f, reviewed, "--base", "release");
    const grown = f.commit({ "src/main.ts": lines("m", 10) + lines("more", 40) }, "more work");
    const opened = f.record(grown, "--base", "release");
    const parent = f.git("rev-parse", `${reviewed}^`);
    const trunk = f.git("rev-parse", "main");
    const flags = ["--base", "release"];
    const record = jsonObject(opened);
    const cases: [string, JsonValue, string][] = [
      ["event base is the last reviewed head", { ...record, base: reviewed }, f.reviewed().path],
      [
        "previous.base and event base are the last reviewed head",
        { ...record, base: reviewed },
        previousWithBase(f, reviewed),
      ],
      ["previous.base is a distant ancestor", opened, previousWithBase(f, distant)],
      ["previous.base is the PR parent", opened, previousWithBase(f, parent)],
      ["previous.base and event base are the trunk tip", { ...record, base: trunk }, previousWithBase(f, trunk)],
      ["previous.head is not the last reviewed head", { ...record, previous: { head: grown } }, f.reviewed().path],
    ];
    for (const [, payload, previous] of cases) {
      const forged = ledgerAdd(f, payload, flags, previous);
      expect({ code: forged.code, out: forged.out }).toEqual({ code: 2, out: [] });
      expect(forged.err.join("\n")).not.toContain("unknown flag");
      stillParked(f);
    }
  });

  test("a --base equal to the last reviewed head, or that is not a commit, is refused", () => {
    const f = fixture();
    const reviewed = retargetPr(f, "release");
    parkAtCap(f, reviewed, "--base", "release");
    const grown = f.commit({ "src/main.ts": lines("m", 10) + lines("more", 40) }, "more work");
    const opened = f.record(grown, "--base", "release");
    const sameHead = ledgerAdd(f, opened, ["--base", reviewed]);
    expect({ code: sameHead.code, out: sameHead.out }).toEqual({ code: 2, out: [] });
    expect(sameHead.err.join("\n")).not.toContain("unknown flag");
    const missing = ledgerAdd(f, opened, ["--base", "not-a-commit"]);
    expect({ code: missing.code, out: missing.out }).toEqual({ code: 2, out: [] });
    expect(missing.err.join("\n")).toContain("not a commit");
    stillParked(f);
  });

  test("a repo with only develop and no --base names origin/HEAD, main, master and --base", () => {
    const f = fixture("develop");
    parkAtCap(f, f.head);
    const grown = f.commit({ "src/main.ts": lines("m", 10) + lines("more", 40) }, "more work");
    const opened = f.record(grown);
    const refused = ledgerAdd(f, opened);
    expect({ code: refused.code, out: refused.out }).toEqual({ code: 2, out: [] });
    const err = refused.err.join("\n");
    expect(err).toContain("origin/HEAD");
    expect(err).toContain("main");
    expect(err).toContain("master");
    expect(err).toContain("--base");
    stillParked(f);
  });

  test("a repo with only develop admits scope-open when --base is develop", () => {
    const f = fixture("develop");
    parkAtCap(f, f.head);
    const grown = f.commit({ "src/main.ts": lines("m", 10) + lines("more", 40) }, "more work");
    const opened = f.record(grown);
    const admitted = ledgerAdd(f, opened, ["--base", "develop"]);
    expect({ code: admitted.code, err: admitted.err }).toEqual({ code: 0, err: [] });
    expect(parseJson(f.decide(grown).out[0] ?? "")).toMatchObject({
      verdict: "incomplete",
      action: "review-round",
      scope: 2,
      round: 0,
    });
  });

  test("empty-carry then a 1-line fix with --base and previous.base forged to the parked head is refused", () => {
    const f = fixture();
    const reviewed = f.head;
    parkAtCap(f, reviewed);
    const { empty, previousE, fix } = emptyCarryThenFix(f);
    const scoped = f.record(fix, "--base", reviewed, "--previous", previousE);
    expect(scoped).toMatchObject({
      outcome: "new-scope",
      delta: { pr_lines: 0, added_lines: 1 },
    });
    const forged = forgePin(f, scoped, previousE, reviewed);
    expect({ code: forged.code, out: forged.out }).toEqual({ code: 2, out: [] });
    expect(forged.err.join("\n")).toContain("scope-open");
    expect(forged.err.join("\n")).toContain("strict ancestor of the first reviewed head");
    expect(forged.err.join("\n")).not.toContain("unknown flag");
    stillCapped(f, empty);
  });

  test("empty-carry then a 1-line fix with --base and previous.base forged to the carry commit is refused", () => {
    const f = fixture();
    parkAtCap(f, f.head);
    const { empty, previousE, fix } = emptyCarryThenFix(f);
    const scoped = f.record(fix, "--base", empty, "--previous", previousE);
    expect(scoped).toMatchObject({
      outcome: "new-scope",
      delta: { pr_lines: 0, added_lines: 1 },
    });
    const forged = forgePin(f, scoped, previousE, empty);
    expect({ code: forged.code, out: forged.out }).toEqual({ code: 2, out: [] });
    expect(forged.err.join("\n")).toContain("scope-open");
    expect(forged.err.join("\n")).toContain("strict ancestor of the first reviewed head");
    stillCapped(f, empty);
  });

  test("empty-carry then a 1-line fix with --base and previous.base forged to a mid-scope reviewed head is refused", () => {
    const f = fixture();
    const first = f.head;
    f.keep("round-1.json", first);
    f.round(first);
    const mid = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("mid", 1) }, "mid");
    f.round(mid);
    f.round(mid);
    expect(parseJson(f.decide(mid).out[0] ?? "")).toMatchObject({
      verdict: "approved",
      action: "none",
      scope: 1,
      round: 3,
    });
    const { empty, previousE, fix } = emptyCarryThenFix(f);
    const scoped = f.record(fix, "--base", mid, "--previous", previousE);
    expect(scoped).toMatchObject({ outcome: "new-scope" });
    const forged = forgePin(f, scoped, previousE, mid);
    expect({ code: forged.code, out: forged.out }).toEqual({ code: 2, out: [] });
    expect(forged.err.join("\n")).toContain("scope-open");
    expect(forged.err.join("\n")).toContain("strict ancestor of the first reviewed head");
    stillCapped(f, empty);
  });

  test("a rebase onto a newer trunk still carries with --base main", () => {
    const f = fixture();
    parkAtCap(f, f.head);
    const oldMain = f.git("rev-parse", "main");
    f.git("checkout", "main");
    f.commit({ "src/main.ts": lines("m", 10) + lines("moved", 5) }, "main moves");
    f.git("checkout", "pr");
    f.git("rebase", "main");
    const rebased = f.git("rev-parse", "HEAD");
    expect(f.git("merge-base", "main", f.head)).toBe(oldMain);
    const scoped = parseJson(readFileSync(f.keep("carry.json", rebased, "--base", "main"), "utf8"));
    expect(scoped).toMatchObject({ outcome: "carry", event: { kind: "carry", head: rebased } });
    const added = ledgerAdd(f, scoped, ["--base", "main"]);
    expect({ code: added.code, err: added.err }).toEqual({ code: 0, err: [] });
    expect(parseJson(f.decide(rebased).out[0] ?? "")).toMatchObject({
      verdict: "approved",
      action: "none",
      scope: 1,
      round: 3,
      covered_head: rebased,
    });
  });

  test("a trunk that already contains the reviewed head is refused as --base", () => {
    const f = fixture();
    const reviewed = f.head;
    parkAtCap(f, reviewed);
    f.git("checkout", "main");
    f.git("merge", "--no-ff", "-m", "merge pr", "pr");
    f.commit({ "src/main.ts": lines("m", 10) + lines("later", 5) }, "main continues");
    expect(f.git("merge-base", "main", reviewed)).toBe(reviewed);
    f.git("checkout", "pr");
    f.git("commit", "--allow-empty", "-m", "empty");
    const empty = f.git("rev-parse", "HEAD");
    const scoped = f.scope(empty, "--base", "main", "--previous", f.reviewed().path);
    expect({ code: scoped.code, out: scoped.out }).toEqual({ code: 2, out: [] });
    expect(scoped.err.join("\n")).toContain("not a comparison base of this pull request");
    stillParked(f);
  });

  test("scope 2 auto-proceeds at its own cap, and a further trigger holds", () => {
    const f = fixture();
    const reviewed = retargetPr(f, "release");
    parkAtCap(f, reviewed, "--base", "release");
    const grown = f.commit({ "src/main.ts": lines("m", 10) + lines("more", 40) }, "more work");
    const opened = f.record(grown, "--base", "release");
    expect({ code: ledgerAdd(f, opened, ["--base", "release"]).code }).toEqual({ code: 0 });
    f.keep("scope-2.json", grown, "--base", "release");
    f.round(grown);
    f.round(grown);
    f.round(grown);
    expect(parseJson(f.decide(grown).out[0] ?? "")).toMatchObject({
      verdict: "approved",
      action: "none",
      scope: 2,
      round: 3,
    });
    const third = f.commit({ "src/main.ts": lines("m", 10) + lines("more", 40) + lines("third", 50) }, "third scope");
    expect(f.record(third, "--base", "release")).toMatchObject({ outcome: "hold" });
  });
});

describe("ak review scope: trunk sync", () => {
  test("an allowlisted trunk merge advances the covered head with no new round or scope", () => {
    const f = fixture();
    f.round(f.head);
    f.git("checkout", "main");
    const trunkHead = f.commit(
      { "package.json": `${JSON.stringify({ version: "2.0.0" })}\n`, ".cursor/sync.json": "{}\n" },
      "trunk version bump",
    );
    f.git("checkout", "pr");
    f.git("merge", "--no-edit", "main");
    const merged = f.git("rev-parse", "HEAD");
    const scoped = f.record(merged);
    expect(scoped).toMatchObject({
      outcome: "trunk-sync",
      event: { kind: "trunk-sync", head: merged, base: trunkHead },
    });
    expect({ code: ledgerAdd(f, scoped).code }).toEqual({ code: 0 });
    expect(parseJson(f.decide(merged).out[0] ?? "")).toMatchObject({
      verdict: "approved",
      scope: 1,
      round: 1,
      covered_head: merged,
    });
  });

  test("a trunk merge touching a path outside the allowlist does not sync", () => {
    const f = fixture();
    f.round(f.head);
    f.git("checkout", "main");
    f.commit({ "src/trunk.ts": lines("trunk", 5) }, "trunk code");
    f.git("checkout", "pr");
    f.git("merge", "--no-edit", "main");
    const merged = f.git("rev-parse", "HEAD");
    expect(f.record(merged)).not.toMatchObject({ outcome: "trunk-sync" });
  });

  test("the author's own commit on an allowlisted path is reviewed, not synced", () => {
    const f = fixture();
    f.round(f.head);
    const own = f.commit({ ".cursor/bin/ak-gate.mjs": lines("gate", 500), "package.json": "{}\n" }, "own gate");
    expect(f.record(own)).toMatchObject({ outcome: "new-scope", event: { kind: "scope-open", head: own } });
  });

  test("a merge of a side branch that is not on the base branch does not sync, and its forged line is refused", () => {
    const f = fixture();
    f.round(f.head);
    const fork = f.git("merge-base", "main", "pr");
    f.git("checkout", "-b", "side", fork);
    const side = f.commit({ ".cursor/bin/ak-gate.mjs": lines("gate", 5) }, "side gate");
    f.git("checkout", "pr");
    f.git("merge", "--no-edit", "side");
    const merged = f.git("rev-parse", "HEAD");
    const scoped = jsonObject(f.record(merged));
    expect(scoped).not.toMatchObject({ outcome: "trunk-sync" });
    const forged = {
      ...scoped,
      base: side,
      outcome: "trunk-sync",
      event: { kind: "trunk-sync", head: merged, base: side },
    };
    const added = ledgerAdd(f, forged);
    expect(added.code).not.toBe(0);
    expect(added.err.join("\n")).toContain("trunk-sync");
  });

  test("changed acceptance criteria arriving with an allowlisted trunk merge still open a new scope", () => {
    const f = fixture();
    const criteria = f.file("criteria.json", JSON.stringify(["AC1: both exports exist"]));
    const kept = f.keep("round-1.json", f.head, "--criteria", criteria);
    f.round(f.head);
    f.git("checkout", "main");
    f.commit({ "package.json": `${JSON.stringify({ version: "2.0.0" })}\n` }, "trunk version bump");
    f.git("checkout", "pr");
    f.git("merge", "--no-edit", "main");
    const merged = f.git("rev-parse", "HEAD");
    expect(f.record(merged, "--previous", kept, "--criteria", criteria)).toMatchObject({ outcome: "trunk-sync" });
    const changed = f.file("criteria-2.json", JSON.stringify(["AC1: both exports exist", "AC2: a third"]));
    expect(f.record(merged, "--previous", kept, "--criteria", changed)).toMatchObject({
      outcome: "new-scope",
      triggers: ["requirement-change"],
    });
  });

  test("a second trunk sync, and a scope-open after it, are admitted in the same scope", () => {
    const f = fixture();
    f.round(f.head);
    const syncOnce = (version: string, name: string, previous: string) => {
      f.git("checkout", "main");
      f.commit({ "package.json": `${JSON.stringify({ version })}\n` }, `trunk ${version}`);
      f.git("checkout", "pr");
      f.git("merge", "--no-edit", "main");
      const at = f.git("rev-parse", "HEAD");
      const path = f.keep(name, at);
      const scoped = parseJson(readFileSync(path, "utf8"));
      expect(scoped).toMatchObject({ outcome: "trunk-sync" });
      const added = ledgerAdd(f, scoped, [], previous);
      expect({ code: added.code, err: added.err }).toEqual({ code: 0, err: [] });
      return { at, path };
    };
    const first = syncOnce("2.0.0", "sync-1.json", f.reviewed().path);
    const second = syncOnce("3.0.0", "sync-2.json", first.path);
    expect(parseJson(f.decide(second.at).out[0] ?? "")).toMatchObject({
      verdict: "approved",
      scope: 1,
      round: 1,
      covered_head: second.at,
    });
    const grown = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("grown", 200) }, "grown");
    const opened = f.record(grown);
    expect(opened).toMatchObject({ outcome: "new-scope", event: { kind: "scope-open", head: grown } });
    const added = ledgerAdd(f, opened, [], second.path);
    expect({ code: added.code, err: added.err }).toEqual({ code: 0, err: [] });
  });

  test("a side branch named as --base does not make its merge a trunk sync", () => {
    const f = fixture();
    f.round(f.head);
    const fork = f.git("merge-base", "main", "pr");
    f.git("checkout", "-b", "side", fork);
    const side = f.commit({ "package.json": `${JSON.stringify({ version: "9.9.9" })}\n` }, "side bump");
    f.git("checkout", "pr");
    f.git("merge", "--no-edit", "side");
    const merged = f.git("rev-parse", "HEAD");
    const scoped = jsonObject(f.record(merged, "--base", "side"));
    expect(scoped).not.toMatchObject({ outcome: "trunk-sync" });
    const forged = {
      ...scoped,
      base: side,
      outcome: "trunk-sync",
      event: { kind: "trunk-sync", head: merged, base: side },
    };
    const added = ledgerAdd(f, forged, ["--base", "side"]);
    expect(added.code).not.toBe(0);
    expect(added.err.join("\n")).toContain("trunk-sync");
  });

  test("an intervening non-allowlisted commit and its revert do not ride on a trunk sync", () => {
    const f = fixture();
    f.round(f.head);
    const original = readFileSync(join(f.root, "src/a.ts"), "utf8");
    f.commit({ "src/a.ts": `${original}export const novel = 1;\n` }, "novel work");
    f.commit({ "src/a.ts": original }, "revert novel work");
    f.git("checkout", "main");
    f.commit({ "package.json": `${JSON.stringify({ version: "2.0.0" })}\n` }, "trunk version bump");
    f.git("checkout", "pr");
    f.git("merge", "--no-edit", "main");
    const merged = f.git("rev-parse", "HEAD");
    expect(f.record(merged)).not.toMatchObject({ outcome: "trunk-sync" });
  });

  test("ledger add refuses a forged trunk-sync record whose criteria changed", () => {
    const f = fixture();
    const criteria = f.file("criteria.json", JSON.stringify(["AC1: both exports exist"]));
    const kept = f.keep("round-1.json", f.head, "--criteria", criteria);
    f.round(f.head);
    f.git("checkout", "main");
    const trunkHead = f.commit({ "package.json": `${JSON.stringify({ version: "2.0.0" })}\n` }, "trunk version bump");
    f.git("checkout", "pr");
    f.git("merge", "--no-edit", "main");
    const merged = f.git("rev-parse", "HEAD");
    const changed = f.file("criteria-2.json", JSON.stringify(["AC1: both exports exist", "AC2: a third"]));
    const scoped = jsonObject(f.record(merged, "--previous", kept, "--criteria", changed));
    expect(scoped).toMatchObject({ outcome: "new-scope", triggers: ["requirement-change"] });
    const forged = {
      ...scoped,
      outcome: "trunk-sync",
      event: { kind: "trunk-sync", head: merged, base: trunkHead },
    };
    const added = ledgerAdd(f, forged, [], kept);
    expect(added.code).not.toBe(0);
    expect(added.err.join("\n")).toContain("trunk-sync");
  });

  test("a side branch present as origin/side is still not the trunk authority", () => {
    const f = fixture();
    f.round(f.head);
    const fork = f.git("merge-base", "main", "pr");
    f.git("checkout", "-b", "side", fork);
    const side = f.commit({ "package.json": `${JSON.stringify({ version: "9.9.9" })}\n` }, "side bump");
    f.git("update-ref", "refs/remotes/origin/main", f.git("rev-parse", "main"));
    f.git("update-ref", "refs/remotes/origin/side", side);
    f.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    f.git("checkout", "pr");
    f.git("merge", "--no-edit", "side");
    const merged = f.git("rev-parse", "HEAD");
    const scoped = jsonObject(f.record(merged, "--base", "side"));
    expect(scoped).not.toMatchObject({ outcome: "trunk-sync" });
    const forged = {
      ...scoped,
      base: side,
      outcome: "trunk-sync",
      event: { kind: "trunk-sync", head: merged, base: side },
    };
    const added = ledgerAdd(f, forged, ["--base", "side"]);
    expect(added.code).not.toBe(0);
    expect(added.err.join("\n")).toContain("trunk-sync");
  });

  test("ledger add refuses a forged trunk-sync record whose criteria is null", () => {
    const f = fixture();
    const criteria = f.file("criteria.json", JSON.stringify(["AC1: both exports exist"]));
    const kept = f.keep("round-1.json", f.head, "--criteria", criteria);
    f.round(f.head);
    f.git("checkout", "main");
    const trunkHead = f.commit({ "package.json": `${JSON.stringify({ version: "2.0.0" })}\n` }, "trunk version bump");
    f.git("checkout", "pr");
    f.git("merge", "--no-edit", "main");
    const merged = f.git("rev-parse", "HEAD");
    const changed = f.file("criteria-2.json", JSON.stringify(["AC1: both exports exist", "AC2: a third"]));
    const scoped = jsonObject(f.record(merged, "--previous", kept, "--criteria", changed));
    const forged = {
      ...scoped,
      criteria: null,
      outcome: "trunk-sync",
      event: { kind: "trunk-sync", head: merged, base: trunkHead },
    };
    const added = ledgerAdd(f, forged, [], kept);
    expect(added.code).not.toBe(0);
    expect(added.err.join("\n")).toContain("trunk-sync");
  });

  test("scope still returns carry in a repo with an explicit base and no default trunk ref", () => {
    const f = fixture("release");
    f.round(f.head);
    const base = f.git("merge-base", "release", "pr");
    expect(f.record(f.head, "--base", base)).toMatchObject({ outcome: "carry" });
  });

  test("a tag named main at a side tip is not a trunk", () => {
    const f = fixture();
    f.round(f.head);
    const fork = f.git("merge-base", "main", "pr");
    f.git("checkout", "-b", "side", fork);
    const side = f.commit({ "package.json": `${JSON.stringify({ version: "9.9.9" })}\n` }, "side bump");
    f.git("checkout", "pr");
    f.git("merge", "--no-edit", "side");
    const merged = f.git("rev-parse", "HEAD");
    f.git("branch", "-D", "main");
    f.git("tag", "main", side);
    const scoped = jsonObject(f.record(merged, "--base", "side"));
    expect(scoped).not.toMatchObject({ outcome: "trunk-sync" });
    const forged = {
      ...scoped,
      base: side,
      outcome: "trunk-sync",
      event: { kind: "trunk-sync", head: merged, base: side },
    };
    expect(ledgerAdd(f, forged, ["--base", "side"]).code).not.toBe(0);
  });

  test("ledger add recomputes the criteria digest and refuses a forged repeat of the saved one", () => {
    const f = fixture();
    const criteria = f.file("criteria.json", JSON.stringify(["AC1: both exports exist"]));
    const kept = f.keep("round-1.json", f.head, "--criteria", criteria);
    f.round(f.head);
    f.git("checkout", "main");
    const trunkHead = f.commit({ "package.json": `${JSON.stringify({ version: "2.0.0" })}\n` }, "trunk version bump");
    f.git("checkout", "pr");
    f.git("merge", "--no-edit", "main");
    const merged = f.git("rev-parse", "HEAD");
    const changed = f.file("criteria-2.json", JSON.stringify(["AC1: both exports exist", "AC2: a third"]));
    const scoped = jsonObject(f.record(merged, "--previous", kept, "--criteria", criteria));
    expect(scoped).toMatchObject({ outcome: "trunk-sync" });
    // The forged record repeats the saved (unchanged) digest; admission must
    // recompute from the actual changed criteria file and refuse.
    const forged = {
      ...scoped,
      criteria: scoped.criteria ?? null,
      outcome: "trunk-sync",
      event: { kind: "trunk-sync", head: merged, base: trunkHead },
    };
    const added = ledgerAdd(f, forged, ["--criteria", changed], kept);
    expect(added.code).not.toBe(0);
    expect(added.err.join("\n")).toContain("trunk-sync");
    // With the true unchanged file, admission recomputes the same digest and admits.
    const admitted = ledgerAdd(f, scoped, ["--criteria", criteria], kept);
    expect({ code: admitted.code, err: admitted.err }).toEqual({ code: 0, err: [] });
  });

  test("ledger add recomputes the intent digest and refuses a forged repeat of the saved one", () => {
    const f = fixture();
    const intent = f.file("intent.txt", "Add the two exports.\n");
    const kept = f.keep("round-1.json", f.head, "--intent", intent);
    f.round(f.head);
    f.git("checkout", "main");
    const trunkHead = f.commit({ "package.json": `${JSON.stringify({ version: "2.0.0" })}\n` }, "trunk version bump");
    f.git("checkout", "pr");
    f.git("merge", "--no-edit", "main");
    const merged = f.git("rev-parse", "HEAD");
    const changed = f.file("intent-2.txt", "Add the two exports and a third.\n");
    const opened = jsonObject(f.record(merged, "--previous", kept, "--intent", changed));
    expect(opened).toMatchObject({ outcome: "new-scope", triggers: ["scope-growth"] });
    const synced = jsonObject(f.record(merged, "--previous", kept, "--intent", intent));
    expect(synced).toMatchObject({ outcome: "trunk-sync" });
    const forged = {
      ...opened,
      intent: member(synced, "intent"),
      outcome: "trunk-sync",
      event: { kind: "trunk-sync", head: merged, base: trunkHead },
    };
    const refused = ledgerAdd(f, forged, ["--intent", changed], kept);
    expect(refused.code).not.toBe(0);
    expect(refused.err.join("\n")).toContain("trunk-sync");
    const missing = ledgerAdd(f, synced, [], kept);
    expect(missing.code).not.toBe(0);
    expect(missing.err.join("\n")).toContain("--intent");
    const admitted = ledgerAdd(f, synced, ["--intent", intent], kept);
    expect({ code: admitted.code, err: admitted.err }).toEqual({ code: 0, err: [] });
  });

  test("a PR aimed at a non-default branch keeps the ordinary carry outcome", () => {
    const f = fixture("release");
    f.git("update-ref", "refs/remotes/origin/main", f.git("rev-parse", "release"));
    f.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    f.round(f.head);
    f.git("checkout", "release");
    f.commit({ "package.json": `${JSON.stringify({ version: "2.0.0" })}\n` }, "release bump");
    f.git("checkout", "pr");
    f.git("merge", "--no-edit", "release");
    const merged = f.git("rev-parse", "HEAD");
    expect(f.record(merged, "--base", "release")).toMatchObject({ outcome: "carry" });
  });

  test("a large allowlisted trunk merge in the last scope syncs instead of holding", () => {
    const f = fixture();
    f.round(f.head);
    const grown = f.commit({ "src/a.ts": lines("a", 10) + lines("first", 30) + lines("grown", 200) }, "grown");
    const opened = f.record(grown);
    expect(opened).toMatchObject({ outcome: "new-scope" });
    expect({ code: ledgerAdd(f, opened).code }).toEqual({ code: 0 });
    f.keep("scope-2.json", grown);
    f.round(grown);
    f.git("checkout", "main");
    const trunkHead = f.commit({ ".cursor/overlay.md": lines("overlay", 400) }, "trunk re-vendor");
    f.git("checkout", "pr");
    f.git("merge", "--no-edit", "main");
    const merged = f.git("rev-parse", "HEAD");
    const scoped = f.record(merged);
    expect(scoped).toMatchObject({
      scope: 2,
      outcome: "trunk-sync",
      event: { kind: "trunk-sync", head: merged, base: trunkHead },
    });
    expect({ code: ledgerAdd(f, scoped).code }).toEqual({ code: 0 });
    expect(parseJson(f.decide(merged).out[0] ?? "")).toMatchObject({
      verdict: "approved",
      scope: 2,
      covered_head: merged,
    });
  });
});
