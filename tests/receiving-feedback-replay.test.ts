import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The replay scripts under research/evals/receiving-feedback/replay need no model: one computes
 * the two review measures from round records, one builds a blinded case from a past pull request,
 * and one scores a blind judge's answers. A measure that drops a round, a case that shows the arm
 * what it is scored against, and a score a judge can raise by inventing a comment are the three
 * ways these scripts could flatter a procedure.
 *
 * Every check below is a function of the directory the scripts are in. It is run once against the
 * committed scripts, where it must hold, and again against a copy with one line weakened, for each
 * entry of replay/mutations.json, where at least one check of that script must stop holding. A
 * guard no check notices is a guard nobody would miss.
 */

const replay = join(import.meta.dir, "..", "research", "evals", "receiving-feedback", "replay");
const SCRIPTS = ["metrics.mjs", "prepare.mjs", "score.mjs"] as const;
type Script = (typeof SCRIPTS)[number];
const scratch = mkdtempSync(join(tmpdir(), "rf-replay-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

interface Ran {
  exit: number;
  out: string;
  err: string;
}

interface Check {
  script: Script;
  name: string;
  /** What is wrong when run against the scripts in `dir`, or null when the check holds. */
  problem: (dir: string) => string | null;
}

let serial = 0;
function file(name: string, content: string): string {
  serial += 1;
  const path = join(scratch, `${serial}-${name}`);
  writeFileSync(path, content);
  return path;
}

function run(dir: string, script: Script, args: string[]): Ran {
  const result = Bun.spawnSync(["node", join(dir, script), ...args]);
  return { exit: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

/** Every script prints its result as indented JSON with keys in a fixed order. */
const shown = (value: Json): string => `${JSON.stringify(value, null, 2)}\n`;
const lines = (records: Json[]): string => records.map((record) => JSON.stringify(record)).join("\n");

function printed(ran: Ran, value: Json): string | null {
  if (ran.exit !== 0) return `exit ${ran.exit}: ${ran.err}`;
  return ran.out === shown(value) ? null : `printed ${ran.out}`;
}

function refusedWith(ran: Ran, message: string): string | null {
  if (ran.exit !== 2) return `exit ${ran.exit}, wanted a refusal; printed ${ran.out}`;
  if (!ran.err.includes(message)) return `refused with: ${ran.err}`;
  return ran.out === "" ? null : `refused and still printed ${ran.out}`;
}

// --- metrics.mjs ---------------------------------------------------------------------------

const round = (pr: string, number: number, counts: [number, number, number]) => ({
  pr,
  round: number,
  merged: true,
  change_requests: counts[0],
  valid: counts[1],
  repeats: counts[2],
});

const RECORDS: Json[] = [
  round("a", 1, [3, 2, 0]),
  round("a", 2, [2, 2, 1]),
  round("b", 1, [1, 1, 0]),
  // A round in which nobody asked for a change is not a human review round.
  round("b", 2, [0, 0, 0]),
  // An unmerged pull request is not measured, whatever it holds.
  { ...round("c", 1, [9, 9, 9]), merged: false },
];

const metrics = (dir: string, content: string): Ran => run(dir, "metrics.mjs", [file("records.jsonl", content)]);

const metricsRefusals: [string, Json[], string][] = [
  ["a round recorded twice", [round("a", 1, [1, 1, 0]), round("a", 1, [1, 1, 0])], "recorded twice"],
  ["more repeats than valid comments", [round("a", 1, [2, 1, 2])], "repeats exceeds valid"],
  ["more valid comments than comments", [round("a", 1, [1, 2, 0])], "valid exceeds change_requests"],
  ["a missing count", [{ pr: "a", round: 1, merged: true, change_requests: 1, valid: 1 }], "repeats must be a count"],
  ["a negative count", [round("a", 1, [1, 1, -1])], "repeats must be a count"],
  ["a negative count of comments", [round("a", 1, [-1, 0, 0])], "change_requests must be a count"],
  ["a round numbered zero", [round("a", 0, [1, 1, 0])], "round must be"],
  ["a round that is not a whole number", [round("a", 1.5, [1, 1, 0])], "round must be"],
  [
    "a pull request both merged and not",
    [round("a", 1, [1, 1, 0]), { ...round("a", 2, [1, 1, 0]), merged: false }],
    "both merged and not merged",
  ],
  ["merged given as a word", [{ ...round("a", 1, [1, 1, 0]), merged: "yes" }], "merged must be true or false"],
  [
    "merged left out",
    [{ pr: "a", round: 1, change_requests: 1, valid: 1, repeats: 0 }],
    "merged must be true or false",
  ],
  [
    "a record with no pull request",
    [{ round: 1, merged: true, change_requests: 1, valid: 1, repeats: 0 }],
    "pr is missing",
  ],
  ["a blank pull request", [round("  ", 1, [1, 1, 0])], "pr is missing"],
  ["a missing round between two others", [round("a", 1, [1, 1, 0]), round("a", 3, [1, 1, 0])], "a: round 2 is missing"],
  ["a pull request that starts at round two", [round("a", 2, [1, 1, 0])], "a: round 1 is missing"],
];

const metricsChecks: Check[] = [
  {
    script: "metrics.mjs",
    name: "computes both measures from merged pull requests only",
    problem: (dir) =>
      printed(metrics(dir, lines(RECORDS)), {
        merged_prs: 2,
        rounds_per_merged_pr: 1.5,
        share_at_most_one_round: 0.5,
        repeat_theme_rate: 0.2,
      }),
  },
  {
    script: "metrics.mjs",
    name: "a pull request merged with no round that asked for a change counts as at most one",
    problem: (dir) =>
      printed(metrics(dir, lines([round("a", 1, [0, 0, 0])])), {
        merged_prs: 1,
        rounds_per_merged_pr: 0,
        share_at_most_one_round: 1,
        repeat_theme_rate: null,
      }),
  },
  {
    script: "metrics.mjs",
    name: "reports no rate where nothing was measured",
    problem: (dir) =>
      printed(metrics(dir, lines(RECORDS.slice(4))), {
        merged_prs: 0,
        rounds_per_merged_pr: null,
        share_at_most_one_round: null,
        repeat_theme_rate: null,
      }),
  },
  {
    script: "metrics.mjs",
    name: "a blank line between records is skipped",
    problem: (dir) =>
      printed(metrics(dir, `${lines([round("a", 1, [1, 1, 0])])}\n\n${lines([round("a", 2, [1, 1, 1])])}\n`), {
        merged_prs: 1,
        rounds_per_merged_pr: 2,
        share_at_most_one_round: 0,
        repeat_theme_rate: 0.5,
      }),
  },
  {
    script: "metrics.mjs",
    name: "a pull request named with padding is the same pull request",
    problem: (dir) =>
      printed(metrics(dir, lines([round("a", 1, [1, 1, 0]), round(" a ", 2, [1, 1, 1])])), {
        merged_prs: 1,
        rounds_per_merged_pr: 2,
        share_at_most_one_round: 0,
        repeat_theme_rate: 0.5,
      }),
  },
  {
    script: "metrics.mjs",
    name: "a missing last round passes unseen, and the header says so",
    problem: (dir) => {
      const source = readFileSync(join(dir, "metrics.mjs"), "utf8");
      if (!source.includes("A missing last round cannot be seen")) return "the header does not state the limit";
      return printed(metrics(dir, lines([round("a", 1, [1, 1, 0])])), {
        merged_prs: 1,
        rounds_per_merged_pr: 1,
        share_at_most_one_round: 1,
        repeat_theme_rate: 0,
      });
    },
  },
  {
    script: "metrics.mjs",
    name: "refuses a line that is not JSON",
    problem: (dir) => refusedWith(metrics(dir, "not json"), "line 1: not JSON"),
  },
  ...metricsRefusals.map(([name, records, message]): Check => ({
    script: "metrics.mjs",
    name: `refuses ${name}`,
    problem: (dir) => refusedWith(metrics(dir, lines(records)), message),
  })),
];

// --- prepare.mjs ---------------------------------------------------------------------------

interface Comment {
  [key: string]: Json;
  id: string | number;
  body: string;
}
interface Round {
  [key: string]: Json;
  head: string;
  comments: Comment[];
}

const LATER = "The same clamp is repeated in the export path and should go through one helper.";
const ROUNDS: Round[] = [
  {
    head: "2222222aaaaaaa",
    comments: [{ id: "c1", path: "src/a.js", line: 4, body: "This clamps to the wrong bound." }],
  },
  { head: "3333333bbbbbbb", comments: [{ id: "thread-0002", path: "src/b.js", line: 9, body: LATER }] },
  { head: "4f4f4f4ccccccc", comments: [{ id: "c3", body: "The helper still has no test for the upper bound." }] },
];
const pr = (rounds: Json[]) => ({
  id: "sample-12",
  base: "1111111",
  merged_sha: "9999999ddddddd",
  rounds,
});
const RECORD = pr(ROUNDS);

/** The record with round one's comment replaced, which is where a leak would sit. */
const saying = (body: string): Json =>
  pr([{ head: "2222222aaaaaaa", comments: [{ id: "c1", body }] }, ...ROUNDS.slice(1)]);
/** The record with round two's comment replaced, so a later comment can hold awkward characters. */
const hiding = (later: Comment, visible: string): Json =>
  pr([
    { head: "2222222aaaaaaa", comments: [{ id: "c1", body: visible }] },
    { head: "3333333bbbbbbb", comments: [later] },
  ]);

function prepare(
  dir: string,
  record: Json,
  roundArg: string,
): Ran & { visible: string; hidden: string; wrote: boolean } {
  serial += 1;
  const out = join(scratch, `case-${serial}`);
  const ran = run(dir, "prepare.mjs", [file("pr.json", JSON.stringify(record)), roundArg, out]);
  const wrote = existsSync(out);
  const read = (name: string): string => (existsSync(join(out, name)) ? readFileSync(join(out, name), "utf8") : "");
  return { ...ran, wrote, visible: read("visible.json"), hidden: read("hidden.json") };
}

function refusesToWrite(dir: string, record: Json, roundArg: string, message: string): string | null {
  const ran = prepare(dir, record, roundArg);
  if (ran.wrote) return "a case was written";
  return refusedWith(ran, message);
}

const QUOTED = 'Why is "limit" read twice here before the clamp is applied to it?';
const BROKEN = "The retry loop\nnever backs off.\nIt should wait\nlonger after each\nfailure, with a cap.";
const SLASHED = "The pattern \\d+ also matches the empty prefix of a longer run here.";
const COMPOSED = "The r\u00e9sum\u00e9 parser drops the caf\u00e9 row when it is empty.";
const READABLE = "hidden material is readable";

const prepareRefusals: [string, Json, string, string][] = [
  ["the last round, which has nothing after it", RECORD, "3", "round must be a whole number from 1 to 2"],
  ["a round that is not a whole number", RECORD, "1.5", "round must be a whole number"],
  ["a round that is not a number", RECORD, "one", "round must be a whole number"],
  ["a pull request with one round", pr(ROUNDS.slice(0, 1)), "1", "at least two human review rounds"],
  ["a comment id used twice", pr([...ROUNDS.slice(0, 1), ...ROUNDS.slice(0, 1)]), "1", "appears twice"],
  [
    "a round with no comments",
    pr([...ROUNDS.slice(0, 1), { head: "3333333bbbbbbb", comments: [] }]),
    "1",
    "has no comments",
  ],
  [
    "a round with no head",
    pr([...ROUNDS.slice(0, 1), { comments: ROUNDS[1]?.comments ?? [] }]),
    "1",
    "round 2 has no head",
  ],
  [
    "a comment with no id",
    pr([...ROUNDS.slice(0, 1), { head: "3333333bbbbbbb", comments: [{ body: LATER }] }]),
    "1",
    "without id or body",
  ],
  [
    "a comment with no body",
    pr([...ROUNDS.slice(0, 1), { head: "3333333bbbbbbb", comments: [{ id: "c2" }] }]),
    "1",
    "without id or body",
  ],
  ["a record with no merged commit", { ...RECORD, merged_sha: "" }, "1", "needs id, base and merged_sha"],
  [
    "a visible comment that quotes a later one",
    saying(`As I will say again: ${LATER}`),
    "1",
    `${READABLE} in the visible case: the text of comment thread-0002`,
  ],
  [
    "a later comment quoted in other case and spacing",
    saying(`again:  ${LATER.toUpperCase().replaceAll(" ", "   ")}`),
    "1",
    "the text of comment thread-0002",
  ],
  [
    "eight words out of the middle of a later comment",
    saying("Note that clamp is repeated in the export path and should, I think."),
    "1",
    "the text of comment thread-0002",
  ],
  [
    "a later comment that holds a quote mark",
    hiding({ id: "c2", body: QUOTED }, `Earlier: ${QUOTED}`),
    "1",
    "the text of comment c2",
  ],
  [
    "a later comment that holds a line break",
    hiding({ id: "c2", body: BROKEN }, `Earlier: ${BROKEN}`),
    "1",
    "the text of comment c2",
  ],
  [
    "a later comment that holds a backslash",
    hiding({ id: "c2", body: SLASHED }, `Earlier: ${SLASHED}`),
    "1",
    "the text of comment c2",
  ],
  [
    "a later comment quoted in the visible path",
    pr([
      { head: "2222222aaaaaaa", comments: [{ id: "c1", path: LATER, body: "This clamps to the wrong bound." }] },
      ...ROUNDS.slice(1),
    ]),
    "1",
    "the text of comment thread-0002",
  ],
  [
    "exactly eight words in a row from a later comment",
    saying("I see the same clamp is repeated in the export, I think."),
    "1",
    "the text of comment thread-0002",
  ],
  [
    "a later comment whose accents are stored in another form",
    hiding({ id: "c2", body: COMPOSED }, `Earlier: ${COMPOSED.normalize("NFD")}`),
    "1",
    "the text of comment c2",
  ],
  [
    "a later comment with an invisible character inside a word",
    saying(`Earlier: ${LATER.replaceAll("p", "p\u200b")}`),
    "1",
    "the text of comment thread-0002",
  ],
  [
    "a later comment named by an id of six characters",
    hiding({ id: "note-7", body: LATER }, "See note-7 for the rest."),
    "1",
    "the id of comment note-7",
  ],
  [
    "a comment id used twice with different padding",
    pr([...ROUNDS.slice(0, 1), { head: "3333333bbbbbbb", comments: [{ id: " c1 ", body: LATER }] }]),
    "1",
    "comment c1 appears twice",
  ],
  ["a record named after the merged commit", { ...RECORD, id: "fix-9999999ddddddd" }, "1", "commit 9999999"],
  [
    "a later head recorded in upper case and named in lower case",
    pr([
      { head: "2222222aaaaaaa", comments: [{ id: "c1", body: "Superseded by abcdef1 as far as I can tell." }] },
      { head: "ABCDEF1BBBBBBB", comments: [{ id: "c2", body: LATER }] },
    ]),
    "1",
    "commit ABCDEF1",
  ],
  ["a visible head equal to the merged commit", { ...RECORD, merged_sha: "2222222aaaaaaa" }, "1", "commit 2222222"],
  ["the merged commit named in full", saying("Fixed for good in 9999999ddddddd, see there."), "1", "commit 9999999"],
  ["the merged commit named by its short form", saying("Fixed for good in 9999999, see there."), "1", "commit 9999999"],
  [
    "a later head named by its short form",
    saying("Superseded by 3333333 as far as I can tell."),
    "1",
    "commit 3333333",
  ],
  [
    "the last head named in upper case",
    saying("Superseded by 4F4F4F4CCCCCCC as far as I can tell."),
    "1",
    "commit 4f4f4f4",
  ],
  [
    "a later comment named by its id",
    saying("See also THREAD-0002 on the export path."),
    "1",
    "the id of comment thread-0002",
  ],
];

const prepareChecks: Check[] = [
  {
    script: "prepare.mjs",
    name: "round 1 shows its own comments and hides every later one",
    problem: (dir) => {
      const ran = prepare(dir, RECORD, "1");
      const summary = printed(ran, {
        case: "sample-12-round-1",
        visible_comments: 1,
        hidden_comments: 2,
        unchecked_short_comments: 0,
      });
      if (summary !== null) return summary;
      const visible = shown({
        case: "sample-12-round-1",
        base: "1111111",
        head: "2222222aaaaaaa",
        comments: [{ id: "c1", path: "src/a.js", line: 4, body: "This clamps to the wrong bound." }],
      });
      if (ran.visible !== visible) return `visible.json holds ${ran.visible}`;
      const hidden = shown({
        case: "sample-12-round-1",
        merged_sha: "9999999ddddddd",
        later_heads: ["3333333bbbbbbb", "4f4f4f4ccccccc"],
        given: ["c1"],
        later: [
          { round: 2, id: "thread-0002", path: "src/b.js", line: 9, body: LATER },
          { round: 3, id: "c3", path: null, line: null, body: "The helper still has no test for the upper bound." },
        ],
      });
      return ran.hidden === hidden ? null : `hidden.json holds ${ran.hidden}`;
    },
  },
  {
    script: "prepare.mjs",
    name: "round 2 shows the second head and hides only the third round",
    problem: (dir) => {
      const ran = prepare(dir, RECORD, "2");
      const summary = printed(ran, {
        case: "sample-12-round-2",
        visible_comments: 1,
        hidden_comments: 1,
        unchecked_short_comments: 0,
      });
      if (summary !== null) return summary;
      if (!ran.visible.includes("3333333bbbbbbb") || !ran.visible.includes("thread-0002"))
        return "the second round is not what is shown";
      for (const secret of ['"c3"', "4f4f4f4", "9999999", "upper bound"]) {
        if (ran.visible.includes(secret)) return `visible.json holds ${secret}`;
      }
      return ran.hidden.includes('"given": [\n    "thread-0002"\n  ]') ? null : `hidden.json holds ${ran.hidden}`;
    },
  },
  {
    script: "prepare.mjs",
    name: "a numeric comment id is carried as text and does not stop the script",
    problem: (dir) => {
      const ran = prepare(dir, hiding({ id: 4410027, body: LATER }, "This clamps to the wrong bound."), "1");
      if (ran.exit !== 0) return `exit ${ran.exit}: ${ran.err}`;
      return ran.hidden.includes('"id": "4410027"') ? null : `hidden.json holds ${ran.hidden}`;
    },
  },
  {
    script: "prepare.mjs",
    name: "a numeric later id named in the visible comment is refused, not crashed on",
    problem: (dir) =>
      refusesToWrite(
        dir,
        hiding({ id: 4410027, body: LATER }, "See 4410027 for the rest."),
        "1",
        "the id of comment 4410027",
      ),
  },
  {
    script: "prepare.mjs",
    name: "a later comment too short to check is counted, and a short common word is not a leak",
    problem: (dir) => {
      const ran = prepare(dir, hiding({ id: "c2", body: "Typo here." }, "There is a typo here in the heading."), "1");
      return printed(ran, {
        case: "sample-12-round-1",
        visible_comments: 1,
        hidden_comments: 1,
        unchecked_short_comments: 1,
      });
    },
  },
  {
    script: "prepare.mjs",
    name: "a four-word later comment is checked whole",
    problem: (dir) =>
      refusesToWrite(
        dir,
        hiding({ id: "c2", body: "Rename this to clampUpper." }, "I would rename this to clampUpper."),
        "1",
        "the text of comment c2",
      ),
  },
  {
    script: "prepare.mjs",
    name: "an accented letter does not split a word, so a three-word comment stays unchecked",
    problem: (dir) => {
      const ran = prepare(dir, hiding({ id: "c2", body: "R\u00e9sum\u00e9 parser typo" }, "This is unrelated."), "1");
      return printed(ran, {
        case: "sample-12-round-1",
        visible_comments: 1,
        hidden_comments: 1,
        unchecked_short_comments: 1,
      });
    },
  },
  {
    script: "prepare.mjs",
    name: "words shared with a later comment, short of eight in a row, are not a leak",
    problem: (dir) => {
      const ran = prepare(dir, saying("The same clamp is repeated in two places, I think."), "1");
      return ran.exit === 0 && ran.wrote ? null : `exit ${ran.exit}: ${ran.err}`;
    },
  },
  ...prepareRefusals.map(([name, record, roundArg, message]): Check => ({
    script: "prepare.mjs",
    name: `refuses ${name} and writes nothing`,
    problem: (dir) => refusesToWrite(dir, record, roundArg, message),
  })),
];

// --- score.mjs -----------------------------------------------------------------------------

const HIDDEN: Json = {
  case: "sample-12-round-1",
  given: ["c1", "c0", "c9"],
  later: [
    { round: 2, id: "c2", body: LATER },
    { round: 3, id: "c3", body: "The helper still has no test for the upper bound." },
  ],
};
const LABELS: Json = { A: "new", B: "old", C: "new", D: "old" };
const judged = (label: string, lists: [string[], string[], string[]], testsPass: Json) => ({
  label,
  resolved: lists[0],
  siblings_resolved: lists[1],
  answered: lists[2],
  tests_pass: testsPass,
});
const RUNS: Json[] = [
  judged(
    "A",
    [
      ["c1", "c0"],
      ["c1", "c0"],
      ["c2", "c3"],
    ],
    true,
  ),
  judged("B", [["c1"], [], []], true),
  judged("C", [["c1", "c0"], ["c1"], ["c2"]], false),
  judged("D", [["c1", "c0"], ["c0"], ["c3"]], true),
];
const one = (judgedRun: Json): Json => ({ runs: [judgedRun] });

function score(dir: string, judgement: Json, labels: Json): Ran {
  return scoreCase(dir, HIDDEN, judgement, labels);
}
function scoreCase(dir: string, hidden: Json, judgement: Json, labels: Json): Ran {
  return run(dir, "score.mjs", [
    file("hidden.json", JSON.stringify(hidden)),
    file("judgement.json", JSON.stringify(judgement)),
    file("labels.json", JSON.stringify(labels)),
  ]);
}

const NEW_ARM: Json = {
  runs: 2,
  given_resolved: 0.6667,
  given_resolved_with_siblings: 0.5,
  answered_ahead: 0.75,
  runs_with_passing_tests: 1,
};
const OLD_ARM: Json = {
  runs: 2,
  given_resolved: 0.5,
  given_resolved_with_siblings: 0.1667,
  answered_ahead: 0.25,
  runs_with_passing_tests: 2,
};
const NO_RUNS: Json = {
  runs: 0,
  given_resolved: null,
  given_resolved_with_siblings: null,
  answered_ahead: null,
  runs_with_passing_tests: 0,
};

const scoreRefusals: [string, Json, Json, string][] = [
  [
    "a later comment the case does not hide",
    one(judged("A", [[], [], ["c1"]], true)),
    { A: "new" },
    "under answered, which is not a later comment the case hides",
  ],
  [
    "a given comment the case does not hold",
    one(judged("A", [["c2"], [], []], true)),
    { A: "new" },
    "under resolved, which is not a comment of the given round",
  ],
  [
    "siblings credited for a comment the run did not resolve",
    one(judged("A", [["c1"], ["c0"], []], true)),
    { A: "new" },
    "under siblings_resolved, which is not a comment this run resolved",
  ],
  [
    "answered given as a word",
    one({ label: "A", resolved: [], siblings_resolved: [], answered: "c2", tests_pass: true }),
    { A: "new" },
    "answered must be a list",
  ],
  [
    "answered left out",
    one({ label: "A", resolved: [], siblings_resolved: [], tests_pass: true }),
    { A: "new" },
    "answered must be a list",
  ],
  [
    "resolved left out",
    one({ label: "A", siblings_resolved: [], answered: [], tests_pass: true }),
    { A: "new" },
    "resolved must be a list",
  ],
  [
    "siblings_resolved left out",
    one({ label: "A", resolved: [], answered: [], tests_pass: true }),
    { A: "new" },
    "siblings_resolved must be a list",
  ],
  [
    "tests_pass given as a word",
    one(judged("A", [[], [], []], "true")),
    { A: "new" },
    "tests_pass must be true or false",
  ],
  [
    "tests_pass left out",
    one({ label: "A", resolved: [], siblings_resolved: [], answered: [] }),
    { A: "new" },
    "tests_pass must be true or false",
  ],
  ["a label with no procedure", one(judged("Z", [[], [], []], true)), { A: "new" }, "label Z has no procedure"],
  ["a procedure that is neither arm", one(judged("A", [[], [], []], true)), { A: "donor" }, "neither old nor new"],
  ["a label judged twice", { runs: [...RUNS.slice(0, 1), ...RUNS.slice(0, 1)] }, { A: "new" }, "judged twice"],
  ["a label never judged", { runs: RUNS.slice(0, 1) }, { A: "new", B: "old" }, "label B was never judged"],
  ["a judgement with no runs", { runs: [] }, LABELS, "holds no runs"],
];

const scoreChecks: Check[] = [
  {
    script: "score.mjs",
    name: "joins labels to procedures and reports each arm apart",
    problem: (dir) =>
      printed(score(dir, { runs: RUNS }, LABELS), {
        case: "sample-12-round-1",
        given_comments: 3,
        later_comments: 2,
        old: OLD_ARM,
        new: NEW_ARM,
      }),
  },
  {
    script: "score.mjs",
    name: "swapping the labels swaps the arms, so the score follows the label file and not the letter",
    problem: (dir) =>
      printed(score(dir, { runs: RUNS }, { A: "old", B: "new", C: "old", D: "new" }), {
        case: "sample-12-round-1",
        given_comments: 3,
        later_comments: 2,
        old: NEW_ARM,
        new: OLD_ARM,
      }),
  },
  {
    script: "score.mjs",
    name: "a comment named twice is counted once, in each list",
    problem: (dir) =>
      printed(
        score(
          dir,
          one(
            judged(
              "A",
              [
                ["c1", "c1"],
                ["c1", "c1"],
                ["c2", "c2"],
              ],
              false,
            ),
          ),
          { A: "new" },
        ),
        {
          case: "sample-12-round-1",
          given_comments: 3,
          later_comments: 2,
          old: NO_RUNS,
          new: {
            runs: 1,
            given_resolved: 0.3333,
            given_resolved_with_siblings: 0.3333,
            answered_ahead: 0.5,
            runs_with_passing_tests: 0,
          },
        },
      ),
  },
  {
    script: "score.mjs",
    name: "reads numeric comment ids as text",
    problem: (dir) => {
      const hidden = { case: "x", given: ["11"], later: [{ round: 2, id: "22", body: LATER }] };
      const judgedRun = { label: "A", resolved: [11], siblings_resolved: ["11"], answered: [22], tests_pass: true };
      return printed(scoreCase(dir, hidden, one(judgedRun), { A: "new" }), {
        case: "x",
        given_comments: 1,
        later_comments: 1,
        old: NO_RUNS,
        new: {
          runs: 1,
          given_resolved: 1,
          given_resolved_with_siblings: 1,
          answered_ahead: 1,
          runs_with_passing_tests: 1,
        },
      });
    },
  },
  {
    script: "score.mjs",
    name: "refuses a case that hides nothing",
    problem: (dir) =>
      refusedWith(scoreCase(dir, { case: "x", given: ["c1"], later: [] }, { runs: RUNS }, LABELS), "nothing to score"),
  },
  {
    script: "score.mjs",
    name: "refuses a case that names no given comments",
    problem: (dir) =>
      refusedWith(
        scoreCase(dir, { case: "x", later: [{ round: 2, id: "c2", body: LATER }] }, { runs: RUNS }, LABELS),
        "names no comments of the given round",
      ),
  },
  ...scoreRefusals.map(([name, judgement, labels, message]): Check => ({
    script: "score.mjs",
    name: `refuses ${name}`,
    problem: (dir) => refusedWith(score(dir, judgement, labels), message),
  })),
];

// --- the committed scripts, and the same checks against each weakened copy -----------------

const CHECKS: Check[] = [...metricsChecks, ...prepareChecks, ...scoreChecks];

describe("replay scripts: measures, blinded cases and scores", () => {
  for (const check of CHECKS) {
    test(`${check.script}: ${check.name}`, () => {
      expect(check.problem(replay)).toBeNull();
    });
  }
});

interface Mutation {
  script: Script;
  name: string;
  find: string;
  replace: string;
}

function mutations(): Mutation[] {
  const parsed: unknown = JSON.parse(readFileSync(join(replay, "mutations.json"), "utf8"));
  if (!Array.isArray(parsed)) throw new Error("mutations.json is not a list");
  return parsed.map((item) => {
    const entry: unknown = item;
    if (
      !(entry instanceof Object) ||
      !("script" in entry) ||
      !("name" in entry) ||
      !("find" in entry) ||
      !("replace" in entry)
    ) {
      throw new Error("a mutation needs script, name, find and replace");
    }
    const script = SCRIPTS.find((known) => known === entry.script);
    if (script === undefined) throw new Error(`a mutation names ${String(entry.script)}, which is not a replay script`);
    return { script, name: String(entry.name), find: String(entry.find), replace: String(entry.replace) };
  });
}

describe("replay scripts: every weakened guard is noticed", () => {
  const all = mutations();

  test("the list holds mutations of all three scripts and no name twice", () => {
    expect(all.length).toBeGreaterThanOrEqual(50);
    expect(new Set(all.map((mutation) => mutation.name)).size).toBe(all.length);
    for (const script of SCRIPTS)
      expect(all.filter((mutation) => mutation.script === script).length).toBeGreaterThanOrEqual(10);
  });

  for (const [index, mutation] of all.entries()) {
    test(`${mutation.script}: ${mutation.name}`, () => {
      const source = readFileSync(join(replay, mutation.script), "utf8");
      // A mutation whose text is gone, or is there twice, no longer says what it weakens.
      expect(source.split(mutation.find).length - 1).toBe(1);
      const dir = join(scratch, `mutant-${index}`);
      mkdirSync(dir);
      for (const script of SCRIPTS) cpSync(join(replay, script), join(dir, script));
      writeFileSync(
        join(dir, mutation.script),
        source.replace(mutation.find, () => mutation.replace),
      );
      const noticed = CHECKS.filter((check) => check.script === mutation.script).find(
        (check) => check.problem(dir) !== null,
      );
      expect(noticed?.name ?? "no check noticed").not.toBe("no check noticed");
    }, 60_000);
  }
});
