/**
 * How `score-sessions.ts` writes a judge pass back into a case. Kept apart from the script so the
 * rule is tested without spending a judge call.
 *
 * A case's session facts (`skills_used`, `corrections`) are captured once, with its first recorded
 * pass, and never rewritten. A later pass only appends labels. That keeps a re-run from changing
 * the inputs both policies read underneath frozen labels, and from writing back facts that differ
 * from the recorded ones. The cases from private repositories were recorded with empty skill
 * lists: the first scoring run found no skill from the homes it read in those sessions, and
 * nothing was redacted from them. A later run given those repositories' project skills must not
 * fill the lists in.
 */
import type { Case } from "./compare.ts";
import type { JudgeLabels } from "./types.ts";

export interface SessionFacts {
  skills_used: readonly string[];
  corrections: number;
}

export function recordPasses(item: Case, facts: SessionFacts, added: readonly JudgeLabels[]): Case {
  const have = item.judge.status === "scored" ? item.judge.passes : [];
  const passes = [...have, ...added];
  const first = have.length === 0 && added.length > 0;
  return {
    ...item,
    skills_used: first ? [...facts.skills_used] : item.skills_used,
    corrections: first ? facts.corrections : item.corrections,
    judge: passes.length > 0 ? { status: "scored", passes } : { status: "pending" },
  };
}
