/** Shapes shared by the policies, the evaluator and the recorded cases. */

/** One judge pass: the label each rubric of `roles/learn/session-scorer` returned. No reasons are kept. */
export interface JudgeLabels {
  efficiency: string;
  code_quality: string;
  procedure_compliance: string;
  verbosity: string;
}

/** What a doctor run could know about a session's delivered work when it scores the session. */
export interface OutcomeSnapshot {
  pr: string | null;
  /** The pull request's state when the session's CI attempt ran, not its later forge state. */
  pr_state: "merged" | "open" | "closed" | "none";
  /** CI conclusion on the session's head; `none` when the repository runs no forge CI, null when unknown. */
  ci_head: "pass" | "fail" | "none" | null;
  ci_fail_on_base: boolean | null;
  ci_pass_on_rerun: boolean | null;
  blocking_reviews: number | null;
}

export interface PolicyInput {
  judge: JudgeLabels | null;
  outcome: OutcomeSnapshot | null;
  skills_used: readonly string[];
  corrections: number;
}

export interface Decision {
  /** `failed` makes the session a failure exemplar; `unknown` is an abstention. */
  verdict: "failed" | "not_failed" | "unknown";
  /** Whether the session could support a skill rewrite: a failure in a session that used a skill. */
  rewrite: boolean;
  style_flag: boolean;
  reason: string;
}

export interface Policy {
  name: string;
  /** A policy that needs judge labels cannot decide a case that has none. */
  needsJudge: boolean;
  decide: (input: PolicyInput) => Decision;
}

/** The independent truth classes. Every class but `defect` and `unknown` is work that must not be rewritten from. */
export const TRUTHS = ["correct", "style_only", "recovered", "infra_noise", "defect", "unknown"] as const;
export type Truth = (typeof TRUTHS)[number];
