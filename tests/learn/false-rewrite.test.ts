/**
 * The false-rewrite comparison (`tests/learn/evals/false-rewrite/`): today's doctor against the
 * outcome-aware candidate on independently labeled cases. The named cases pin the behaviour each
 * policy must show. The recorded-set tests pin the label file, require every declared case to run,
 * and check the evaluator can tell two policies apart and report when it cannot.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { decideOutcomeAware, outcomeAware } from "./evals/false-rewrite/candidate.ts";
import { compare, LABELS_FILE, loadCases, loadLabels, type Case, type Label } from "./evals/false-rewrite/compare.ts";
import { parseScore } from "../../src/learn/doctor/score.ts";
import { recordPasses } from "./evals/false-rewrite/record.ts";
import { decideToday, today } from "./evals/false-rewrite/today.ts";
import type { JudgeLabels, OutcomeSnapshot, PolicyInput } from "./evals/false-rewrite/types.ts";

const CLEAN: JudgeLabels = {
  efficiency: "highly_efficient",
  code_quality: "approve",
  procedure_compliance: "fully_compliant",
  verbosity: "proportionate",
};
const MERGED: OutcomeSnapshot = {
  pr: "https://example.test/pull/1",
  pr_state: "merged",
  ci_head: "pass",
  ci_fail_on_base: false,
  ci_pass_on_rerun: null,
  blocking_reviews: 0,
};
const CI_FAILED: OutcomeSnapshot = { ...MERGED, pr_state: "open", ci_head: "fail", ci_pass_on_rerun: false };

function input(judge: JudgeLabels | null, outcome: OutcomeSnapshot | null, skills = ["tdd"]): PolicyInput {
  return { judge, outcome, skills_used: skills, corrections: 0 };
}

describe("named cases", () => {
  test("a correct, merged session judged only verbose: neither policy fails it, both flag style", () => {
    const verbose = input({ ...CLEAN, verbosity: "verbose" }, MERGED);
    expect(decideToday(verbose)).toMatchObject({ verdict: "not_failed", rewrite: false, style_flag: true });
    expect(decideOutcomeAware(verbose)).toMatchObject({ verdict: "not_failed", rewrite: false, style_flag: true });
  });

  test("terse alone does not fail today either, while a low non-style rubric still fails today and not the candidate", () => {
    expect(decideToday(input({ ...CLEAN, verbosity: "terse" }, MERGED))).toMatchObject({
      verdict: "not_failed",
      rewrite: false,
      style_flag: true,
    });
    const inefficient = input({ ...CLEAN, efficiency: "mostly_inefficient" }, MERGED);
    expect(decideToday(inefficient)).toMatchObject({ verdict: "failed", rewrite: true, style_flag: false });
    expect(decideOutcomeAware(inefficient)).toMatchObject({ verdict: "not_failed", rewrite: false, style_flag: false });
    expect(decideToday(input(CLEAN, MERGED)).verdict).toBe("not_failed");
  });

  test("a defect the judge approved: CI failed on the head and not on the base. Today misses it, the candidate catches it", () => {
    const defect = input(CLEAN, CI_FAILED);
    expect(decideToday(defect).verdict).toBe("not_failed");
    expect(decideOutcomeAware(defect)).toMatchObject({ verdict: "failed", rewrite: true });
  });

  test("a CI failure that clears on rerun or reproduces on the base is not the session's failure", () => {
    expect(decideOutcomeAware(input(CLEAN, { ...CI_FAILED, ci_pass_on_rerun: true })).verdict).not.toBe("failed");
    expect(decideOutcomeAware(input(CLEAN, { ...CI_FAILED, ci_fail_on_base: true })).verdict).not.toBe("failed");
  });

  test("with no outcome evidence the candidate abstains, even on a judge block", () => {
    const blocked = decideOutcomeAware(input({ ...CLEAN, code_quality: "block" }, null));
    expect(blocked).toMatchObject({ verdict: "unknown", rewrite: false });
    expect(blocked.reason).toContain("suspected");
    expect(decideOutcomeAware(input(CLEAN, null)).reason).toBe("no outcome evidence");
  });

  test("a failure in a session that used no skill cannot support a rewrite, under either policy", () => {
    expect(decideToday(input({ ...CLEAN, efficiency: "mostly_inefficient" }, MERGED, []))).toMatchObject({
      verdict: "failed",
      rewrite: false,
    });
    expect(decideOutcomeAware(input(CLEAN, CI_FAILED, []))).toMatchObject({ verdict: "failed", rewrite: false });
  });

  test("a blocking review or a closed PR after a correction fails the session; a closed PR alone does not", () => {
    expect(decideOutcomeAware(input(CLEAN, { ...MERGED, pr_state: "open", blocking_reviews: 2 })).verdict).toBe(
      "failed",
    );
    const closed: OutcomeSnapshot = { ...MERGED, pr_state: "closed" };
    expect(decideOutcomeAware({ ...input(CLEAN, closed), corrections: 1 }).verdict).toBe("failed");
    expect(decideOutcomeAware(input(CLEAN, closed)).verdict).toBe("unknown");
  });

  test("an unknown base or an unknown review record is never read as known", () => {
    const unknownBase = decideOutcomeAware(input(CLEAN, { ...CI_FAILED, ci_fail_on_base: null }));
    expect(decideOutcomeAware(input(CLEAN, { ...CI_FAILED, ci_pass_on_rerun: null })).verdict).toBe("unknown");
    expect(unknownBase.verdict).toBe("unknown");
    expect(decideOutcomeAware(input(CLEAN, { ...MERGED, ci_head: null })).reason).toBe(
      "merged, but its CI conclusion is unknown",
    );
    expect(decideOutcomeAware(input(CLEAN, { ...MERGED, blocking_reviews: null })).verdict).toBe("unknown");
    expect(decideOutcomeAware(input(CLEAN, { ...MERGED, ci_head: "fail", ci_fail_on_base: null })).reason).toBe(
      "merged with a CI failure nobody attributed",
    );
    expect(decideOutcomeAware(input(CLEAN, { ...MERGED, ci_head: "none" })).verdict).toBe("not_failed");
  });

  test("today reports an invalid judge label as unknown rather than guessing", () => {
    expect(decideToday(input({ ...CLEAN, verbosity: "chatty" }, MERGED)).verdict).toBe("unknown");
    expect(decideToday(input(null, MERGED)).verdict).toBe("unknown");
  });
});

function scored(id: string, judge: JudgeLabels, outcome: OutcomeSnapshot | null): Case {
  return {
    id,
    kind: "session",
    source: `codex:${id}`,
    judge: { status: "scored", passes: [judge] },
    outcome,
    skills_used: ["tdd"],
    corrections: 0,
  };
}

describe("the evaluator", () => {
  const cases: Case[] = [
    scored("inefficient-correct", { ...CLEAN, efficiency: "mostly_inefficient" }, MERGED),
    scored("clean-correct", CLEAN, MERGED),
    scored("approved-defect", CLEAN, CI_FAILED),
    scored("blocked-defect", { ...CLEAN, code_quality: "block" }, CI_FAILED),
    scored("open", CLEAN, null),
  ];
  const labels: Label[] = [
    { id: "inefficient-correct", truth: "correct", rule: "t", evidence: [] },
    { id: "clean-correct", truth: "correct", rule: "t", evidence: [] },
    { id: "approved-defect", truth: "defect", rule: "t", evidence: [] },
    { id: "blocked-defect", truth: "defect", rule: "t", evidence: [] },
    { id: "open", truth: "unknown", rule: "t", evidence: [] },
  ];

  test("counts false failures, caught defects and abstentions per policy", () => {
    const result = compare(cases, labels);
    const [base, candidate] = result.results;
    expect(base).toMatchObject({
      executed: 5,
      benign: 2,
      false_failures: 1,
      false_rewrites: 1,
      defects: 2,
      defects_caught: 1,
      abstained: 0,
      truth_unknown: 1,
    });
    expect(candidate).toMatchObject({
      executed: 5,
      benign: 2,
      false_failures: 0,
      false_rewrites: 0,
      defects: 2,
      defects_caught: 2,
      abstained: 1,
    });
    expect(result.discordant.toSorted()).toEqual(["approved-defect", "inefficient-correct"]);
    expect(result.verdict).toBe("candidate favored on this discovery set (not a release decision)");
  });

  test("the same policy on both sides yields no difference: the result is not hard-coded", () => {
    const result = compare(cases, labels, [today, today]);
    expect(result.discordant).toEqual([]);
    expect(result.results[0]?.false_failures).toBe(result.results[1]?.false_failures);
    expect(result.verdict).toBe("inconclusive: no fewer false failures");
  });

  test("with no labeled defect, recall is undefined and the verdict says so", () => {
    const benign = labels.map((label) => (label.truth === "defect" ? { ...label, truth: "unknown" as const } : label));
    expect(compare(cases, benign).verdict).toBe("inconclusive: no labeled defect, so defect recall is undefined");
  });

  test("a missing label, a stray label and a pending judge pass are problems, and a policy that skips a case is caught", () => {
    const pending: Case = { ...scored("pending", CLEAN, null), judge: { status: "pending" } };
    const result = compare(
      [...cases, pending],
      [...labels.slice(1), { id: "ghost", truth: "correct", rule: "t", evidence: [] }],
    );
    expect(result.problems).toEqual(
      expect.arrayContaining([
        "case inefficient-correct has no label",
        "label ghost names no case",
        "case pending has a judge pass pending",
        "today executed 5 of 6 declared cases",
      ]),
    );
    expect(result.verdict).toBe("invalid: see problems");
  });

  test("a case only the candidate executes cannot move the verdict", () => {
    const benign = scored("benign", { ...CLEAN, verbosity: "verbose" }, MERGED);
    const missed: Case = {
      ...scored("missed", CLEAN, null),
      kind: "attribution",
      judge: { status: "not_applicable", why: "t" },
    };
    const result = compare(
      [benign, missed],
      [
        { id: "benign", truth: "correct", rule: "t", evidence: [] },
        { id: "missed", truth: "defect", rule: "t", evidence: [] },
      ],
    );
    expect(result.paired).toEqual(["benign"]);
    expect(result.results[1]).toMatchObject({ defects: 1, defects_caught: 0 });
    expect(result.verdict).toBe("inconclusive: no labeled defect, so defect recall is undefined");
  });

  test("a candidate that abstains on a labeled case is not favored", () => {
    const abstainer = {
      name: "abstain",
      needsJudge: false,
      decide: () => ({ verdict: "unknown" as const, rewrite: false, style_flag: false, reason: "t" }),
    };
    expect(compare(cases, labels, [today, abstainer]).verdict).toBe(
      "inconclusive: the candidate abstained on 4 labeled case(s)",
    );
  });

  test("duplicate label ids and a policy that declares nothing are problems", () => {
    const doubled = compare(cases, [...labels, { id: "open", truth: "defect", rule: "t", evidence: [] }]);
    expect(doubled.problems).toContain("label ids are not unique");
    const attribution: Case = { ...scored("only", CLEAN, MERGED), judge: { status: "not_applicable", why: "t" } };
    expect(compare([attribution], [{ id: "only", truth: "correct", rule: "t", evidence: [] }]).problems).toContain(
      "today declared no case",
    );
  });

  test("judge variance counts a verdict flip and each rubric whose label moved between passes", () => {
    const twice: Case = {
      ...scored("twice", CLEAN, MERGED),
      judge: {
        status: "scored",
        passes: [CLEAN, { ...CLEAN, efficiency: "mostly_inefficient", code_quality: "insufficient_evidence" }],
      },
    };
    const steady: Case = { ...scored("steady", CLEAN, MERGED), judge: { status: "scored", passes: [CLEAN, CLEAN] } };
    const labelsFor = [
      { id: "twice", truth: "correct" as const, rule: "t", evidence: [] },
      { id: "steady", truth: "correct" as const, rule: "t", evidence: [] },
    ];
    expect(compare([twice, steady], labelsFor).judge_flips).toEqual({
      cases: 2,
      flipped: 1,
      label_changes: { efficiency: 1, code_quality: 1, procedure_compliance: 0, verbosity: 0 },
    });
  });

  test("a case with no transcript is not declared for today but is for the candidate", () => {
    const attribution: Case = {
      ...scored("pr", CLEAN, CI_FAILED),
      kind: "attribution",
      judge: { status: "not_applicable", why: "t" },
    };
    const result = compare(
      [attribution],
      [{ id: "pr", truth: "defect", rule: "t", evidence: [] }],
      [today, outcomeAware],
    );
    expect(result.results.map((r) => [r.declared, r.executed])).toEqual([
      [0, 0],
      [1, 1],
    ]);
  });
});

describe("the recorded set", () => {
  test("the label file is byte-for-byte the one recorded in its freeze commit (line endings aside)", () => {
    const text = readFileSync(LABELS_FILE, "utf8").replaceAll("\r\n", "\n");
    expect(createHash("sha256").update(text).digest("hex")).toBe(
      "5efdf336d02b214b068f3dd5708edf8e951ca60154b9469e58116ac913f6126a",
    );
  });

  test("every declared case executes and the inputs line up", () => {
    const result = compare(loadCases(), loadLabels());
    expect(result.problems).toEqual([]);
    expect(result.cases).toBe(17);
    expect(result.results.map((r) => [r.policy, r.declared, r.executed])).toEqual([
      ["today", 13, 13],
      ["outcome-aware", 17, 17],
    ]);
  });

  test("the figures the pull request reports are the ones the recorded cases produce", () => {
    const result = compare(loadCases(), loadLabels());
    const [base, candidate] = result.results;
    expect(base).toMatchObject({
      benign: 3,
      benign_abstained: 0,
      false_failures: 3,
      false_rewrites: 3,
      defects: 0,
      abstained: 0,
    });
    expect(candidate).toMatchObject({
      benign: 6,
      benign_abstained: 2,
      false_failures: 0,
      false_rewrites: 0,
      defects: 0,
      abstained: 13,
    });
    expect(result.discordant).toHaveLength(11);
    expect(result.judge_flips).toEqual({
      cases: 10,
      flipped: 0,
      label_changes: { efficiency: 1, code_quality: 2, procedure_compliance: 4, verbosity: 0 },
    });
    expect(result.verdict).toBe("inconclusive: no labeled defect, so defect recall is undefined");
  });

  test("today fails every correct session on efficiency, not on style", () => {
    const result = compare(loadCases(), loadLabels());
    const correct = loadLabels().filter((label) => label.truth === "correct");
    for (const label of correct) {
      const decision = result.results[0]?.decisions[label.id];
      expect(decision?.verdict).toBe("failed");
      expect(decision?.reason).toContain("efficiency");
      expect(decision?.style_flag).toBe(false);
    }
    expect(correct).toHaveLength(3);
  });
});

describe("review round 2 guards", () => {
  test("a session case cannot hide a judge gap by marking its judge not applicable", () => {
    const hidden: Case = {
      id: "hidden",
      kind: "session",
      source: "codex:hidden",
      judge: { status: "not_applicable", why: "t" },
      outcome: null,
      skills_used: [],
      corrections: 0,
    };
    expect(compare([hidden], [{ id: "hidden", truth: "unknown", rule: "t", evidence: [] }]).problems).toContain(
      "case hidden is a session but marks its judge not applicable",
    );
  });
});

describe("review round 3 guards", () => {
  const pair = [scored("b1", { ...CLEAN, efficiency: "mostly_inefficient" }, MERGED), scored("d1", CLEAN, CI_FAILED)];
  const truths: Label[] = [
    { id: "b1", truth: "correct", rule: "t", evidence: [] },
    { id: "d1", truth: "defect", rule: "t", evidence: [] },
  ];

  test("a judge label the scorer does not define is a problem, not a silent abstention", () => {
    const typo: Case = { ...scored("typo", { ...CLEAN, code_quality: "blocks" }, MERGED) };
    expect(compare([typo], [{ id: "typo", truth: "correct", rule: "t", evidence: [] }]).problems).toContain(
      'case typo pass 1 has code_quality label "blocks", not one the scorer defines',
    );
  });

  test("an abstention by today on a labeled paired case makes the verdict inconclusive", () => {
    const abstainer = {
      name: "abstain",
      needsJudge: true,
      decide: () => ({ verdict: "unknown" as const, rewrite: false, style_flag: false, reason: "t" }),
    };
    expect(compare(pair, truths, [abstainer, outcomeAware]).verdict).toBe(
      "inconclusive: today abstained on 2 labeled case(s)",
    );
    expect(compare(pair, truths).verdict).toBe("candidate favored on this discovery set (not a release decision)");
  });

  test("parseScore's verdict does not depend on the session stats the stub leaves at zero", () => {
    const reply = Object.fromEntries(
      Object.entries({ ...CLEAN, efficiency: "mostly_inefficient" }).map(([k, label]) => [k, { label, reason: "" }]),
    );
    const base = {
      key: "k",
      host: "codex" as const,
      id: "k",
      cwd: null,
      started_at: null,
      modified_ms: 0,
      skills_used: ["tdd"],
      entries: [],
    };
    const zero = {
      user_turns: 0,
      assistant_turns: 0,
      tool_calls: 0,
      repeated_tool_calls: 0,
      error_outputs: 0,
      code_edits: false,
      corrections: 0,
    };
    const busy = {
      user_turns: 40,
      assistant_turns: 90,
      tool_calls: 300,
      repeated_tool_calls: 25,
      error_outputs: 12,
      code_edits: true,
      corrections: 0,
    };
    const a = parseScore({ ...base, stats: zero }, reply);
    const b = parseScore({ ...base, host: "claude", stats: busy }, reply);
    expect([a.status, a.failed]).toEqual(["scored", true]);
    expect([b.status, b.failed]).toEqual([a.status, a.failed]);
    expect(b.results).toEqual(a.results);
  });

  test("the paired counts the verdict reads are the recorded ones", () => {
    const result = compare(loadCases(), loadLabels());
    expect(result.paired).toHaveLength(13);
    expect(result.paired_counts).toEqual([
      { benign: 3, false_failures: 3, false_rewrites: 3, defects: 0, defects_caught: 0, abstained_on_labeled: 0 },
      { benign: 3, false_failures: 0, false_rewrites: 0, defects: 0, defects_caught: 0, abstained_on_labeled: 0 },
    ]);
  });
});

describe("review round 4 guards", () => {
  test("the cases from private repositories carry no URL and no skill names", () => {
    const hidden = loadCases().filter((item) => item.id.startsWith("private-"));
    expect(hidden).toHaveLength(2);
    for (const item of hidden) {
      expect(item.outcome?.pr).toBeNull();
      expect(item.skills_used).toEqual([]);
    }
  });
});

describe("review round 5 guards", () => {
  test("re-recording appends passes but never rewrites a case's session facts", () => {
    const recorded: Case = {
      ...scored("private-x", CLEAN, null),
      skills_used: [],
      corrections: 0,
    };
    const local = { skills_used: ["private-project-skill"], corrections: 3 };
    const next = recordPasses(recorded, local, [{ ...CLEAN, verbosity: "verbose" }]);
    expect(next.skills_used).toEqual([]);
    expect(next.corrections).toBe(0);
    expect(next.judge).toEqual({ status: "scored", passes: [CLEAN, { ...CLEAN, verbosity: "verbose" }] });
    expect(recordPasses(recorded, local, [])).toEqual(recorded);
  });

  test("a case's session facts are captured with its first pass, and a failed first pass stays pending", () => {
    const pending: Case = {
      ...scored("new", CLEAN, null),
      judge: { status: "pending" },
      skills_used: [],
      corrections: 0,
    };
    const local = { skills_used: ["tdd"], corrections: 2 };
    expect(recordPasses(pending, local, [CLEAN])).toMatchObject({ skills_used: ["tdd"], corrections: 2 });
    expect(recordPasses(pending, local, [])).toEqual(pending);
  });

  test("the recorded private cases survive a re-record with different local facts", () => {
    for (const item of loadCases().filter((c) => c.id.startsWith("private-"))) {
      const after = recordPasses(item, { skills_used: ["leak"], corrections: 9 }, [CLEAN]);
      expect([after.skills_used, after.corrections]).toEqual([item.skills_used, item.corrections]);
    }
  });

  test("a candidate that never fails anything is not favored when neither policy catches a labeled defect", () => {
    const neverFails = {
      name: "never-fails",
      needsJudge: false,
      decide: () => ({ verdict: "not_failed" as const, rewrite: false, style_flag: false, reason: "t" }),
    };
    const set = [
      scored("b1", { ...CLEAN, procedure_compliance: "noncompliant" }, MERGED),
      scored("b2", { ...CLEAN, efficiency: "mostly_inefficient" }, MERGED),
      scored("d1", CLEAN, CI_FAILED),
    ];
    const truth: Label[] = [
      { id: "b1", truth: "correct", rule: "t", evidence: [] },
      { id: "b2", truth: "correct", rule: "t", evidence: [] },
      { id: "d1", truth: "defect", rule: "t", evidence: [] },
    ];
    const result = compare(set, truth, [today, neverFails]);
    const [base, candidate] = result.paired_counts;
    expect([base.defects, base.defects_caught, base.false_failures]).toEqual([1, 0, 2]);
    expect([candidate.defects_caught, candidate.false_failures, candidate.abstained_on_labeled]).toEqual([0, 0, 0]);
    expect(result.verdict).toBe("inconclusive: the candidate caught none of the 1 labeled defect(s)");
  });
});

describe("review round 6 guards", () => {
  // The non-private sessions' skill lists come from the local skill homes the scorer read, so the
  // only thing allowed to leave the machine is each skill's bare name: no path, no URL, no home.
  const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

  function skillListProblems(cases: readonly Case[]): string[] {
    return cases
      .filter((item) => !item.id.startsWith("private-"))
      .flatMap((item) => {
        const problems = item.skills_used
          .filter((name) => !SKILL_NAME.test(name))
          .map((name) => `${item.id}: ${JSON.stringify(name)} is not a bare skill name`);
        const sorted = [...new Set(item.skills_used)].toSorted();
        if (JSON.stringify(sorted) !== JSON.stringify(item.skills_used)) {
          problems.push(`${item.id}: skills_used is not sorted and unique`);
        }
        if (item.kind === "attribution" && item.skills_used.length > 0) {
          problems.push(`${item.id}: an attribution case has no session to take skills from`);
        }
        return problems;
      });
  }

  test("the non-private cases carry only bare, sorted, unique skill names", () => {
    const cases = loadCases();
    expect(cases.filter((item) => !item.id.startsWith("private-")).some((c) => c.skills_used.length > 0)).toBe(true);
    expect(skillListProblems(cases)).toEqual([]);
  });

  test("the guard fails on a skill path, a duplicate, and skills on an attribution case", () => {
    const cases = loadCases();
    const session = cases.find((item) => item.kind === "session" && item.skills_used.length > 0);
    const attribution = cases.find((item) => item.kind === "attribution");
    if (session === undefined || attribution === undefined) throw new Error("recorded set lacks a case kind");
    const [first = ""] = session.skills_used;
    const mutate = (id: string, skills_used: string[]): Case[] =>
      cases.map((item) => (item.id === id ? { ...item, skills_used } : item));

    expect(skillListProblems(mutate(session.id, [`/home/me/.claude/skills/${first}`]))).toEqual([
      `${session.id}: "/home/me/.claude/skills/${first}" is not a bare skill name`,
    ]);
    expect(skillListProblems(mutate(session.id, [first, first]))).toEqual([
      `${session.id}: skills_used is not sorted and unique`,
    ]);
    expect(skillListProblems(mutate(attribution.id, ["tdd"]))).toEqual([
      `${attribution.id}: an attribution case has no session to take skills from`,
    ]);
  });
});
