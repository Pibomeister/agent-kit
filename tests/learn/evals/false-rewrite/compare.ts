/**
 * The false-rewrite comparison: today's doctor and an outcome-aware candidate decide the same
 * recorded cases, and the evaluator scores both against independent labels. Offline, and it spends
 * nothing; `score-sessions.ts` is the step that spends, once, to record the judge labels.
 *
 *   bun tests/learn/evals/false-rewrite/compare.ts [--cases FILE] [--labels FILE] [--json]
 *
 * The evaluator owns `labels.json`. Neither policy reads it: each sees only a case's judge labels,
 * its outcome snapshot, the skills it used and its correction count.
 *
 * Exit status: 0 when every policy executed every case it declares, 1 otherwise or when the inputs
 * do not line up (a case without a label, a label without a case, a judge pass still pending).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import Ajv2020 from "ajv/dist/2020.js";

import { LABEL_SCORES, SCORERS } from "../../../../src/learn/doctor/score.ts";

import { outcomeAware } from "./candidate.ts";
import { today } from "./today.ts";
import { TRUTHS, type Decision, type JudgeLabels, type OutcomeSnapshot, type Policy, type Truth } from "./types.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const CASES_FILE = join(HERE, "cases.json");
export const LABELS_FILE = join(HERE, "labels.json");

export type JudgeRecord =
  | { status: "scored"; passes: JudgeLabels[] }
  | { status: "pending" }
  | { status: "not_applicable"; why: string };

export interface Case {
  id: string;
  kind: "session" | "attribution";
  source: string;
  judge: JudgeRecord;
  outcome: OutcomeSnapshot | null;
  skills_used: string[];
  corrections: number;
}

export interface Label {
  id: string;
  truth: Truth;
  rule: string;
  evidence: string[];
}

export interface PolicyResult {
  policy: string;
  declared: number;
  executed: number;
  /** Cases whose truth is work that must not be rewritten from, among executed cases. */
  benign: number;
  /** Benign cases the policy abstained on: in the benign denominator, but not cleared. */
  benign_abstained: number;
  false_failures: number;
  false_rewrites: number;
  defects: number;
  defects_caught: number;
  abstained: number;
  truth_unknown: number;
  decisions: Record<string, Decision>;
}

export interface FlipCount {
  /** Scored cases with two or more judge passes. */
  cases: number;
  /** Of those, cases on which the policy's failure verdict differs between passes. */
  flipped: number;
  /** Per rubric, cases whose label differs between passes: the judge's own variance. */
  label_changes: Record<keyof JudgeLabels, number>;
}

/** One policy's counts on the paired set: the labeled cases both policies executed. */
export interface PairedCounts {
  benign: number;
  false_failures: number;
  false_rewrites: number;
  defects: number;
  defects_caught: number;
  /** Labeled (not `unknown`) cases on which the policy abstained. */
  abstained_on_labeled: number;
}

export interface Comparison {
  cases: number;
  /** Ids of the cases both policies executed. The verdict reads only these. */
  paired: string[];
  paired_counts: [PairedCounts, PairedCounts];
  truths: Record<Truth, number>;
  results: PolicyResult[];
  /** Cases both policies executed on which their failure verdicts differ. */
  discordant: string[];
  /** Judge variance across the recorded passes, read through the first policy (today). */
  judge_flips: FlipCount;
  verdict: string;
  problems: string[];
}

const BENIGN: ReadonlySet<Truth> = new Set(["correct", "style_only", "recovered", "infra_noise"]);

function declares(policy: Policy, item: Case): boolean {
  return !policy.needsJudge || item.judge.status !== "not_applicable";
}

function firstPass(item: Case): JudgeLabels | null {
  return item.judge.status === "scored" ? (item.judge.passes[0] ?? null) : null;
}

export function runPolicy(policy: Policy, cases: readonly Case[], labels: ReadonlyMap<string, Truth>): PolicyResult {
  const result: PolicyResult = {
    policy: policy.name,
    declared: 0,
    executed: 0,
    benign: 0,
    benign_abstained: 0,
    false_failures: 0,
    false_rewrites: 0,
    defects: 0,
    defects_caught: 0,
    abstained: 0,
    truth_unknown: 0,
    decisions: {},
  };
  for (const item of cases) {
    if (!declares(policy, item)) continue;
    result.declared += 1;
    const judge = firstPass(item);
    if (policy.needsJudge && judge === null) continue;
    result.executed += 1;
    const decision = policy.decide({
      judge,
      outcome: item.outcome,
      skills_used: item.skills_used,
      corrections: item.corrections,
    });
    result.decisions[item.id] = decision;
    if (decision.verdict === "unknown") result.abstained += 1;
    const truth = labels.get(item.id);
    if (truth === "unknown") result.truth_unknown += 1;
    else if (truth === "defect") {
      result.defects += 1;
      if (decision.verdict === "failed") result.defects_caught += 1;
    } else if (truth !== undefined && BENIGN.has(truth)) {
      result.benign += 1;
      if (decision.verdict === "unknown") result.benign_abstained += 1;
      if (decision.verdict === "failed") result.false_failures += 1;
      if (decision.rewrite) result.false_rewrites += 1;
    }
  }
  return result;
}

function judgeFlips(cases: readonly Case[], policy: Policy): FlipCount {
  let counted = 0;
  let flipped = 0;
  const label_changes = { efficiency: 0, code_quality: 0, procedure_compliance: 0, verbosity: 0 };
  for (const item of cases) {
    if (item.judge.status !== "scored" || item.judge.passes.length < 2) continue;
    counted += 1;
    const { passes } = item.judge;
    const verdicts = passes.map(
      (judge) =>
        policy.decide({ judge, outcome: item.outcome, skills_used: item.skills_used, corrections: item.corrections })
          .verdict,
    );
    if (verdicts.some((verdict) => verdict !== verdicts[0])) flipped += 1;
    for (const rubric of SCORERS)
      if (passes.some((judge) => judge[rubric] !== passes[0]?.[rubric])) label_changes[rubric] += 1;
  }
  return { cases: counted, flipped, label_changes };
}

function pairedCounts(result: PolicyResult, ids: readonly string[], labels: ReadonlyMap<string, Truth>): PairedCounts {
  const counts: PairedCounts = {
    benign: 0,
    false_failures: 0,
    false_rewrites: 0,
    defects: 0,
    defects_caught: 0,
    abstained_on_labeled: 0,
  };
  for (const id of ids) {
    const truth = labels.get(id);
    const decision = result.decisions[id];
    const verdict = decision?.verdict;
    if (truth === undefined || truth === "unknown") continue;
    if (verdict === "unknown") counts.abstained_on_labeled += 1;
    if (truth === "defect") {
      counts.defects += 1;
      if (verdict === "failed") counts.defects_caught += 1;
    } else if (BENIGN.has(truth)) {
      counts.benign += 1;
      if (verdict === "failed") counts.false_failures += 1;
      if (decision?.rewrite === true) counts.false_rewrites += 1;
    }
  }
  return counts;
}

/**
 * The verdict margin (decision D7, provisional), read on the paired set only, so a case one policy
 * never declared cannot move it. The candidate is favored only when it abstains on no labeled
 * paired case, catches at least as many labeled defects, and marks strictly fewer benign cases as
 * failures. It must also catch at least one labeled defect: a candidate that never fails anything
 * is never favored, even when today catches none either. A failure is what lets a session stand as
 * a rewrite exemplar; rewrites are reported
 * beside it. With no labeled defect in the paired set the recall half cannot be judged.
 */
function verdictOf(base: PairedCounts, candidate: PairedCounts, paired: number): string {
  if (paired === 0) return "inconclusive: no case was executed by both policies";
  if (candidate.defects === 0) return "inconclusive: no labeled defect, so defect recall is undefined";
  if (base.abstained_on_labeled > 0)
    return `inconclusive: today abstained on ${base.abstained_on_labeled} labeled case(s)`;
  if (candidate.abstained_on_labeled > 0)
    return `inconclusive: the candidate abstained on ${candidate.abstained_on_labeled} labeled case(s)`;
  if (candidate.defects_caught < base.defects_caught)
    return "today favored: the candidate misses a defect today catches";
  if (candidate.defects_caught === 0)
    return `inconclusive: the candidate caught none of the ${candidate.defects} labeled defect(s)`;
  if (candidate.false_failures < base.false_failures)
    return "candidate favored on this discovery set (not a release decision)";
  return "inconclusive: no fewer false failures";
}

export function compare(
  cases: readonly Case[],
  labels: readonly Label[],
  policies: readonly [Policy, Policy] = [today, outcomeAware],
): Comparison {
  const problems: string[] = [];
  const byId = new Map(labels.map((label) => [label.id, label.truth]));
  const caseIds = new Set(cases.map((item) => item.id));
  for (const item of cases) if (!byId.has(item.id)) problems.push(`case ${item.id} has no label`);
  for (const label of labels) if (!caseIds.has(label.id)) problems.push(`label ${label.id} names no case`);
  if (caseIds.size !== cases.length) problems.push("case ids are not unique");
  if (byId.size !== labels.length) problems.push("label ids are not unique");
  for (const item of cases)
    if (item.judge.status === "scored")
      for (const [index, pass] of item.judge.passes.entries())
        for (const rubric of SCORERS)
          if (!Object.hasOwn(LABEL_SCORES[rubric], pass[rubric]))
            problems.push(
              `case ${item.id} pass ${index + 1} has ${rubric} label "${pass[rubric]}", not one the scorer defines`,
            );
  for (const item of cases)
    if (item.kind === "session" && item.judge.status === "not_applicable")
      problems.push(`case ${item.id} is a session but marks its judge not applicable`);
  for (const item of cases)
    if (item.judge.status === "pending") problems.push(`case ${item.id} has a judge pass pending`);
  const [first, second] = policies;
  const base = runPolicy(first, cases, byId);
  const candidate = runPolicy(second, cases, byId);
  const results = [base, candidate];
  for (const result of results)
    if (result.executed < result.declared)
      problems.push(`${result.policy} executed ${result.executed} of ${result.declared} declared cases`);
  for (const result of results) if (result.declared === 0) problems.push(`${result.policy} declared no case`);
  const paired = Object.keys(base.decisions).filter((id) => candidate.decisions[id] !== undefined);
  const baseCounts = pairedCounts(base, paired, byId);
  const candidateCounts = pairedCounts(candidate, paired, byId);
  const discordant = paired.filter((id) => {
    const other = candidate.decisions[id];
    return other !== undefined && (base.decisions[id]?.verdict === "failed") !== (other.verdict === "failed");
  });
  const truths: Record<Truth, number> = {
    correct: 0,
    style_only: 0,
    recovered: 0,
    infra_noise: 0,
    defect: 0,
    unknown: 0,
  };
  for (const label of labels) truths[label.truth] += 1;
  return {
    cases: cases.length,
    paired,
    paired_counts: [baseCounts, candidateCounts],
    truths,
    results,
    discordant,
    judge_flips: judgeFlips(cases, first),
    verdict: problems.length > 0 ? "invalid: see problems" : verdictOf(baseCounts, candidateCounts, paired.length),
    problems,
  };
}

const ajv = new Ajv2020({ strict: false });
const text = { type: "string", minLength: 1 };
const nullableBool = { type: ["boolean", "null"] };
const judgeLabels = {
  type: "object",
  additionalProperties: false,
  required: ["efficiency", "code_quality", "procedure_compliance", "verbosity"],
  properties: { efficiency: text, code_quality: text, procedure_compliance: text, verbosity: text },
};
const outcome = {
  type: ["object", "null"],
  additionalProperties: false,
  required: ["pr", "pr_state", "ci_head", "ci_fail_on_base", "ci_pass_on_rerun", "blocking_reviews"],
  properties: {
    pr: { type: ["string", "null"] },
    pr_state: { enum: ["merged", "open", "closed", "none"] },
    ci_head: { enum: ["pass", "fail", "none", null] },
    ci_fail_on_base: nullableBool,
    ci_pass_on_rerun: nullableBool,
    blocking_reviews: { type: ["integer", "null"], minimum: 0 },
  },
};
export interface CaseFile {
  version: number;
  about: string;
  cases: Case[];
}
const isCaseFile = ajv.compile<CaseFile>({
  type: "object",
  required: ["version", "about", "cases"],
  properties: {
    version: { const: 1 },
    about: text,
    cases: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "kind", "source", "judge", "outcome", "skills_used", "corrections"],
        properties: {
          id: text,
          kind: { enum: ["session", "attribution"] },
          source: text,
          judge: {
            oneOf: [
              {
                type: "object",
                additionalProperties: false,
                required: ["status", "passes"],
                properties: { status: { const: "scored" }, passes: { type: "array", minItems: 1, items: judgeLabels } },
              },
              {
                type: "object",
                additionalProperties: false,
                required: ["status"],
                properties: { status: { const: "pending" } },
              },
              {
                type: "object",
                additionalProperties: false,
                required: ["status", "why"],
                properties: { status: { const: "not_applicable" }, why: text },
              },
            ],
          },
          outcome,
          skills_used: { type: "array", items: text },
          corrections: { type: "integer", minimum: 0 },
        },
      },
    },
  },
});
const isLabelFile = ajv.compile<{ labels: Label[] }>({
  type: "object",
  required: ["labels"],
  properties: {
    labels: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "truth", "rule", "evidence"],
        properties: { id: text, truth: { enum: [...TRUTHS] }, rule: text, evidence: { type: "array", items: text } },
      },
    },
  },
});

export function loadCaseFile(path = CASES_FILE): CaseFile {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isCaseFile(value)) throw new Error(`${path}: ${ajv.errorsText(isCaseFile.errors)}`);
  return value;
}

export function loadCases(path = CASES_FILE): Case[] {
  return loadCaseFile(path).cases;
}

export function loadLabels(path = LABELS_FILE): Label[] {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isLabelFile(value)) throw new Error(`${path}: ${ajv.errorsText(isLabelFile.errors)}`);
  return value.labels;
}

function rate(numerator: number, denominator: number): string {
  return denominator === 0 ? "n/a" : `${numerator}/${denominator}`;
}

export function render(result: Comparison): string[] {
  const lines = [
    `cases: ${result.cases}; truth: ${TRUTHS.map((truth) => `${truth} ${result.truths[truth]}`).join(", ")}`,
  ];
  const [pb, pc] = result.paired_counts;
  lines.push(
    `paired set, the only like-for-like comparison and the one the verdict reads: ${result.paired.length} case(s); ` +
      `labeled benign ${pc.benign}, defect ${pc.defects}`,
    `  false failures: today ${rate(pb.false_failures, pb.benign)}, candidate ${rate(pc.false_failures, pc.benign)}; ` +
      `false rewrites: today ${rate(pb.false_rewrites, pb.benign)}, candidate ${rate(pc.false_rewrites, pc.benign)} (both upper bounds: no citation call); ` +
      `defects caught: today ${rate(pb.defects_caught, pb.defects)}, candidate ${rate(pc.defects_caught, pc.defects)}; ` +
      `abstained on labeled: today ${pb.abstained_on_labeled}, candidate ${pc.abstained_on_labeled}`,
  );
  lines.push("each policy over its own declared cases (denominators differ; not comparable across the two lines):");
  for (const r of result.results)
    lines.push(
      `  ${r.policy}: executed ${r.executed}/${r.declared}; false failures ${rate(r.false_failures, r.benign)} (${r.benign_abstained} of those benign abstained, not cleared); ` +
        `false rewrites ${rate(r.false_rewrites, r.benign)}; defects caught ${rate(r.defects_caught, r.defects)}; ` +
        `abstained ${r.abstained}; truth unknown ${r.truth_unknown}`,
    );
  lines.push(
    "caveat: the labels and the candidate read the same forge facts (merge state, rerun and base results), so the candidate's agreement with the labels is partly by construction. Today's false failures are the informative figure; independent blind labels are an owner decision (D2).",
  );
  lines.push(`discordant failure verdicts: ${result.discordant.length} (${result.discordant.join(", ") || "none"})`);
  const flips = result.judge_flips;
  const changes = SCORERS.map((rubric) => `${rubric} ${flips.label_changes[rubric]}`).join(", ");
  lines.push(
    `judge re-scores: ${flips.cases} case(s); today's verdict flipped on ${flips.flipped}; label changes: ${changes}`,
  );
  for (const problem of result.problems) lines.push(`problem: ${problem}`);
  lines.push(`verdict: ${result.verdict}`);
  return lines;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const value = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    if (index === -1) return undefined;
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      console.error(`${name} needs a path`);
      process.exit(2);
    }
    return next;
  };
  const result = compare(loadCases(value("--cases")), loadLabels(value("--labels")));
  if (argv.includes("--json")) console.log(JSON.stringify(result, null, 1));
  else for (const line of render(result)) console.log(line);
  process.exit(result.problems.length > 0 ? 1 : 0);
}
