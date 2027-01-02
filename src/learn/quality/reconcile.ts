/**
 * The denominators held against the work inventory, by task, by attempt and by revision. Every difference
 * is listed: none is settled here, because the inventory and the telemetry have different writers and
 * nothing local says which is wrong.
 */
import type { LearnConfig } from "../core/config.ts";
import { reportKey } from "../core/task.ts";
import { completenessOf } from "../sources/task-outcomes.ts";
import { evaluatedSubmission } from "./events.ts";
import { concerns, lacking } from "./measures.ts";
import { attemptsSeen, observed, verifiedAt, type QualityTask, type Span, within, type Workspace } from "./tasks.ts";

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
  /** The accepted head is none of those submitted. */
  | "accepted-revision-not-submitted"
  /** Evaluations name revisions, and none of them passed the accepted head. */
  | "accepted-revision-not-evaluated"
  | "integrated-acceptance-unknown"
  | "integrated-revision-not-accepted"
  | "integrated-revision-not-recorded"
  /** Some of the task's changes are merged and some are not. */
  | "partly-integrated";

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
    .flatMap(({ heads }) => [...heads].map(([name, { head }]) => ({ name, head })));
  return [...new Map(accepted.map((row) => [JSON.stringify(row), row])).values()];
}

type Found = Omit<Difference, "task">;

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
  const { submissions, evaluations } = task.events;
  for (const { name, head } of acceptedHeads(task)) {
    const matches = (row: { change?: string; revision?: string }) =>
      (row.change ?? "") === name && row.revision?.toLowerCase() === head;
    const submitted = submissions.filter(matches);
    if (submitted.length === 0) add("accepted-revision-not-submitted", head);
    if (
      !evaluations.some(
        (row) =>
          matches(row) &&
          row.verdict === "passed" &&
          (submitted.length === 0 || evaluatedSubmission(submissions, row) !== undefined),
      )
    )
      add("accepted-revision-not-evaluated", head);
  }
  if (task.merge?.unrecorded) add("integrated-revision-not-recorded");
  else if (task.merge?.state === "uncertain") add("integrated-acceptance-unknown");
  else if (task.merge?.state === "unaccepted") add("integrated-revision-not-accepted");
  if (task.partly && task.mergeKnown) add("partly-integrated");
  return found;
}

const unknown = (reason: string) => ({ state: "unknown" as const, reason, through: null });

/** Whether every eligible task of the window is known to be listed. */
function completeness({ source }: Workspace, window: Span, unlisted: number, disputed: boolean) {
  const covered = completenessOf(source.inventory, window.from, window.from);
  if (covered.state === "unknown") return unknown(covered.reason);
  const through = new Date(covered.through).toISOString();
  if (covered.through < window.to) return unknown(`inventory coverage ends ${through}, before the window does`);
  if (disputed) return unknown("conflicting work inventory records");
  if (unlisted > 0) return unknown(`${unlisted} task(s) reported on that the work inventory does not list`);
  return { state: "known" as const, reason: null, through };
}

export function reconcile(config: LearnConfig, workspace: Workspace, window: Span) {
  const started = workspace.tasks.filter((task) => within(task.started, window));
  const unlisted = workspace.unlisted.filter((task) => task.times.some((at) => within(at, window)));
  const refused = new Set(workspace.refused);
  const named = (key: string) => reportKey(config, key) ?? "";
  const relevant = workspace.tasks.filter((task) => concerns(task, window));
  const keys = new Set(relevant.map((task) => task.key));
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
        ...revisionDifferences(task, (revision) => named(`revision:${revision}`)),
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
