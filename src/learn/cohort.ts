/**
 * `ak learn stats cohort`: the holdout experiment as analysis units, joined with what each unit was
 * shown and how its task ended (AK-EFF-07).
 *
 * Three sources, all local and read only:
 * - `<runtimeDir>/holdout-assignments.jsonl`: one persistent arm per unit (`memory/holdout.ts`);
 * - `<ledger>/raw/outcomes.jsonl` of every registered root: one exposure row per session start;
 * - `<runtimeDir>/task-outcomes.jsonl`: written by a runner, one row per task state change. The task
 *   id is hashed with the install's salt on read, so the report never carries it.
 *
 * Missingness is reported, never imputed: a task unit with no outcome row is `missing`, a `pending`
 * task is `censored`, and a session unit has no outcome source at all. This module measures nothing
 * about efficacy by itself; it says which units an efficacy comparison could use.
 */
import Ajv from "ajv";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LearnConfig } from "./core/config.ts";
import { sessionKey } from "./core/trace.ts";
import { type Arm, type AssignmentRow, experimentId, readAssignments } from "./memory/holdout.ts";
import { memoryDir } from "./memory/ledger.ts";
import { OUTCOMES_FILE } from "./memory/outcomes.ts";
import { readRegistry } from "./memory/registry.ts";

export const TASK_OUTCOMES_FILE = "task-outcomes.jsonl";

interface TaskOutcome {
  v: 1;
  task_id: string;
  status: "completed" | "abandoned" | "pending";
  completed_at?: string;
  review_rounds?: number;
  rework?: boolean;
  human_interventions?: number;
}

const isTaskOutcome = new Ajv({ strict: false }).compile<TaskOutcome>({
  type: "object",
  required: ["v", "task_id", "status"],
  properties: {
    v: { const: 1 },
    task_id: { type: "string", minLength: 1 },
    status: { enum: ["completed", "abandoned", "pending"] },
    completed_at: { type: "string" },
    review_rounds: { type: "integer", minimum: 0 },
    rework: { type: "boolean" },
    human_interventions: { type: "integer", minimum: 0 },
  },
});

/** One session start as `memory/outcomes.ts` recorded it; older rows lack the later fields. */
export interface Exposure {
  sid?: string | null;
  task?: string | null;
  ledger_id?: string;
  shown?: string[];
  ts?: string;
  experiment?: string;
  unit?: string | null;
  unit_basis?: AssignmentRow["unit_basis"] | null;
  sid_basis?: string;
  arm?: string;
  guardrails_shown?: number;
  lessons_shown?: number;
}

const isExposure = new Ajv({ strict: false }).compile<Exposure>({
  type: "object",
  properties: {
    sid: { type: ["string", "null"] },
    task: { type: ["string", "null"] },
    ledger_id: { type: "string" },
    shown: { type: "array", items: { type: "string" } },
    ts: { type: "string" },
    experiment: { type: "string" },
    unit: { type: ["string", "null"] },
    unit_basis: { enum: ["task", "session", null] },
    sid_basis: { type: "string" },
    arm: { type: "string" },
    guardrails_shown: { type: "integer" },
    lessons_shown: { type: "integer" },
  },
});

interface Lines {
  rows: unknown[];
  /** Lines that are not JSON. */
  malformed: number;
}

export function jsonLines(path: string): Lines {
  const lines: Lines = { rows: [], malformed: 0 };
  if (!existsSync(path)) return lines;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const row: unknown = JSON.parse(line);
      lines.rows.push(row);
    } catch {
      lines.malformed += 1;
    }
  }
  return lines;
}

interface Mean {
  n: number;
  mean: number | null;
}

function mean(values: readonly number[]): Mean {
  return {
    n: values.length,
    mean:
      values.length === 0 ? null : Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(4)),
  };
}

interface ArmCohort {
  units: number;
  task_units: number;
  session_units: number;
  /** Units with at least one recorded session start. */
  exposed_units: number;
  exposures: number;
  exposures_with_guardrails: number;
  exposures_with_lessons: number;
  completed: number;
  abandoned: number;
  /** Task units whose latest row is `pending`: right-censored, not failures. */
  censored: number;
  /** Task units the runner never reported on. */
  missing: number;
  /** Session units: no runner names their task, so no outcome can join. */
  no_outcome_source: number;
  review_rounds: Mean;
  rework_rate: Mean;
  human_interventions: Mean;
}

interface CohortReport {
  experiment: string;
  /** The control shares units were assigned under; more than one means the share changed mid-experiment. */
  percents: number[];
  arms: Record<Arm, ArmCohort>;
  /** Session starts outside the randomized cohort, by how their arm was drawn. */
  outside_cohort: Record<string, number>;
  /** Exposure rows naming a unit with no assignment row: a lost or edited assignments file. */
  unassigned_exposures: number;
  task_outcome_rows: { valid: number; malformed: number; unmatched: number };
}

function emptyArm(): ArmCohort {
  return {
    units: 0,
    task_units: 0,
    session_units: 0,
    exposed_units: 0,
    exposures: 0,
    exposures_with_guardrails: 0,
    exposures_with_lessons: 0,
    completed: 0,
    abandoned: 0,
    censored: 0,
    missing: 0,
    no_outcome_source: 0,
    review_rounds: mean([]),
    rework_rate: mean([]),
    human_interventions: mean([]),
  };
}

/** Every registered project root, each once. */
export function registeredRoots(config: LearnConfig): string[] {
  return [...new Set(Object.values(readRegistry(config)).map((entry) => entry.root))];
}

/** Every recorded session start of every registered root. */
export function exposuresOf(config: LearnConfig): Exposure[] {
  return registeredRoots(config).flatMap((root) =>
    jsonLines(join(memoryDir(config, root), OUTCOMES_FILE)).rows.filter((row) => isExposure(row)),
  );
}

interface TaskOutcomes {
  byUnit: Map<string, TaskOutcome>;
  valid: number;
  malformed: number;
}

/** Latest outcome row per salted task unit, in file order; rows that fail the contract are counted. */
function taskOutcomes(config: LearnConfig): TaskOutcomes {
  const { rows, malformed } = jsonLines(join(config.runtimeDir, TASK_OUTCOMES_FILE));
  const byUnit = new Map<string, TaskOutcome>();
  let valid = 0;
  let bad = malformed;
  for (const row of rows) {
    if (!isTaskOutcome(row)) {
      bad += 1;
      continue;
    }
    const unit = sessionKey(config, `task:${row.task_id.trim()}`);
    if (unit === null) continue;
    valid += 1;
    byUnit.set(unit, row);
  }
  return { byUnit, valid, malformed: bad };
}

function joinArm(
  units: readonly AssignmentRow[],
  exposures: ReadonlyMap<string, Exposure[]>,
  outcomes: ReadonlyMap<string, TaskOutcome>,
): ArmCohort {
  const arm = emptyArm();
  const rounds: number[] = [];
  const rework: number[] = [];
  const interventions: number[] = [];
  for (const unit of units) {
    arm.units += 1;
    const seen = exposures.get(unit.unit) ?? [];
    if (seen.length > 0) arm.exposed_units += 1;
    arm.exposures += seen.length;
    arm.exposures_with_guardrails += seen.filter((row) => (row.guardrails_shown ?? 0) > 0).length;
    arm.exposures_with_lessons += seen.filter((row) => (row.lessons_shown ?? 0) > 0).length;
    if (unit.unit_basis === "session") {
      arm.session_units += 1;
      arm.no_outcome_source += 1;
      continue;
    }
    arm.task_units += 1;
    const outcome = outcomes.get(unit.unit);
    if (outcome === undefined) arm.missing += 1;
    else if (outcome.status === "pending") arm.censored += 1;
    else {
      arm[outcome.status] += 1;
      if (outcome.review_rounds !== undefined) rounds.push(outcome.review_rounds);
      if (outcome.rework !== undefined) rework.push(outcome.rework ? 1 : 0);
      if (outcome.human_interventions !== undefined) interventions.push(outcome.human_interventions);
    }
  }
  return { ...arm, review_rounds: mean(rounds), rework_rate: mean(rework), human_interventions: mean(interventions) };
}

export function cohortReport(config: LearnConfig, env: NodeJS.ProcessEnv): CohortReport {
  const experiment = experimentId(env);
  const assignments = readAssignments(config).filter((row) => row.experiment === experiment);
  // The first row of a unit is its assignment; a duplicate from a concurrent first start does not move it.
  const firstOf = new Map<string, AssignmentRow>();
  for (const row of assignments) if (!firstOf.has(row.unit)) firstOf.set(row.unit, row);
  const byUnit = new Map<string, Exposure[]>();
  const outside: Record<string, number> = {};
  let unassigned = 0;
  for (const row of exposuresOf(config)) {
    if (row.unit === null || row.unit === undefined || row.experiment !== experiment) {
      // A row written before units existed names no experiment; one from another version is not this one's.
      const basis =
        row.experiment === undefined
          ? "unversioned"
          : row.experiment === experiment
            ? (row.sid_basis ?? "unknown")
            : "other-experiment";
      outside[basis] = (outside[basis] ?? 0) + 1;
      continue;
    }
    if (!firstOf.has(row.unit)) unassigned += 1;
    byUnit.set(row.unit, [...(byUnit.get(row.unit) ?? []), row]);
  }
  const outcomes = taskOutcomes(config);
  const units = [...firstOf.values()];
  const unmatched = [...outcomes.byUnit.keys()].filter((unit) => !firstOf.has(unit)).length;
  return {
    experiment,
    percents: [...new Set(units.map((row) => row.percent))].toSorted((a, b) => a - b),
    arms: {
      control: joinArm(
        units.filter((row) => row.arm === "control"),
        byUnit,
        outcomes.byUnit,
      ),
      treated: joinArm(
        units.filter((row) => row.arm === "treated"),
        byUnit,
        outcomes.byUnit,
      ),
    },
    outside_cohort: outside,
    unassigned_exposures: unassigned,
    task_outcome_rows: { valid: outcomes.valid, malformed: outcomes.malformed, unmatched },
  };
}

function meanText(value: Mean): string {
  return value.mean === null ? "-" : `${value.mean} (n=${value.n})`;
}

export function renderCohort(report: CohortReport): string[] {
  const lines = [`experiment ${report.experiment}, control share ${report.percents.join(", ") || "-"}%`];
  for (const name of ["control", "treated"] as const) {
    const arm = report.arms[name];
    lines.push(
      `${name}: ${arm.units} units (${arm.task_units} task, ${arm.session_units} session), ${arm.exposed_units} exposed, ${arm.exposures} starts (${arm.exposures_with_guardrails} with guardrails, ${arm.exposures_with_lessons} with lessons)`,
      `  outcomes: ${arm.completed} completed, ${arm.abandoned} abandoned, ${arm.censored} censored, ${arm.missing} missing, ${arm.no_outcome_source} without an outcome source`,
      `  review rounds ${meanText(arm.review_rounds)}, rework rate ${meanText(arm.rework_rate)}, human interventions ${meanText(arm.human_interventions)}`,
    );
  }
  const outside = Object.entries(report.outside_cohort).map(([basis, count]) => `${basis} ${count}`);
  lines.push(
    `outside the cohort: ${outside.join(", ") || "none"}; exposures with no assignment: ${report.unassigned_exposures}`,
    `task outcome rows: ${report.task_outcome_rows.valid} valid, ${report.task_outcome_rows.malformed} malformed, ${report.task_outcome_rows.unmatched} for no assigned unit`,
  );
  return lines;
}
