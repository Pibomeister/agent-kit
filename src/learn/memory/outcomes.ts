/**
 * One row per session start in `<memory ledger>/raw/outcomes.jsonl`: which arm the session drew and
 * what it was shown, as ids and counts only. The row is one append of one line, so concurrent
 * session starts interleave whole rows. Writing it never fails the hook: a ledger that does not
 * exist yet gets no row, and any write error is dropped.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { OUTCOMES_FILE } from "../core/ledger.ts";
import type { Arm, ArmAssignment, UnitAssignment } from "./holdout.ts";

export { OUTCOMES_FILE };

interface OutcomeRow {
  /** The salted session key (`sessionKey`); null without a salt. */
  sid: string | null;
  host: string;
  /** How the arm was drawn (`holdout.ts`): `fallback` marks a host payload that named no session. */
  sid_basis: ArmAssignment["basis"];
  /** The holdout experiment (`holdout@N`) and the unit whose persistent arm this is; null outside the cohort. */
  experiment: string;
  unit: string | null;
  /** The key (`core/task.ts` `taskKey`) of the task the session worked on; null when nothing named one. */
  task: string | null;
  /** What named the task: `AK_LEARN_TASK_ID` (`stable`), `FM_TASK_ID` (`legacy`), or nothing (`unknown`). */
  task_basis: "stable" | "legacy" | "unknown";
  /** Which unit `unit` keys: the task (`AK_LEARN_TASK_ID`, else `FM_TASK_ID`) or the host session; null outside the cohort. */
  unit_basis: UnitAssignment["unit_basis"];
  config_dir_id: string;
  /** The checkout the session started in; differs from the ledger's root for a second clone. */
  root_key: string;
  ledger_id: string;
  arm: Arm;
  /** `<ledger_id>:ls-N` for each lesson the block carried. */
  shown: string[];
  block_chars: number;
  block_tokens_est: number;
  lessons_shown: number;
  guardrails_shown: number;
  ts: string;
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** A short, stable id for a path: the same directory reached through any link gives the same id. */
export function pathId(path: string): string {
  return createHash("sha256").update(real(path)).digest("hex").slice(0, 12);
}

/** The id that qualifies a ledger's lesson and guardrail ids, so `ls-001` in two ledgers stays two ids. */
export function ledgerId(ledgerDir: string): string {
  return `lg-${pathId(ledgerDir)}`;
}

export function recordOutcome(ledgerDir: string, row: OutcomeRow): void {
  try {
    if (!existsSync(ledgerDir)) return;
    const path = join(ledgerDir, OUTCOMES_FILE);
    mkdirSync(join(ledgerDir, "raw"), { recursive: true });
    appendFileSync(path, `${JSON.stringify(row)}\n`);
  } catch {
    return;
  }
}
