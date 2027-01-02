/**
 * What the records of one task establish, and when. Every reader of a merge, a verdict or a return asks
 * here, so that reconciliation, baseline gaps, comparison, rework and volume cannot disagree:
 * - a record is held to what was known at its own instant, that instant included. Nothing later supplies
 *   or takes back what it rests on;
 * - a record that names a change is of that change. A merge that names none is of every change then needed;
 * - what is ambiguous supplies no evidence. Nothing orders the records of one instant.
 */
import type { OutcomeView, TaskHistory } from "../sources/task-outcomes.ts";
import { compatible, establishedSubmission, type TaskEvents } from "./events.ts";

interface Recorded {
  events: TaskEvents;
  history: TaskHistory | undefined;
  outcome: OutcomeView;
  attemptStarts: ReadonlyArray<{ attempt: number; time: number }>;
}

interface Identified {
  change?: string;
  revision?: string;
}

interface Judgment extends Identified {
  time: number;
}

type Submission = TaskEvents["submissions"][number];
type Merge = Pick<TaskEvents["integrations"][number], "change" | "head_sha" | "time">;

/** Whether both name one revision of one change; a task of a single change may name none. */
const sameRevision = (a: Identified, b: Identified) =>
  a.revision !== undefined &&
  a.revision.toLowerCase() === b.revision?.toLowerCase() &&
  (a.change ?? "") === (b.change ?? "");

/** Where the outcomes left the task at `at`. */
export function standingAt(history: TaskHistory | undefined, at: number) {
  return history?.timeline.findLast(({ time }) => time <= at);
}

/** Every change an outcome had named by `at` as work of the task. */
export function namedBy(history: TaskHistory | undefined, at: number): Set<string> {
  return new Set(history?.timeline.flatMap(({ time, changes }) => (time <= at ? changes : [])));
}

const statedBy = (history: TaskHistory | undefined, at: number) =>
  history?.timeline.flatMap(({ time, stated }) => (time <= at ? stated : [])) ?? [];

/**
 * The changes `merge` is of: its own, or else every one the outcomes then required. While they require
 * none, it is of those submitted that no outcome spoke of, and otherwise of the task itself.
 */
function changesOf(
  { events, history }: Pick<Recorded, "events" | "history">,
  { change, time }: Merge,
): Array<string | undefined> {
  if (change !== undefined) return [change];
  const standing = standingAt(history, time);
  const required = standing?.changes ?? [];
  if (required.length > 0) return standing?.apart ? [...required, undefined] : required;
  const spoken = new Set(statedBy(history, time).map((row) => row.change));
  const submitted = events.submissions.flatMap((row) => (row.time <= time && row.change ? [row.change] : []));
  const open = [...new Set(submitted)].filter((name) => !spoken.has(name));
  return open.length > 0 ? open : [undefined];
}

/** Whether, when it was made, each change `merge` is of was the task's and had been given the merged head. */
export function mergeMatched(task: Pick<Recorded, "events" | "history">, merge: Merge) {
  const { events, history } = task;
  const revision = merge.head_sha?.toLowerCase();
  const covered = changesOf(task, merge);
  const known = [...events.submissions.filter(({ time }) => time <= merge.time), ...statedBy(history, merge.time)];
  return {
    named: merge.change === undefined || namedBy(history, merge.time).has(merge.change),
    head:
      revision !== undefined &&
      covered.every((change) =>
        known.some(
          (row) =>
            row.revision?.toLowerCase() === revision &&
            (row.change === change ||
              // The one change of a task may go without its name.
              (merge.change === undefined && covered.length === 1 && row.change === undefined)),
        ),
      ),
  };
}

/** What an outcome that gave `head` its `verdict` at `time` rests on, of what was recorded up to then. */
export function evidenceFor({ events }: Recorded, head: Identified, verdict: "passed" | "failed", time: number) {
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

/** As `evidenceFor`, where a failure that names no revision is of the latest submission of its change. */
export function failureEvidence(task: Recorded, failure: Judgment) {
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

/** Every head that came to stand on a check, whatever became of its siblings, by when the check was given. */
export function checksOf({ history }: Pick<Recorded, "history">): Array<Judgment & { revision: string }> {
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
export function failuresOf({ history }: Pick<Recorded, "history">): Judgment[] {
  return (history?.timeline ?? []).flatMap(({ time, stated }) =>
    stated.flatMap(({ state, change, revision }) => (state === "failed" ? [{ change, revision, time }] : [])),
  );
}

/** What could be awaiting its verdict at `at`: a submission of that instant may have come after it or before. */
function outstandingAt(submissions: readonly Submission[], at: number): Submission[] {
  return submissions.filter(
    (row) =>
      row.time <= at && !submissions.some((one) => one.change === row.change && one.time > row.time && one.time < at),
  );
}

/** When an outcome line first said the work was redone, unless an earlier return or resubmission shows it was. */
function redoneAt({ events, history, outcome }: Recorded): number[] {
  const at = outcome.rework === true ? history?.timeline.find(({ rework }) => rework)?.time : undefined;
  if (at === undefined) return [];
  const shown =
    events.returns.some(({ reason, time }) => reason === "corrective" && time <= at) ||
    events.submissions.some((row) => row.time <= at && !outstandingAt(events.submissions, at).includes(row));
  return shown ? [] : [at];
}

/**
 * The submissions that are no longer awaiting a verdict and have no evaluation established to be of them.
 * A verdict on its change, a merge of it, or a later submission of its change settles one. So does sending
 * the work back or going on to another attempt, which name no change: a failed evaluation of anything then
 * outstanding accounts for those, and without one each outstanding submission may be what they judged. One
 * failure accounts for one return and for one step to a later attempt, never for the next of either.
 */
export function unevaluated(task: Recorded): Submission[] {
  const { events, attemptStarts } = task;
  const { submissions, evaluations, integrations } = events;
  const established = evaluations.flatMap((row) => {
    const of = establishedSubmission(submissions, row);
    return of ? [{ of, row }] : [];
  });
  const identity = ({ time, attempt, change, revision }: Submission) =>
    JSON.stringify([time, attempt, change, revision?.toLowerCase()]);
  const evaluated = new Set(established.map(({ of }) => identity(of)));
  const open = submissions.filter((row) => !evaluated.has(identity(row)));
  if (open.length === 0) return [];
  const verdicts = [...failuresOf(task), ...checksOf(task)];
  const merges = integrations.flatMap((row) =>
    row.head_sha === undefined
      ? []
      : changesOf(task, row).map((change) => ({ change, revision: row.head_sha, time: row.time })),
  );
  const returns = [
    ...events.returns.flatMap(({ reason, time }) => (reason === "corrective" ? [time] : [])),
    ...redoneAt(task),
  ];
  const attempts = [...attemptStarts, ...events.runs, ...submissions, ...evaluations, ...events.usage];
  /** When each later attempt began: the first record of it, whatever that is. */
  const began = new Map<number, number>();
  for (const { attempt = 1, time } of attempts) began.set(attempt, Math.min(time, began.get(attempt) ?? Infinity));
  /** Whether `row` may be what was judged at `at`, where no failure before it that is not `spent` accounts for that. */
  const judgedAt = (row: Submission, at: number, spent: (failed: Submission, since: number) => boolean) => {
    const outstanding = outstandingAt(submissions, at);
    const accounted = established.some(
      (one) =>
        one.row.verdict === "failed" &&
        one.row.time <= at &&
        outstanding.includes(one.of) &&
        !spent(one.of, one.row.time),
    );
    return !accounted && outstanding.includes(row);
  };
  return open.filter((row) => {
    const { time, attempt = 1, change } = row;
    return (
      submissions.some((one) => one.time > time && compatible({ change: one.change }, { change })) ||
      merges.some((one) => one.time >= time && compatible(one, { change, revision: row.revision })) ||
      verdicts.some(
        (one) =>
          one.time >= time &&
          compatible({ change: one.change }, { change }) &&
          (compatible({ revision: one.revision }, { revision: row.revision }) ||
            // A verdict on a revision nobody had submitted may have been on this one.
            !submissions.some((other) => other.time <= one.time && sameRevision(other, one))),
      ) ||
      returns.some(
        (at) => at >= time && judgedAt(row, at, (_, since) => returns.some((other) => other >= since && other < at)),
      ) ||
      [...began].some(
        ([next, at]) =>
          next > attempt &&
          at >= time &&
          judgedAt(
            row,
            at,
            (failed, since) =>
              (failed.attempt ?? 1) >= next ||
              [...began].some(([other, from]) => other > (failed.attempt ?? 1) && other < next && from >= since),
          ),
      )
    );
  });
}

/** The submissions a failure is of: the one it is established to be of, or else the latest of each change it could be of. */
function failedBy(submissions: readonly Submission[], failure: Judgment & { of?: Submission }): Submission[] {
  if (failure.of) return [failure.of];
  const before = submissions.filter((row) => row.time <= failure.time && compatible({ change: failure.change }, row));
  return [...Map.groupBy(before, (row) => row.change).values()].flatMap((rows) => {
    const own = rows.filter((row) => sameRevision(row, failure));
    const of = own.length > 0 ? own : rows;
    // Nothing orders the submissions of one instant, so the failure may be of any of the latest.
    return of.filter((row) => row.time === of.at(-1)?.time);
  });
}

/**
 * Work submitted again after it failed, and nothing says it was sent back: the return is missing, not
 * absent. Work is submitted again by the next submission of the change that failed, or of a later attempt.
 * Only a return made between the submission that failed and that one is of the failure.
 */
export function returnLost({ events, history, outcome }: Recorded): boolean {
  if (outcome.rework === true) return false;
  const { submissions, evaluations, returns } = events;
  const failures = [
    ...evaluations.flatMap((row) => {
      const { verdict, time, change, revision } = row;
      return verdict === "failed" ? [{ time, change, revision, of: establishedSubmission(submissions, row) }] : [];
    }),
    ...failuresOf({ history }),
  ];
  const lost = (since: number, next: Submission | undefined) =>
    next !== undefined &&
    !returns.some(({ reason, time }) => reason === "corrective" && time >= since && time <= next.time);
  return failures.some((failure) => {
    const later = submissions.filter(({ time }) => time > failure.time);
    const failed = failedBy(submissions, failure);
    // The submission that failed was never recorded, so the next one it could be of is the first after it.
    if (failed.length === 0)
      return lost(
        failure.time,
        later.find((row) => compatible({ change: failure.change }, { change: row.change })),
      );
    return failed.some(({ time, change, attempt = 1 }) =>
      lost(
        time,
        later.find((row) => compatible({ change: row.change }, { change }) || (row.attempt ?? 1) > attempt),
      ),
    );
  });
}
