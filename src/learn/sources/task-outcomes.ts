/**
 * The one reader of how tasks ended, behind both `ak learn stats tasks` and `ak learn stats cohort`.
 * It needs no supervisor: it reads two local files anything may append to, in place and read only.
 * - `<runtimeDir>/task-outcomes.jsonl` (`schemas/task-outcome.schema.json`): how work ended;
 * - `<runtimeDir>/work-inventory.jsonl` (`schemas/work-inventory.schema.json`): what work exists, what
 *   is excluded and when attempts began.
 *
 * An outcome is `verified` only on evidence that names a verifier, the exact revision tested, an
 * acceptance version and a receipt, for the latest known head of every change of the task. A claim
 * without that stays `claimed`, with the missing checks by name. A check is the evidence of its own
 * `verified` line: a later claim cannot supply it for another head, and a failure or a reopening voids
 * it. Lines of one install are ordered by time, then by place in the file. Across installs only time
 * orders them, so two heads at one instant leave the head unknown until a later check names it.
 * Nothing is inferred from a file that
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

/**
 * A version 1 row as version 2 states it: `completed` came with no evidence, so it is a claim. Only
 * the fields version 1 defined are taken; anything else on the line was never checked and is dropped.
 */
function upgraded(row: FirstOutcomeRow): Omit<OutcomeRow, "at"> {
  const { task_id, status, review_rounds, rework, human_interventions } = row;
  const state = status === "completed" ? "claimed" : status;
  return { v: 2, task_id, state, review_rounds, rework, human_interventions };
}

interface Change {
  state: "pending" | "claimed" | "failed" | "abandoned";
  /** `evidence` came on a `verified` line, and nothing since reopened, failed, abandoned or contested the change. */
  checked: boolean;
  /** The latest known head; undefined while unknown or contested. */
  head?: string;
  acceptance?: string;
  /** What the standing check rests on, or, with none standing, the latest evidence nobody vouches for. */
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

type TimedRow = Omit<OutcomeRow, "at"> & { time: number; install: number };

/** Whether `offered` is about the revision and acceptance version `held` is about, as far as it says. */
function sameSubject(held: Evidence, offered: Evidence): boolean {
  return (
    (offered.tested_sha === undefined || offered.tested_sha.toLowerCase() === held.tested_sha?.toLowerCase()) &&
    (offered.acceptance_version === undefined || offered.acceptance_version === held.acceptance_version)
  );
}

/** The check `row` leaves standing on `change`, and the evidence under it. */
function judged(change: Change, row: TimedRow): Pick<Change, "checked" | "evidence"> {
  const offered = row.evidence;
  // A check rests on the evidence of its own line, or on that of the check already standing.
  if (row.state === "verified") return { checked: true, evidence: offered ?? (change.checked ? change.evidence : {}) };
  // A repeated claim leaves a check standing unless it offers evidence about something else.
  const stands =
    row.state === "claimed" && change.checked && (offered === undefined || sameSubject(change.evidence ?? {}, offered));
  return stands
    ? { checked: true, evidence: change.evidence }
    : { checked: false, evidence: offered ?? change.evidence };
}

/** One line applied to its change, in time order. */
function applied(before: Change, row: TimedRow): Change {
  return {
    state: row.state === "verified" ? "claimed" : row.state,
    head: row.head_sha ?? before.head,
    acceptance: row.acceptance_version ?? before.acceptance,
    ...judged(before, row),
  };
}

/** A line about the task as a whole, which names no change, head or evidence. */
function aboutTask(row: TimedRow): boolean {
  return row.change === undefined && row.head_sha === undefined && row.evidence === undefined;
}

/** What the lines so far say of one task. */
interface Progress {
  changes: Map<string, Change>;
  /** The state the latest line about the task as a whole gave, until a line about a change follows it. */
  whole?: Change["state"];
  /** The acceptance version the task is held to, for a change not seen yet. */
  acceptance?: string;
  metrics: Metrics;
}

/** One line applied to the task. A line that names no change sets the acceptance version of all of them. */
function advance(progress: Progress, row: TimedRow): void {
  const { changes, metrics } = progress;
  if (row.review_rounds !== undefined) metrics.review_rounds = row.review_rounds;
  if (row.rework !== undefined) metrics.rework = row.rework;
  if (row.human_interventions !== undefined) metrics.human_interventions = row.human_interventions;
  if (row.change === undefined && row.acceptance_version !== undefined) {
    progress.acceptance = row.acceptance_version;
    for (const change of changes.values()) change.acceptance = row.acceptance_version;
  }
  if (!aboutTask(row)) {
    progress.whole = undefined;
    const name = row.change ?? "";
    const before = changes.get(name) ?? { state: "pending", checked: false, acceptance: progress.acceptance };
    changes.set(name, applied(before, row));
    return;
  }
  const state = row.state === "verified" ? "claimed" : row.state;
  progress.whole = state;
  for (const change of changes.values()) {
    if (change.state === "abandoned") continue;
    // Failing or reopening the task voids every check in it: success takes fresh evidence.
    if (state !== "claimed") change.checked = false;
    if (state === "claimed" || state === "pending") change.state = state;
  }
}

/** From the word that proves most to the one that proves least: of lines no order ties, the least wins. */
const STRENGTH = ["verified", "claimed", "pending", "abandoned", "failed"];

/** The lines of one instant, one list per install, in an order that does not depend on the order of the installs. */
function byInstall(rows: readonly TimedRow[]): TimedRow[][] {
  return [...Map.groupBy(rows, (row) => row.install).values()]
    .map((lines) => ({
      lines,
      rank: STRENGTH.indexOf(lines.at(-1)?.state ?? "failed"),
      text: JSON.stringify(lines.map(({ install: _install, ...row }) => row)),
    }))
    .toSorted((a, b) => a.rank - b.rank || (a.text < b.text ? -1 : Number(a.text > b.text)))
    .map(({ lines }) => lines);
}

/** What one install's lines of an instant leave as the last word on one change. */
interface Stated {
  state: OutcomeRow["state"];
  head?: string;
  acceptance?: string;
}

function statedIn(lines: readonly TimedRow[]): Map<string, Stated> {
  const stated = new Map<string, Stated>();
  for (const row of lines) {
    if (aboutTask(row)) continue;
    const before = stated.get(row.change ?? "");
    stated.set(row.change ?? "", {
      state: row.state,
      head: (row.head_sha ?? row.evidence?.tested_sha)?.toLowerCase() ?? before?.head,
      acceptance: row.acceptance_version ?? before?.acceptance,
    });
  }
  return stated;
}

/**
 * Installs that name different heads, or acceptance versions, for one change at one instant: nothing
 * says which is current, so none is, until a later check names it.
 */
function contest(changes: Map<string, Change>, installs: readonly TimedRow[][]): void {
  const all = installs.flatMap((lines) => [...statedIn(lines)]);
  for (const [name, words] of Map.groupBy(all, ([change]) => change)) {
    const change = changes.get(name);
    const distinct = (pick: (stated: Stated) => string | undefined) =>
      new Set(words.flatMap(([, stated]) => pick(stated) ?? []));
    const heads = distinct((stated) => stated.head).size > 1;
    const acceptances = distinct((stated) => stated.acceptance).size > 1;
    if (change === undefined || !(heads || acceptances)) continue;
    change.checked = false;
    if (heads) change.head = undefined;
    if (acceptances) change.acceptance = undefined;
    // An end that only one side reports, of a revision that may not be current, settles nothing.
    const states = distinct((stated) => stated.state);
    if (states.size > 1) change.state = states.has("pending") ? "pending" : "claimed";
  }
}

/** One task's lines, oldest first, as the outcome they add up to. */
function folded(rows: readonly TimedRow[]): OutcomeView {
  const progress: Progress = { changes: new Map(), metrics: {} };
  for (const instant of Map.groupBy(rows, (row) => row.time).values()) {
    const installs = byInstall(instant);
    for (const row of installs.flat()) advance(progress, row);
    if (installs.length > 1) contest(progress.changes, installs);
  }
  const { changes, whole, metrics } = progress;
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
  for (const [install, config] of configs.entries()) {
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
      byTask.set(key, [...(byTask.get(key) ?? []), { ...(second ? row : upgraded(row)), time, install }]);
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

/** Whether the inventory can carry a completeness figure, and for work started when; otherwise why it cannot. */
export type Completeness = { state: "known"; since: number; through: number } | { state: "unknown"; reason: string };

/**
 * Completeness for work started from `since` on, of which the latest known started at `last`. Work
 * known to have started outside the coverage would drop out of the figure unseen, so there is none.
 */
export function completenessOf(inventory: Inventory, since: number, last: number): Completeness {
  if (inventory.state !== "read") return { state: "unknown", reason: `work inventory ${inventory.state}` };
  if (inventory.malformed > 0)
    return { state: "unknown", reason: `${inventory.malformed} malformed work inventory record(s)` };
  const spans = inventory.coverage.filter((span) => span.since <= since && span.until > since);
  if (spans.length === 0) return { state: "unknown", reason: "no inventory coverage of the whole window" };
  const through = Math.max(...spans.map((span) => span.until));
  if (last >= through)
    return {
      state: "unknown",
      reason: `inventory coverage ends ${new Date(through).toISOString()}, before the latest known task started`,
    };
  return { state: "known", since, through };
}

/** `part` of `whole` in percent, rounded down to a tenth; null of nothing. */
export function percentOf(part: number, whole: number): number | null {
  return whole === 0 ? null : Math.floor((part / whole) * 1000) / 10;
}
