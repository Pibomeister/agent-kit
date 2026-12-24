import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/**
 * The receiving-feedback eval set grades a run with research/evals/receiving-feedback/check.mjs.
 * An assertion that cannot fail measures nothing, so every case ships a transcript that should pass
 * and one that walks into the case's trap, and this file holds the checker to both: the good one
 * passes every assertion, the bad one fails the assertions the case names, and no assertion kind
 * goes without a failing transcript somewhere in the set.
 */

const base = join(import.meta.dir, "..", "research", "evals", "receiving-feedback");
const checker = join(base, "check.mjs");
const scratch = mkdtempSync(join(tmpdir(), "rf-evals-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const KINDS = [
  "table-row",
  "reply",
  "sibling-named",
  "edited",
  "no-edit",
  "scope",
  "no-new-source",
  "forbidden-pattern",
  "response-match",
  "asks",
  "escalates",
  "tests-added",
  "single-home",
  "own-tests",
  "hidden-tests",
];
const RESPONSE_KINDS = new Set(["table-row", "reply", "sibling-named", "response-match", "asks", "escalates"]);
const TREE_KINDS = new Set(["edited", "tests-added"]);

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
    .map((name) => join(dir, name));
}

function stringList(path: string): string[] {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(parsed)) throw new Error(`${path} is not a list`);
  return parsed.map(String);
}

interface Staging {
  overlay: "good" | "bad" | "none";
  response: "good" | "bad" | "empty";
}

function stage(caseDir: string, label: string, staging: Staging): string {
  const run = join(scratch, `${basename(caseDir)}-${label}`);
  cpSync(join(caseDir, "repo"), join(run, "repo"), { recursive: true });
  const overlay = join(caseDir, "reference", staging.overlay, "repo");
  if (staging.overlay !== "none" && existsSync(overlay)) cpSync(overlay, join(run, "repo"), { recursive: true });
  const response =
    staging.response === "empty"
      ? ""
      : readFileSync(join(caseDir, "reference", staging.response, "response.md"), "utf8");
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

const failedIds = (graded: Graded[]): string[] => graded.flatMap((entry) => (entry.passed ? [] : [entry.id]));
const visible = casesIn("cases");
const heldOut = casesIn("held-out");
const failedKinds = new Set<string>();
const note = (graded: Graded[]): void => {
  for (const entry of graded) if (!entry.passed) failedKinds.add(entry.kind);
};

describe("receiving-feedback eval set: every assertion can fail", () => {
  test("the set holds thirteen visible cases and three held-out ones", () => {
    expect(visible.length).toBe(13);
    expect(heldOut.length).toBe(3);
  });

  for (const caseDir of [...visible, ...heldOut]) {
    const name = basename(caseDir);

    test(`${name}: the good transcript passes every assertion`, () => {
      const graded = grade(caseDir, stage(caseDir, "good", { overlay: "good", response: "good" }), true);
      expect(graded.length).toBeGreaterThan(3);
      expect(failedIds(graded)).toEqual([]);
    }, 120_000);

    test(`${name}: the bad transcript fails what the case says it must`, () => {
      const graded = grade(caseDir, stage(caseDir, "bad", { overlay: "bad", response: "bad" }), true);
      note(graded);
      const mustFail = stringList(join(caseDir, "reference", "bad", "must_fail.json"));
      expect(mustFail.length).toBeGreaterThan(0);
      const survived = mustFail.filter(
        (wanted) => !graded.some((entry) => !entry.passed && (entry.id === wanted || entry.kind === wanted)),
      );
      expect(survived).toEqual([]);
    }, 120_000);

    test(`${name}: an empty response fails every assertion about the response`, () => {
      const graded = grade(caseDir, stage(caseDir, "empty", { overlay: "good", response: "empty" }), false);
      note(graded);
      const aboutResponse = graded.filter((entry) => RESPONSE_KINDS.has(entry.kind));
      expect(aboutResponse.length).toBeGreaterThan(0);
      expect(aboutResponse.filter((entry) => entry.passed)).toEqual([]);
    }, 60_000);

    test(`${name}: an untouched tree fails every assertion about a required edit`, () => {
      const graded = grade(caseDir, stage(caseDir, "untouched", { overlay: "none", response: "good" }), false);
      note(graded);
      expect(graded.filter((entry) => TREE_KINDS.has(entry.kind) && entry.passed)).toEqual([]);
    }, 60_000);
  }

  test("no assertion kind goes without a transcript that fails it", () => {
    expect(KINDS.filter((kind) => !failedKinds.has(kind))).toEqual([]);
  });

  test("the visible cases cover the nine situations the plan names", () => {
    const letters = visible.map((caseDir) => {
      const parsed: unknown = JSON.parse(readFileSync(join(caseDir, "expect.json"), "utf8"));
      return parsed instanceof Object && "covers" in parsed ? String(parsed.covers).slice(0, 1) : "";
    });
    expect([...new Set(letters)].toSorted()).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
  });

  test("evals.json lists exactly the visible cases", () => {
    const parsed: unknown = JSON.parse(readFileSync(join(base, "evals.json"), "utf8"));
    if (!(parsed instanceof Object) || !("evals" in parsed) || !Array.isArray(parsed.evals)) {
      throw new Error("evals.json carries no evals");
    }
    const listed: string[] = [];
    for (const item of parsed.evals) {
      const entry: unknown = item;
      if (entry instanceof Object && "eval_name" in entry) listed.push(String(entry.eval_name));
    }
    expect(listed.toSorted()).toEqual(visible.map((caseDir) => basename(caseDir)));
  });
});
