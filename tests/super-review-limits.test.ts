/** The caps `super-review` states in prose equal the ones `policies/limits.yaml` enforces. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";

const REPO = join(import.meta.dir, "..");
const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

interface Caps {
  cycles: number;
  rounds: number;
}

function section(body: string, heading: string): string {
  return body.replaceAll("\r\n", "\n").split(`\n## ${heading}\n`)[1]?.split("\n## ")[0] ?? "";
}

/** Every number the pattern captures in the text. A word outside WORDS reads as NaN. */
function numbers(text: string, pattern: RegExp): number[] {
  return [...text.replace(/\s+/g, " ").matchAll(pattern)].map((match) => {
    const said = (match[1] ?? "").toLowerCase();
    const word = WORDS.indexOf(said);
    return word >= 0 ? word : Number(said);
  });
}

/** Each place the skill must state a cap exactly once, with the numbers found there. */
function statements(body: string, caps: Caps) {
  const gates = section(body, "Hard gates");
  const limits = section(body, "Limits");
  return [
    {
      where: "Hard gates, fix cycles",
      found: numbers(gates, /\b([\w-]+) fix-and-verify cycles?\b/gi),
      cap: caps.cycles,
    },
    { where: "Hard gates, rounds", found: numbers(gates, /\b([\w-]+) rounds? per scope\b/gi), cap: caps.rounds },
    { where: "Limits, fix cycles", found: numbers(limits, /\bFix cycles: ([\w-]+)/gi), cap: caps.cycles },
    { where: "Limits, rounds", found: numbers(limits, /\bReview rounds: ([\w-]+)/gi), cap: caps.rounds },
  ];
}

const wrong = (body: string, caps: Caps): string[] =>
  statements(body, caps)
    .filter(({ found, cap }) => found.length !== 1 || found[0] !== cap)
    .map(({ where, found, cap }) => `${where}: states [${found.join(", ")}], policy says ${cap}`);

const skill = readFileSync(join(REPO, "skills/super-review/SKILL.md"), "utf8").replaceAll("\r\n", "\n");
const policy = parseDocument(readFileSync(join(REPO, "policies/limits.yaml"), "utf8"));
/** A missing value reads as NaN, which equals no stated cap. */
const enforced = (id: string): number => Number(policy.getIn(["enforced", id, "value"]));
const caps: Caps = { cycles: enforced("fix_cycles"), rounds: enforced("review_rounds") };

describe("super-review caps", () => {
  test("the skill states each cap once, with the policy's number", () => {
    expect(wrong(skill, caps)).toEqual([]);
  });

  test("a different, missing or repeated cap is reported", () => {
    const ten = skill.replace("at most two fix-and-verify", "at most ten fix-and-verify");
    expect(wrong(ten, caps)).toEqual(["Hard gates, fix cycles: states [10], policy says 2"]);
    const many = skill.replace("at most two fix-and-verify", "at most twenty fix-and-verify");
    expect(wrong(many, caps)).toEqual(["Hard gates, fix cycles: states [NaN], policy says 2"]);
    const gone = skill.replace("Fix cycles: 2 (gate).", "");
    expect(wrong(gone, caps)).toEqual(["Limits, fix cycles: states [], policy says 2"]);
    const twice = skill.replace("## Limits\n", "## Limits\n\nReview rounds: 5.\n");
    expect(wrong(twice, caps)).toEqual(["Limits, rounds: states [5, 3], policy says 3"]);
    expect(wrong(skill, { cycles: 4, rounds: 3 })).toHaveLength(2);
  });
});
