/**
 * The reader of `<runtimeDir>/quality-events.jsonl` (`schemas/quality-event.schema.json`), for one
 * workspace and up to one moment. It reads in place and writes nothing.
 *
 * An event counts once by its `event_id`, whichever file or install it came from. Two contents under
 * one id count as neither, because nothing says which is right. A label that looks like a credential is
 * refused with its line.
 */
import Ajv2020 from "ajv/dist/2020.js";
import { join } from "node:path";
import eventSchema from "../../../schemas/quality-event.schema.json" with { type: "json" };
import type { LearnConfig } from "../core/config.ts";
import { scrubSecrets } from "../core/secrets.ts";
import { taskKey } from "../core/task.ts";
import {
  joined,
  linesOf,
  outsideScope,
  timestamp,
  type ReadState,
  type TaskSource,
  workspaceOf,
} from "../sources/task-outcomes.ts";

export const QUALITY_EVENTS_FILE = "quality-events.jsonl";

/** Named apart, as in `core/judge.ts`: a label to group by, and never a key that selects one. */
export const MODEL_LABEL = "model";
/** What a session ran on, in the order a report lists it. */
export const RUN_LABELS = ["agentkit_version", "runtime", "harness", MODEL_LABEL] as const;
type RunLabel = (typeof RUN_LABELS)[number];

interface Common {
  v: 1;
  event_id: string;
  task_id: string;
  at: string;
}

type RunRow = Common & { record: "run"; attempt?: number } & Partial<Record<RunLabel, string>>;
type SubmissionRow = Common & { record: "submission"; attempt?: number; change?: string; revision?: string };
type EvaluationRow = Common & {
  record: "evaluation";
  attempt?: number;
  change?: string;
  revision?: string;
  evaluator: string;
  verdict: "passed" | "failed";
};
type ReturnRow = Common & { record: "return"; reason: "corrective" | "scope-change" };
type IntegrationRow = Common & { record: "integration"; change?: string; head_sha?: string; merge_sha?: string };
export const SEVERITIES = ["P0", "P1", "P2", "P3"] as const;
export type Severity = (typeof SEVERITIES)[number];
type DefectRow = Common & {
  record: "defect";
  defect_id: string;
  found_at: string;
  status: "reported" | "confirmed" | "dismissed";
  attributable?: boolean;
  severity?: Severity;
  production?: boolean;
  corrective_task_ids?: string[];
};
type AttentionRow = Common & { record: "attention"; minutes: number; decisions?: number; wait_minutes?: number };
type UsageRow = Common & {
  record: "usage";
  attempt?: number;
  tokens?: number;
  judge_calls?: number;
  cost_usd?: number;
};

type TaskRow =
  | RunRow
  | SubmissionRow
  | EvaluationRow
  | ReturnRow
  | IntegrationRow
  | DefectRow
  | AttentionRow
  | UsageRow;

export type Covered = "outcomes" | "integrations" | "defects" | "returns";
interface CoverageRow {
  v: 1;
  record: "coverage";
  workspace: string;
  of: Covered;
  since: string;
  until: string;
}

type Timed<Row> = Row & { key: string; time: number };

/** One defect as the lines so far leave it. */
export interface Defect {
  id: string;
  /** The task that caused it. */
  key: string;
  found: number;
  status: DefectRow["status"];
  /** Null while nobody has said whether the task caused it. */
  attributable: boolean | null;
  severity: Severity | null;
  production: boolean | null;
  /** The keys of the tasks that repair it. */
  corrective: string[];
  correctedAt: number;
  times: number[];
}

export interface TaskEvents {
  runs: Array<Timed<RunRow>>;
  submissions: Array<Timed<SubmissionRow>>;
  evaluations: Array<Timed<EvaluationRow>>;
  returns: Array<Timed<ReturnRow>>;
  integrations: Array<Timed<IntegrationRow>>;
  attention: Array<Timed<AttentionRow>>;
  usage: Array<Timed<UsageRow>>;
  defects: Defect[];
}

export function evaluatedSubmission(
  submissions: TaskEvents["submissions"],
  evaluation: TaskEvents["evaluations"][number],
) {
  const matches = submissions.filter(
    (submission) =>
      evaluation.time >= submission.time &&
      evaluation.attempt === submission.attempt &&
      evaluation.change === submission.change &&
      evaluation.revision?.toLowerCase() === submission.revision?.toLowerCase(),
  );
  return matches[0]?.time === matches.at(-1)?.time ? matches[0] : undefined;
}

export interface QualityEvents {
  state: ReadState;
  malformed: number;
  /** Event ids two different contents were written under. */
  conflicting: number;
  byTask: Map<string, TaskEvents>;
  /** What silence can be read from: none while a line of the file is malformed or in conflict. */
  coverage: Array<{ of: Covered; since: number; until: number }>;
}

const isEvent = new Ajv2020({ strict: false }).compile<TaskRow | CoverageRow>(eventSchema);

function dated(row: TaskRow | CoverageRow): boolean {
  if (row.record === "coverage") return timestamp(row.since) < timestamp(row.until);
  const at = timestamp(row.at);
  return Number.isFinite(at) && (row.record !== "defect" || timestamp(row.found_at) <= at);
}

/** Whether every label the report would print is free of anything shaped like a credential. */
function printable(row: TaskRow | CoverageRow): boolean {
  if (row.record !== "run") return true;
  return RUN_LABELS.every((label) => {
    const value = row[label];
    return value === undefined || scrubSecrets(value).text === value;
  });
}

/** The content of a line whatever the order of its members. */
function contentOf(row: TaskRow): string {
  return JSON.stringify(Object.entries(row).toSorted(([a], [b]) => (a < b ? -1 : 1)));
}

/** A defect's lines, oldest first, as one defect: a later line replaces the members it states. */
function defectOf(
  id: string,
  updates: ReadonlyArray<Timed<DefectRow>>,
  config: LearnConfig,
  inventory: TaskSource["inventory"],
): Defect[] {
  const last = updates.at(-1);
  if (!last || beforeStart(inventory, last.key, Date.parse(last.found_at))) return [];
  const rows = updates.filter(
    (row) => row.key === last.key && !beforeStart(inventory, row.key, Date.parse(row.found_at)),
  );
  const stated = <T>(pick: (row: DefectRow) => T | undefined) => rows.flatMap((row) => pick(row) ?? []).at(-1);
  const correction = rows.findLast((row) => row.corrective_task_ids !== undefined);
  const repairs = (correction?.corrective_task_ids ?? [])
    .filter((task) => workspaceOf(task) === workspaceOf(last.task_id))
    .flatMap((task) => taskKey(config, task) ?? []);
  return [
    {
      id,
      key: last.key,
      found: Date.parse(last.found_at),
      status: last.status,
      attributable: stated((row) => row.attributable) ?? null,
      severity: stated((row) => row.severity) ?? null,
      production: stated((row) => row.production) ?? null,
      corrective: [...new Set(repairs)].toSorted(),
      correctedAt: correction?.time ?? last.time,
      times: rows.map((row) => row.time),
    },
  ];
}

export function noEvents(): TaskEvents {
  return {
    runs: [],
    submissions: [],
    evaluations: [],
    returns: [],
    integrations: [],
    attention: [],
    usage: [],
    defects: [],
  };
}

function file(into: TaskEvents, row: Timed<Exclude<TaskRow, DefectRow>>): void {
  if (row.record === "run") into.runs.push(row);
  else if (row.record === "submission") into.submissions.push(row);
  else if (row.record === "evaluation") into.evaluations.push(row);
  else if (row.record === "return") into.returns.push(row);
  else if (row.record === "integration") into.integrations.push(row);
  else if (row.record === "attention") into.attention.push(row);
  else into.usage.push(row);
}

export function beforeStart(inventory: TaskSource["inventory"], key: string, at: number) {
  const task = inventory.tasks.get(key);
  if (!task || at >= task.started) return false;
  const profile = inventory.profiles.get(key);
  if (profile) profile.beforeStart = true;
  return true;
}

/** Every event of `workspace` written at or before `asOf`, each once, oldest first. */
export function readQualityEvents(
  configs: readonly LearnConfig[],
  workspace: string,
  asOf: number,
  inventory: TaskSource["inventory"],
): QualityEvents {
  const found: QualityEvents = { state: "absent", malformed: 0, conflicting: 0, byTask: new Map(), coverage: [] };
  const states: ReadState[] = [];
  const events = new Map<string, { row: Timed<TaskRow>; config: LearnConfig; contents: Set<string> }>();
  for (const config of configs) {
    const lines = linesOf(join(config.runtimeDir, QUALITY_EVENTS_FILE));
    states.push(lines.state);
    found.malformed += lines.malformed;
    for (const row of lines.rows) {
      if (outsideScope(row, workspace, asOf, "events")) continue;
      if (!isEvent(row) || !dated(row) || !printable(row)) {
        found.malformed += 1;
        continue;
      }
      if (row.record === "coverage") {
        if (row.workspace === workspace)
          found.coverage.push({ of: row.of, since: Date.parse(row.since), until: Date.parse(row.until) });
        continue;
      }
      const key = taskKey(config, row.task_id);
      const time = Date.parse(row.at);
      if (key === null || workspaceOf(row.task_id) !== workspace) continue;
      if (row.record !== "defect" && beforeStart(inventory, key, time)) continue;
      const known = events.get(row.event_id) ?? { row: { ...row, key, time }, config, contents: new Set() };
      known.contents.add(contentOf(row));
      events.set(row.event_id, known);
    }
  }
  const defects = new Map<string, { rows: Array<Timed<DefectRow>>; config: LearnConfig }>();
  const ordered = [...events.values()].toSorted(
    (a, b) => a.row.time - b.row.time || (a.row.event_id < b.row.event_id ? -1 : 1),
  );
  const of = (key: string) => {
    const known = found.byTask.get(key) ?? noEvents();
    found.byTask.set(key, known);
    return known;
  };
  for (const { row, config, contents } of ordered) {
    if (contents.size > 1) found.conflicting += 1;
    else if (row.record === "defect") {
      const known = defects.get(row.defect_id) ?? { rows: [], config };
      known.rows.push(row);
      defects.set(row.defect_id, known);
    } else file(of(row.key), row);
  }
  for (const [id, { rows, config }] of defects)
    for (const defect of defectOf(id, rows, config, inventory)) of(defect.key).defects.push(defect);
  const state = joined(states);
  // A line that could not be used may be the very event a statement says was written.
  const whole = state !== "unreadable" && found.malformed === 0 && found.conflicting === 0;
  return { ...found, state, coverage: whole ? found.coverage : [] };
}

/** Whether statements about `of` together reach from `since` to `until` without a gap. */
export function covers(events: QualityEvents, of: Covered, since: number, until: number): boolean {
  if (until < since) return false;
  let reached = since;
  for (const span of events.coverage.filter((one) => one.of === of).toSorted((a, b) => a.since - b.since))
    if (span.since <= reached) reached = Math.max(reached, span.until);
  return reached >= until;
}
