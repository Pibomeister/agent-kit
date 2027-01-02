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
 * orders them: what several say at one instant is reconciled change by change, and where they disagree
 * nothing counts as verified until a later check. Neither the order the installs are read in nor the
 * order of a line's members changes an outcome. A read of one workspace orders nothing by place in the file:
 * the outcome lines one install wrote at one instant are reconciled as those of several are. Inventory lines
 * do not say when they were written, so there a later line of one file still corrects an earlier one. Nothing is inferred from a file that is absent: an
 * unreported task is `missing`, and with no inventory completeness is unknown.
 */
import Ajv2020 from "ajv/dist/2020.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import inventorySchema from "../../../schemas/work-inventory.schema.json" with { type: "json" };
import outcomeSchema from "../../../schemas/task-outcome.schema.json" with { type: "json" };
import type { JsonObject } from "../core/work.ts";
import type { LearnConfig } from "../core/config.ts";
import { taskKey } from "../core/task.ts";
import { isStableTaskId } from "../../util/task-identity.ts";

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

/** The order a report lists them in, whichever change lacks them. */
const CHECK_ORDER: readonly MissingCheck[] = [
  "outcome",
  "verification",
  "verifier",
  "tested-revision",
  "head-revision",
  "tested-revision-current",
  "acceptance-version",
  "acceptance-version-current",
  "receipt",
];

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

export type ReadState = "absent" | "unreadable" | "read";

export interface ListedTask {
  kind: string | null;
  /** When the latest work under this id started, in epoch milliseconds. */
  started: number;
  /** Sessions and outcomes before this belong to earlier work under the same id; 0 when the id was never reused. */
  after: number;
  /** Attempts listed since `after`; null when none is. */
  attempts: number | null;
}

/** What the inventory says of a task beside its start: who it belongs to, and what it is compared with. */
export interface TaskProfile {
  conflicts: string[];
  beforeStart: boolean;
  /** The first part of a stable id; null for an id that names no workspace. */
  workspace: string | null;
  /** When the assignment was accepted, in epoch milliseconds. */
  assigned: number | null;
  repository: string | null;
  work_class: string | null;
  risk: string | null;
  /** The attempt numbers listed since the latest work under the id started. */
  attempts: number[];
  attemptStarts?: Array<{ attempt: number; time: number }>;
}

/** How a task got to where it is. */
export interface TaskHistory {
  workspace: string | null;
  view: OutcomeView;
  /** What the timeline may have been instead, for each order the lines of one instant may have had. */
  alternatives: Array<TaskHistory["timeline"]>;
  /** From when on there are too many orders to follow, so that the alternatives are not all of them. */
  unfollowed: number | null;
  /** Every course leaves the task in one state. */
  settled: boolean;
  /** The last lines that say whether work was redone are of one instant, and say both. */
  reworkOpen: boolean;
  timeline: Array<{
    time: number;
    state: OutcomeState;
    changes: string[];
    /** Work under no name is still live beside `changes`, at a head none of them has: it is not known to be one of them. */
    apart: boolean;
    abandoned: boolean;
    heads: Map<string, string>;
    /** When the check under each of `heads` was given, by change. */
    checks: Map<string, number>;
    /** Every head a line of this instant left standing on a check, also where a later line replaced it. */
    checked: Array<{ change?: string; revision: string }>;
    /** What each line of this instant says, and the head it says it of. A failure may name only what was tested. */
    stated: Array<{ state: OutcomeState; change?: string; revision?: string }>;
    rework?: boolean;
  }>;
}

interface Inventory {
  state: ReadState;
  malformed: number;
  tasks: Map<string, ListedTask>;
  /** Excluded task keys, each with its reason. */
  excluded: Map<string, string>;
  coverage: Array<{ since: number; until: number }>;
  profiles: Map<string, TaskProfile>;
  orphanAttempts: Map<string, Array<{ attempt: number; at: number }>>;
  /** Tasks whose id names no workspace, each at its first time; only filled when one workspace is read. */
  unassignable: Map<string, number>;
}

export interface TaskSource {
  inventory: Inventory;
  outcomes: {
    state: ReadState;
    valid: number;
    malformed: number;
    byTask: Map<string, OutcomeView>;
    history: Map<string, TaskHistory>;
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
  | (Partial<Record<"assigned_at" | "repository" | "work_class" | "risk", string>> & {
      v: 1;
      record: "task";
      task_id: string;
      kind?: string;
      started_at: string;
    })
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

const isObjectRow = ajv.compile<JsonObject>({ type: "object" });
const isText = ajv.compile<string>({ type: "string" });

interface SourceLines {
  state: ReadState;
  rows: JsonObject[];
  /** Lines that are not JSON. */
  malformed: number;
}

/** The JSON lines of a local file, and whether it could be read at all. */
export function linesOf(path: string): SourceLines {
  const lines: SourceLines = { state: "read", rows: [], malformed: 0 };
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
      if (isObjectRow(row)) lines.rows.push(row);
      else lines.malformed += 1;
    } catch {
      lines.malformed += 1;
    }
  }
  return lines;
}

/** One file that cannot be read makes the whole read unreadable; otherwise one that is there makes it read. */
export function joined(states: readonly ReadState[]): ReadState {
  if (states.includes("unreadable")) return "unreadable";
  return states.includes("read") ? "read" : "absent";
}

/**
 * Epoch milliseconds, with microseconds as their fraction so that close records keep their order. NaN for
 * anything that is no such time, and for a finer one, whose order would be lost.
 */
export function timestamp(value: string): number {
  const match =
    /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(\d{1,3})(\d{0,3})0*)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(
      value,
    );
  if (!match) return NaN;
  const day = Date.parse(match[1] + "T00:00:00Z");
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== match[1]) return NaN;
  const finer = Number((match[3] ?? "").padEnd(3, "0")) / 1000;
  return Date.parse(value) + finer;
}

/** `at` as RFC 3339 in UTC, with its microseconds when it has any, so that `timestamp` reads back the same time. */
export function utc(at: number): string {
  const whole = Math.floor(at);
  const micros = Math.round((at - whole) * 1000);
  const text = new Date(whole).toISOString();
  return micros === 0 ? text : text.replace("Z", `${String(micros).padStart(3, "0")}Z`);
}

function validInventoryRow(row: unknown, quality: boolean): row is InventoryRow {
  if (!isInventoryRow(row)) return false;
  if (row.record === "exclusion") return true;
  const parse = quality ? timestamp : Date.parse;
  if (row.record === "coverage")
    return quality
      ? parse(row.since) < parse(row.until)
      : Number.isFinite(parse(row.since)) && Number.isFinite(parse(row.until));
  if (!Number.isFinite(parse(row.started_at))) return false;
  if (row.record === "task")
    return !quality || row.assigned_at === undefined || Number.isFinite(parse(row.assigned_at));
  return !quality || row.ended_at === undefined || timestamp(row.ended_at) >= parse(row.started_at);
}

/** The workspace a stable id names; null for any other id. */
export function workspaceOf(taskId: string): string | null {
  const id = taskId.trim();
  return isStableTaskId(id) ? id.slice(0, id.indexOf(":")) : null;
}

type TaskListing = Extract<InventoryRow, { record: "task" }>;

function profileOf(
  rows: readonly (TaskListing & { install: number })[],
  attempts: ReadonlySet<number>,
  parse: (value: string) => number,
) {
  const conflicts: string[] = [];
  function agree<T>(field: string, values: Map<number, T>): T | null {
    const unique = new Set(values.values());
    if (unique.size > 1) {
      conflicts.push(field);
      return null;
    }
    return unique.values().next().value ?? null;
  }
  const member = (field: "repository" | "work_class" | "risk" | "kind") =>
    agree(
      field,
      new Map(rows.flatMap((row) => (row[field] === undefined ? [] : [[row.install, row[field]] as const]))),
    );
  const profile: TaskProfile = {
    conflicts,
    beforeStart: false,
    workspace: workspaceOf(rows[0]?.task_id ?? ""),
    assigned: agree(
      "assigned_at",
      new Map(
        rows.flatMap((row) => (row.assigned_at === undefined ? [] : [[row.install, parse(row.assigned_at)] as const])),
      ),
    ),
    repository: member("repository"),
    work_class: member("work_class"),
    risk: member("risk"),
    attempts: [...attempts].toSorted((a, b) => a - b),
  };
  return { profile, kind: member("kind") };
}

export function outsideScope(
  row: JsonObject,
  workspace: string | undefined,
  asOf: number,
  source: "inventory" | "outcomes" | "events",
): boolean {
  if (workspace === undefined) return false;
  if (source !== "outcomes" && row.record === "coverage") {
    if (source === "events" && isText(row.workspace) && row.workspace.trim() !== "" && row.workspace !== workspace)
      return true;
    return isText(row.since) && timestamp(row.since) > asOf;
  }
  const owner = isText(row.task_id) ? workspaceOf(row.task_id) : null;
  if (owner !== null && owner !== workspace) return true;
  const time =
    source === "inventory" ? row.started_at : source === "outcomes" && row.v === 1 ? row.completed_at : row.at;
  return isText(time) && timestamp(time) > asOf;
}

function readInventory(configs: readonly LearnConfig[], asOf: number, workspace?: string): Inventory {
  const inventory: Inventory = {
    state: "absent",
    malformed: 0,
    tasks: new Map(),
    excluded: new Map(),
    coverage: [],
    profiles: new Map(),
    orphanAttempts: new Map(),
    unassignable: new Map(),
  };
  const parse = workspace === undefined ? Date.parse : timestamp;
  const states: ReadState[] = [];
  const futureListings = new Set<string>();
  const exclusions = new Map<string, Map<number, string>>();
  const attempts = inventory.orphanAttempts;
  const listings = new Map<string, Array<TaskListing & { install: number }>>();
  for (const [install, config] of configs.entries()) {
    const lines = linesOf(join(config.runtimeDir, WORK_INVENTORY_FILE));
    states.push(lines.state);
    inventory.malformed += lines.malformed;
    for (const row of lines.rows) {
      if (!validInventoryRow(row, workspace !== undefined)) {
        if (outsideScope(row, workspace, asOf, "inventory")) continue;
        inventory.malformed += 1;
        continue;
      }
      if (row.record === "coverage") {
        inventory.coverage.push({ since: parse(row.since), until: parse(row.until) });
        continue;
      }
      const key = taskKey(config, row.task_id);
      if (row.record !== "exclusion" && parse(row.started_at) > asOf) {
        if (workspace !== undefined && row.record === "task" && key !== null) futureListings.add(key);
        continue;
      }
      if (workspace !== undefined && key !== null && workspaceOf(row.task_id) === null) {
        const at = row.record === "exclusion" ? -Infinity : parse(row.started_at);
        inventory.unassignable.set(key, Math.min(at, inventory.unassignable.get(key) ?? Infinity));
      }
      if (key === null) inventory.malformed += 1;
      else if (row.record === "exclusion") {
        if (workspace === undefined) inventory.excluded.set(key, row.reason);
        else exclusions.set(key, (exclusions.get(key) ?? new Map()).set(install, row.reason));
      } else if (row.record === "task") {
        if (
          workspace !== undefined &&
          workspaceOf(row.task_id) === workspace &&
          row.assigned_at !== undefined &&
          timestamp(row.assigned_at) > timestamp(row.started_at)
        ) {
          inventory.malformed += 1;
          delete row.assigned_at;
        }
        listings.set(key, [...(listings.get(key) ?? []), { ...row, install }]);
      } else if (workspace === undefined || workspaceOf(row.task_id) === workspace)
        attempts.set(key, [...(attempts.get(key) ?? []), { attempt: row.attempt, at: parse(row.started_at) }]);
    }
  }
  for (const [key, rows] of listings) {
    const starts = new Set(rows.map((row) => parse(row.started_at)));
    const started = Math.max(...starts);
    const after = starts.size > 1 ? started : 0;
    const current = rows.filter((row) => parse(row.started_at) === started);
    const listedAttempts = attempts.get(key) ?? [];
    const boundary = workspace === undefined ? after : started;
    const active = listedAttempts.filter((row) => row.at >= boundary);
    const numbers = new Set(active.map((row) => row.attempt));
    attempts.delete(key);
    const { profile, kind } = profileOf(current, numbers, parse);
    if (workspace !== undefined) profile.attemptStarts = active.map(({ attempt, at }) => ({ attempt, time: at }));
    profile.beforeStart = listedAttempts.some((row) => row.at < boundary);
    inventory.tasks.set(key, {
      kind: workspace === undefined ? (current.at(-1)?.kind ?? null) : kind,
      started,
      after,
      attempts: numbers.size === 0 ? null : numbers.size,
    });
    inventory.profiles.set(key, profile);
  }
  for (const [key, reasons] of exclusions) {
    const [first, ...rest] = new Set(reasons.values());
    if (rest.length > 0 || inventory.tasks.get(key)?.after || futureListings.has(key))
      inventory.profiles.get(key)?.conflicts.push("reason");
    else if (first !== undefined) inventory.excluded.set(key, first);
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
  /** The acceptance version the change is held to; null while contested, until a later line states one. */
  acceptance?: string | null;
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
  else if (change.acceptance !== undefined && change.acceptance !== accepted)
    missing.push("acceptance-version-current");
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
  /** The acceptance version the task is held to, for a change not seen yet; null while contested. */
  acceptance?: string | null;
  metrics: Metrics;
}

/** A change no line has been about yet. */
function unseen(progress: Progress): Change {
  return { state: "pending", checked: false, acceptance: progress.acceptance };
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
    changes.set(name, applied(changes.get(name) ?? unseen(progress), row));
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

/** What one install's lines of an instant say of one change, and what they alone would leave of it. */
interface Account {
  left: Change;
  /** A line is about this change, or about the task as a whole. */
  touched: boolean;
  /** A line is about this change itself. */
  spoke: boolean;
  /** A line failed, abandoned or reopened it, and no evidence of this install's own followed. */
  voided: boolean;
  /** What the last `verified` line with evidence brought, complete or not. No claim after it replaces it. */
  check?: Evidence;
  /** The evidence claims brought after that check, or without one. */
  claims: Evidence[];
  /** The last head and acceptance version stated. A revision that was only tested is not a stated head. */
  head?: string;
  acceptance?: string;
  /** The last revision any evidence names as tested, whatever an incomplete check after it leaves out. */
  tested?: string;
  /** The lines about this change since its last failure here that name a revision. */
  answers: TimedRow[];
}

/** The revisions a line names: the head it states, and the one its evidence tested. */
function revisionsIn({ head_sha: head, evidence }: TimedRow): string[] {
  return distinct([head?.toLowerCase(), evidence?.tested_sha?.toLowerCase()]);
}

function accountOf(lines: readonly TimedRow[], name: string, left: Change): Account {
  const account: Account = { left, touched: false, spoke: false, voided: false, claims: [], answers: [] };
  for (const row of lines) {
    const whole = aboutTask(row);
    const own = !whole && (row.change ?? "") === name;
    if (own || row.change === undefined) account.acceptance = row.acceptance_version ?? account.acceptance;
    if (!own && !whole) continue;
    account.touched = true;
    if (!["claimed", "verified"].includes(row.state)) account.voided = true;
    if (!own) continue;
    account.spoke = true;
    account.head = row.head_sha?.toLowerCase() ?? account.head;
    if (said(row.evidence?.tested_sha)) account.tested = row.evidence?.tested_sha?.toLowerCase();
    if (row.state === "failed") account.answers = [];
    else if (revisionsIn(row).length > 0) account.answers.push(row);
    if (row.evidence === undefined) continue;
    if (row.state !== "verified") {
      account.claims.push(row.evidence);
      continue;
    }
    // This check answers for everything its install said before it, and for nothing said after.
    account.check = row.evidence;
    account.claims = [];
    account.voided = false;
  }
  return account;
}

/** The different values stated, leaving out what is absent or blank. */
function distinct(values: ReadonlyArray<string | undefined>): string[] {
  return [...new Set(values.flatMap((value) => (value !== undefined && said(value) ? [value] : [])))];
}

/** The values stated, when every one of `values` states one; otherwise none. */
function supplied(values: ReadonlyArray<string | undefined>): string[] {
  return values.every(said) ? distinct(values).toSorted() : [];
}

/** The one value all of `values` state. */
function agreed(values: ReadonlyArray<string | undefined>): string | undefined {
  const found = supplied(values);
  return found.length === 1 ? found[0] : undefined;
}

/** What every one of several pieces of evidence supplies, and, for its subject, agrees on. */
function shared(all: readonly Evidence[]): Evidence | undefined {
  if (all.length === 0) return undefined;
  return {
    verifier: supplied(all.map((one) => one.verifier))[0],
    tested_sha: agreed(all.map((one) => one.tested_sha?.toLowerCase())),
    acceptance_version: agreed(all.map((one) => one.acceptance_version)),
    receipt_ref: supplied(all.map((one) => one.receipt_ref))[0],
  };
}

/**
 * The revision an install spoke of at this instant: the head it stated, or else the last one its
 * evidence names as tested. An earlier check its claims leave standing says nothing new of the head.
 */
function revisionOf({ head, tested }: Account): string | undefined {
  return head ?? tested;
}

/** Whether a line of this account brought evidence. */
function offers(account: Account): boolean {
  return account.check !== undefined || account.claims.length > 0;
}

/**
 * The check that stands after one instant of several installs, and the evidence under it. Any install's
 * last check may have been the last of all, so one that lacks a member leaves that member missing.
 */
function checkedBy(accounts: readonly Account[], contested: boolean): Pick<Change, "checked" | "evidence"> {
  const evidenceOf = (some: readonly Account[]) => some.flatMap(({ left }) => left.evidence ?? []);
  const checks = accounts.flatMap((account) => account.check ?? []);
  const offering = accounts.filter(offers);
  const evidence = shared(checks.length > 0 ? checks : evidenceOf(offering.length > 0 ? offering : accounts));
  const disputed =
    contested ||
    accounts.some((account) => account.voided) ||
    distinct(checks.map((one) => one.tested_sha?.toLowerCase())).length > 1 ||
    distinct(checks.map((one) => one.acceptance_version)).length > 1 ||
    accounts.some((account) => account.claims.some((claim) => !sameSubject(evidence ?? {}, claim)));
  // A new check stands beside a bare claim. With none, the earlier one stands only if every install leaves it.
  const stands = checks.length > 0 || accounts.every((account) => account.left.checked);
  return { checked: stands && !disputed, evidence };
}

/** The accounts that decide a change's state: those with a line about it, or else about the whole task. */
function deciding(accounts: readonly Account[]): Account[] {
  const touched = accounts.filter((account) => account.touched);
  const spoken = touched.filter((account) => account.spoke);
  return spoken.length > 0 ? spoken : touched;
}

/**
 * The lines that could take back the failures other installs report of one change at the same instant:
 * each names the revision its install speaks of, and no install leaves that revision failed. A failure
 * that names no revision is of whichever is current, so nothing said at that instant takes it back.
 */
function answersTo(accounts: readonly Account[]): TimedRow[] {
  const failed = deciding(accounts).filter((account) => account.left.state === "failed");
  const revisions = failed.map(revisionOf);
  if (!revisions.every(said)) return [];
  return accounts.flatMap((account) => {
    const revision = revisionOf(account);
    if (revision === undefined || revisions.includes(revision)) return [];
    return account.answers.findLast((row) => revisionsIn(row).includes(revision)) ?? [];
  });
}

/**
 * The changes left failed by an instant of several installs. It looks for one order of the lines, each
 * install's own kept, in which every failure is followed by a line that could take it back. Going from
 * the last line to the first, a line is placed unless it is a failure nothing placed so far answers.
 * Placing one never rules out another, so the failures left at the end stand in every order. Looking at
 * all changes at once matters: two failures can each be answerable, but not both in the same order.
 */
function failedIn(installs: readonly TimedRow[][], accounts: ReadonlyMap<string, readonly Account[]>): Set<string> {
  const open = new Set<string>();
  const answers = new Map<TimedRow, string>();
  for (const [name, all] of accounts) {
    if (!deciding(all).some((account) => account.left.state === "failed")) continue;
    open.add(name);
    for (const row of answersTo(all)) answers.set(row, name);
  }
  const left = installs.map((lines) => [...lines]);
  const blocked = (row: TimedRow, install: number) => {
    const name = row.change ?? "";
    return (
      row.state === "failed" &&
      !aboutTask(row) &&
      open.has(name) &&
      accounts.get(name)?.[install]?.left.state === "failed"
    );
  };
  for (let placed = true; placed;) {
    placed = false;
    for (const [install, lines] of left.entries())
      for (let row = lines.at(-1); row !== undefined && !blocked(row, install); row = lines.at(-1)) {
        lines.pop();
        placed = true;
        const answered = answers.get(row);
        if (answered !== undefined) open.delete(answered);
      }
  }
  return open;
}

/** The state several installs leave at one instant: no end that only some of them report counts as success. */
function stateOf(accounts: readonly Account[], failed: boolean): Change["state"] {
  if (failed) return "failed";
  const states = new Set(deciding(accounts).map((account) => account.left.state));
  const [only] = states;
  if (only !== undefined && states.size === 1) return only;
  return states.has("pending") ? "pending" : "claimed";
}

/**
 * One change after an instant at which several installs wrote. Nothing says whose line came last, so
 * different heads leave none, and different acceptance versions leave none, until a later line states it.
 */
function reconciled(before: Change, all: readonly Account[], failed: boolean): Change {
  const versions = distinct(all.map((account) => account.acceptance));
  const accounts = all.filter((account) => account.touched);
  const acceptance = versions.length > 1 ? null : (versions[0] ?? before.acceptance);
  // Criteria set for the whole task bind a change that no line of this instant was about.
  if (accounts.length === 0) return { ...before, acceptance, checked: before.checked && versions.length < 2 };
  const stated = distinct(accounts.map((account) => account.head));
  const heads = distinct(accounts.map(revisionOf)).length > 1;
  return {
    state: stateOf(accounts, failed),
    head: heads ? undefined : (stated[0] ?? before.head),
    acceptance,
    ...checkedBy(accounts, heads || versions.length > 1),
  };
}

/** The last word on the task as a whole; an install whose last line was about a change has none. */
function wholeOf(words: ReadonlyArray<Progress["whole"]>): Progress["whole"] {
  const first = (["failed", "pending", "claimed"] as const).find((state) => words.includes(state));
  return first ?? (words.every((word) => word === "abandoned") ? "abandoned" : undefined);
}

/** Of different totals at one instant, the highest of each: they are not separate events to add up. */
function metricsOf(all: readonly Metrics[]): Metrics {
  const rounds = all.flatMap((one) => one.review_rounds ?? []);
  const reworks = all.flatMap((one) => one.rework ?? []);
  const interventions = all.flatMap((one) => one.human_interventions ?? []);
  const metrics: Metrics = {};
  if (rounds.length > 0) metrics.review_rounds = Math.max(...rounds);
  if (reworks.length > 0) metrics.rework = reworks.includes(true);
  if (interventions.length > 0) metrics.human_interventions = Math.max(...interventions);
  return metrics;
}

/** The lines of one instant, one list per install: each install's are applied alone, then reconciled. */
function together(before: Progress, installs: readonly TimedRow[][]): Progress {
  const named = installs.flat().flatMap((row) => (aboutTask(row) ? [] : [row.change ?? ""]));
  const known = new Map([...new Set([...before.changes.keys(), ...named])].map((name) => [name, unseen(before)]));
  for (const [name, change] of before.changes) known.set(name, change);
  const alone = installs.map((lines) => {
    const changes = new Map([...known].map(([name, change]) => [name, { ...change }]));
    const progress: Progress = { ...before, changes, metrics: {} };
    for (const row of lines) advance(progress, row);
    return { lines, progress };
  });
  const accounts = new Map(
    [...known].map(([name, change]) => [
      name,
      alone.map(({ lines, progress }) => accountOf(lines, name, progress.changes.get(name) ?? change)),
    ]),
  );
  const failed = failedIn(installs, accounts);
  const changes = new Map(
    [...known].map(([name, change]) => [name, reconciled(change, accounts.get(name) ?? [], failed.has(name))]),
  );
  const versions = distinct(
    installs.map(
      (lines) => lines.findLast((row) => row.change === undefined && row.acceptance_version)?.acceptance_version,
    ),
  );
  return {
    changes,
    whole: wholeOf(alone.map(({ progress }) => progress.whole)),
    acceptance: versions.length > 1 ? null : (versions[0] ?? before.acceptance),
    metrics: { ...before.metrics, ...metricsOf(alone.map(({ progress }) => progress.metrics)) },
  };
}

/** The heads each `verified` line of one install leaves standing on its check, in the order of the lines. */
function checksAmong(before: Progress, lines: readonly TimedRow[]): Array<{ change?: string; revision: string }> {
  const changes = new Map([...before.changes].map(([name, change]) => [name, { ...change }]));
  const progress: Progress = { ...before, changes, metrics: {} };
  return lines.flatMap((row) => {
    advance(progress, row);
    const change = changes.get(row.change ?? "");
    if (row.state !== "verified" || aboutTask(row) || change?.head === undefined) return [];
    return missingChecks(change).length === 0 ? [{ change: row.change, revision: change.head.toLowerCase() }] : [];
  });
}

type Timeline = TaskHistory["timeline"];

/** One course the task may have taken. */
interface Course {
  progress: Progress;
  given: Map<string, number>;
  timeline: Timeline;
}

/** More states or courses than this are not followed, and what depends on them is unknown. */
const MAX_STATES = 5000;
const MAX_COURSES = 256;

const copyOf = (from: Progress): Progress => ({
  ...from,
  changes: new Map([...from.changes].map(([name, change]) => [name, { ...change }])),
  metrics: { ...from.metrics },
});

const stateKey = ({ changes, whole, acceptance }: Progress) =>
  JSON.stringify([[...changes].toSorted(([a], [b]) => (a < b ? -1 : 1)), whole, acceptance]);

/** Everything the lines of one instant can leave of `before`, over all their orders; null when that is too much to follow. */
function everyOrder(before: Progress, lines: readonly TimedRow[]): Progress[] | null {
  // Orders that have placed the same lines and come to the same state go on alike, so they are followed once.
  let reached = new Map([["", { left: [...lines.keys()], progress: copyOf(before) }]]);
  for (let states = 0, step = 0; step < lines.length; step += 1) {
    const next: typeof reached = new Map();
    for (const { left, progress } of reached.values())
      for (const index of left) {
        const row = lines[index];
        if (row === undefined) continue;
        const one = { left: left.filter((other) => other !== index), progress: copyOf(progress) };
        advance(one.progress, row);
        next.set(JSON.stringify([one.left, stateKey(one.progress)]), one);
        states += 1;
        if (states > MAX_STATES) return null;
      }
    reached = next;
  }
  return [...reached.values()].map(({ progress }) => progress);
}

/** The instant `time` as `progress` leaves it. `given` keeps when each standing check was given. */
function momentOf(
  progress: Progress,
  given: Map<string, number>,
  time: number,
  instant: readonly TimedRow[],
  checked: Timeline[number]["checked"],
): Timeline[number] {
  const heads = new Map<string, string>();
  const checks = new Map<string, number>();
  const changes: string[] = [];
  for (const [name, change] of progress.changes) {
    const renewed = instant.some((row) => row.state === "verified" && !aboutTask(row) && (row.change ?? "") === name);
    if (!change.checked) given.delete(name);
    else if (renewed || !given.has(name)) given.set(name, time);
    if (change.state === "abandoned") continue;
    if (name !== "") changes.push(name);
    if (change.checked && change.head !== undefined && missingChecks(change).length === 0) {
      heads.set(name, change.head.toLowerCase());
      checks.set(name, given.get(name) ?? time);
    }
  }
  const unnamed = progress.changes.get("");
  const named = changes.some(
    (name) => unnamed?.head && progress.changes.get(name)?.head?.toLowerCase() === unnamed.head.toLowerCase(),
  );
  return {
    time,
    state: viewOf(progress).state,
    changes,
    apart: unnamed !== undefined && unnamed.state !== "abandoned" && changes.length > 0 && !named,
    heads,
    checks,
    checked,
    stated: instant.map((row) => ({
      state: row.state,
      change: row.change,
      revision: (row.head_sha ?? (row.state === "failed" ? row.evidence?.tested_sha : undefined))?.toLowerCase(),
    })),
    abandoned: instant.some((row) => row.state === "abandoned"),
    rework: progress.metrics.rework,
  };
}

/** `courses` after one more instant; null when they are too many to follow. */
function followed(
  courses: readonly Course[],
  time: number,
  instant: readonly TimedRow[],
  checked: Timeline[number]["checked"],
): Course[] | null {
  const found = new Map<string, Course>();
  for (const course of courses) {
    const ends = everyOrder(course.progress, instant);
    if (ends === null) return null;
    for (const progress of ends) {
      const given = new Map(course.given);
      const timeline = [...course.timeline, momentOf(progress, given, time, instant, checked)];
      const path = timeline.map(({ state, changes, apart, heads, checks }) => [
        state,
        changes,
        apart,
        [...heads],
        [...checks],
      ]);
      found.set(JSON.stringify([stateKey(progress), path]), { progress, given, timeline });
      if (found.size > MAX_COURSES) return null;
    }
  }
  return [...found.values()];
}

/** The lines of one workspace's task, of which only their times give an order. */
function historyOf(rows: readonly TimedRow[]): Omit<TaskHistory, "workspace"> {
  let progress: Progress = { changes: new Map(), metrics: {} };
  let courses: Course[] = [];
  let unfollowed: number | null = null;
  const given = new Map<string, number>();
  const timeline: Timeline = [];
  for (const [time, instant] of Map.groupBy(rows, (row) => row.time)) {
    const lines = instant.map((row) => [row]);
    const checked = lines.flatMap((line) => checksAmong(progress, line));
    if (unfollowed === null && (instant.length > 1 || courses.length > 0)) {
      const from = courses.length > 0 ? courses : [{ progress, given: new Map(given), timeline: [...timeline] }];
      const next = followed(from, time, instant, checked);
      courses = next ?? [];
      if (next === null) unfollowed = time;
    }
    if (lines.length > 1) progress = together(progress, lines);
    else for (const row of instant) advance(progress, row);
    timeline.push(momentOf(progress, given, time, instant, checked));
  }
  const view = viewOf(progress);
  const redone = rows.filter((row) => row.rework !== undefined);
  const last = new Set(redone.flatMap((row) => (row.time === redone.at(-1)?.time ? [row.rework] : [])));
  return {
    view,
    reworkOpen: last.size > 1,
    timeline,
    alternatives: courses.map((course) => course.timeline),
    unfollowed,
    settled: unfollowed === null && courses.every((course) => viewOf(course.progress).state === view.state),
  };
}

function folded(rows: readonly TimedRow[]): OutcomeView {
  let progress: Progress = { changes: new Map(), metrics: {} };
  for (const instant of Map.groupBy(rows, (row) => row.time).values()) {
    const installs = [...Map.groupBy(instant, (row) => row.install).values()];
    if (installs.length > 1) progress = together(progress, installs);
    else for (const row of instant) advance(progress, row);
  }
  return viewOf(progress);
}

/** The outcome the lines so far add up to. */
function viewOf(progress: Progress): OutcomeView {
  const { changes, whole, metrics } = progress;
  const view = (state: OutcomeState, missing: readonly MissingCheck[] = []): OutcomeView => ({
    state,
    missing_checks: CHECK_ORDER.filter((check) => missing.includes(check)),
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

/** `row` without a blank head or acceptance version: a blank states nothing, so it replaces nothing. */
function withoutBlanks<Row extends Pick<OutcomeRow, "head_sha" | "acceptance_version">>(row: Row): Row {
  const { head_sha: head, acceptance_version: acceptance } = row;
  return {
    ...row,
    head_sha: said(head) ? head : undefined,
    acceptance_version: said(acceptance) ? acceptance : undefined,
  };
}

/**
 * The outcomes and inventory of one or more installs, as one set of tasks. Outcome lines written after
 * `asOf` are left out, so a report for a past moment reads what was known of the work by then.
 */
export function readTaskSource(
  configs: readonly LearnConfig[],
  asOf = Number.POSITIVE_INFINITY,
  workspace?: string,
): TaskSource {
  const inventory = readInventory(configs, asOf, workspace);
  const states: ReadState[] = [];
  const byTask = new Map<string, TimedRow[]>();
  let valid = 0;
  let malformed = 0;
  for (const [install, config] of configs.entries()) {
    const lines = linesOf(join(config.runtimeDir, TASK_OUTCOMES_FILE));
    states.push(lines.state);
    malformed += lines.malformed;
    // A version 1 line need not say when it was written: it is no earlier than the line before it.
    const times = new Map<string | null, number>();
    for (const row of lines.rows) {
      const second = isOutcome(row);
      if (!second && !isFirstOutcome(row)) {
        if (outsideScope(row, workspace, asOf, "outcomes")) continue;
        malformed += 1;
        continue;
      }
      const date = second ? row.at : row.completed_at;
      const at = (workspace === undefined ? Date.parse : timestamp)(date ?? "");
      const key = taskKey(config, row.task_id);
      if (key === null || ((second || (workspace !== undefined && date !== undefined)) && Number.isNaN(at))) {
        if (outsideScope(row, workspace, asOf, "outcomes")) continue;
        malformed += 1;
        continue;
      }
      const owner = workspace === undefined ? null : workspaceOf(row.task_id);
      const time = Number.isNaN(at) ? (times.get(owner) ?? 0) : at;
      times.set(owner, time);
      valid += 1;
      byTask.set(key, [...(byTask.get(key) ?? []), { ...withoutBlanks(second ? row : upgraded(row)), time, install }]);
    }
  }
  const outcomes = new Map<string, OutcomeView>();
  const history = new Map<string, TaskHistory>();
  for (const [key, rows] of byTask) {
    const listed = inventory.tasks.get(key);
    const after = (workspace === undefined ? listed?.after : listed?.started) ?? 0;
    const profile = inventory.profiles.get(key);
    if (profile && rows.some((row) => row.time < after)) profile.beforeStart = true;
    const own = rows.filter((row) => row.time >= after && row.time <= asOf).toSorted((a, b) => a.time - b.time);
    const [first] = own;
    if (first === undefined) continue;
    const owner = workspaceOf(first.task_id);
    const scoped = workspace !== undefined && owner === workspace ? historyOf(own) : undefined;
    const view = scoped?.view ?? folded(own);
    // Of another workspace's task only its presence matters, so its courses are not followed.
    const elsewhere = { view, timeline: [], alternatives: [], unfollowed: null, settled: true, reworkOpen: false };
    if (workspace !== undefined) history.set(key, { workspace: owner, ...(scoped ?? elsewhere) });
    outcomes.set(key, view);
  }
  return { inventory, outcomes: { state: joined(states), valid, malformed, byTask: outcomes, history } };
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
      reason: `inventory coverage ends ${utc(through)}, before the latest known task started`,
    };
  return { state: "known", since, through };
}

/** `part` of `whole` in percent, rounded down to a tenth; null of nothing. */
export function percentOf(part: number, whole: number): number | null {
  return whole === 0 ? null : Math.floor((part / whole) * 1000) / 10;
}
