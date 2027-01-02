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
  beforeStart,
  covers,
  coversThrough,
  MODEL_LABEL,
  noEvents,
  type QualityEvents,
  readQualityEvents,
  RUN_LABELS,
  type TaskEvents,
} from "./events.ts";
import { mergeMatched, namedBy, standingAt } from "./evidence.ts";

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
  unresolved: number[];
  /** Some changes are merged and some are not. */
  partly: boolean;
}

export interface QualityTask extends Merged {
  key: string;
  started: number;
  assigned: number | null;
  attempts: number[];
  attempted: boolean;
  attemptStarts: Array<{ attempt: number; time: number }>;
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
  excluded: Array<{ started: number; reason: string }>;
  /** Tasks the inventory excludes for a reason the definition does not admit: they stay eligible. */
  refused: string[];
  /** Tasks something reported on that the inventory does not list, with when. */
  unlisted: Array<{ key: string; times: number[]; verified: number[] }>;
  /** Session starts that name no task, each session once at its first start. They name no workspace either. */
  unlinked: number[];
  /** Tasks only sessions name: no record says which workspace they belong to. */
  unplaced: Array<{ at: number }>;
  /** When each listed task whose id names no workspace was first listed; -Infinity where its lines give no time. */
  unassignable: number[];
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

/** Every course the outcomes of the task may have taken, the one it is reported under first. */
function coursesOf(history: TaskHistory): TaskHistory[] {
  return [history, ...history.alternatives.map((timeline) => ({ ...history, timeline }))];
}

function firstAcceptance(history: TaskHistory | undefined, events: QualityEvents, started: number, asOf: number) {
  const dates = new Set(
    history
      ? coursesOf(history).map(({ timeline }) => timeline.find((row) => row.state === "verified")?.time ?? null)
      : [null],
  );
  const [at = null] = dates;
  const since = history?.unfollowed ?? Infinity;
  const open = since < Infinity && (at ?? Infinity) >= since;
  if (dates.size > 1 || open) {
    const later = open ? (history?.timeline.flatMap(({ time }) => (time >= since ? [time] : [])) ?? []) : [];
    const possible = [...new Set([...[...dates].flatMap((date) => date ?? []), ...later])].toSorted((a, b) => a - b);
    return { state: "uncertain" as const, at: possible[0] ?? null, possible };
  }
  const possible = at === null ? [] : [at];
  const known =
    at === null ? covers(events, "outcomes", started, asOf) : coversThrough(events, "outcomes", started, at);
  if (!known) return { state: "uncertain" as const, at, possible };
  return at === null ? { state: "none" as const, at, possible } : { state: "established" as const, at, possible };
}

function atCutoff(
  history: TaskHistory | undefined,
  merge: Merge | null,
  events: QualityEvents,
  started: number,
  asOf: number,
) {
  // Where the possible orders leave different states, how the task stands is not known. What else was said is.
  const said: OutcomeView = { ...(history?.view ?? NO_OUTCOME) };
  if (history?.settled === false) Object.assign(said, NO_OUTCOME);
  if (history?.reworkOpen) delete said.rework;
  return {
    outcome: covers(events, "outcomes", started, asOf) ? said : NO_OUTCOME,
    mergeKnown: merge === null ? covers(events, "integrations", started, asOf) : merge.state !== "uncertain",
  };
}

export function verifiedAt({ acceptance }: QualityTask) {
  return acceptance.state === "established" ? acceptance.at : null;
}

/** When the task was merged, if that is the same whatever course its outcomes took. */
function mergeOf(own: TaskEvents, history: TaskHistory | undefined, events: QualityEvents, started: number): Merged {
  const courses = history ? coursesOf(history) : [undefined];
  const found = new Map(
    courses.map((course) => mergeIn(own, course, events, started)).map((one) => [JSON.stringify(one), one]),
  );
  const [merged = { merge: null, partly: false, unresolved: [] }, ...others] = found.values();
  const since = history?.unfollowed ?? Infinity;
  const ends = history?.timeline.filter((row) => row.abandoned) ?? [];
  // Orders that were not followed may complete the task at any later merge or abandonment.
  const open =
    own.integrations.length > 0 && since < Infinity && (merged.merge?.at ?? Infinity) >= since
      ? [...own.integrations, ...ends].flatMap(({ time }) => (time >= since ? [time] : []))
      : [];
  if (others.length === 0 && open.length === 0) return merged;
  const all = [merged, ...others];
  const dates = new Set([
    ...open,
    ...all.flatMap(({ merge, unresolved }) => [...unresolved, ...(merge ? [merge.at] : [])]),
  ]);
  const unresolved = [...dates].toSorted((a, b) => a - b);
  const [at] = unresolved;
  // The courses differ only in whether some changes are merged, and none completes the task.
  if (at === undefined) return { merge: null, partly: all.every(({ partly }) => partly), unresolved };
  return {
    merge: { at, state: "uncertain", unrecorded: all.some(({ merge }) => merge?.unrecorded === true) },
    partly: false,
    unresolved,
  };
}

/**
 * When the task was merged, by one course of its outcomes: once every change its outcome lines name, and that was not abandoned, has a
 * merge. A merge that names no change is of the whole task. Merging one change twice moves nothing.
 */
function mergeIn(own: TaskEvents, history: TaskHistory | undefined, events: QualityEvents, started: number): Merged {
  const { integrations } = own;
  const timeline = history?.timeline ?? [];
  let partly = false;
  let merge: Merge | null = null;
  const unresolved: number[] = [];
  const instants = new Set([...integrations, ...timeline.filter((row) => row.abandoned)].map((row) => row.time));
  for (const at of [...instants].toSorted((a, b) => a - b)) {
    const current = standingAt(history, at);
    const apart = current?.apart === true;
    const needed = current?.changes.length ? [...current.changes, ...(apart ? [""] : [])] : [""];
    const done = needed.flatMap((name) => {
      const merges = integrations.filter(
        (row) =>
          row.time <= at &&
          (row.change === undefined ||
            row.change === name ||
            (name === "" && (!apart || row.head_sha?.toLowerCase() === current?.heads.get("")))),
      );
      const [first] = merges;
      if (!first) return [];
      // Nothing orders the merges of one instant, so they decide together or not at all.
      const mismatches = merges
        .filter((row) => row.time === first.time && row.head_sha !== undefined)
        .map((row) => {
          const key = row.change ?? name;
          const head = row.head_sha?.toLowerCase();
          // One that is of several changes counts for none of them unless it matches them all.
          const matched = mergeMatched({ events: own, history }, row);
          if (!matched.named || !matched.head) return true;
          return standingAt(history, row.time)?.heads.get(key) !== head || current?.heads.get(key) !== head;
        });
      return [
        {
          mismatch: mismatches.includes(true),
          contested: mismatches.includes(true) && mismatches.includes(false),
          unrecorded: merges.some((row) => row.time === first.time && row.head_sha === undefined),
        },
      ];
    });
    const complete = done.length === needed.length;
    partly = done.length > 0 && !complete;
    const mergesCovered = coversThrough(events, "integrations", started, at);
    const outcomesCovered = coversThrough(events, "outcomes", started, at);
    const unrecorded = done.some((row) => row.unrecorded);
    const contested = done.some((row) => row.contested);
    // Work under no name may be one of the named changes or not, so without a merge of its own nothing is settled.
    const withheld = apart && !complete && done.length === needed.length - 1;
    if (!mergesCovered || !outcomesCovered || withheld || (complete && (unrecorded || contested))) {
      if (!mergesCovered || integrations.some((row) => row.time <= at)) {
        unresolved.push(at);
        merge ??= { at, state: "uncertain", unrecorded };
      }
      continue;
    }
    if (complete && merge === null) {
      const accepted = current?.state === "verified" && done.every((row) => !row.mismatch);
      merge = { at, state: accepted ? "established" : "unaccepted", unrecorded };
      break;
    }
  }
  // A merge under a name the outcomes never used may be of a change the task still seems to wait for.
  const [stray, ...others] = merge === null ? integrations.filter((row) => unnamed(history, row)) : [];
  if (stray) {
    unresolved.push(stray.time, ...others.map((row) => row.time));
    merge = { at: stray.time, state: "uncertain", unrecorded: false };
  }
  return { merge, partly: merge === null && partly, unresolved };
}

/** Whether, when it was merged, the outcomes had named the changes of the task, and not this one. */
function unnamed(history: TaskHistory | undefined, { change, time }: TaskEvents["integrations"][number]): boolean {
  const names = namedBy(history, time);
  return change !== undefined && names.size > 0 && !names.has(change);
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

function sessionsOf(configs: readonly LearnConfig[], asOf: number, inventory: TaskSource["inventory"]) {
  const byTask = new Map<string, Map<string, number>>();
  for (const [install, config] of configs.entries())
    for (const { task, sid, ts } of exposuresOf(config)) {
      const at = timestamp(ts ?? "");
      if (Number.isNaN(at) || at > asOf) continue;
      const key = task ?? "";
      if (beforeStart(inventory, key, at)) continue;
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
  const read = readQualityEvents(configs, workspace, asOf, source.inventory);
  // The statement about outcomes is of the other file, so it holds only while that one is whole.
  const events =
    source.outcomes.state === "read" && source.outcomes.malformed === 0
      ? read
      : { ...read, coverage: read.coverage.filter((span) => span.of !== "outcomes") };
  const sessions = sessionsOf(configs, asOf, source.inventory);
  const { inventory, outcomes } = source;
  const found: Workspace = {
    name: workspace,
    asOf,
    source,
    events,
    tasks: [],
    excluded: [],
    refused: [],
    unlisted: [],
    unlinked: [...(sessions.get("")?.values() ?? [])],
    unplaced: [],
    unassignable: [...inventory.unassignable.values()],
  };
  const references = new Map(
    [...inventory.orphanAttempts].map(([key, attempts]) => [key, attempts.map(({ at }) => at)]),
  );
  for (const own of events.byTask.values()) {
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
    const disputed = profile.conflicts.includes("kind");
    if (!disputed && DEFINITION.eligible_task.excluded_kinds.includes(listed.kind ?? "")) {
      found.excluded.push({ started: listed.started, reason: "kind" });
      continue;
    }
    const history = outcomes.history.get(key);
    const own = events.byTask.get(key) ?? noEvents();
    const sessionCount = sessions.get(key)?.size ?? 0;
    const attempted =
      profile.attempts.length > 0 ||
      sessionCount > 0 ||
      [own.runs, own.submissions, own.evaluations, own.usage, own.integrations, own.returns].some(
        (rows) => rows.length > 0,
      ) ||
      history?.view.rework === true ||
      (history?.view.review_rounds ?? 0) > 0 ||
      history?.timeline.some(({ state }) => state !== "abandoned" && state !== "pending") === true;
    if (
      !disputed &&
      reason !== undefined &&
      Object.hasOwn(DEFINITION.exclusion_reasons, reason) &&
      !(reason === "withdrawn" && attempted)
    ) {
      found.excluded.push({ started: listed.started, reason });
      continue;
    }
    if (reason !== undefined) found.refused.push(key);
    const merged = mergeOf(own, history, events, listed.started);
    found.tasks.push({
      key,
      started: listed.started,
      assigned: profile.assigned,
      attempts: profile.attempts,
      attempted,
      attemptStarts: profile.attemptStarts ?? [],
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
