/**
 * Every task of one workspace with everything the local records say of it, joined on the task key. The
 * keys stay in memory: what leaves this module's callers is salted (`core/task.ts` `reportKey`).
 */
import { exposuresOf } from "../cohort.ts";
import type { LearnConfig } from "../core/config.ts";
import { scrubSecrets } from "../core/secrets.ts";
import { reportKey } from "../core/task.ts";
import {
  NO_OUTCOME,
  type OutcomeView,
  readTaskSource,
  settled,
  type TaskHistory,
  type TaskProfile,
  type TaskSource,
} from "../sources/task-outcomes.ts";
import { taskLedger } from "../task-ledger.ts";
import { DAY_MS, DEFINITION } from "./definition.ts";
import { MODEL_LABEL, noEvents, type QualityEvents, readQualityEvents, RUN_LABELS, type TaskEvents } from "./events.ts";

/** What tasks are grouped by. The first three are set when the work is listed, the rest by its sessions. */
export const DIMENSIONS = ["repository", "work_class", "risk", ...RUN_LABELS] as const;
export type Dimension = (typeof DIMENSIONS)[number];
type Labels = Record<Dimension, string>;

export const UNKNOWN = "unknown";

/** A half-open span of time, in epoch milliseconds. */
export interface Span {
  from: number;
  to: number;
}

export const within = (at: number | null | undefined, { from, to }: Span): boolean =>
  at !== null && at !== undefined && at >= from && at < to;

interface Merge {
  /** When the last change the task needs was first merged. */
  at: number;
  /** The merged heads are not the ones the evidence is for. */
  mismatch: boolean;
  /** Some merge did not say which head it merged. */
  unrecorded: boolean;
}

interface Merged {
  merge: Merge | null;
  /** Some changes are merged and some are not. */
  partly: boolean;
}

export interface QualityTask extends Merged {
  key: string;
  started: number;
  assigned: number | null;
  attempts: number[];
  /** The id was used before for other work, of which nothing here is counted. */
  reused: boolean;
  labels: Labels;
  outcome: OutcomeView;
  history: TaskHistory | undefined;
  verified: number | null;
  events: TaskEvents;
  sessions: number;
  /** Tokens of the task's own sessions, when every one of them has a record. */
  session_tokens: { total: number; whole: boolean } | null;
}

export interface Workspace {
  name: string;
  asOf: number;
  source: TaskSource;
  events: QualityEvents;
  /** Listed tasks the definition admits. */
  tasks: QualityTask[];
  /** Admitted exclusions by reason. */
  excluded: Record<string, number>;
  /** Tasks the inventory excludes for a reason the definition does not admit: they stay eligible. */
  refused: string[];
  /** Tasks something reported on that the inventory does not list, with when. */
  unlisted: Array<{ key: string; since: number; until: number; verified: boolean }>;
  /** Session starts that name no task, each session once at its first start. They name no workspace either. */
  unlinked: number[];
  /** Tasks only sessions name: no record says which workspace they belong to. */
  unplaced: Array<{ at: number }>;
}

/** The one value all of `values` agree on. */
function oneOf(values: ReadonlyArray<string | undefined>): string {
  const [first, ...rest] = new Set(
    values.flatMap((value) => (value === undefined || value === UNKNOWN ? [] : [value])),
  );
  if (first === undefined) return UNKNOWN;
  return rest.length > 0 ? "mixed" : first;
}

function safe(value: string | null): string {
  return value !== null && scrubSecrets(value).text === value ? value : UNKNOWN;
}

function labelsOf(config: LearnConfig, profile: TaskProfile, { runs }: TaskEvents): Labels {
  const risk = profile.risk ?? "";
  return {
    repository:
      profile.repository === null ? UNKNOWN : (reportKey(config, `repository:${profile.repository}`) ?? UNKNOWN),
    work_class: safe(profile.work_class),
    risk: Object.hasOwn(DEFINITION.risk_classes, risk) ? risk : UNKNOWN,
    agentkit_version: oneOf(runs.map((run) => run.agentkit_version)),
    runtime: oneOf(runs.map((run) => run.runtime)),
    harness: oneOf(runs.map((run) => run.harness)),
    [MODEL_LABEL]: oneOf(runs.map((run) => run[MODEL_LABEL])),
  };
}

/**
 * When the task was merged: once every change its outcome lines name, and that was not abandoned, has a
 * merge. A merge that names no change is of the whole task. Merging one change twice moves nothing.
 */
function mergeOf({ integrations }: TaskEvents, history: TaskHistory | undefined): Merged {
  const changes = history?.changes ?? [];
  const named = changes.filter(({ name }) => name !== "");
  const needed = named.length > 0 ? named : [{ name: null, head: null }];
  const heads = changes.flatMap(({ head }) => head ?? []);
  const merges = needed.map(({ name, head }) => {
    const first = integrations.find((row) => name === null || row.change === undefined || row.change === name);
    if (first === undefined) return null;
    const merged = first.head_sha?.toLowerCase();
    const expected = head === null ? heads : [head];
    return {
      at: first.time,
      mismatch: merged !== undefined && expected.length > 0 && !expected.includes(merged),
      unrecorded: merged === undefined,
    };
  });
  const done = merges.flatMap((merge) => merge ?? []);
  if (done.length < merges.length) return { merge: null, partly: done.length > 0 };
  return {
    merge: {
      at: Math.max(...done.map((merge) => merge.at)),
      mismatch: done.some((merge) => merge.mismatch),
      unrecorded: done.some((merge) => merge.unrecorded),
    },
    partly: false,
  };
}

/** What is left of the events of an id used again: only those of the latest work under it. */
function current(events: TaskEvents, after: number): TaskEvents {
  if (after === 0) return events;
  const own = <Row extends { time: number }>(rows: Row[]) => rows.filter((row) => row.time >= after);
  return {
    runs: own(events.runs),
    submissions: own(events.submissions),
    evaluations: own(events.evaluations),
    returns: own(events.returns),
    integrations: own(events.integrations),
    attention: own(events.attention),
    usage: own(events.usage),
    defects: events.defects.filter((defect) => defect.found >= after),
  };
}

/** Tokens per task as the sessions' own records give them, by the key the ledger reports. */
function sessionTokens(config: LearnConfig, others: readonly LearnConfig[], asOf: number) {
  const ledger = taskLedger(config, asOf, Math.floor(asOf / DAY_MS), { others });
  return new Map(
    (ledger?.rows ?? []).flatMap(({ task, tokens }) => {
      if (tokens === null) return [];
      const total = tokens.input_uncached + tokens.cache_read + (tokens.cache_write ?? 0) + tokens.output;
      return [[task, { total, whole: tokens.cache_write !== null }] as const];
    }),
  );
}

/** The span of everything reported on a task, or null when nothing was. */
function activity(events: TaskEvents | undefined, history: TaskHistory | undefined) {
  const { defects, ...rows } = events ?? noEvents();
  const times = [
    ...Object.values(rows).flatMap((list) => list.map((row) => row.time)),
    ...defects.map((defect) => defect.found),
    ...(history === undefined ? [] : [history.span.since, history.span.until]),
  ];
  return times.length === 0 ? null : { since: Math.min(...times), until: Math.max(...times) };
}

function sessionsOf(configs: readonly LearnConfig[], asOf: number) {
  const byTask = new Map<string, Map<string, number>>();
  for (const [install, config] of configs.entries())
    for (const { task, sid, ts } of exposuresOf(config)) {
      const at = Date.parse(ts ?? "");
      if (Number.isNaN(at) || at > asOf) continue;
      const key = task ?? "";
      const sessions = byTask.get(key) ?? new Map<string, number>();
      const session = `${install}:${sid ?? ts}`;
      sessions.set(session, Math.min(at, sessions.get(session) ?? at));
      byTask.set(key, sessions);
    }
  return byTask;
}

/** Everything known of `workspace` at `asOf`. Nothing of any other workspace is returned, or counted. */
export function readWorkspace(
  config: LearnConfig,
  others: readonly LearnConfig[],
  workspace: string,
  asOf: number,
): Workspace {
  const configs = [config, ...others];
  const source = readTaskSource(configs, asOf);
  const read = readQualityEvents(configs, workspace, asOf);
  // The statement about outcomes is of the other file, so it holds only while that one is whole.
  const events =
    source.outcomes.state === "read" && source.outcomes.malformed === 0
      ? read
      : { ...read, coverage: read.coverage.filter((span) => span.of !== "outcomes") };
  const sessions = sessionsOf(configs, asOf);
  const tokens = sessionTokens(config, others, asOf);
  const { inventory, outcomes } = source;
  const found: Workspace = {
    name: workspace,
    asOf,
    source,
    events,
    tasks: [],
    excluded: {},
    refused: [],
    unlisted: [],
    unlinked: [...(sessions.get("")?.values() ?? [])],
    unplaced: [],
  };
  for (const [key, profile] of inventory.profiles) {
    const listed = inventory.tasks.get(key);
    if (profile.workspace !== workspace || listed === undefined || listed.started > asOf) continue;
    const reason = inventory.excluded.get(key);
    if (DEFINITION.eligible_task.excluded_kinds.includes(listed.kind ?? "")) {
      found.excluded.kind = (found.excluded.kind ?? 0) + 1;
      continue;
    }
    if (reason !== undefined && Object.hasOwn(DEFINITION.exclusion_reasons, reason)) {
      found.excluded[reason] = (found.excluded[reason] ?? 0) + 1;
      continue;
    }
    if (reason !== undefined) found.refused.push(key);
    const history = outcomes.history.get(key);
    const own = current(events.byTask.get(key) ?? noEvents(), listed.after);
    found.tasks.push({
      key,
      started: listed.started,
      assigned: profile.assigned,
      attempts: profile.attempts,
      reused: listed.after > 0,
      labels: labelsOf(config, profile, own),
      outcome: history?.view ?? NO_OUTCOME,
      history,
      verified: history?.first_verified ?? null,
      ...mergeOf(own, history),
      events: own,
      sessions: [...(sessions.get(key)?.values() ?? [])].filter((at) => at >= listed.after).length,
      session_tokens: tokens.get(reportKey(config, key) ?? "") ?? null,
    });
  }
  const reported = new Set([
    ...[...outcomes.history].flatMap(([key, history]) => (history.workspace === workspace ? [key] : [])),
    ...events.byTask.keys(),
  ]);
  for (const key of reported) {
    if (inventory.profiles.has(key)) continue;
    const history = outcomes.history.get(key);
    const span = activity(events.byTask.get(key), history);
    if (span !== null) found.unlisted.push({ key, ...span, verified: (history?.first_verified ?? null) !== null });
  }
  for (const [key, starts] of sessions)
    if (key !== "" && !inventory.profiles.has(key) && !outcomes.history.has(key) && !events.byTask.has(key))
      found.unplaced.push({ at: Math.min(...starts.values()) });
  found.tasks.sort((a, b) => a.started - b.started || (a.key < b.key ? -1 : 1));
  return found;
}

/** Whether anything at all but the listing mentions the task. */
export function observed(task: QualityTask): boolean {
  return task.sessions > 0 || activity(task.events, task.history) !== null;
}

/** An accepted task whose merge is of the heads that were accepted. */
export function integratedAt({ merge, verified }: QualityTask): number | null {
  return merge === null || merge.mismatch || verified === null ? null : merge.at;
}

/** Still owed: started, and neither verified nor ended. */
export function outstanding(task: QualityTask): boolean {
  return !settled(task.outcome);
}
