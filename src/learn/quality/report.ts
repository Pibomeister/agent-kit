/**
 * `ak learn stats quality` and `ak learn stats baseline`: the cohorts of one workspace over whole
 * calendar days, and the baseline snapshot taken from them. Both are computed on each call from local
 * files that are only read, so the same files and the same `as_of` give the same report.
 */
import type { LearnConfig } from "../core/config.ts";
import { reportKey } from "../core/task.ts";
import { addDays, dayOf, DEFINITION, DEFINITION_REF, MATURITY_MS, startOfDay } from "./definition.ts";
import {
  concerns,
  coverageRatio,
  defectsCovered,
  escaped,
  matureAt,
  measure,
  type Measures,
  repairsIn,
} from "./measures.ts";
import { type Reconciliation, reconcile, unreconciled } from "./reconcile.ts";
import {
  type Dimension,
  DIMENSIONS,
  integratedAt,
  verifiedAt,
  observed,
  UNKNOWN,
  type QualityTask,
  readWorkspace,
  type Span,
  within,
  type Workspace,
} from "./tasks.ts";

export interface Installs {
  config: LearnConfig;
  others: readonly LearnConfig[];
}

interface Cohort {
  /** The dimensions the report was asked to group by; the repository as a salted key. */
  labels: Partial<Record<Dimension, string>>;
  measures: Measures;
}

/** One mix stratum, for comparing what two reports were given and what they delivered. */
interface Stratum {
  repository: string;
  work_class: string;
  risk: string;
  listed: number;
  verified: number;
  integrated: number;
  /** Null, as the next, while the inventory is not whole. */
  failed: number | null;
  no_outcome: number | null;
}

const iso = (at: number) => new Date(at).toISOString();

function grouped(tasks: readonly QualityTask[], by: readonly Dimension[]) {
  const groups = Map.groupBy(tasks, (task) => JSON.stringify(by.map((name) => task.labels[name])));
  return [...groups].toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([, members]) => members);
}

function strataOf(tasks: readonly QualityTask[], window: Span, whole: boolean): Stratum[] {
  const population = tasks.filter(
    (task) => within(task.started, window) || within(verifiedAt(task), window) || within(integratedAt(task), window),
  );
  return grouped(population, ["repository", "work_class", "risk"]).flatMap((members) => {
    const [first] = members;
    if (first === undefined) return [];
    const started = members.filter((task) => within(task.started, window));
    const ended = (state: QualityTask["outcome"]["state"]) =>
      whole ? started.filter((task) => task.outcome.state === state).length : null;
    const { repository, work_class, risk } = first.labels;
    return [
      {
        repository,
        work_class,
        risk,
        listed: started.length,
        integrated: members.filter((task) => within(integratedAt(task), window)).length,
        verified: members.filter((task) => within(verifiedAt(task), window)).length,
        failed: ended("failed"),
        no_outcome: ended("missing"),
      },
    ];
  });
}

/** Every confirmed defect in the rate, with the task that caused it and the tasks that repair it. */
function defectLinks(config: LearnConfig, tasks: readonly QualityTask[], window: Span, asOf: number) {
  const named = (key: string) => reportKey(config, key) ?? "";
  return tasks
    .filter((task) => {
      const at = integratedAt(task);
      return at !== null && within(at, window) && matureAt(at, asOf);
    })
    .flatMap((task) =>
      escaped(task).map((defect) => ({
        defect: named(`defect:${defect.id}`),
        task: named(task.key),
        severity: defect.severity,
        days_after_merge: Math.floor((defect.found - (integratedAt(task) ?? defect.found)) / 86_400_000),
        corrective_tasks: defect.corrective.map(named),
      })),
    );
}

/**
 * The same tasks in the members of Agent OS's `quality/cohorts` response (`agent-os.quality-cohorts/v1`):
 * tasks that started in the window, by work class, with their present outcome.
 */
function agentOsCohorts(started: readonly QualityTask[], window: Span, unlinkedSessions: number, known: boolean) {
  return {
    from: iso(window.from),
    to: iso(window.to),
    completeness:
      known && !started.some((task) => !task.mergeKnown || task.outcome.state === "missing") ? "complete" : "unknown",
    unlinkedSessions,
    cohorts: grouped(started, ["work_class"]).map((members) => ({
      workClass: members[0]?.labels.work_class ?? "",
      tasks: members.length,
      verified: members.filter((task) => task.outcome.state === "verified").length,
      merged: members.filter((task) => integratedAt(task) !== null).length,
    })),
  };
}

function report({ config, others }: Installs, workspace: Workspace, window: Span, by: readonly Dimension[]) {
  const { tasks, asOf, source, events } = workspace;
  const started = tasks.filter((task) => within(task.started, window));
  const reconciliation: Reconciliation = reconcile(config, workspace, window);
  const listed = reconciliation.completeness.state === "known";
  const scope = { window, asOf, events, listed };
  const integrated = tasks.filter((task) => integratedAt(task) !== null);
  const covered = integrated.filter((task) => defectsCovered(task, scope));
  const repairs = repairsIn(workspace);
  const excluded: Record<string, number> = {};
  for (const { started: at, reason } of workspace.excluded)
    if (within(at, window)) excluded[reason] = (excluded[reason] ?? 0) + 1;
  const unlinked = workspace.unlinked.filter((at) => within(at, window)).length;
  return {
    schema: "agent-kit.quality-cohorts/v1" as const,
    definition: DEFINITION_REF,
    /** Who salted the keys: two reports name one task alike only when this is equal. */
    reporter: reportKey(config, "reporter") ?? "",
    workspace: reportKey(config, `workspace:${workspace.name}`) ?? "",
    installs: 1 + others.length,
    as_of: iso(asOf),
    window: {
      from: iso(window.from),
      to: iso(window.to),
      first_day: dayOf(window.from),
      /** The day after the last one counted. */
      end_day: dayOf(window.to),
      timezone: DEFINITION.timezone,
    },
    sources: {
      task_outcomes: { state: source.outcomes.state, malformed: source.outcomes.malformed },
      work_inventory: {
        state: source.inventory.state,
        malformed: source.inventory.malformed,
      },
      quality_events: { state: events.state, malformed: events.malformed, conflicting: events.conflicting },
    },
    reconciliation,
    not_counted: {
      excluded,
      /** Sessions of every workspace: one that names no task names no workspace. */
      unlinked_sessions: unlinked,
      /** Tasks only sessions name, in any workspace. */
      unplaced_tasks: workspace.unplaced.filter(({ at }) => within(at, window)).length,
      /** Tasks listed before the window ends under an id that names no workspace: any of them may belong here. */
      unassignable_tasks: workspace.unassignable.filter((at) => at < window.to).length,
    },
    total: measure(tasks, repairs, scope),
    grouped_by: [...by],
    cohorts: grouped(
      tasks.filter((task) => concerns(task, window)),
      by,
    ).map((members): Cohort => ({
      labels: Object.fromEntries(by.map((name) => [name, members[0]?.labels[name] ?? ""])),
      measures: measure(members, repairs, scope),
    })),
    strata: strataOf(tasks, window, listed),
    defects: defectLinks(config, covered, window, asOf),
    agent_os: agentOsCohorts(started, window, unlinked, listed),
  };
}

export type QualityReport = ReturnType<typeof report>;

interface ReportOptions {
  workspace: string;
  asOf: number;
  /** The first day counted. */
  from?: string;
  /** The day after the last one counted. Days not over at `asOf` are never counted. */
  to?: string;
  by?: readonly Dimension[];
}

/** The days both asked for and over; null when there is none. */
function wholeDays(from: string, to: string, asOf: number): Span | null {
  const today = dayOf(asOf);
  const [start, end] = [startOfDay(from), startOfDay(to < today ? to : today)];
  return start === null || end === null || start >= end ? null : { from: start, to: end };
}

/** The cohorts of the last 28 whole days, or of the days asked for; null when none of them is over. */
export function qualityReport(installs: Installs, options: ReportOptions): QualityReport | null {
  const { asOf, by = DIMENSIONS } = options;
  const to = options.to ?? dayOf(asOf);
  const window = wholeDays(options.from ?? addDays(to, -DEFINITION.window_days), to, asOf);
  if (window === null) return null;
  return report(installs, readWorkspace(installs.config, installs.others, options.workspace, asOf), window, by);
}

/**
 * The first day the baseline can count: that of the first eligible task something reported on, if the
 * inventory vouches for that day from its beginning. It is read from the records and never declared, so
 * a baseline nobody collected has no start.
 */
function firstDay({ tasks, source }: Workspace, requested?: string): { day: string; task: number } | null {
  for (const task of tasks) {
    const day = dayOf(task.started);
    if (requested !== undefined && day !== requested) continue;
    const start = startOfDay(day);
    const vouched =
      start !== null && source.inventory.coverage.some((span) => span.since <= start && span.until > task.started);
    if (vouched && observed(task)) return { day, task: task.started };
  }
  return null;
}

function versionsIn(tasks: readonly QualityTask[], window: Span): string[] {
  const contributing = tasks.filter((task) => concerns(task, window));
  const runs = contributing.flatMap((task) => task.events.runs);
  const versions = new Set(runs.map((run) => run.agentkit_version ?? UNKNOWN));
  if (contributing.some((task) => task.labels.agentkit_version === UNKNOWN)) versions.add(UNKNOWN);
  return [...versions].toSorted();
}

/** What keeps the snapshot from serving as the baseline of an experiment, so far. */
function gapsIn(found: QualityReport, versions: readonly string[]): string[] {
  const { total, reconciliation } = found;
  const value = coverageRatio(total.evidence_coverage);
  const needed = DEFINITION.comparison.min_evidence_coverage;
  const gaps: string[] = [];
  if (reconciliation.completeness.reason !== null)
    gaps.push(`completeness unknown: ${reconciliation.completeness.reason}`);
  else if (value === null || value < needed) gaps.push(`evidence coverage ${value ?? "unknown"}, below ${needed}`);
  if (total.verified_volume.missing > 0)
    gaps.push(`${total.verified_volume.missing} day(s) nobody says every outcome was recorded for`);
  if (total.integrated_volume.missing > 0)
    gaps.push(`${total.integrated_volume.missing} day(s) without complete integration coverage`);
  if (!total.defect_incidence.incidents_complete) gaps.push("defect incidents incomplete at the reporting cutoff");
  const unmatched = unreconciled(reconciliation.differences);
  if (unmatched !== null) gaps.push(unmatched);
  if (versions.includes(UNKNOWN)) gaps.push("AgentKit version missing from a run");
  const known = versions.filter((version) => version !== UNKNOWN);
  if (known.length > 1) gaps.push(`the policy changed: AgentKit versions ${known.join(", ")}`);
  return gaps;
}

type Period = "not-started" | "collecting" | "maturing" | "ended";

export interface BaselineSnapshot {
  schema: "agent-kit.quality-baseline/v1";
  definition: typeof DEFINITION_REF;
  as_of: string;
  /** When the first task counted started; null until one has. */
  started_at: string | null;
  first_day: string | null;
  /** The day after the last one of the baseline. */
  end_day: string | null;
  /** When every task merged in the baseline is mature. */
  matures_at: string | null;
  period: Period;
  days_counted: number;
  days_wanted: number;
  agentkit_versions: string[];
  gaps: string[];
  report: QualityReport | null;
}

/** The snapshot at `asOf`; `start` takes a later first day than the records allow, never an earlier one. */
export function baselineSnapshot(
  installs: Installs,
  options: { workspace: string; asOf: number; start?: string },
): BaselineSnapshot | { error: string } {
  const { asOf, start } = options;
  const workspace = readWorkspace(installs.config, installs.others, options.workspace, asOf);
  const first = firstDay(workspace, start);
  const empty = {
    schema: "agent-kit.quality-baseline/v1" as const,
    definition: DEFINITION_REF,
    as_of: iso(asOf),
    days_wanted: DEFINITION.window_days,
  };
  if (start !== undefined && first === null)
    return { error: `nothing was collected on ${start}; the records start ${firstDay(workspace)?.day ?? "nowhere"}` };
  const day = first?.day;
  const from = day === undefined ? null : startOfDay(day);
  if (day === undefined || from === null || first === null)
    return {
      ...empty,
      started_at: null,
      first_day: null,
      end_day: null,
      matures_at: null,
      period: "not-started",
      days_counted: 0,
      agentkit_versions: [],
      gaps: ["no eligible task with any record, on a day the work inventory covers from its beginning"],
      report: null,
    };
  const end = addDays(day, DEFINITION.window_days);
  const closes = startOfDay(end) ?? from;
  const window = wholeDays(day, end, asOf);
  const found = window === null ? null : report(installs, workspace, window, DIMENSIONS);
  const versions = versionsIn(workspace.tasks, { from, to: closes });
  return {
    ...empty,
    started_at: iso(first.task),
    first_day: day,
    end_day: end,
    matures_at: iso(closes + MATURITY_MS),
    period: asOf < closes ? "collecting" : asOf < closes + MATURITY_MS ? "maturing" : "ended",
    days_counted: found === null ? 0 : found.total.days.length,
    agentkit_versions: versions,
    gaps: found === null ? ["no day of the baseline is over yet"] : gapsIn(found, versions),
    report: found,
  };
}
