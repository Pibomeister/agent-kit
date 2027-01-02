/**
 * The one reader of how tasks ended, behind both `ak learn stats tasks` and `ak learn stats cohort`.
 * It needs no supervisor: it reads two local files anything may append to, in place and read only.
 * - `<runtimeDir>/task-outcomes.jsonl` (`schemas/task-outcome.schema.json`): how work ended;
 * - `<runtimeDir>/work-inventory.jsonl` (`schemas/work-inventory.schema.json`): what work exists, what
 *   is excluded and when attempts began.
 *
 * An outcome is `verified` only on evidence that names a verifier, the exact revision tested, an
 * acceptance version and a receipt, for the latest known head of every change of the task. A claim
 * without that stays `claimed`, with the missing checks by name. Nothing is inferred from a file that
 * is absent: an unreported task is `missing`, and with no inventory completeness is unknown.
 */
import Ajv2020 from "ajv/dist/2020.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import inventorySchema from "../../../schemas/work-inventory.schema.json" with { type: "json" };
import outcomeSchema from "../../../schemas/task-outcome.schema.json" with { type: "json" };
import type { LearnConfig } from "../core/config.ts";
import { taskKey } from "../core/task.ts";

export const TASK_OUTCOMES_FILE = "task-outcomes.jsonl";
export const WORK_INVENTORY_FILE = "work-inventory.jsonl";

/** `attested` is only ever read from a legacy fleet ledger: checked by Firstmate, with no evidence this reader can hold to a revision. */
export type OutcomeState = "missing" | "pending" | "claimed" | "attested" | "verified" | "failed" | "abandoned";

export type MissingCheck =
  | "outcome"
  | "verification"
  | "verifier"
  | "tested-revision"
  | "head-revision"
  | "tested-revision-current"
  | "acceptance-version"
  | "acceptance-version-current"
  | "receipt";

export interface OutcomeView {
  state: OutcomeState;
  /** What keeps the task from being verified, in a fixed order; empty once it is settled. */
  missing_checks: MissingCheck[];
  review_rounds?: number;
  rework?: boolean;
  human_interventions?: number;
}

export const NO_OUTCOME: OutcomeView = { state: "missing", missing_checks: ["outcome"] };

/** Whether the task's end is known. A claim is not an end, and neither is silence. */
export function settled(outcome: OutcomeView): boolean {
  return ["verified", "attested", "failed", "abandoned"].includes(outcome.state);
}

type ReadState = "absent" | "unreadable" | "read";

export interface ListedTask {
  kind: string | null;
  /** When the latest work under this id started, in epoch milliseconds. */
  started: number;
  /** Sessions and outcomes before this belong to earlier work under the same id; 0 when the id was never reused. */
  after: number;
  /** Attempts listed since `after`; null when none is. */
  attempts: number | null;
}

interface Inventory {
  state: ReadState;
  malformed: number;
  tasks: Map<string, ListedTask>;
  /** Excluded task keys, each with its reason. */
  excluded: Map<string, string>;
  coverage: Array<{ since: number; until: number }>;
}

export interface TaskSource {
  inventory: Inventory;
  outcomes: {
    state: ReadState;
    valid: number;
    malformed: number;
    byTask: Map<string, OutcomeView>;
  };
}

interface Evidence {
  verifier?: string;
  tested_sha?: string;
  acceptance_version?: string;
  receipt_ref?: string;
}

interface Metrics {
  review_rounds?: number;
  rework?: boolean;
  human_interventions?: number;
}

interface OutcomeRow extends Metrics {
  v: 2;
  task_id: string;
  change?: string;
  state: "pending" | "claimed" | "verified" | "failed" | "abandoned";
  at: string;
  head_sha?: string;
  acceptance_version?: string;
  evidence?: Evidence;
}

interface FirstOutcomeRow extends Metrics {
  v: 1;
  task_id: string;
  status: "completed" | "abandoned" | "pending";
  completed_at?: string;
}

type InventoryRow =
  | { v: 1; record: "task"; task_id: string; kind?: string; started_at: string }
  | { v: 1; record: "attempt"; task_id: string; attempt: number; started_at: string; ended_at?: string }
  | { v: 1; record: "exclusion"; task_id: string; reason: string }
  | { v: 1; record: "coverage"; since: string; until: string };

const ajv = new Ajv2020({ strict: false });
const isOutcome = ajv.compile<OutcomeRow>(outcomeSchema);
const isInventoryRow = ajv.compile<InventoryRow>(inventorySchema);
const isFirstOutcome = ajv.compile<FirstOutcomeRow>({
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

interface Lines {
  state: ReadState;
  rows: unknown[];
  /** Lines that are not JSON. */
  malformed: number;
}

function linesOf(path: string): Lines {
  const lines: Lines = { state: "read", rows: [], malformed: 0 };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const absent = error instanceof Error && "code" in error && error.code === "ENOENT";
    return { ...lines, state: absent ? "absent" : "unreadable" };
  }
  for (const line of text.split("\n")) {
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

/** One file that cannot be read makes the whole read unreadable; otherwise one that is there makes it read. */
function joined(states: readonly ReadState[]): ReadState {
  if (states.includes("unreadable")) return "unreadable";
  return states.includes("read") ? "read" : "absent";
}

function times(...values: ReadonlyArray<string | undefined>): boolean {
  return values.every((value) => value === undefined || !Number.isNaN(Date.parse(value)));
}

function validInventoryRow(row: unknown): row is InventoryRow {
  if (!isInventoryRow(row)) return false;
  if (row.record === "exclusion") return true;
  return row.record === "coverage" ? times(row.since, row.until) : times(row.started_at);
}

function readInventory(configs: readonly LearnConfig[]): Inventory {
  const inventory: Inventory = { state: "absent", malformed: 0, tasks: new Map(), excluded: new Map(), coverage: [] };
  const states: ReadState[] = [];
  const starts = new Map<string, Map<number, string | null>>();
  const attempts = new Map<string, Array<{ attempt: number; at: number }>>();
  for (const config of configs) {
    const lines = linesOf(join(config.runtimeDir, WORK_INVENTORY_FILE));
    states.push(lines.state);
    inventory.malformed += lines.malformed;
    for (const row of lines.rows) {
      if (!validInventoryRow(row)) {
        inventory.malformed += 1;
        continue;
      }
      if (row.record === "coverage") {
        inventory.coverage.push({ since: Date.parse(row.since), until: Date.parse(row.until) });
        continue;
      }
      const key = taskKey(config, row.task_id);
      if (key === null) inventory.malformed += 1;
      else if (row.record === "exclusion") inventory.excluded.set(key, row.reason);
      else if (row.record === "task")
        starts.set(key, (starts.get(key) ?? new Map()).set(Date.parse(row.started_at), row.kind ?? null));
      else attempts.set(key, [...(attempts.get(key) ?? []), { attempt: row.attempt, at: Date.parse(row.started_at) }]);
    }
  }
  for (const [key, kinds] of starts) {
    const started = Math.max(...kinds.keys());
    const after = kinds.size > 1 ? started : 0;
    const numbers = new Set((attempts.get(key) ?? []).filter((row) => row.at >= after).map((row) => row.attempt));
    inventory.tasks.set(key, {
      kind: kinds.get(started) ?? null,
      started,
      after,
      attempts: numbers.size === 0 ? null : numbers.size,
    });
  }
  return { ...inventory, state: joined(states) };
}

/** A version 1 row as version 2 states it: `completed` came with no evidence, so it is a claim. */
function upgraded(row: FirstOutcomeRow): Omit<OutcomeRow, "at"> {
  const { v: _v, status, completed_at: _at, ...rest } = row;
  return { v: 2, state: status === "completed" ? "claimed" : status, ...rest };
}

interface Change {
  state: "pending" | "claimed" | "failed" | "abandoned";
  /** A `verified` line stands: no later line reopened, failed or abandoned the change. */
  checked: boolean;
  head?: string;
  acceptance?: string;
  evidence?: Evidence;
}

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const said = (value: string | undefined) => value !== undefined && value.trim() !== "";

/** Every check still missing before `change` counts as verified. */
function missingChecks(change: Change): MissingCheck[] {
  const { verifier, tested_sha: tested, acceptance_version: accepted, receipt_ref: receipt } = change.evidence ?? {};
  const missing: MissingCheck[] = [];
  if (change.evidence !== undefined && !change.checked) missing.push("verification");
  if (!said(verifier)) missing.push("verifier");
  if (tested === undefined || !FULL_SHA.test(tested)) missing.push("tested-revision");
  else if (change.head === undefined || !FULL_SHA.test(change.head)) missing.push("head-revision");
  else if (tested.toLowerCase() !== change.head.toLowerCase()) missing.push("tested-revision-current");
  if (!said(accepted)) missing.push("acceptance-version");
  else if (said(change.acceptance) && change.acceptance !== accepted) missing.push("acceptance-version-current");
  if (!said(receipt)) missing.push("receipt");
  return missing;
}

type TimedRow = Omit<OutcomeRow, "at"> & { time: number };

/** One line applied to its change, in time order. */
function applied(before: Change | undefined, row: TimedRow): Change {
  const change: Change = { ...(before ?? { state: "pending", checked: false }) };
  if (row.head_sha !== undefined) change.head = row.head_sha;
  if (row.acceptance_version !== undefined) change.acceptance = row.acceptance_version;
  if (row.evidence !== undefined) change.evidence = row.evidence;
  if (row.state === "verified") return { ...change, state: "claimed", checked: true };
  // A repeated claim leaves a check standing; its head, if that moved, is what makes the check stale.
  return { ...change, state: row.state, checked: row.state === "claimed" && change.checked };
}

/** One task's lines, oldest first, as the outcome they add up to. */
function folded(rows: readonly TimedRow[]): OutcomeView {
  const changes = new Map<string, Change>();
  // What the latest line about the task as a whole said, until a line about a change follows it.
  let whole: Change["state"] | undefined;
  const metrics: Metrics = {};
  for (const row of rows) {
    if (row.review_rounds !== undefined) metrics.review_rounds = row.review_rounds;
    if (row.rework !== undefined) metrics.rework = row.rework;
    if (row.human_interventions !== undefined) metrics.human_interventions = row.human_interventions;
    if (row.change === undefined && row.head_sha === undefined && row.evidence === undefined) {
      whole = row.state === "verified" ? "claimed" : row.state;
      continue;
    }
    whole = undefined;
    changes.set(row.change ?? "", applied(changes.get(row.change ?? ""), row));
  }
  const view = (state: OutcomeState, missing: readonly MissingCheck[] = []): OutcomeView => ({
    state,
    missing_checks: [...new Set(missing)],
    ...metrics,
  });
  if (whole === "failed" || whole === "abandoned") return view(whole);
  const live = [...changes.values()].filter((change) => change.state !== "abandoned");
  if (live.length === 0) {
    if (whole === undefined) return view("abandoned");
    return view(whole, missingChecks({ state: whole, checked: false }));
  }
  if (live.some((change) => change.state === "failed")) return view("failed");
  const missing = live.flatMap(missingChecks);
  if (whole === "pending") return view("pending", ["verification", ...missing]);
  if (missing.length === 0) return view("verified");
  return view(live.some((change) => change.state === "pending") ? "pending" : "claimed", missing);
}

/** The outcomes and inventory of one or more installs, as one set of tasks. */
export function readTaskSource(configs: readonly LearnConfig[]): TaskSource {
  const inventory = readInventory(configs);
  const states: ReadState[] = [];
  const byTask = new Map<string, TimedRow[]>();
  let valid = 0;
  let malformed = 0;
  for (const config of configs) {
    const lines = linesOf(join(config.runtimeDir, TASK_OUTCOMES_FILE));
    states.push(lines.state);
    malformed += lines.malformed;
    // A version 1 line need not say when it was written: it is no earlier than the line before it.
    let time = 0;
    for (const row of lines.rows) {
      const second = isOutcome(row);
      if (!second && !isFirstOutcome(row)) {
        malformed += 1;
        continue;
      }
      const at = Date.parse((second ? row.at : row.completed_at) ?? "");
      const key = taskKey(config, row.task_id);
      if (key === null || (second && Number.isNaN(at))) {
        malformed += 1;
        continue;
      }
      if (!Number.isNaN(at)) time = at;
      valid += 1;
      byTask.set(key, [...(byTask.get(key) ?? []), { ...(second ? row : upgraded(row)), time }]);
    }
  }
  const outcomes = new Map<string, OutcomeView>();
  for (const [key, rows] of byTask) {
    const after = inventory.tasks.get(key)?.after ?? 0;
    const own = rows.filter((row) => row.time >= after).toSorted((a, b) => a.time - b.time);
    if (own.length > 0) outcomes.set(key, folded(own));
  }
  return { inventory, outcomes: { state: joined(states), valid, malformed, byTask: outcomes } };
}

/** Whether the inventory can carry a completeness figure, and through when; otherwise why it cannot. */
export type Completeness = { state: "known"; through: number } | { state: "unknown"; reason: string };

/** Completeness for work started from `since` on. */
export function completenessOf(inventory: Inventory, since: number): Completeness {
  if (inventory.state !== "read") return { state: "unknown", reason: `work inventory ${inventory.state}` };
  if (inventory.malformed > 0)
    return { state: "unknown", reason: `${inventory.malformed} malformed work inventory record(s)` };
  const through = inventory.coverage.filter((span) => span.since <= since && span.until > since);
  if (through.length === 0) return { state: "unknown", reason: "no inventory coverage of the whole window" };
  return { state: "known", through: Math.max(...through.map((span) => span.until)) };
}

/** `part` of `whole` in percent, rounded down to a tenth; null of nothing. */
export function percentOf(part: number, whole: number): number | null {
  return whole === 0 ? null : Math.floor((part / whole) * 1000) / 10;
}
