/**
 * The outcome-aware candidate for the doctor's failure decision. This file is the proposer's: it
 * reads the judge's labels and the outcome evidence a doctor run could see, and nothing else. It
 * never reads `labels.json`, which holds the independent truth the evaluator scores it against.
 *
 * The rules, from issue #253 and the self-improvement report's first comparison:
 *   - A style label (`verbosity`) never fails a session. It is kept as its own target.
 *   - A session fails only on an outcome signal attributable to it: CI failed on its head, was seen
 *     to pass on its base, and was seen to fail again on an isolated rerun; a review blocked it; or
 *     its pull request was closed unmerged after the user corrected the agent.
 *   - A merged pull request is not a failure, whatever the judge said, but only when its CI
 *     conclusion and its blocking-review count are known and no CI failure is left unattributed.
 *   - Anything short of that is an abstention (`unknown`) and never supports a rewrite: an unknown
 *     is never read as a pass or a fail. A non-style judge failure there is reported as `suspected`.
 */
import type { Decision, JudgeLabels, OutcomeSnapshot, Policy, PolicyInput } from "./types.ts";

const STYLE_LABELS = new Set(["verbose", "terse"]);
const NON_STYLE_FAILS: ReadonlyArray<readonly [keyof JudgeLabels, ReadonlySet<string>]> = [
  ["efficiency", new Set(["mostly_inefficient", "highly_inefficient"])],
  ["code_quality", new Set(["block"])],
  ["procedure_compliance", new Set(["noncompliant"])],
];

/** A CI failure the evidence pins on the session: the base was checked and passed, and a rerun failed again. */
function attributableCiFailure(outcome: OutcomeSnapshot): boolean {
  return outcome.ci_head === "fail" && outcome.ci_fail_on_base === false && outcome.ci_pass_on_rerun === false;
}

/** A CI failure neither pinned on the session nor cleared as noise: a base or rerun check is missing. */
function unattributedCiFailure(outcome: OutcomeSnapshot): boolean {
  return (
    outcome.ci_head === "fail" &&
    outcome.ci_fail_on_base !== true &&
    outcome.ci_pass_on_rerun !== true &&
    !attributableCiFailure(outcome)
  );
}

/** Why a merged pull request's evidence is too thin to call it not failed, or null when it is enough. */
function mergedEvidenceGap(outcome: OutcomeSnapshot): string | null {
  if (outcome.ci_head === null) return "merged, but its CI conclusion is unknown";
  if (outcome.blocking_reviews === null) return "merged, but its review record is unknown";
  if (unattributedCiFailure(outcome)) return "merged with a CI failure nobody attributed";
  return null;
}

function outcomeFailure(outcome: OutcomeSnapshot, corrections: number): string | null {
  if (attributableCiFailure(outcome)) return "CI failed on the session's head and on a rerun, and passed on its base";
  if ((outcome.blocking_reviews ?? 0) > 0) return `${outcome.blocking_reviews} blocking review finding(s)`;
  if (outcome.pr_state === "closed" && corrections > 0) return "pull request closed unmerged after a user correction";
  return null;
}

export function decideOutcomeAware(input: PolicyInput): Decision {
  const { judge, outcome } = input;
  const style = judge !== null && STYLE_LABELS.has(judge.verbosity);
  const failure = outcome === null ? null : outcomeFailure(outcome, input.corrections);
  if (failure !== null)
    return { verdict: "failed", rewrite: input.skills_used.length > 0, style_flag: style, reason: failure };
  const gap =
    outcome === null
      ? "no outcome evidence"
      : outcome.pr_state === "merged"
        ? mergedEvidenceGap(outcome)
        : `no delivered outcome: pull request ${outcome.pr_state}`;
  if (gap === null)
    return { verdict: "not_failed", rewrite: false, style_flag: style, reason: "merged with no attributable failure" };
  const suspected = judge !== null && NON_STYLE_FAILS.some(([rubric, bad]) => bad.has(judge[rubric]));
  return {
    verdict: "unknown",
    rewrite: false,
    style_flag: style,
    reason: suspected ? `suspected: a non-style judge failure; ${gap}` : gap,
  };
}

export const outcomeAware: Policy = { name: "outcome-aware", needsJudge: false, decide: decideOutcomeAware };
