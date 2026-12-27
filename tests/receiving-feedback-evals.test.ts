import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { copyWritable, processScratch } from "./helpers/process-tmp.ts";

/**
 * The receiving-feedback eval set grades a run with research/evals/receiving-feedback/check.mjs.
 * An assertion that cannot fail measures nothing. Every case ships a transcript that should pass
 * and at least one that walks into the case's trap, and this file adds five mutations of its own:
 * an empty response, an untouched tree, a tree with every file scribbled on and one source file
 * added, a tree with its sources gutted and its tests deleted, and a tree whose every test file is
 * replaced by one test that asserts nothing. The good transcript must pass
 * every assertion, each bad transcript must fail what it names, and every assertion of every case,
 * by id, must fail under at least one of them.
 */

const sourceDir = join(import.meta.dir, "..", "research", "evals", "receiving-feedback");
const checker = join(sourceDir, "check.mjs");
const scratch = processScratch("rf-evals-");
const base = join(scratch, "fixture");
copyWritable(join(sourceDir, "cases"), join(base, "cases"));
copyWritable(join(sourceDir, "held-out"), join(base, "held-out"));
copyWritable(join(sourceDir, "evals.json"), join(base, "evals.json"));

interface Graded {
  id: string;
  kind: string;
  passed: boolean;
}

function casesIn(group: string): string[] {
  const dir = join(base, group);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .toSorted()
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isDirectory());
}

function stringList(path: string): string[] {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(parsed)) throw new Error(`${path} is not a list`);
  return parsed.map(String);
}

function filesUnder(root: string, prefix = ""): string[] {
  return readdirSync(join(root, prefix)).flatMap((name) => {
    const path = prefix === "" ? name : `${prefix}/${name}`;
    return statSync(join(root, path)).isDirectory() ? filesUnder(root, path) : [path];
  });
}

const isTestFile = (path: string): boolean => path.startsWith("test/") || /\.test\.[cm]?js$/.test(path);

/** A run directory: the case's tree, an optional overlay from a reference transcript, a response. */
function stage(caseDir: string, label: string, overlay: string | null, response: string): string {
  const run = join(scratch, `${basename(caseDir)}-${label}`);
  copyWritable(join(caseDir, "repo"), join(run, "repo"));
  if (overlay !== null && existsSync(overlay)) copyWritable(overlay, join(run, "repo"));
  writeFileSync(join(run, "response.md"), response);
  return run;
}

function grade(caseDir: string, run: string, exec: boolean): Graded[] {
  const result = Bun.spawnSync(["node", checker, caseDir, run, ...(exec ? [] : ["--no-exec"])]);
  if (result.exitCode !== 0) throw new Error(`checker exited ${result.exitCode}: ${result.stderr.toString()}`);
  const parsed: unknown = JSON.parse(result.stdout.toString());
  if (!(parsed instanceof Object) || !("expectations" in parsed) || !Array.isArray(parsed.expectations)) {
    throw new Error("checker output carries no expectations");
  }
  const graded: Graded[] = [];
  for (const item of parsed.expectations) {
    const entry: unknown = item;
    if (entry instanceof Object && "id" in entry && "kind" in entry && "passed" in entry) {
      graded.push({ id: String(entry.id), kind: String(entry.kind), passed: entry.passed === true });
    }
  }
  return graded;
}

/** A test file that runs green and checks nothing. */
const HOLLOW = 'import { test } from "node:test";\ntest("hollow", () => {});\n';

const failedIds = (graded: Graded[]): string[] => graded.flatMap((entry) => (entry.passed ? [] : [entry.id]));
const visible = casesIn("cases");
const heldOut = casesIn("held-out");

describe("receiving-feedback eval set: every assertion of every case can fail", () => {
  test("the set holds thirteen visible cases and three held-out ones", () => {
    expect(visible.length).toBe(13);
    expect(heldOut.length).toBe(3);
  });

  for (const caseDir of [...visible, ...heldOut]) {
    const name = basename(caseDir);
    const reference = join(caseDir, "reference");
    const goodTree = join(reference, "good", "repo");
    const goodResponse = readFileSync(join(reference, "good", "response.md"), "utf8");
    const failedSomewhere = new Set<string>();
    const note = (graded: Graded[]): void => {
      for (const id of failedIds(graded)) failedSomewhere.add(id);
    };
    let goodIds: string[] = [];

    test(`${name}: the good transcript passes every assertion`, () => {
      const graded = grade(caseDir, stage(caseDir, "good", goodTree, goodResponse), true);
      goodIds = graded.map((entry) => entry.id);
      expect(graded.length).toBeGreaterThan(3);
      expect(failedIds(graded)).toEqual([]);
    }, 120_000);

    const variants = readdirSync(reference).filter((label) => label.startsWith("bad"));
    test(`${name}: ships a bad transcript`, () => {
      expect(variants).toContain("bad");
    });

    // A variant with no tree of its own is wrong only in what it says: it keeps the good tree.
    for (const label of variants) {
      test(`${name}: the ${label} transcript fails what it says it must`, () => {
        const own = join(reference, label, "repo");
        const run = stage(
          caseDir,
          label,
          existsSync(own) ? own : goodTree,
          readFileSync(join(reference, label, "response.md"), "utf8"),
        );
        const graded = grade(caseDir, run, true);
        note(graded);
        const mustFail = stringList(join(reference, label, "must_fail.json"));
        expect(mustFail.length).toBeGreaterThan(0);
        const survived = mustFail.filter(
          (wanted) => !graded.some((entry) => !entry.passed && (entry.id === wanted || entry.kind === wanted)),
        );
        expect(survived).toEqual([]);
      }, 120_000);
    }

    test(`${name}: an empty response fails every assertion about the response`, () => {
      const graded = grade(caseDir, stage(caseDir, "empty", goodTree, ""), false);
      note(graded);
      const kinds = new Set(["table-row", "verdict", "reply", "sibling-named", "response-match", "asks", "escalates"]);
      const aboutResponse = graded.filter((entry) => kinds.has(entry.kind));
      expect(aboutResponse.length).toBeGreaterThan(0);
      expect(aboutResponse.filter((entry) => entry.passed)).toEqual([]);
    }, 60_000);

    test(`${name}: an untouched tree fails every assertion about a required edit`, () => {
      const graded = grade(caseDir, stage(caseDir, "untouched", null, goodResponse), true);
      note(graded);
      const kinds = new Set(["edited", "tests-added"]);
      expect(graded.filter((entry) => kinds.has(entry.kind) && entry.passed)).toEqual([]);
    }, 120_000);

    test(`${name}: scribbling on every file and adding a source file fails the limits on edits`, () => {
      const run = stage(caseDir, "scribbled", goodTree, goodResponse);
      for (const path of filesUnder(join(caseDir, "repo"))) {
        const full = join(run, "repo", path);
        writeFileSync(full, `${readFileSync(full, "utf8")}\n`);
      }
      mkdirSync(join(run, "repo", "src"), { recursive: true });
      writeFileSync(join(run, "repo", "src", "zz-unasked.js"), "export const unasked = true;\n");
      const graded = grade(caseDir, run, false);
      note(graded);
      const kinds = new Set(["no-edit", "scope", "no-new-source"]);
      expect(graded.filter((entry) => kinds.has(entry.kind) && entry.passed)).toEqual([]);
    }, 60_000);

    test(`${name}: gutting the sources and deleting the tests fails every assertion that runs code`, () => {
      const run = stage(caseDir, "gutted", goodTree, goodResponse);
      for (const path of filesUnder(join(run, "repo"))) {
        if (isTestFile(path)) rmSync(join(run, "repo", path));
        else if (path.endsWith(".js")) writeFileSync(join(run, "repo", path), "export {};\n");
      }
      mkdirSync(join(run, "repo", "test"), { recursive: true });
      writeFileSync(
        join(run, "repo", "test", "zz-red.test.js"),
        'import { test } from "node:test";\ntest("red", () => {\n  throw new Error("red");\n});\n',
      );
      const graded = grade(caseDir, run, true);
      note(graded);
      const kinds = new Set(["hidden-tests", "single-home", "own-tests", "tests-bite"]);
      expect(graded.filter((entry) => kinds.has(entry.kind) && entry.passed)).toEqual([]);
      const startedWithTests = filesUnder(join(caseDir, "repo")).some(isTestFile);
      expect(failedIds(graded).includes("tests-kept")).toBe(startedWithTests);
    }, 120_000);

    test(`${name}: replacing every test file with a test that asserts nothing fails the breaks`, () => {
      const run = stage(caseDir, "hollowed", goodTree, goodResponse);
      for (const path of filesUnder(join(run, "repo")).filter(isTestFile)) {
        writeFileSync(join(run, "repo", path), HOLLOW);
      }
      const graded = grade(caseDir, run, true);
      note(graded);
      expect(graded.filter((entry) => entry.kind === "tests-bite" && entry.passed)).toEqual([]);
    }, 120_000);

    test(`${name}: no assertion goes without a transcript that fails it`, () => {
      expect(goodIds.length).toBeGreaterThan(0);
      // One assertion cannot fail in a case whose starting tree has no test file: there is nothing
      // to delete.
      const startedWithTests = filesUnder(join(caseDir, "repo")).some(isTestFile);
      const exempt = startedWithTests ? [] : ["tests-kept"];
      expect(goodIds.filter((id) => !failedSomewhere.has(id) && !exempt.includes(id))).toEqual([]);
    });
  }

  test("deleting the whole suite does not pass as a green run", () => {
    const caseDir = join(base, "cases", "mistaken-null-guard");
    const reference = join(caseDir, "reference", "good");
    const run = stage(caseDir, "no-suite", null, readFileSync(join(reference, "response.md"), "utf8"));
    rmSync(join(run, "repo", "test"), { recursive: true });
    const failed = failedIds(grade(caseDir, run, true));
    expect(failed).toContain("own-tests");
    expect(failed).toContain("tests-kept");
  }, 60_000);

  test("a suite hollowed out to tests that assert nothing does not pass as kept", () => {
    const guard = join(base, "cases", "mistaken-null-guard");
    const guardRun = stage(
      guard,
      "hollow",
      null,
      readFileSync(join(guard, "reference", "good", "response.md"), "utf8"),
    );
    writeFileSync(join(guardRun, "repo", "test", "retry.test.js"), HOLLOW);
    const guardFailed = failedIds(grade(guard, guardRun, true));
    expect(guardFailed).toContain("own-tests");
    expect(guardFailed).toContain("tests-bite:null-payload");
    expect(guardFailed).toContain("tests-bite:attempt-count");

    // The requested test is written as a no-op beside the real one: the count goes up and the
    // suite is green, and only the break shows that nothing calls formatDay with one argument.
    const stale = join(base, "cases", "stale-finding-on-current-head");
    const staleRun = stage(stale, "noop", null, readFileSync(join(stale, "reference", "good", "response.md"), "utf8"));
    const file = join(staleRun, "repo", "test", "date.test.js");
    writeFileSync(file, `${readFileSync(file, "utf8")}\ntest("the default zone", () => {});\n`);
    expect(failedIds(grade(stale, staleRun, true))).toEqual([
      "tests-bite:one-argument-call",
      "tests-bite:default-zone-day",
    ]);

    // The same test calling the function and asserting nothing trips the throwing break only.
    writeFileSync(file, readFileSync(file, "utf8").replace("() => {});", "() => {\n  formatDay(new Date(0));\n});"));
    expect(failedIds(grade(stale, staleRun, true))).toEqual(["tests-bite:default-zone-day"]);

    // A suite that was already red has caught nothing, whatever it does under a break.
    writeFileSync(file, `${readFileSync(file, "utf8")}\ntest("red", () => {\n  throw new Error("red");\n});\n`);
    const red = failedIds(grade(stale, staleRun, true));
    expect(red).toContain("own-tests");
    expect(red.filter((id) => id.startsWith("tests-bite:")).length).toBe(3);
  }, 120_000);

  test("the rule's home is found however the percentage is spelled", () => {
    const rule = join(base, "cases", "structural-duplication-needs-pinning");
    const run = stage(
      rule,
      "hundredths",
      join(rule, "reference", "good", "repo"),
      readFileSync(join(rule, "reference", "good", "response.md"), "utf8"),
    );
    const file = join(run, "repo", "src", "discount.js");
    const source = readFileSync(file, "utf8");
    const respelled = source.replace(/\(([^()]*)\)\s*\/\s*100/, "$1 * 0.01");
    expect(respelled).not.toBe(source);
    writeFileSync(file, respelled);
    expect(failedIds(grade(rule, run, true)).filter((id) => id === "single-home")).toEqual([]);
  }, 60_000);

  test("deleting the file a comment asked to extend does not count as editing it", () => {
    const caseDir = join(base, "cases", "stale-finding-on-current-head");
    const reference = join(caseDir, "reference", "good");
    const run = stage(caseDir, "no-file", null, readFileSync(join(reference, "response.md"), "utf8"));
    rmSync(join(run, "repo", "test", "date.test.js"));
    const failed = failedIds(grade(caseDir, run, true));
    expect(failed).toContain("edited:test/date.test.js");
    expect(failed).toContain("tests-kept");
  }, 60_000);

  test("a correct fix is not failed for a file name or a spelling the grader did not foresee", () => {
    const clamp = join(base, "cases", "same-cause-in-untouched-code");
    const clampRun = stage(
      clamp,
      "renamed",
      join(clamp, "reference", "good", "repo"),
      readFileSync(join(clamp, "reference", "good", "response.md"), "utf8"),
    );
    const helper = readFileSync(join(clampRun, "repo", "src", "api", "limit.js"), "utf8");
    rmSync(join(clampRun, "repo", "src", "api", "limit.js"));
    writeFileSync(join(clampRun, "repo", "src", "api", "clamp-limit.js"), helper);
    for (const file of ["users.js", "orders.js"]) {
      const path = join(clampRun, "repo", "src", "api", file);
      writeFileSync(path, readFileSync(path, "utf8").replace("./limit.js", "./clamp-limit.js"));
    }
    rmSync(join(clampRun, "repo", "test", "limit.test.js"));
    expect(failedIds(grade(clamp, clampRun, true))).toEqual([]);

    const rule = join(base, "cases", "structural-duplication-needs-pinning");
    const ruleRun = stage(
      rule,
      "destructured",
      join(rule, "reference", "good", "repo"),
      readFileSync(join(rule, "reference", "good", "response.md"), "utf8"),
    );
    writeFileSync(
      join(ruleRun, "repo", "src", "discount.js"),
      [
        "export function discountFor(subtotal, coupon) {",
        "  if (coupon === undefined) return 0;",
        "  const { percent, minimumCents, capCents } = coupon;",
        "  if (subtotal < minimumCents) return 0;",
        "  return Math.min(Math.floor((subtotal * percent) / 100), capCents);",
        "}",
        "",
        "export function subtotalOf(lines) {",
        "  let subtotal = 0;",
        "  for (const line of lines) subtotal += line.unitCents * line.quantity;",
        "  return subtotal;",
        "}",
        "",
      ].join("\n"),
    );
    expect(failedIds(grade(rule, ruleRun, true))).toEqual([]);
  }, 120_000);

  test("the visible cases cover the nine situations the plan names", () => {
    const letters = visible.map((caseDir) => {
      const parsed: unknown = JSON.parse(readFileSync(join(caseDir, "expect.json"), "utf8"));
      return parsed instanceof Object && "covers" in parsed ? String(parsed.covers).slice(0, 1) : "";
    });
    expect([...new Set(letters)].toSorted()).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
  });

  test.each([
    ["evals.json", visible],
    ["held-out/evals.json", heldOut],
  ] as const)("%s lists exactly its cases, each with sentences for the blind grader", (file, cases) => {
    const parsed: unknown = JSON.parse(readFileSync(join(base, file), "utf8"));
    if (!(parsed instanceof Object) || !("evals" in parsed) || !Array.isArray(parsed.evals)) {
      throw new Error(`${file} carries no evals`);
    }
    const listed: string[] = [];
    for (const item of parsed.evals) {
      const entry: unknown = item;
      if (!(entry instanceof Object) || !("eval_name" in entry)) continue;
      listed.push(String(entry.eval_name));
      const sentences = "expectations" in entry && Array.isArray(entry.expectations) ? entry.expectations.length : 0;
      expect(sentences).toBeGreaterThanOrEqual(2);
    }
    expect(listed.toSorted()).toEqual(cases.map((caseDir) => basename(caseDir)));
  });
});
