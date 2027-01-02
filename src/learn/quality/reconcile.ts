/**
 * The denominators held against the work inventory, by task, by attempt and by revision. Every difference
 * is listed: none is settled here, because the inventory and the telemetry have different writers and
 * nothing local says which is wrong.
 */
import type { LearnConfig } from "../core/config.ts";
import { reportKey } from "../core/task.ts";
import { completenessOf } from "../sources/task-outcomes.ts";
import { compatible, establishedSubmission } from "./events.ts";
import { concerns, firstSubmission, firstVerdict, lacking, returnLost, submissionConcerns } from "./measures.ts";
import {
  attemptsSeen,
  coversSessions,
  observed,
  verifiedAt,
  type QualityTask,
  type Span,
  within,
  type Workspace,
} from "./tasks.ts";

type Kind =
  /** Reported on, and not in the inventory. In no figure. */
  | "task-not-listed"
  /** Listed, and nothing at all reported on it. */
  | "task-not-observed"
  /** Something reported on it, and nothing says how it ended or that it is under way. */
  | "outcome-not-recorded"
  /** Left out by the inventory for a reason the definition does not admit, and counted all the same. */
  | "exclusion-not-admitted"
  /** The id was used before for other work, which no figure covers. */
  | "task-id-reused"
  | "evidence-before-start"
  | "inventory-conflict"
  | "first-acceptance-unknown"
  | "attempt-not-observed"
  | "attempt-not-listed"
  /** No submission made by then names the head that was accepted, or that failed. */
  | "accepted-revision-not-submitted"
  | "failed-revision-not-submitted"
  /** No evaluation given by then passed, or failed, the latest submission of that head. */
  | "accepted-revision-not-evaluated"
  | "failed-revision-not-evaluated"
  /** Nothing says whether, or when, the first attempt was submitted, and the work has moved on. */
  | "first-submission-unknown"
  /** The work was judged, sent back or retried, and no evaluation settles its first submission. */
  | "first-verdict-unknown"
  /** Work resubmitted after a failed evaluation, with no return and no outcome line that says it was redone. */
  | "return-not-recorded"
  /** The task ended, and its attention or a run's usage has no record. */
  | "attention-not-recorded"
  | "usage-not-recorded"
  /** Judged or replaced without an evaluation of its own. */
  | "submission-not-evaluated"
  /** An evaluation no submission of the task is established to be of. */
  | "evaluation-not-submitted"
  /** A merge of a change the outcomes never name, or of a head nobody had submitted or stated for that change. */
  | "integration-not-matched"
  | "integrated-acceptance-unknown"
  | "integrated-revision-not-accepted"
  | "integrated-revision-not-recorded"
  /** Some of the task's changes are merged and some are not. */
  | "partly-integrated";

/** The differences that can hide a failure or a merge, so a figure may look better than the work was. */
const HIDING: ReadonlySet<string> = new Set<Kind>([
  "first-submission-unknown",
  "first-verdict-unknown",
  "return-not-recorded",
  "attention-not-recorded",
  "usage-not-recorded",
  "submission-not-evaluated",
  "evaluation-not-submitted",
  "accepted-revision-not-submitted",
  "accepted-revision-not-evaluated",
  "failed-revision-not-submitted",
  "failed-revision-not-evaluated",
  "integration-not-matched",
]);

/** What of `differences` keeps a report from being compared, in words; null when nothing does. */
export function unreconciled(differences: ReadonlyArray<{ kind: string }>): string | null {
  const found = Map.groupBy(
    differences.filter(({ kind }) => HIDING.has(kind)),
    ({ kind }) => kind,
  );
  const named = [...found].map(([kind, rows]) => `${kind} ${rows.length}`);
  return named.length === 0 ? null : `evidence lost or unmatched: ${named.join(", ")}`;
}

interface Difference {
  dimension: "task" | "attempt" | "revision";
  kind: Kind;
  /** The task as this install reports it. */
  task: string;
  field?: string;
  attempt?: number;
  /** A salted key of the revision. */
  revision?: string;
}

function revisionsOf(rows: ReadonlyArray<{ change?: string; revision?: string }>): Set<string> {
  return new Set(
    rows.flatMap((row) =>
      row.revision === undefined ? [] : [JSON.stringify([row.change ?? "", row.revision.toLowerCase()])],
    ),
  );
}

function acceptedHeads(task: QualityTask) {
  const { history } = task;
  if (history === undefined || verifiedAt(task) === null) return [];
  const accepted = history.timeline
    .filter((instant) => instant.state === "verified")
    .flatMap(({ heads }) => [...heads].map(([name, head]) => ({ name, head })));
  return [...new Map(accepted.map((row) => [JSON.stringify(row), row])).values()];
}

type Found = Omit<Difference, "task">;

interface Identified {
  change?: string;
  revision?: string;
}

/** Whether both name one revision of one change; a task of a single change may name none. */
const sameRevision = (a: Identified, b: Identified) =>
  a.revision !== undefined &&
  a.revision.toLowerCase() === b.revision?.toLowerCase() &&
  (a.change ?? "") === (b.change ?? "");

/** What an outcome that gave `head` its `verdict` at `time` rests on, of what was recorded up to then. */
function evidenceFor({ events }: QualityTask, head: Identified, verdict: "passed" | "failed", time: number) {
  const { submissions, evaluations } = events;
  const own = submissions.filter((row) => row.time <= time && sameRevision(row, head));
  const latest = own.filter((row) => row.time === own.at(-1)?.time);
  const evaluated = evaluations.some((row) => {
    if (row.time > time || row.verdict !== verdict) return false;
    const of = establishedSubmission(submissions, row);
    // Of two attempts submitted at one instant nothing says which was the later one.
    return of !== undefined && latest.includes(of) && latest.every(({ attempt }) => attempt === of.attempt);
  });
  return { submitted: own.length > 0, evaluated };
}

interface Judgment extends Identified {
  time: number;
}

const identity = (row: Judgment & { attempt?: number }) =>
  JSON.stringify([row.time, row.attempt, row.change, row.revision?.toLowerCase()]);

/** Every head that came to stand on a check, whatever became of its siblings, by when the check was given. */
function checksOf({ history }: QualityTask): Array<Judgment & { revision: string }> {
  const rows = (history?.timeline ?? []).flatMap(({ heads, checks, checked, time }) => [
    ...checked.map(({ change, revision }) => ({ change, revision, time })),
    ...[...heads].map(([name, revision]) => ({
      change: name || undefined,
      revision,
      time: checks.get(name) ?? time,
    })),
  ]);
  return [...new Map(rows.map((row) => [JSON.stringify(row), row])).values()];
}

/** Every failure reported, of one change or, where it names none, of whatever the task had submitted. */
function failuresOf({ history }: QualityTask): Judgment[] {
  return (history?.timeline ?? []).flatMap(({ time, stated }) =>
    stated.flatMap(({ state, change, revision }) => (state === "failed" ? [{ change, revision, time }] : [])),
  );
}

/** As `evidenceFor`, where a failure that names no revision is of the latest submission of its change. */
function failureEvidence(task: QualityTask, failure: Judgment) {
  if (failure.revision !== undefined) return evidenceFor(task, failure, "failed", failure.time);
  const before = task.events.submissions.filter(
    (row) => row.time <= failure.time && (failure.change === undefined || row.change === failure.change),
  );
  const changes = [...Map.groupBy(before, (row) => row.change).values()];
  return {
    submitted: changes.length > 0,
    // Nothing orders the submissions of one instant, so each of the latest has to have failed.
    evaluated: changes.some((rows) =>
      rows
        .filter((row) => row.time === rows.at(-1)?.time)
        .every((row) => evidenceFor(task, row, "failed", failure.time).evaluated),
    ),
  };
}

const judged = ({ history }: QualityTask, from = 0) =>
  history?.timeline.some(({ state, time }) => time >= from && (state === "verified" || state === "failed")) === true;

/** What finished work should have left behind and did not. Work still awaiting its first verdict lacks nothing. */
function lostEvidence(task: QualityTask, window: Span): Found[] {
  const found: Found[] = [];
  const add = (kind: Kind) => found.push({ dimension: "task", kind });
  const { events, outcome } = task;
  const first = firstSubmission(task);
  if (submissionConcerns(task, window, first) && (judged(task) || first.closed)) {
    if (first.missing) add("first-submission-unknown");
    else if (firstVerdict(task) === null) add("first-verdict-unknown");
  }
  if (submissionConcerns(task, window, first) && returnLost(task)) add("return-not-recorded");
  if (within(task.started, window) && (judged(task) || (outcome.state === "abandoned" && task.attempted))) {
    if (events.attention.length === 0) add("attention-not-recorded");
    if (events.usage.length === 0 || !coversSessions(task, events.usage)) add("usage-not-recorded");
  }
  return found;
}

/** Every observed record held against those it should belong with, whatever became of the task. */
function recordDifferences(task: QualityTask, named: (revision: string) => string): Found[] {
  const found: Found[] = [];
  const add = (kind: Kind, { attempt, revision }: { attempt?: number; revision?: string }) => {
    const one: Found = { dimension: "revision", kind };
    if (attempt !== undefined) one.attempt = attempt;
    if (revision !== undefined) one.revision = named(revision.toLowerCase());
    found.push(one);
  };
  const { history, events } = task;
  const { submissions, evaluations, integrations } = events;
  for (const row of evaluations)
    if (establishedSubmission(submissions, row) === undefined) add("evaluation-not-submitted", row);
  const established = evaluations.flatMap((row) => establishedSubmission(submissions, row) ?? []);
  const evaluated = new Set(established.map(identity));
  const failures = failuresOf(task);
  const judgments = [...failures, ...checksOf(task)];
  for (const row of submissions) {
    const replaced = submissions.some((one) => one.time > row.time && one.change === row.change);
    const { change, revision } = row;
    // A verdict on a revision nobody submitted may have been on this one.
    const settled = judgments.some(
      (one) =>
        one.time >= row.time &&
        compatible({ change: one.change }, { change }) &&
        (compatible({ revision: one.revision }, { revision }) ||
          !submissions.some((other) => sameRevision(other, one))),
    );
    if ((settled || replaced) && !evaluated.has(identity(row))) add("submission-not-evaluated", row);
  }
  for (const rows of Map.groupBy(failures, (row) => JSON.stringify([row.change, row.revision])).values()) {
    const [head] = rows;
    const evidence = rows.map((row) => failureEvidence(task, row));
    if (evidence.some(({ submitted }) => !submitted)) add("failed-revision-not-submitted", { ...head });
    if (evidence.some((one) => !one.evaluated)) add("failed-revision-not-evaluated", { ...head });
  }
  const stated = history?.timeline.flatMap(({ time, stated: rows }) => rows.map((row) => ({ ...row, time }))) ?? [];
  const known = [...submissions, ...stated];
  const names = new Set(history?.timeline.flatMap(({ changes }) => changes));
  for (const { change, head_sha: revision, time } of integrations) {
    // A merge that names no change is of the whole task.
    const seen = known.some(
      (row) =>
        row.time <= time &&
        row.revision !== undefined &&
        row.revision.toLowerCase() === revision?.toLowerCase() &&
        (change === undefined || row.change === change),
    );
    // `integrated-revision-not-recorded` already says so of a merge the integration itself rests on.
    const unsaid = revision === undefined && task.merge?.unrecorded === true;
    if ((change !== undefined && !names.has(change)) || (!seen && !unsaid))
      add("integration-not-matched", { revision });
  }
  return found;
}

function taskDifferences(task: QualityTask, refused: ReadonlySet<string>): Found[] {
  const found: Found[] = [];
  const add = (kind: Kind) => found.push({ dimension: "task", kind });
  if (!observed(task)) add("task-not-observed");
  else if (task.history === undefined) add("outcome-not-recorded");
  if (refused.has(task.key)) add("exclusion-not-admitted");
  if (task.beforeStart) add("evidence-before-start");
  if (task.reused) add("task-id-reused");
  if (task.acceptance.state === "uncertain") add("first-acceptance-unknown");
  return found;
}

function attemptDifferences(task: QualityTask): Found[] {
  const seen = attemptsSeen(task);
  const missing = task.attempts.filter((attempt) => !seen.includes(attempt));
  const extra = seen.filter((attempt) => !task.attempts.includes(attempt));
  return [
    ...missing.map((attempt): Found => ({ dimension: "attempt", kind: "attempt-not-observed", attempt })),
    ...extra.map((attempt): Found => ({ dimension: "attempt", kind: "attempt-not-listed", attempt })),
  ];
}

function revisionDifferences(task: QualityTask, named: (revision: string) => string): Found[] {
  const found: Found[] = [];
  const add = (kind: Kind, revision?: string) =>
    found.push(
      revision === undefined
        ? { dimension: "revision", kind }
        : { dimension: "revision", kind, revision: named(revision) },
    );
  for (const rows of Map.groupBy(checksOf(task), (row) => JSON.stringify([row.change, row.revision])).values()) {
    const [head] = rows;
    const evidence = rows.map((row) => evidenceFor(task, row, "passed", row.time));
    if (evidence.some(({ submitted }) => !submitted)) add("accepted-revision-not-submitted", head?.revision);
    if (evidence.some(({ evaluated }) => !evaluated)) add("accepted-revision-not-evaluated", head?.revision);
  }
  if (task.merge?.unrecorded) add("integrated-revision-not-recorded");
  else if (task.unresolved.length > 0) add("integrated-acceptance-unknown");
  else if (task.merge?.state === "unaccepted") add("integrated-revision-not-accepted");
  if (task.partly && task.mergeKnown) add("partly-integrated");
  return found;
}

const unknown = (reason: string) => ({ state: "unknown" as const, reason, through: null });

/** Whether every eligible task of the window is known to be listed. */
function completeness({ source, unassignable }: Workspace, window: Span, unlisted: number, disputed: boolean) {
  const covered = completenessOf(source.inventory, window.from, window.from);
  if (covered.state === "unknown") return unknown(covered.reason);
  const through = new Date(covered.through).toISOString();
  if (covered.through < window.to) return unknown(`inventory coverage ends ${through}, before the window does`);
  if (disputed) return unknown("conflicting work inventory records");
  const unscoped = unassignable.filter((at) => at < window.to).length;
  if (unscoped > 0) return unknown(`${unscoped} task(s) in the work inventory whose id names no workspace`);
  if (unlisted > 0) return unknown(`${unlisted} task(s) reported on that the work inventory does not list`);
  return { state: "known" as const, reason: null, through };
}

export function reconcile(config: LearnConfig, workspace: Workspace, window: Span) {
  const started = workspace.tasks.filter((task) => within(task.started, window));
  const unlisted = workspace.unlisted.filter((task) => task.times.some((at) => within(at, window)));
  const refused = new Set(workspace.refused);
  const named = (key: string) => reportKey(config, key) ?? "";
  const measured = workspace.tasks.filter((task) => concerns(task, window));
  const keys = new Set(measured.map((task) => task.key));
  // A record moves no figure by itself, so its day may be one the task is otherwise not about.
  const relevant = workspace.tasks.filter(({ key, events, history }) => {
    const { submissions, evaluations, integrations } = events;
    const records = [...submissions, ...evaluations, ...integrations, ...(history?.timeline ?? [])];
    return keys.has(key) || records.some(({ time }) => within(time, window));
  });
  const { inventory } = workspace.source;
  const conflicts = [...inventory.profiles].flatMap(([key, profile]) =>
    profile.workspace === workspace.name && (keys.has(key) || within(inventory.tasks.get(key)?.started, window))
      ? profile.conflicts.map((field): Difference => ({
          dimension: "task",
          kind: "inventory-conflict",
          field,
          task: named(key),
        }))
      : [],
  );
  const differences = [
    ...conflicts,
    ...relevant.flatMap((task) =>
      [
        ...taskDifferences(task, refused),
        ...attemptDifferences(task),
        ...lostEvidence(task, window),
        ...revisionDifferences(task, (revision) => named(`revision:${revision}`)),
        ...recordDifferences(task, (revision) => named(`revision:${revision}`)),
      ].map((found): Difference => ({ ...found, task: named(task.key) })),
    ),
    ...unlisted.map(({ key }): Difference => ({ dimension: "task", kind: "task-not-listed", task: named(key) })),
  ];
  const attempts = started.map((task) => ({ listed: task.attempts, seen: attemptsSeen(task) }));
  const accepted = started.flatMap(acceptedHeads);
  return {
    completeness: completeness(workspace, window, unlisted.length, conflicts.length > 0),
    tasks: {
      listed: started.length,
      observed: started.filter(observed).length,
      with_outcome: started.filter((task) => task.outcome.state !== "missing").length,
      with_every_field: started.filter((task) => lacking(task).length === 0).length,
      not_listed: unlisted.length,
      not_listed_verified: unlisted.filter((task) => task.verified.some((at) => within(at, window))).length,
    },
    attempts: {
      listed: attempts.reduce((count, { listed }) => count + listed.length, 0),
      observed: attempts.reduce((count, { seen }) => count + seen.length, 0),
      matched: attempts.reduce((count, { listed, seen }) => count + seen.filter((n) => listed.includes(n)).length, 0),
      /** Tasks with no attempt line, whose retries cannot be reconciled. */
      tasks_without_listed: attempts.filter(({ listed }) => listed.length === 0).length,
    },
    revisions: {
      accepted: accepted.length,
      submitted: started.reduce((count, task) => count + revisionsOf(task.events.submissions).size, 0),
      evaluated: started.reduce((count, task) => count + revisionsOf(task.events.evaluations).size, 0),
      /** Verified tasks no submission names a revision for: nothing to hold the accepted head against. */
      tasks_without_submitted: started.filter(
        (task) => verifiedAt(task) !== null && revisionsOf(task.events.submissions).size === 0,
      ).length,
    },
    differences,
  };
}

export type Reconciliation = ReturnType<typeof reconcile>;
