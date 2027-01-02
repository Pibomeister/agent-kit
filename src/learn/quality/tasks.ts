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
  timestamp,
  settled,
  type TaskHistory,
  type TaskProfile,
  type TaskSource,
} from "../sources/task-outcomes.ts";
import { DEFINITION } from "./definition.ts";
import {
  covers,
  MODEL_LABEL,
  noEvents,
  type QualityEvents,
  readQualityEvents,
  RUN_LABELS,
  type TaskEvents,
} from "./events.ts";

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
  state: "established" | "uncertain" | "unaccepted";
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
  beforeStart: boolean;
  labels: Labels;
  outcome: OutcomeView;
  history: TaskHistory | undefined;
  acceptance: ReturnType<typeof firstAcceptance>;
  mergeKnown: boolean;
  events: TaskEvents;
  sessions: number;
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
  unlisted: Array<{ key: string; times: number[]; verified: number[] }>;
  /** Session starts that name no task, each session once at its first start. They name no workspace either. */
  unlinked: number[];
  /** Tasks only sessions name: no record says which workspace they belong to. */
  unplaced: Array<{ at: number }>;
}

/** The one value all of `values` agree on. */
function oneOf(values: ReadonlyArray<string | undefined>): string {
  if (values.some((value) => value === undefined || value === UNKNOWN)) return UNKNOWN;
  const [first, ...rest] = new Set(values);
  if (first === undefined) return UNKNOWN;
  return rest.length > 0 ? "mixed" : first;
}

function safe(value: string | null): string {
  return value !== null && scrubSecrets(value).text === value ? value : UNKNOWN;
}

function labelsOf(config: LearnConfig, profile: TaskProfile, events: TaskEvents, sessions: number): Labels {
  const runs = coversSessions({ attempts: profile.attempts, events, sessions }, events.runs) ? events.runs : [];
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

function firstAcceptance(history: TaskHistory | undefined, events: QualityEvents, started: number, asOf: number) {
  const at = history?.timeline.find((row) => row.state === "verified")?.time ?? null;
  if (!covers(events, "outcomes", started, at === null ? asOf : at + 1)) return { state: "uncertain" as const, at };
  return at === null ? { state: "none" as const, at } : { state: "established" as const, at };
}

function atCutoff(
  history: TaskHistory | undefined,
  merge: Merge | null,
  events: QualityEvents,
  started: number,
  asOf: number,
) {
  return {
    outcome: history && covers(events, "outcomes", started, asOf) ? history.view : NO_OUTCOME,
    mergeKnown: merge === null ? covers(events, "integrations", started, asOf) : merge.state !== "uncertain",
  };
}

export function verifiedAt({ acceptance }: QualityTask) {
  return acceptance.state === "established" ? acceptance.at : null;
}

/**
 * When the task was merged: once every change its outcome lines name, and that was not abandoned, has a
 * merge. A merge that names no change is of the whole task. Merging one change twice moves nothing.
 */
function mergeOf(
  { integrations }: TaskEvents,
  history: TaskHistory | undefined,
  events: QualityEvents,
  started: number,
): Merged {
  const timeline = history?.timeline ?? [];
  const standing = (at: number) => timeline.findLast(({ time }) => time <= at);
  let partly = false;
  if (integrations.length === 0) return { merge: null, partly: false };
  const instants = new Set([...integrations, ...timeline].map((row) => row.time));
  for (const at of [...instants].toSorted((a, b) => a - b)) {
    const current = standing(at);
    const needed = current?.changes.length ? current.changes : [""];
    const done = needed.flatMap((name) => {
      const first = integrations.find(
        (row) => row.time <= at && (name === "" || row.change === undefined || row.change === name),
      );
      if (!first) return [];
      const key = first.change ?? name;
      const check = standing(first.time)?.heads.get(key);
      const head = first.head_sha?.toLowerCase();
      return [
        {
          mismatch: head !== undefined && (check?.head !== head || current?.heads.get(key)?.head !== head),
          unrecorded: first.head_sha === undefined,
          uncertain: !covers(events, "outcomes", check?.since ?? started, at + 1),
        },
      ];
    });
    if (done.length === needed.length)
      return {
        merge: {
          at,
          state: done.some((row) => row.uncertain || row.unrecorded)
            ? "uncertain"
            : current?.state !== "verified" || done.some((row) => row.mismatch)
              ? "unaccepted"
              : "established",
          unrecorded: done.some((row) => row.unrecorded),
        },
        partly: false,
      };
    partly = done.length > 0;
  }
  return { merge: null, partly };
}

function sinceStart(events: TaskEvents, started: number): TaskEvents {
  const own = <Row extends { time: number }>(rows: Row[]) => rows.filter((row) => row.time >= started);
  return {
    runs: own(events.runs),
    submissions: own(events.submissions),
    evaluations: own(events.evaluations),
    returns: own(events.returns),
    integrations: own(events.integrations),
    attention: own(events.attention),
    usage: own(events.usage),
    defects: events.defects.filter((defect) => defect.found >= started),
  };
}

function activity(
  events: TaskEvents | undefined,
  history: TaskHistory | undefined,
  references: readonly number[] = [],
) {
  const { defects, ...rows } = events ?? noEvents();
  return [
    ...references,
    ...Object.values(rows).flatMap((list) => list.map((row) => row.time)),
    ...defects.flatMap((defect) => [defect.found, ...defect.times]),
    ...(history?.timeline.map(({ time }) => time) ?? []),
  ];
}

export function attemptsSeen({ events }: Pick<QualityTask, "events">): number[] {
  const rows = [...events.runs, ...events.submissions, ...events.evaluations, ...events.usage];
  return [...new Set(rows.flatMap((row) => row.attempt ?? []))].toSorted((a, b) => a - b);
}

export function coversSessions(
  task: Pick<QualityTask, "attempts" | "events" | "sessions">,
  rows: readonly { attempt?: number }[],
): boolean {
  if (rows.length < task.sessions) return false;
  const required = new Map<number | undefined, number>();
  for (const run of task.events.runs) required.set(run.attempt, (required.get(run.attempt) ?? 0) + 1);
  for (const attempt of [...task.attempts, ...attemptsSeen(task)]) if (!required.has(attempt)) required.set(attempt, 1);
  const recorded = Map.groupBy(rows, (row) => row.attempt);
  return [...required].every(([attempt, count]) => (recorded.get(attempt)?.length ?? 0) >= count);
}

function sessionsOf(configs: readonly LearnConfig[], asOf: number) {
  const byTask = new Map<string, Map<string, number>>();
  for (const [install, config] of configs.entries())
    for (const { task, sid, ts } of exposuresOf(config)) {
      const at = timestamp(ts ?? "");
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
  const source = readTaskSource(configs, asOf, workspace);
  const coverage: TaskSource["inventory"]["coverage"] = [];
  for (const span of source.inventory.coverage.toSorted((a, b) => a.since - b.since)) {
    const previous = coverage.at(-1);
    if (previous && span.since <= previous.until) previous.until = Math.max(previous.until, span.until);
    else coverage.push(span);
  }
  source.inventory.coverage = coverage;
  const read = readQualityEvents(configs, workspace, asOf);
  // The statement about outcomes is of the other file, so it holds only while that one is whole.
  const events =
    source.outcomes.state === "read" && source.outcomes.malformed === 0
      ? read
      : { ...read, coverage: read.coverage.filter((span) => span.of !== "outcomes") };
  const sessions = sessionsOf(configs, asOf);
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
  const references = new Map(
    [...inventory.orphanAttempts].map(([key, attempts]) => [key, attempts.map(({ at }) => at)]),
  );
  for (const [origin, rows] of events.byTask) {
    const listed = inventory.tasks.get(origin);
    const own = listed ? sinceStart(rows, listed.started) : rows;
    const profile = inventory.profiles.get(origin);
    if (profile && listed && activity(rows, undefined).some((at) => at < listed.started)) profile.beforeStart = true;
    events.byTask.set(origin, own);
    for (const defect of own.defects)
      defect.corrective = defect.corrective.filter((key) => {
        const target = inventory.tasks.get(key);
        if (target) return defect.correctedAt >= target.after;
        references.set(key, [...(references.get(key) ?? []), defect.correctedAt]);
        return false;
      });
  }
  for (const [key, profile] of inventory.profiles) {
    const listed = inventory.tasks.get(key);
    if (profile.workspace !== workspace || listed === undefined) continue;
    const reason = inventory.excluded.get(key);
    const disputed = profile.conflicts.some((field) => field === "kind" || field === "reason");
    if (!disputed && DEFINITION.eligible_task.excluded_kinds.includes(listed.kind ?? "")) {
      found.excluded.kind = (found.excluded.kind ?? 0) + 1;
      continue;
    }
    const history = outcomes.history.get(key);
    const own = events.byTask.get(key) ?? noEvents();
    const starts = [...(sessions.get(key)?.values() ?? [])];
    const sessionCount = starts.filter((at) => at >= listed.started).length;
    if (starts.length !== sessionCount) profile.beforeStart = true;
    const attempted =
      profile.attempts.length > 0 ||
      sessionCount > 0 ||
      [own.runs, own.submissions, own.evaluations, own.usage, own.integrations, own.returns].some(
        (rows) => rows.length > 0,
      ) ||
      history?.timeline.some(({ state }) => state !== "abandoned" && state !== "pending");
    if (
      !disputed &&
      reason !== undefined &&
      Object.hasOwn(DEFINITION.exclusion_reasons, reason) &&
      !(reason === "withdrawn" && attempted)
    ) {
      found.excluded[reason] = (found.excluded[reason] ?? 0) + 1;
      continue;
    }
    if (reason !== undefined) found.refused.push(key);
    const merged = mergeOf(own, history, events, listed.started);
    found.tasks.push({
      key,
      started: listed.started,
      assigned: profile.assigned,
      attempts: profile.attempts,
      reused: listed.after > 0,
      beforeStart: profile.beforeStart,
      labels: labelsOf(config, profile, own, sessionCount),
      ...atCutoff(history, merged.merge, events, listed.started, asOf),
      history,
      acceptance: firstAcceptance(history, events, listed.started, asOf),
      ...merged,
      events: own,
      sessions: sessionCount,
    });
  }
  const reported = new Set([
    ...references.keys(),
    ...[...outcomes.history].flatMap(([key, history]) => (history.workspace === workspace ? [key] : [])),
    ...events.byTask.keys(),
  ]);
  for (const key of reported) {
    if (inventory.profiles.has(key)) continue;
    const history = outcomes.history.get(key);
    const times = activity(events.byTask.get(key), history, references.get(key));
    times.push(...(sessions.get(key)?.values() ?? []));
    const verified = history?.timeline.filter((instant) => instant.state === "verified").map(({ time }) => time) ?? [];
    found.unlisted.push({ key, times, verified });
  }
  for (const [key, starts] of sessions)
    if (key !== "" && !inventory.profiles.has(key) && !outcomes.history.has(key) && !reported.has(key))
      found.unplaced.push({ at: Math.min(...starts.values()) });
  found.tasks = found.tasks.toSorted((a, b) => a.started - b.started || (a.key < b.key ? -1 : 1));
  return found;
}

/** Whether anything at all but the listing mentions the task. */
export function observed(task: QualityTask): boolean {
  return task.sessions > 0 || activity(task.events, task.history).length > 0;
}

export function integratedAt({ merge }: QualityTask): number | null {
  return merge?.state === "established" ? merge.at : null;
}

/** Still owed: started, and neither verified nor ended. */
export function outstanding(task: QualityTask): boolean {
  return !settled(task.outcome);
}
