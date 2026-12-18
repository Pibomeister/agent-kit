/**
 * Today's doctor, called rather than reimplemented. A session's failure is `parseScore(...).failed`
 * from `src/learn/doctor/score.ts`. `rewrite` is the necessary condition `isolatedFailures` in
 * `src/learn/doctor/loop.ts` places on a proposal's sessions: failed, and used a skill. That
 * function also needs the session cited by a proposal, which takes a further judge call that this
 * comparison does not make, so today's false rewrites are an upper bound on the real doctor's.
 */
import type { DoctorSession } from "../../../../src/learn/doctor/collect.ts";
import { FAIL_BELOW, parseScore, SCORERS } from "../../../../src/learn/doctor/score.ts";
import type { Decision, Policy, PolicyInput } from "./types.ts";

function stubSession(input: PolicyInput): DoctorSession {
  return {
    key: "case",
    host: "codex",
    id: "case",
    cwd: null,
    started_at: null,
    modified_ms: 0,
    stats: {
      user_turns: 0,
      assistant_turns: 0,
      tool_calls: 0,
      repeated_tool_calls: 0,
      error_outputs: 0,
      code_edits: false,
      corrections: input.corrections,
    },
    skills_used: [...input.skills_used],
    entries: [],
  };
}

export function decideToday(input: PolicyInput): Decision {
  const { judge } = input;
  if (judge === null) return { verdict: "unknown", rewrite: false, style_flag: false, reason: "no judge labels" };
  const reply = Object.fromEntries(SCORERS.map((scorer) => [scorer, { label: judge[scorer], reason: "" }]));
  const score = parseScore(stubSession(input), reply);
  const style = (score.results.verbosity?.score ?? 1) < FAIL_BELOW;
  if (score.status !== "scored")
    return { verdict: "unknown", rewrite: false, style_flag: style, reason: score.why ?? "unscored" };
  const low = SCORERS.filter((scorer) => {
    if (scorer === "verbosity") return false;
    const value = score.results[scorer]?.score;
    return value !== null && value !== undefined && value < FAIL_BELOW;
  });
  return {
    verdict: score.failed ? "failed" : "not_failed",
    rewrite: score.failed && input.skills_used.length > 0,
    style_flag: style,
    reason: score.failed
      ? `below ${FAIL_BELOW} on ${low.join(", ")}`
      : `every failure rubric at or above ${FAIL_BELOW}`,
  };
}

export const today: Policy = { name: "today", needsJudge: true, decide: decideToday };
