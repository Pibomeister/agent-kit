/**
 * The measures of spec section 7 over a set of tasks. Every figure says what it was computed from: its
 * numerator and denominator, its window, its sources, how many tasks it rests on and how many it lacks.
 *
 * Silence is never read as zero. A count of events that did not happen (no defect, no return, nothing
 * verified that day) needs a `coverage` line that says such events were all written down. While something
 * that could raise a figure is missing, `value` is null and `lower_bound` says what is already certain.
 */
import { utc } from "../sources/task-outcomes.ts";
import { dayOf, daysBetween, DEFINITION, MATURITY_MS, percentileOf, startOfDay } from "./definition.ts";
import {
  compatible,
  type Covered,
  covers,
  type Defect,
  establishedSubmission,
  type QualityEvents,
  SEVERITIES,
  type Severity,
  type TaskEvents,
} from "./events.ts";
import { returnLost } from "./evidence.ts";
import {
  coversSessions,
  integratedAt,
  verifiedAt,
  outstanding,
  type QualityTask,
  type Span,
  UNKNOWN,
  within,
  type Workspace,
} from "./tasks.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

type Source = "work-inventory" | "task-outcomes" | "quality-events";

export interface Figure {
  numerator: number | null;
  denominator: number | null;
  /** Null while unknown. */
  value: number | null;
  /** What the figure is at least, while something missing could only raise it. */
  lower_bound: number | null;
  unit: string;
  window: { from: string; to: string };
  source: Source[];
  /** Tasks, or days, the figure rests on. */
  sample_size: number;
  /** Tasks, or days, that belong in the figure and have no record that decides them. */
  missing: number;
}

interface Scope {
  window: Span;
  asOf: number;
  events: QualityEvents;
  /** The work inventory is known to list every task of the window. */
  listed: boolean;
}

/** A count of what was recorded; nothing recorded is zero only when it is certain that nothing was lost. */
const counted = (count: number, certain: boolean) => (count === 0 && !certain ? null : count);

const rounded = (value: number) => Math.round(value * 10_000) / 10_000;
/** As `rounded`, and never above `value`: a bound has to hold. */
const roundedDown = (value: number) =>
  rounded(value) <= value ? rounded(value) : Math.max(0, rounded(value - 0.0001));
const ratio = (part: number | null, whole: number | null) =>
  part === null || whole === null || whole === 0 ? null : rounded(part / whole);
const sum = (values: readonly number[]) => values.reduce((all, value) => all + value, 0);
const hours = (ms: number | null) => (ms === null ? null : rounded(ms / HOUR_MS));

interface Parts {
  numerator: number | null;
  denominator: number | null;
  unit: string;
  source: Source[];
  sample: number;
  missing: number;
  /** The missing ones are left out of the denominator, so they bound nothing. */
  apart?: boolean;
  incompleteDenominator?: boolean;
}

function figure({ window, listed }: Scope, parts: Parts): Figure {
  const { numerator, denominator, unit, source, sample, missing, apart = false } = parts;
  const rate = parts.incompleteDenominator ? null : ratio(numerator, denominator);
  return {
    numerator: numerator === null ? null : rounded(numerator),
    denominator,
    value: missing === 0 || apart ? rate : null,
    lower_bound:
      !listed || missing === 0 || apart || rate === null || numerator === null || !denominator
        ? null
        : Math.floor((numerator / denominator) * 10000) / 10000,
    unit,
    window: { from: utc(window.from), to: utc(window.to) },
    source,
    sample_size: sample,
    missing,
  };
}

interface Day {
  day: string;
  /** Null when nothing was recorded and nobody says everything was. */
  verified: number | null;
  integrated: number | null;
}

/**
 * One sort of event per calendar day: a day nobody vouches for is unknown when it is empty. No day is
 * vouched for while the inventory is not whole, because work nobody listed is in no count here.
 */
function perDay(scope: Scope, of: Covered, times: readonly number[], unresolved = new Set<string>()) {
  const counts = new Map<string, number>();
  for (const at of times) counts.set(dayOf(at), (counts.get(dayOf(at)) ?? 0) + 1);
  const days = daysBetween(dayOf(scope.window.from), dayOf(scope.window.to));
  const starts = [...days.map((day) => startOfDay(day) ?? scope.window.to), scope.window.to];
  const sources: Covered[] = of === "integrations" ? ["integrations", "outcomes"] : [of];
  const watched = days.map(
    (day, index) =>
      !unresolved.has(day) &&
      sources.every((source) =>
        covers(scope.events, source, starts[index] ?? scope.window.from, starts[index + 1] ?? scope.window.to),
      ),
  );
  const whole = watched.map((covered) => covered && scope.listed);
  const missing = whole.filter((covered) => !covered).length;
  return {
    /** Every such event of the listed work is known, whether or not all the work is listed. */
    watched: !watched.includes(false),
    days: days.map((day, index) => ({
      day,
      count: unresolved.has(day) ? null : (counts.get(day) ?? (whole[index] === true ? 0 : null)),
    })),
    figure: figure(scope, {
      numerator: times.length === 0 && missing === days.length ? null : times.length,
      denominator: days.length,
      unit: "tasks per day",
      source: of === "outcomes" ? ["task-outcomes", "quality-events"] : ["quality-events", "task-outcomes"],
      sample: days.length - missing,
      missing,
    }),
  };
}

interface Ages {
  tasks: number | null;
  median_hours: number | null;
  p95_hours: number | null;
  max_hours: number | null;
}

function ages(values: readonly number[], certain: boolean): Ages {
  if (!certain) return { tasks: null, median_hours: null, p95_hours: null, max_hours: null };
  return {
    tasks: values.length,
    median_hours: hours(percentileOf(values, 50)),
    p95_hours: hours(percentileOf(values, 95)),
    max_hours: hours(percentileOf(values, 100)),
  };
}

function inBacklog(task: QualityTask, window: Span) {
  return (
    (task.outcome.state === "verified" || task.outcome.state === "missing") &&
    (task.merge === null || task.merge.state === "uncertain") &&
    task.started < window.to &&
    (task.acceptance.state === "uncertain" || (task.acceptance.at ?? window.to) < window.to)
  );
}

function volume(tasks: readonly QualityTask[], repairs: ReadonlySet<string> | null, scope: Scope) {
  const { window, asOf } = scope;
  const verified = tasks.filter((task) => within(verifiedAt(task), window));
  const uncertain = tasks.filter(
    ({ acceptance }) => acceptance.state === "uncertain" && acceptance.possible.some((at) => within(at, window)),
  );
  const unresolved = tasks.filter((task) => task.unresolved.some((at) => within(at, window)));
  const accepted = perDay(
    scope,
    "outcomes",
    verified.flatMap((task) => verifiedAt(task) ?? []),
    new Set(uncertain.flatMap(({ acceptance }) => acceptance.possible.map(dayOf))),
  );
  const integrated = perDay(
    scope,
    "integrations",
    tasks.flatMap((task) => {
      const at = integratedAt(task);
      return at !== null && within(at, window) ? [at] : [];
    }),
    new Set(unresolved.flatMap((task) => task.unresolved.map(dayOf))),
  );
  const possible = tasks.filter((task) => inBacklog(task, window));
  const waiting = possible.filter((task) => (task.acceptance.at ?? window.to) < window.to);
  const complete = possible.every(
    (task) =>
      (task.acceptance.at ?? window.to) < window.to || covers(scope.events, "outcomes", task.started, window.to),
  );
  const known = waiting.filter(
    (task) => task.outcome.state === "verified" && task.mergeKnown && verifiedAt(task) !== null,
  );
  return {
    days: accepted.days.map(({ day, count }, index): Day => ({
      day,
      verified: count,
      integrated: integrated.days[index]?.count ?? null,
    })),
    verified: {
      ...accepted.figure,
      /** Verified tasks that repair a recorded defect: new work, and also the cost of old work. */
      corrective: repairs === null || !scope.listed ? null : verified.filter((task) => repairs.has(task.key)).length,
    },
    mergesWatched: integrated.watched,
    integrated: {
      ...integrated.figure,
      unresolved: unresolved.length,
      /** Merged in the window without being accepted at the merged head. In no other figure. */
      unaccepted: counted(
        tasks.filter((task) => within(task.merge?.at, window) && task.merge?.state === "unaccepted").length,
        integrated.figure.missing === 0,
      ),
    },
    /** Verified and not merged, by how long ago it was verified. */
    backlog: {
      ...ages(
        known.map((task) => asOf - (verifiedAt(task) ?? asOf)),
        scope.listed && complete && waiting.length === known.length,
      ),
      /** Verified, no merge recorded, and nobody says every merge was. */
      unknown: waiting.length - known.length,
    },
  };
}

const worst = (found: readonly Defect[]): Severity | "unrated" =>
  SEVERITIES.find((severity) => found.some((defect) => defect.severity === severity)) ?? "unrated";

function bySeverity(values: ReadonlyArray<Severity | "unrated">): Record<Severity | "unrated", number> {
  const count = (severity: Severity | "unrated") => values.filter((value) => value === severity).length;
  return { P0: count("P0"), P1: count("P1"), P2: count("P2"), P3: count("P3"), unrated: count("unrated") };
}

export function defectsCovered(task: QualityTask, scope: Pick<Scope, "events" | "asOf">) {
  const at = integratedAt(task);
  return at !== null && covers(scope.events, "defects", at, scope.asOf);
}

/** The confirmed defects `task` caused that appeared within the horizon after its merge. */
export function escaped(task: QualityTask): Defect[] {
  const merged = integratedAt(task);
  if (merged === null) return [];
  return task.events.defects.filter(
    ({ status, attributable, found }) =>
      status === "confirmed" && attributable === true && within(found, { from: merged, to: merged + MATURITY_MS }),
  );
}

const mayCredit = (found: readonly Defect[]) =>
  found.some((one) => one.corrective.length > 0 && one.status !== "dismissed" && one.attributable !== false);

/**
 * The tasks that repair a defect of accepted work; null while a merge or an update nobody vouches for, or
 * an origin nobody listed, could add one.
 */
export function repairsIn({ tasks, unlisted, events, asOf }: Workspace): ReadonlySet<string> | null {
  const open = tasks.some((task) => {
    const at = integratedAt(task);
    if (at !== null) return !defectsCovered(task, { events, asOf });
    return !task.mergeKnown && (mayCredit(task.events.defects) || !covers(events, "defects", task.started, asOf));
  });
  if (open || unlisted.some(({ key }) => mayCredit(events.byTask.get(key)?.defects ?? []))) return null;
  return new Set(tasks.flatMap((task) => escaped(task).flatMap((defect) => defect.corrective)));
}

/** Whether a defect of the horizon is still to be confirmed or attributed, so the task may yet prove affected. */
function undecided(task: QualityTask, merged: number): boolean {
  return task.events.defects.some(
    ({ status, attributable, found }) =>
      (status === null || status === "reported"
        ? attributable !== false
        : status === "confirmed" && attributable === null) && within(found, { from: merged, to: merged + MATURITY_MS }),
  );
}

export function matureAt(at: number, asOf: number): boolean {
  return at + MATURITY_MS <= asOf;
}

/** Mature tasks with a defect over all mature tasks; each task once, however many defects it has. */
function defects(tasks: readonly QualityTask[], scope: Scope, watched: boolean) {
  const complete = watched && scope.listed;
  const merged = tasks.flatMap((task) => {
    const at = integratedAt(task);
    return at !== null && within(at, scope.window) ? [{ task, at }] : [];
  });
  const mature = merged.filter(({ at }) => matureAt(at, scope.asOf));
  const unresolved = tasks.filter((task) =>
    task.unresolved.some((at) => within(at, scope.window) && matureAt(at, scope.asOf)),
  ).length;
  const affected = mature.filter(({ task }) => escaped(task).length > 0);
  const incomplete = mature.filter(({ task, at }) => undecided(task, at) || !defectsCovered(task, scope));
  const silent = incomplete.filter(({ task }) => escaped(task).length === 0);
  const incidents = mature.flatMap(({ task }) => escaped(task));
  // With no inventory there is no task to have a defect, which is not the same as no defect.
  const certain = complete && incomplete.length === 0;
  const followed =
    watched && (scope.listed || merged.length > 0) && merged.every(({ task }) => defectsCovered(task, scope));
  // A breakdown has zeros in it, so it is given only when no merge or update could still change them.
  const breakdown = (values: ReadonlyArray<Severity | "unrated">) =>
    !watched || incomplete.length > 0 || (values.length === 0 && !certain) ? null : bySeverity(values);
  const production = incidents.filter((defect) => defect.production).length;
  const all = merged.flatMap(({ task, at }) => task.events.defects.map((defect) => ({ defect, at })));
  const confirmed = all.filter(({ defect }) => defect.status === "confirmed");
  return {
    ...figure(scope, {
      numerator: mature.length === silent.length && (!complete || silent.length > 0) ? null : affected.length,
      denominator: mature.length,
      incompleteDenominator: !complete,
      unit: "share of mature integrated tasks",
      source: ["quality-events", "task-outcomes"],
      sample: mature.length - silent.length,
      missing: silent.length + unresolved,
    }),
    unresolved_integrations: unresolved,
    /** Tasks by the worst defect of each. */
    affected_by_severity: breakdown(affected.map(({ task }) => worst(escaped(task)))),
    incidents_complete: certain,
    incidents: {
      total: incomplete.length ? null : counted(incidents.length, certain),
      by_severity: breakdown(incidents.map((defect) => defect.severity ?? "unrated")),
      production:
        !watched || incomplete.length > 0 || incidents.some((defect) => defect.production === null)
          ? null
          : counted(production, certain),
    },
    /** Merged less than the horizon ago: reported, and in no rate yet. */
    immature: {
      tasks: counted(merged.length - mature.length, complete),
      affected: counted(
        merged.filter(({ task, at }) => !matureAt(at, scope.asOf) && escaped(task).length > 0).length,
        followed,
      ),
    },
    /** Defects of these tasks that the rate leaves out, and why. */
    left_out: followed
      ? {
          unconfirmed: all.filter(({ defect }) => defect.status === "reported").length,
          dismissed: all.filter(({ defect }) => defect.status === "dismissed").length,
          unattributed: confirmed.filter(({ defect }) => defect.attributable !== true).length,
          before_merge: confirmed.filter(({ defect, at }) => defect.attributable === true && defect.found < at).length,
          after_horizon: confirmed.filter(
            ({ defect, at }) => defect.attributable === true && defect.found >= at + MATURITY_MS,
          ).length,
        }
      : null,
  };
}

export function firstSubmission({ events, history, outcome, attempted, attemptStarts }: QualityTask) {
  const end = history?.timeline.find(
    ({ state, rework }) => (outcome.rework && rework) || ["claimed", "verified", "failed"].includes(state),
  );
  const evidence = Math.min(
    events.evaluations[0]?.time ?? Infinity,
    events.returns[0]?.time ?? Infinity,
    end?.time ?? Infinity,
  );
  const submittedAt = events.submissions[0]?.time ?? Infinity;
  const records = [...attemptStarts, ...events.runs, ...events.submissions, ...events.evaluations, ...events.usage];
  // Attempts count from 1, so a higher number is a retry even when no record of the first has one.
  const retry = Math.min(...records.flatMap((row) => ((row.attempt ?? 1) > 1 ? [row.time] : [])));
  const feedback = events.evaluations[0]?.time ?? Infinity;
  const resubmitted = events.submissions.find((row) => row.time > submittedAt && row.time >= feedback)?.time;
  const boundary = Math.min(events.returns[0]?.time ?? Infinity, retry, resubmitted ?? Infinity);
  const lost = submittedAt === Infinity ? attempted && outcome.state === "missing" : submittedAt >= boundary;
  return {
    time: Math.min(submittedAt, evidence),
    missing: evidence < submittedAt || lost,
    boundary,
    attemptAt: Math.min(...records.flatMap((row) => ((row.attempt ?? 1) === 1 ? [row.time] : []))),
    /** Someone acted on a verdict, or work went on to a retry: the first verdict is no longer awaited. */
    closed:
      retry < Infinity || resubmitted !== undefined || events.returns.some(({ reason }) => reason === "corrective"),
  };
}

/** More records of one instant than this are not put in every order, and a verdict that rests on them is unknown. */
const MAX_TIED = 7;

function ordersOf<Item>(items: readonly Item[], apt: (item: Item, after: readonly Item[]) => boolean): Item[][] {
  if (items.length === 0) return [[]];
  return items.flatMap((item, index) => {
    const others = items.toSpliced(index, 1);
    return apt(item, others) ? ordersOf(others, apt).map((rest) => [item, ...rest]) : [];
  });
}

/**
 * `task` in each order its first feedback and what closed its first attempt may have had with the other
 * records of their instants. What an instant holds is known at it, so an evaluation follows its own
 * submission and an outcome those of its instant. Null when there are too many orders.
 */
function firstOrders(task: QualityTask): QualityTask[] | null {
  const { events, history, attemptStarts } = task;
  const { evaluations, returns, runs } = events;
  const timeline = history?.timeline ?? [];
  const retried = [...attemptStarts, ...runs, ...events.usage].filter((row) => (row.attempt ?? 1) > 1);
  const closing = new Set([evaluations[0]?.time, firstSubmission(task).boundary]);
  let orders = [new Map<object, number>()];
  const parting = new Set<object>([...events.submissions, ...returns, ...retried]);
  // Verdicts that only an outcome, or nothing, stands between are still of one instant, and decide together.
  const placedIn = (order: readonly object[], before: ReadonlyMap<object, number>) => {
    const found = new Map(before);
    let place = 1;
    for (const item of order) {
      if (parting.has(item)) place += 1;
      found.set(item, place);
      if (parting.has(item)) place += 1;
    }
    return found;
  };
  for (const at of closing) {
    const of = (rows: ReadonlyArray<{ time: number }>) => rows.filter((row) => row.time === at);
    const [sent, judged] = [
      events.submissions.filter((row) => row.time === at),
      evaluations.filter((row) => row.time === at),
    ];
    const spoken = of(timeline);
    const items: object[] = [...sent, ...judged, ...of(returns), ...of(retried), ...spoken];
    if (items.length < 2) continue;
    if (items.length > MAX_TIED) return null;
    const own = new Map<object, readonly object[]>([
      ...judged.map((row) => [row, sent.filter((one) => compatible(one, row))] as const),
      ...spoken.map((row) => [row, sent] as const),
    ]);
    // `own` come first, so nothing is placed while one of those it follows is still to come.
    const tied = ordersOf(items, (item, later) => !own.get(item)?.some((one) => later.includes(one)));
    orders = orders.flatMap((before) => tied.map((order) => placedIn(order, before)));
  }
  const times = [
    ...events.submissions,
    ...evaluations,
    ...returns,
    ...runs,
    ...events.usage,
    ...attemptStarts,
    ...timeline,
  ];
  const ranks = new Map([...new Set(times.map(({ time }) => time))].toSorted((a, b) => a - b).map((at, n) => [at, n]));
  return orders.map((order) => {
    const placed = <Row extends { time: number }>(rows: readonly Row[]): Row[] =>
      rows
        .map((row) => ({ ...row, time: (ranks.get(row.time) ?? 0) * (2 * MAX_TIED + 2) + (order.get(row) ?? 0) }))
        .toSorted((a, b) => a.time - b.time);
    return {
      ...task,
      attemptStarts: placed(attemptStarts),
      history: history && { ...history, timeline: placed(timeline) },
      events: {
        ...events,
        submissions: placed(events.submissions),
        evaluations: placed(evaluations),
        returns: placed(returns),
        runs: placed(runs),
        usage: placed(events.usage),
      },
    };
  });
}

/** The first verdict, when it is the same in every order the records of one instant may have had. */
export function firstVerdict(task: QualityTask): "passed" | "failed" | null {
  const [result = null, ...others] = new Set(firstOrders(task)?.map(verdictIn));
  return others.length > 0 ? null : result;
}

function verdictIn(task: QualityTask): "passed" | "failed" | null {
  const { events, history } = task;
  const { boundary: end } = firstSubmission(task);
  const initial = events.submissions.filter((row) => row.time < end);
  const changes = Map.groupBy(initial, (row) => row.change);
  const verdicts = Map.groupBy(events.evaluations, (row) => establishedSubmission(events.submissions, row));
  const loose = (verdicts.get(undefined) ?? []).filter((row) => row.time < end);
  /** Whether a submission of the first attempt, made by then, already accounts for `row`. */
  const accounted = (row: TaskEvents["evaluations"][number]) =>
    initial.some(
      (one) =>
        one.time <= row.time &&
        one.revision !== undefined &&
        one.revision.toLowerCase() === row.revision?.toLowerCase() &&
        compatible(one, row),
    );
  /** The first of `rows`, unless a verdict nothing places could have come before it and says otherwise. */
  const settled = (rows: TaskEvents["evaluations"], of: TaskEvents["evaluations"][number] | undefined, from = 0) => {
    const [earliest] = rows;
    if (!earliest || !of) return null;
    const rivals = loose.filter(
      (row) =>
        !rows.includes(row) &&
        row.time >= from &&
        row.time <= earliest.time &&
        // The submission of a revision nobody submitted is lost, and may have been the first.
        compatible(of, accounted(row) ? row : { ...row, revision: undefined }),
    );
    const given = new Set(rows.flatMap((row) => (row.time === earliest.time ? [row.verdict] : [])));
    // Either of two verdicts of one instant may have been the first.
    if (given.size > 1) return null;
    const failed = given.has("failed");
    if (failed && rivals.every((row) => row.time === earliest.time || row.verdict === "failed")) return "failed";
    return rivals.length > 0 || failed ? null : "passed";
  };
  const unmatched = loose.filter(
    (row) => row.change !== undefined && (changes.get(row.change)?.[0]?.time ?? Infinity) > row.time,
  );
  const first = [
    ...[...changes.values()].map((sent) => {
      // Nothing orders the submissions of one instant, so they settle the change only when they agree.
      const tied = sent.filter((row) => row.time === sent[0]?.time);
      const distinct = new Map(
        tied.toReversed().map((row) => [JSON.stringify([row.attempt, row.revision?.toLowerCase()]), row]),
      );
      const results = new Set(
        [...distinct.values()].map((submission) => {
          const rows = verdicts.get(submission) ?? [];
          return settled(rows, rows[0], submission.time);
        }),
      );
      const [result = null] = results;
      return results.size === 1 ? result : null;
    }),
    // A change nobody submitted can fail the task, and cannot pass it.
    ...[...Map.groupBy(unmatched, (row) => row.change).values()].map((rows) =>
      settled(rows, rows[0]) === "failed" ? "failed" : null,
    ),
  ];
  if (first.includes("failed")) return "failed";
  const unsubmitted = history?.timeline.some((row) => row.time < end && row.changes.some((name) => !changes.has(name)));
  return initial.length === 0 || unsubmitted || first.includes(null) ? null : "passed";
}

export function submissionConcerns(task: QualityTask, window: Span, first = firstSubmission(task)) {
  return (
    within(first.time, window) || (first.missing && (within(task.started, window) || within(first.attemptAt, window)))
  );
}

const returned = (task: QualityTask, reason: "corrective" | "scope-change") =>
  task.events.returns.some((row) => row.reason === reason && row.time >= firstSubmission(task).time);

function submissions(tasks: readonly QualityTask[], scope: Scope) {
  const { window, events } = scope;
  const submitted = tasks.filter((task) => {
    const first = firstSubmission(task);
    return !first.missing && within(first.time, window);
  });
  const missing = tasks.filter((task) => {
    const first = firstSubmission(task);
    return first.missing && submissionConcerns(task, window, first);
  });
  const unrecorded = missing.length;
  const verdicts = submitted.flatMap((task) => firstVerdict(task) ?? []);
  const evidenced = missing.filter(
    (task) =>
      within(task.started, window) &&
      within(firstSubmission(task).time, window) &&
      (task.events.returns.length > 0 || task.outcome.rework === true),
  );
  const recorded = [...submitted, ...evidenced];
  const reworked = recorded.filter((task) => returned(task, "corrective") || task.outcome.rework === true);
  const unstated = new Set(
    submitted.filter((task) => !covers(events, "returns", firstSubmission(task).time, scope.asOf)),
  );
  const silent = submitted.filter(
    (task) =>
      !reworked.includes(task) &&
      (unstated.has(task) ||
        returnLost(task) ||
        task.history?.reworkOpen === true ||
        !covers(events, "outcomes", task.started, scope.asOf)),
  ).length;
  const nothing = recorded.length === 0 && unrecorded > 0;
  return {
    first_pass: {
      ...figure(scope, {
        numerator: verdicts.length === 0 ? null : verdicts.filter((verdict) => verdict === "passed").length,
        denominator: verdicts.length,
        unit: "share of tasks with a completed first evaluation",
        source: ["quality-events", "task-outcomes"],
        sample: verdicts.length,
        missing: submitted.length - verdicts.length + unrecorded,
        apart: true,
      }),
      submission_unrecorded: unrecorded,
    },
    rework: {
      ...figure(scope, {
        numerator: nothing || (recorded.length > 0 && silent === recorded.length) ? null : reworked.length,
        denominator: recorded.length,
        unit: "share of submitted tasks",
        source: ["quality-events", "task-outcomes"],
        sample: submitted.length - silent,
        missing: silent + unrecorded,
        incompleteDenominator: !scope.listed || unrecorded > 0,
      }),
      scope_changes: counted(
        recorded.filter((task) => returned(task, "scope-change")).length,
        scope.listed && unrecorded === 0 && unstated.size === 0,
      ),
    },
  };
}

/** Which required field of the definition a task lacks. */
export function lacking({ labels, assigned, outcome }: QualityTask): string[] {
  const fields = new Map<string, boolean>([
    ...Object.entries(labels).map(([name, label]) => [name, label !== UNKNOWN] as const),
    ["assigned_at", assigned !== null],
    ["outcome", outcome.state !== "missing"],
  ]);
  return DEFINITION.required_fields.filter((name) => fields.get(name) !== true);
}

export function coverageRatio({ numerator, denominator, value }: Pick<Figure, "numerator" | "denominator" | "value">) {
  return value === null || numerator === null || !denominator ? null : numerator / denominator;
}

/** Of the tasks that started in the window, how many carry every required field. */
function coverage(started: readonly QualityTask[], scope: Scope) {
  const gaps = started.map(lacking);
  const whole = gaps.filter((names) => names.length === 0).length;
  const shown = figure(scope, {
    numerator: whole,
    denominator: started.length,
    unit: "share of eligible listed tasks",
    source: ["work-inventory", "task-outcomes", "quality-events"],
    sample: started.length,
    missing: started.length - whole,
    apart: true,
  });
  return {
    ...shown,
    // Work nobody listed would lower the share unseen, so a list that is not whole gives none.
    value: scope.listed ? shown.value : null,
    missing_fields: Object.fromEntries(
      DEFINITION.required_fields.map((name) => [name, gaps.filter((names) => names.includes(name)).length]),
    ),
  };
}

/** What a set of tasks consumed, failures and retries included, for each one that was verified. */
function perVerified(
  started: readonly QualityTask[],
  scope: Scope,
  unit: string,
  source: Source[],
  used: (task: QualityTask) => { amount: number; whole: boolean } | null,
): Figure {
  const amounts = started.map(used);
  const unknown = started.map((task) => task.history === undefined || task.acceptance.state === "uncertain");
  const measured = amounts.flatMap((one) => one ?? []);
  return figure(scope, {
    numerator: measured.length === 0 ? null : sum(measured.map((one) => one.amount)),
    denominator: started.filter((task) => verifiedAt(task) !== null).length,
    unit,
    source,
    sample: measured.length,
    missing: amounts.filter((one, index) => one === null || !one.whole || unknown[index]).length,
    incompleteDenominator: !scope.listed || unknown.includes(true),
  });
}

/** The sum of one member over the events that state it; not whole when one of them leaves it out. */
function total<Row>(rows: readonly Row[], member: (row: Row) => number | undefined) {
  const stated = rows.flatMap((row) => member(row) ?? []);
  return stated.length === 0 ? null : { amount: sum(stated), whole: stated.length === rows.length };
}

function usage(task: QualityTask, field: "tokens" | "judge_calls" | "cost_usd") {
  const rows = task.events.usage;
  const amount = total(rows, (row) => row[field]);
  if (amount === null) return null;
  const whole = amount.whole && coversSessions(task, rows);
  return { amount: amount.amount, whole };
}

/** One member of the attention records over `started`: a sum only while every task states it, else a bound. */
function recordedSum(started: readonly QualityTask[], scope: Scope, member: "decisions" | "wait_minutes") {
  const amounts = started.map((task) => total(task.events.attention, (row) => row[member]));
  const measured = amounts.flatMap((one) => one ?? []);
  const missing = amounts.filter((one) => one?.whole !== true).length;
  const all = scope.listed && measured.length > 0 ? sum(measured.map(({ amount }) => amount)) : null;
  return {
    value: missing === 0 && all !== null ? rounded(all) : null,
    /** What the tasks that state it add up to, while others do not. */
    lower_bound: missing === 0 || all === null ? null : roundedDown(all),
    sample_size: measured.length,
    missing,
  };
}

function resources(started: readonly QualityTask[], scope: Scope) {
  const events: Source[] = ["quality-events", "task-outcomes"];
  return {
    attention: {
      ...perVerified(started, scope, "active human minutes per verified task", events, (task) =>
        total(task.events.attention, (row) => row.minutes),
      ),
      decisions: recordedSum(started, scope, "decisions"),
      wait_minutes: recordedSum(started, scope, "wait_minutes"),
    },
    efficiency: {
      tokens: perVerified(started, scope, "tokens per verified task", events, (task) => usage(task, "tokens")),
      judge_calls: perVerified(started, scope, "judge calls per verified task", events, (task) =>
        usage(task, "judge_calls"),
      ),
      cost_usd: perVerified(started, scope, "measured USD per verified task", events, (task) =>
        usage(task, "cost_usd"),
      ),
    },
  };
}

function latency(tasks: readonly QualityTask[], scope: Scope) {
  const verified = tasks.filter((task) => within(verifiedAt(task), scope.window));
  const uncertain = tasks.filter(
    ({ acceptance }) => acceptance.state === "uncertain" && acceptance.possible.some((at) => within(at, scope.window)),
  ).length;
  const waits = verified.flatMap((task) => {
    const at = verifiedAt(task);
    return task.assigned === null || at === null || at < task.assigned ? [] : [at - task.assigned];
  });
  const pending = tasks.filter((task) => task.started < scope.window.to && outstanding(task));
  const open = pending.filter((task) => task.outcome.state !== "missing");
  return {
    ...figure(scope, {
      numerator: waits.length,
      denominator: verified.length,
      unit: "hours from accepted assignment to verification",
      source: ["work-inventory", "task-outcomes"],
      sample: waits.length,
      missing: verified.length - waits.length + uncertain,
      apart: true,
    }),
    value: uncertain ? null : hours(percentileOf(waits, 50)),
    p95: uncertain ? null : hours(percentileOf(waits, 95)),
    /** Not verified and not ended, by age since assignment, or since the start where none is recorded. */
    outstanding: {
      ...ages(
        open.map((task) => scope.asOf - (task.assigned ?? task.started)),
        scope.listed && open.length === pending.length,
      ),
      aged_from_start: open.filter((task) => task.assigned === null).length,
    },
  };
}

/** How many of the tasks that started in the window stand where, by their outcome at `asOf`. */
function outcomes(started: readonly QualityTask[]) {
  const count = (state: QualityTask["outcome"]["state"]) =>
    started.filter((task) => task.outcome.state === state).length;
  return {
    verified: count("verified"),
    claimed: count("claimed"),
    failed: count("failed"),
    abandoned: count("abandoned"),
    pending: count("pending"),
    missing: count("missing"),
  };
}

/** Every measure over `tasks`. `repairs` are the tasks that repair a recorded defect. */
export function measure(tasks: readonly QualityTask[], repairs: ReadonlySet<string> | null, scope: Scope) {
  const started = tasks.filter((task) => within(task.started, scope.window));
  const { days, verified, integrated, mergesWatched, backlog } = volume(tasks, repairs, scope);
  return {
    /** Tasks that started in the window: the denominator every rate about the work itself is held to. */
    tasks: counted(started.length, scope.listed),
    /** Null while the inventory is not whole: a task nobody listed could stand under any of them. */
    outcomes: scope.listed ? outcomes(started) : null,
    verified_volume: verified,
    integrated_volume: integrated,
    backlog,
    days,
    defect_incidence: defects(tasks, scope, mergesWatched),
    ...submissions(tasks, scope),
    evidence_coverage: coverage(started, scope),
    ...resources(started, scope),
    latency: latency(tasks, scope),
  };
}

export type Measures = ReturnType<typeof measure>;

/** Whether any figure of the window is about `task`. */
export function concerns(task: QualityTask, window: Span): boolean {
  return (
    within(task.started, window) ||
    task.acceptance.possible.some((at) => within(at, window)) ||
    within(task.merge?.at, window) ||
    task.unresolved.some((at) => within(at, window)) ||
    submissionConcerns(task, window) ||
    (task.started < window.to && outstanding(task)) ||
    inBacklog(task, window)
  );
}
