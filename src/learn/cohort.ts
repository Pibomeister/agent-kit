/**
 * `ak learn stats cohort`: the holdout experiment as analysis units, joined with what each unit was
 * shown and how its task ended (AK-EFF-07).
 *
 * Three sources, all local and read only, from this install and any other it is given:
 * - `<runtimeDir>/holdout-assignments.jsonl`: one persistent arm per unit (`memory/holdout.ts`);
 * - `<ledger>/raw/outcomes.jsonl` of every registered root: one exposure row per session start;
 * - the task outcomes and work inventory `stats tasks` also reads (`sources/task-outcomes.ts`).
 *
 * Only a unit with a task is compared. A session no task names is `unknown`: it has no outcome to
 * join, so it is counted apart and never in an arm. So is a unit seen in both arms, and a task the
 * inventory excludes. Missingness is reported, never imputed: a unit with no outcome row is `missing`,
 * a `pending` task is `censored`, and a claim is not a verified outcome. An id used again for new work
 * is one unit for that work alone: an arm recorded for the earlier work counts only once a session of
 * the new work started under it. This module measures nothing
 * about efficacy by itself; it says which units an efficacy comparison could use.
 */
import Ajv from "ajv";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LearnConfig } from "./core/config.ts";
import { type Arm, type AssignmentRow, experimentId, readAssignments } from "./memory/holdout.ts";
import { memoryDir } from "./memory/ledger.ts";
import { OUTCOMES_FILE } from "./memory/outcomes.ts";
import { readRegistry } from "./memory/registry.ts";
import {
  completenessOf,
  NO_OUTCOME,
  type OutcomeView,
  percentOf,
  readTaskSource,
  settled,
  type TaskSource,
} from "./sources/task-outcomes.ts";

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
  /** Task units: one per task, however many sessions, attempts or pull requests it took. */
  units: number;
  /** Units with at least one recorded session start. */
  exposed_units: number;
  exposures: number;
  exposures_with_guardrails: number;
  exposures_with_lessons: number;
  /** Ended with evidence for the exact head (`sources/task-outcomes.ts`). */
  verified: number;
  /** Said to be done, without that evidence. Never added to `verified`. */
  claimed: number;
  failed: number;
  abandoned: number;
  /** Units whose task is `pending`: right-censored, not failures. */
  censored: number;
  /** Units nothing reported an outcome for. */
  missing: number;
  /** Over units whose end is known: verified, failed or abandoned. */
  review_rounds: Mean;
  rework_rate: Mean;
  human_interventions: Mean;
}

interface CohortReport {
  experiment: string;
  /** Installs read, this one included. */
  installs: number;
  /** The control shares units were assigned under; more than one means the share changed mid-experiment. */
  percents: number[];
  arms: Record<Arm, ArmCohort>;
  /** Units kept out of both arms. */
  excluded: {
    /** Session units: no task names them, so their attribution is unknown. */
    unknown: number;
    /** Units whose sessions or assignments name both arms. */
    mixed: number;
    /** Units assigned for earlier work under an id since used again, whose new work no session started. */
    superseded: number;
    /** Units whose task the inventory excludes, by reason. */
    listed: Record<string, number>;
  };
  /** Session starts outside the randomized cohort, by how their arm was drawn. */
  outside_cohort: Record<string, number>;
  /** Exposure rows naming a unit with no assignment row: a lost or edited assignments file. */
  unassigned_exposures: number;
  completeness: {
    state: "known" | "unknown";
    /** Why it is unknown; null when it is known. */
    reason: string | null;
    /** The figure is for every task started from `since` to `through`, plus the `earlier` ones; null while unknown. */
    since: string | null;
    through: string | null;
    /** Listed, not excluded tasks that started then, or that hold an assigned unit; null while unknown. */
    listed: number | null;
    /** How many of those started before `since`: each holds an assigned unit, however long before; null while unknown. */
    earlier: number | null;
    /** The share of those with an assigned unit in one arm and a known end, in percent. */
    pct: number | null;
  };
  task_outcome_rows: { state: TaskSource["outcomes"]["state"]; valid: number; malformed: number; unmatched: number };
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

function joinArm(
  units: readonly AssignmentRow[],
  exposures: ReadonlyMap<string, Exposure[]>,
  outcomes: ReadonlyMap<string, OutcomeView>,
): ArmCohort {
  const seen = units.flatMap((unit) => exposures.get(unit.unit) ?? []);
  const ends = units.map((unit) => outcomes.get(unit.unit) ?? NO_OUTCOME);
  const known = ends.filter(settled);
  const ended = (state: OutcomeView["state"]) => ends.filter((outcome) => outcome.state === state).length;
  return {
    units: units.length,
    exposed_units: units.filter((unit) => exposures.has(unit.unit)).length,
    exposures: seen.length,
    exposures_with_guardrails: seen.filter((row) => (row.guardrails_shown ?? 0) > 0).length,
    exposures_with_lessons: seen.filter((row) => (row.lessons_shown ?? 0) > 0).length,
    verified: ended("verified"),
    claimed: ended("claimed"),
    failed: ended("failed"),
    abandoned: ended("abandoned"),
    censored: ended("pending"),
    missing: ended("missing"),
    review_rounds: mean(known.flatMap((outcome) => outcome.review_rounds ?? [])),
    rework_rate: mean(known.flatMap((outcome) => (outcome.rework === undefined ? [] : Number(outcome.rework)))),
    human_interventions: mean(known.flatMap((outcome) => outcome.human_interventions ?? [])),
  };
}

/** One install's first row per unit: a duplicate from a concurrent first start does not move it. */
function assignmentsOf(config: LearnConfig, experiment: string): AssignmentRow[] {
  const first = new Map<string, AssignmentRow>();
  for (const row of readAssignments(config))
    if (row.experiment === experiment && !first.has(row.unit)) first.set(row.unit, row);
  return [...first.values()];
}

/** Whether something stamped `ts` belongs to the latest work under the id keyed `key`, not to work before it. */
function isCurrent(source: TaskSource, key: string, ts: string | undefined): boolean {
  const after = source.inventory.tasks.get(key)?.after ?? 0;
  return after === 0 || Date.parse(ts ?? "") >= after;
}

interface Attributed {
  exposures: Exposure[];
  /** The assignments that hold for each unit's current work. */
  assignments: AssignmentRow[];
  /** Units whose every assignment is from earlier work under the same id. */
  superseded: number;
}

/**
 * Every session start, and the assignments behind the current work. An arm is persistent, so new work
 * under a used id takes the recorded one without a new row; only a session started on that install shows
 * that it did.
 */
function attributed(configs: readonly LearnConfig[], experiment: string, source: TaskSource): Attributed {
  const found: Attributed = { exposures: [], assignments: [], superseded: 0 };
  const earlier = new Set<string>();
  for (const config of configs) {
    const exposures = exposuresOf(config);
    const started = new Set(
      exposures.flatMap(({ experiment: ran, unit, ts }) =>
        ran === experiment && unit !== null && unit !== undefined && isCurrent(source, unit, ts) ? [unit] : [],
      ),
    );
    found.exposures.push(...exposures);
    for (const row of assignmentsOf(config, experiment))
      if (isCurrent(source, row.unit, row.assigned_at) || started.has(row.unit)) found.assignments.push(row);
      else earlier.add(row.unit);
  }
  for (const row of found.assignments) earlier.delete(row.unit);
  return { ...found, superseded: earlier.size };
}

function unknownCompleteness(reason: string): CohortReport["completeness"] {
  return { state: "unknown", reason, since: null, through: null, listed: null, earlier: null, pct: null };
}

function listedCompleteness(
  source: TaskSource,
  assignments: readonly AssignmentRow[],
  compared: ReadonlySet<string>,
): CohortReport["completeness"] {
  const { tasks, excluded } = source.inventory;
  const units = assignments.filter((row) => row.unit_basis === "task" && !excluded.has(row.unit));
  const starts = units.flatMap((row) => {
    const at = Math.max(Date.parse(row.assigned_at), tasks.get(row.unit)?.after ?? 0);
    return Number.isNaN(at) ? [] : [at];
  });
  if (starts.length === 0) return unknownCompleteness("no assigned unit");
  const since = Math.min(...starts);
  const assigned = new Set(units.map((row) => row.unit));
  // A task is listed from before its first session, so the first one's own start can precede the window.
  const listed = [...tasks].filter(([key, task]) => !excluded.has(key) && (task.started >= since || assigned.has(key)));
  const last = Math.max(...starts, ...listed.map(([, task]) => task.started));
  const covered = completenessOf(source.inventory, since, last);
  if (covered.state === "unknown") return unknownCompleteness(covered.reason);
  const unlisted = [...assigned].filter((key) => !tasks.has(key)).length;
  if (unlisted > 0) return unknownCompleteness(`${unlisted} assigned task(s) the work inventory does not list`);
  const complete = listed.filter(
    ([key]) => compared.has(key) && settled(source.outcomes.byTask.get(key) ?? NO_OUTCOME),
  ).length;
  return {
    state: "known",
    reason: null,
    since: new Date(covered.since).toISOString(),
    through: new Date(covered.through).toISOString(),
    listed: listed.length,
    earlier: listed.filter(([, task]) => task.started < since).length,
    pct: percentOf(complete, listed.length),
  };
}

/** The report over this install and `others`, each read in place. */
export function cohortReport(
  config: LearnConfig,
  env: NodeJS.ProcessEnv,
  others: readonly LearnConfig[] = [],
): CohortReport {
  const configs = [config, ...others];
  const experiment = experimentId(env);
  const source = readTaskSource(configs);
  const { exposures, assignments, superseded } = attributed(configs, experiment, source);
  const firstOf = new Map<string, AssignmentRow>();
  const armsOf = new Map<string, Set<string>>();
  const sawArm = (unit: string, arm: string | undefined) => {
    if (arm !== undefined) armsOf.set(unit, (armsOf.get(unit) ?? new Set()).add(arm));
  };
  for (const row of assignments) {
    if (!firstOf.has(row.unit)) firstOf.set(row.unit, row);
    sawArm(row.unit, row.arm);
  }
  const byUnit = new Map<string, Exposure[]>();
  const outside: Record<string, number> = {};
  let unassigned = 0;
  for (const row of exposures) {
    // Whatever unit the start was counted under, it showed its task one arm or the other.
    if (row.experiment === experiment && row.task !== null && row.task !== undefined)
      if (isCurrent(source, row.task, row.ts)) sawArm(row.task, row.arm);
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
    // An id used again for new work: the earlier work's sessions are not this unit's.
    if (!isCurrent(source, row.unit, row.ts)) continue;
    if (!firstOf.has(row.unit)) unassigned += 1;
    sawArm(row.unit, row.arm);
    byUnit.set(row.unit, [...(byUnit.get(row.unit) ?? []), row]);
  }
  const all = [...firstOf.values()];
  const tasks = all.filter((row) => row.unit_basis === "task");
  const listed: Record<string, number> = {};
  let mixed = 0;
  const compared = tasks.filter((row) => {
    const reason = source.inventory.excluded.get(row.unit);
    if (reason !== undefined) listed[reason] = (listed[reason] ?? 0) + 1;
    else if ((armsOf.get(row.unit)?.size ?? 0) > 1) mixed += 1;
    else return true;
    return false;
  });
  const { byTask, ...outcomeRows } = source.outcomes;
  const arm = (name: Arm) =>
    joinArm(
      compared.filter((row) => row.arm === name),
      byUnit,
      byTask,
    );
  return {
    experiment,
    installs: configs.length,
    percents: [...new Set(assignments.map((row) => row.percent))].toSorted((a, b) => a - b),
    arms: { control: arm("control"), treated: arm("treated") },
    excluded: { unknown: all.length - tasks.length, mixed, superseded, listed },
    outside_cohort: outside,
    unassigned_exposures: unassigned,
    completeness: listedCompleteness(source, assignments, new Set(compared.map((row) => row.unit))),
    task_outcome_rows: {
      state: outcomeRows.state,
      valid: outcomeRows.valid,
      malformed: outcomeRows.malformed,
      unmatched: [...byTask.keys()].filter((unit) => !firstOf.has(unit)).length,
    },
  };
}

function meanText(value: Mean): string {
  return value.mean === null ? "-" : `${value.mean} (n=${value.n})`;
}

function completenessText(completeness: CohortReport["completeness"]): string {
  const { state, reason, since, through, listed, earlier, pct } = completeness;
  if (state === "unknown") return `unknown (${reason})`;
  const before = earlier ? `, plus ${earlier} assigned task(s) that started earlier` : "";
  return `${pct ?? "-"}% of ${listed} listed task(s), for work started ${since} .. ${through}${before}`;
}

function countsText(counts: Record<string, number>): string {
  return (
    Object.entries(counts)
      .map(([name, count]) => `${name} ${count}`)
      .join(", ") || "none"
  );
}

export function renderCohort(report: CohortReport): string[] {
  const { completeness, excluded, task_outcome_rows: rows } = report;
  const lines = [
    `experiment ${report.experiment}, control share ${report.percents.join(", ") || "-"}%, ${report.installs} install(s)`,
  ];
  for (const name of ["control", "treated"] as const) {
    const arm = report.arms[name];
    lines.push(
      `${name}: ${arm.units} task units, ${arm.exposed_units} exposed, ${arm.exposures} starts (${arm.exposures_with_guardrails} with guardrails, ${arm.exposures_with_lessons} with lessons)`,
      `  outcomes: ${arm.verified} verified, ${arm.claimed} claimed, ${arm.failed} failed, ${arm.abandoned} abandoned, ${arm.censored} censored, ${arm.missing} missing`,
      `  review rounds ${meanText(arm.review_rounds)}, rework rate ${meanText(arm.rework_rate)}, human interventions ${meanText(arm.human_interventions)}`,
    );
  }
  lines.push(
    `not compared: ${excluded.unknown} session unit(s) with no task (attribution unknown), ${excluded.mixed} in both arms, ${excluded.superseded} whose id was reused and not started again; excluded by the inventory: ${countsText(excluded.listed)}`,
    `outside the cohort: ${countsText(report.outside_cohort)}; exposures with no assignment: ${report.unassigned_exposures}`,
    `completeness: ${completenessText(completeness)}`,
    `task outcomes: ${rows.state}; ${rows.valid} valid, ${rows.malformed} malformed row(s), ${rows.unmatched} task(s) with no assigned unit`,
  );
  return lines;
}
