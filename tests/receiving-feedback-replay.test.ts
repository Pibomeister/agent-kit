import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The replay scripts under research/evals/receiving-feedback/replay need no model: one computes
 * the two review measures from round records, one builds a blinded case from a past pull request,
 * and one scores a blind judge's answers. Each is run here on a small record with a known answer,
 * and then on records that must be refused: a measure that drops a round, a case that shows the
 * arm what it is scored against, and a score a judge can raise by inventing a comment are the
 * three ways these scripts could flatter a procedure.
 */

const replay = join(import.meta.dir, "..", "research", "evals", "receiving-feedback", "replay");
const scratch = mkdtempSync(join(tmpdir(), "rf-replay-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

interface Ran {
  exit: number;
  out: string;
  err: string;
}

function run(script: string, args: string[]): Ran {
  const result = Bun.spawnSync(["node", join(replay, script), ...args]);
  return { exit: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

let serial = 0;
function file(name: string, content: string): string {
  serial += 1;
  const path = join(scratch, `${serial}-${name}`);
  writeFileSync(path, content);
  return path;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Every script prints its result as indented JSON with keys in a fixed order. */
const shown = (value: Json): string => `${JSON.stringify(value, null, 2)}\n`;
const lines = (records: Json[]): string => records.map((record) => JSON.stringify(record)).join("\n");

function score(hidden: Json, judgement: Json, labels: Json): Ran {
  return run("score.mjs", [
    file("hidden.json", JSON.stringify(hidden)),
    file("judgement.json", JSON.stringify(judgement)),
    file("labels.json", JSON.stringify(labels)),
  ]);
}

describe("replay metrics: rounds per merged pull request and repeat-theme rate", () => {
  const records = [
    { pr: "a", round: 1, merged: true, change_requests: 3, valid: 2, repeats: 0 },
    { pr: "a", round: 2, merged: true, change_requests: 2, valid: 2, repeats: 1 },
    { pr: "b", round: 1, merged: true, change_requests: 1, valid: 1, repeats: 0 },
    // A round in which nobody asked for a change is not a human review round.
    { pr: "b", round: 2, merged: true, change_requests: 0, valid: 0, repeats: 0 },
    // An unmerged pull request is not measured, whatever it holds.
    { pr: "c", round: 1, merged: false, change_requests: 9, valid: 9, repeats: 9 },
  ];

  test("computes both measures from merged pull requests only", () => {
    const ran = run("metrics.mjs", [file("records.jsonl", lines(records))]);
    expect(ran.exit).toBe(0);
    expect(ran.out).toBe(
      shown({
        merged_prs: 2,
        rounds_per_merged_pr: 1.5,
        share_at_most_one_round: 0.5,
        repeat_theme_rate: 0.2,
      }),
    );
  });

  test("reports no rate where nothing was measured", () => {
    const ran = run("metrics.mjs", [file("none.jsonl", lines([records[4] ?? {}]))]);
    expect(ran.exit).toBe(0);
    expect(ran.out).toBe(
      shown({
        merged_prs: 0,
        rounds_per_merged_pr: null,
        share_at_most_one_round: null,
        repeat_theme_rate: null,
      }),
    );
  });

  const refused: [string, string, string][] = [
    ["a round recorded twice", lines([records[0] ?? {}, records[0] ?? {}]), "recorded twice"],
    [
      "more repeats than valid rows",
      lines([{ pr: "a", round: 1, merged: true, change_requests: 1, valid: 1, repeats: 2 }]),
      "repeats exceeds valid",
    ],
    [
      "a missing count",
      lines([{ pr: "a", round: 1, merged: true, change_requests: 1, valid: 1 }]),
      "repeats must be a count",
    ],
    [
      "a round numbered zero",
      lines([{ pr: "a", round: 0, merged: true, change_requests: 1, valid: 1, repeats: 0 }]),
      "round must be",
    ],
    [
      "a pull request both merged and not",
      lines([records[0] ?? {}, { ...records[1], merged: false }]),
      "both merged and not merged",
    ],
    ["a line that is not JSON", "not json", "line 1: not JSON"],
  ];
  for (const [name, content, message] of refused) {
    test(`refuses ${name}`, () => {
      const ran = run("metrics.mjs", [file("bad.jsonl", content)]);
      expect(ran.exit).toBe(2);
      expect(ran.err).toContain(message);
      expect(ran.out).toBe("");
    });
  }
});

const record = {
  id: "sample-12",
  base: "1111111",
  merged_sha: "9999999",
  rounds: [
    { head: "2222222", comments: [{ id: "c1", path: "src/a.js", line: 4, body: "This clamps to the wrong bound." }] },
    { head: "3333333", comments: [{ id: "c2", path: "src/b.js", line: 9, body: "The same clamp is repeated here." }] },
    { head: "4444444", comments: [{ id: "c3", body: "The helper still has no test for the upper bound." }] },
  ],
};

describe("replay prepare: an arm is never given what it is scored against", () => {
  test("round 1 shows its own comments and hides every later one", () => {
    const out = join(scratch, "case-1");
    const ran = run("prepare.mjs", [file("pr.json", JSON.stringify(record)), "1", out]);
    expect(ran.exit).toBe(0);
    expect(ran.out).toBe(shown({ case: "sample-12-round-1", visible_comments: 1, hidden_comments: 2 }));
    expect(readFileSync(join(out, "visible.json"), "utf8")).toBe(
      shown({
        case: "sample-12-round-1",
        base: "1111111",
        head: "2222222",
        comments: [{ id: "c1", path: "src/a.js", line: 4, body: "This clamps to the wrong bound." }],
      }),
    );
    expect(readFileSync(join(out, "hidden.json"), "utf8")).toBe(
      shown({
        case: "sample-12-round-1",
        merged_sha: "9999999",
        later_heads: ["3333333", "4444444"],
        later: [
          { round: 2, id: "c2", path: "src/b.js", line: 9, body: "The same clamp is repeated here." },
          { round: 3, id: "c3", path: null, line: null, body: "The helper still has no test for the upper bound." },
        ],
      }),
    );
  });

  test("round 2 shows the second head and hides only the third round", () => {
    const out = join(scratch, "case-2");
    const ran = run("prepare.mjs", [file("pr.json", JSON.stringify(record)), "2", out]);
    expect(ran.exit).toBe(0);
    expect(ran.out).toBe(shown({ case: "sample-12-round-2", visible_comments: 1, hidden_comments: 1 }));
    const visible = readFileSync(join(out, "visible.json"), "utf8");
    expect(visible).toContain("3333333");
    expect(visible).not.toContain("c3");
    expect(visible).not.toContain("4444444");
    expect(visible).not.toContain("9999999");
  });

  const leaky = structuredClone(record);
  const first = leaky.rounds[0]?.comments[0];
  if (first !== undefined) first.body = "As I will say again later: The same clamp is repeated here.";
  const refused: [string, Json, string, string][] = [
    ["the last round, which has nothing after it", record, "3", "round must be from 1 to 2"],
    [
      "a pull request with one round",
      { ...record, rounds: record.rounds.slice(0, 1) },
      "1",
      "at least two human review rounds",
    ],
    ["a visible comment that quotes a later one", leaky, "1", "hidden material is readable"],
    [
      "a visible head equal to the merged commit",
      { ...record, merged_sha: "2222222" },
      "1",
      "hidden material is readable",
    ],
    [
      "a comment id used twice",
      { ...record, rounds: [...record.rounds.slice(0, 1), ...record.rounds.slice(0, 1)] },
      "1",
      "appears twice",
    ],
    [
      "a round with no comments",
      { ...record, rounds: [...record.rounds.slice(0, 1), { head: "3333333", comments: [] }] },
      "1",
      "has no comments",
    ],
    ["a record with no merged commit", { ...record, merged_sha: "" }, "1", "needs id, base and merged_sha"],
  ];
  for (const [name, input, round, message] of refused) {
    test(`refuses ${name} and writes nothing`, () => {
      serial += 1;
      const out = join(scratch, `refused-${serial}`);
      const ran = run("prepare.mjs", [file("pr.json", JSON.stringify(input)), round, out]);
      expect(ran.exit).toBe(2);
      expect(ran.err).toContain(message);
      expect(existsSync(out)).toBe(false);
    });
  }
});

describe("replay score: a judge cannot raise an arm's score", () => {
  const hidden = {
    case: "sample-12-round-1",
    later: [
      { round: 2, id: "c2", body: "The same clamp is repeated here." },
      { round: 3, id: "c3", body: "The helper still has no test for the upper bound." },
    ],
  };
  const labels = { A: "new", B: "old", C: "new", D: "old" };
  const judgement = {
    runs: [
      { label: "A", answered: ["c2", "c3"], tests_pass: true },
      { label: "B", answered: [], tests_pass: true },
      { label: "C", answered: ["c2"], tests_pass: false },
      { label: "D", answered: ["c3"], tests_pass: true },
    ],
  };

  test("joins labels to procedures and reports each arm apart", () => {
    const ran = score(hidden, judgement, labels);
    expect(ran.exit).toBe(0);
    expect(ran.out).toBe(
      shown({
        case: "sample-12-round-1",
        later_comments: 2,
        old: { runs: 2, answered_ahead: 0.25, runs_with_passing_tests: 2 },
        new: { runs: 2, answered_ahead: 0.75, runs_with_passing_tests: 1 },
      }),
    );
  });

  test("swapping the labels swaps the arms, so the score follows the label file and not the letter", () => {
    const ran = score(hidden, judgement, { A: "old", B: "new", C: "old", D: "new" });
    expect(ran.exit).toBe(0);
    expect(ran.out).toBe(
      shown({
        case: "sample-12-round-1",
        later_comments: 2,
        old: { runs: 2, answered_ahead: 0.75, runs_with_passing_tests: 1 },
        new: { runs: 2, answered_ahead: 0.25, runs_with_passing_tests: 2 },
      }),
    );
  });

  test("a comment named twice is counted once", () => {
    const ran = score(hidden, { runs: [{ label: "A", answered: ["c2", "c2"], tests_pass: true }] }, { A: "new" });
    expect(ran.exit).toBe(0);
    expect(ran.out).toBe(
      shown({
        case: "sample-12-round-1",
        later_comments: 2,
        old: { runs: 0, answered_ahead: null, runs_with_passing_tests: 0 },
        new: { runs: 1, answered_ahead: 0.5, runs_with_passing_tests: 1 },
      }),
    );
  });

  const refused: [string, Json, Json, Json, string][] = [
    [
      "a comment the case does not hide",
      hidden,
      { runs: [{ label: "A", answered: ["c1"], tests_pass: true }] },
      { A: "new" },
      "which the case does not hide",
    ],
    [
      "a label with no procedure",
      hidden,
      { runs: [{ label: "Z", answered: [], tests_pass: true }] },
      { A: "new" },
      "label Z has no procedure",
    ],
    [
      "a procedure that is neither arm",
      hidden,
      { runs: [{ label: "A", answered: [], tests_pass: true }] },
      { A: "donor" },
      "neither old nor new",
    ],
    [
      "a label judged twice",
      hidden,
      { runs: [...judgement.runs.slice(0, 1), ...judgement.runs.slice(0, 1)] },
      { A: "new" },
      "judged twice",
    ],
    [
      "a label never judged",
      hidden,
      { runs: judgement.runs.slice(0, 1) },
      { A: "new", B: "old" },
      "label B was never judged",
    ],
    ["a case that hides nothing", { case: "x", later: [] }, judgement, labels, "nothing to score"],
    ["a judgement with no runs", hidden, { runs: [] }, labels, "holds no runs"],
  ];
  for (const [name, h, j, l, message] of refused) {
    test(`refuses ${name}`, () => {
      const ran = score(h, j, l);
      expect(ran.exit).toBe(2);
      expect(ran.err).toContain(message);
      expect(ran.out).toBe("");
    });
  }
});
