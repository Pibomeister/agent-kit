/**
 * What the records of one task establish, and when. Every reader of a merge, a verdict or a return asks
 * here, so that reconciliation, baseline gaps, comparison, rework and volume cannot disagree:
 * - a record is held to what comes before it in the one order of the task (`order.ts`). Nothing later
 *   supplies or takes back what it rests on;
 * - a record that names a change is of that change. A merge that names none is of every change then needed;
 * - what is ambiguous supplies no evidence.
 */
import type { OutcomeView, TaskHistory } from "../sources/task-outcomes.ts";
import { compatible, establishedSubmission, type TaskEvents } from "./events.ts";
import type { Placed } from "./order.ts";

interface Recorded {
  events: TaskEvents;
  history: TaskHistory | undefined;
  outcome: OutcomeView;
  attemptStarts: ReadonlyArray<Placed & { attempt: number }>;
}

interface Identified {
  change?: string;
  revision?: string;
}

interface Judgment extends Identified {
  order: number;
}

type Submission = TaskEvents["submissions"][number];
type Merge = Pick<TaskEvents["integrations"][number], "change" | "head_sha" | "order">;

/** Whether both name one revision of one change; a task of a single change may name none. */
const sameRevision = (a: Identified, b: Identified) =>
  a.revision !== undefined &&
  a.revision.toLowerCase() === b.revision?.toLowerCase() &&
  (a.change ?? "") === (b.change ?? "");

/** Where the outcomes left the task at `at`, a place in its order. */
export function standingAt(history: TaskHistory | undefined, at: number) {
  return history?.timeline.findLast(({ order }) => order <= at);
}

/** Every change an outcome had named by `at` as work of the task. */
export function namedBy(history: TaskHistory | undefined, at: number): Set<string> {
  return new Set(history?.timeline.flatMap(({ order, changes }) => (order <= at ? changes : [])));
}

const statedBy = (history: TaskHistory | undefined, at: number) =>
  history?.timeline.flatMap(({ order, stated }) => (order <= at ? [stated] : [])) ?? [];

/**
 * The changes `merge` is of: its own, or else every one the outcomes then required. While they require
 * none, it is of those submitted that no outcome spoke of, and otherwise of the task itself. Work accepted
 * under no name counts beside either, unless one of them has its head.
 */
function changesOf(
  { events, history }: Pick<Recorded, "events" | "history">,
  { change, order }: Merge,
): Array<string | undefined> {
  if (change !== undefined) return [change];
  const standing = standingAt(history, order);
  const required = standing?.changes ?? [];
  if (required.length > 0) return standing?.apart ? [...required, undefined] : required;
  const spoken = new Set(statedBy(history, order).map((row) => row.change));
  const submitted = events.submissions.flatMap((row) => (row.order <= order && row.change ? [row.change] : []));
  const open = [...new Set(submitted)].filter((name) => !spoken.has(name));
  const accepted = standing?.heads.get("");
  const has = ({ change: name, revision, order: at }: Submission) =>
    at <= order && name !== undefined && open.includes(name) && revision?.toLowerCase() === accepted;
  return open.length === 0 || (accepted !== undefined && !events.submissions.some(has)) ? [...open, undefined] : open;
}

/** Whether, when it was made, each change `merge` is of was the task's and had been given the merged head. */
export function mergeMatched(task: Pick<Recorded, "events" | "history">, merge: Merge) {
  const { events, history } = task;
  const revision = merge.head_sha?.toLowerCase();
  const covered = changesOf(task, merge);
  const known = [...events.submissions.filter(({ order }) => order <= merge.order), ...statedBy(history, merge.order)];
  return {
    named: merge.change === undefined || namedBy(history, merge.order).has(merge.change),
    head:
      revision !== undefined &&
      covered.every((change) => known.some((row) => row.revision?.toLowerCase() === revision && row.change === change)),
  };
}

/** What an outcome that gave `head` its `verdict` at `at` rests on, of what was recorded up to then. */
export function evidenceFor({ events }: Recorded, head: Identified, verdict: "passed" | "failed", at: number) {
  const { submissions, evaluations } = events;
  const latest = submissions.findLast((row) => row.order <= at && sameRevision(row, head));
  const evaluated = evaluations.some(
    (row) => row.order <= at && row.verdict === verdict && establishedSubmission(submissions, row) === latest,
  );
  return { submitted: latest !== undefined, evaluated: latest !== undefined && evaluated };
}

/** As `evidenceFor`, where a failure that names no revision is of the latest submission of its change. */
export function failureEvidence(task: Recorded, failure: Judgment) {
  if (failure.revision !== undefined) return evidenceFor(task, failure, "failed", failure.order);
  const before = task.events.submissions.filter(
    (row) => row.order <= failure.order && (failure.change === undefined || row.change === failure.change),
  );
  const latest = [...new Map(before.map((row) => [row.change, row])).values()];
  return {
    submitted: latest.length > 0,
    evaluated: latest.some((row) => evidenceFor(task, row, "failed", failure.order).evaluated),
  };
}

/** Every head that came to stand on a check, whatever became of its siblings, by when the check was given. */
export function checksOf({ history }: Pick<Recorded, "history">): Array<Judgment & { revision: string }> {
  const timeline = history?.timeline ?? [];
  const rows = timeline.flatMap(({ heads, checks, order }) =>
    [...heads].map(([name, revision]) => ({
      change: name || undefined,
      revision,
      order: timeline[checks.get(name) ?? -1]?.order ?? order,
    })),
  );
  return [...new Map(rows.map((row) => [JSON.stringify(row), row])).values()];
}

/** Every failure reported, of one change or, where it names none, of whatever the task had submitted. */
export function failuresOf({ history }: Pick<Recorded, "history">): Judgment[] {
  return (history?.timeline ?? []).flatMap(({ order, stated: { state, change, revision } }) =>
    state === "failed" ? [{ change, revision, order }] : [],
  );
}

/** What was awaiting its verdict just before `at`, which may be a submission itself: the latest of each change. */
function outstandingAt(submissions: readonly Submission[], at: number): Submission[] {
  const before = submissions.filter(({ order }) => order < at);
  return [...new Map(before.map((row) => [row.change, row])).values()];
}

/** The outcome lines that say the work was redone, but for those a later line took back. */
function redoneLines({ history, outcome }: Pick<Recorded, "history" | "outcome">): number[] {
  if (outcome.rework !== true) return [];
  const timeline = history?.timeline ?? [];
  const since = timeline.findLastIndex(({ rework }) => rework === false);
  return timeline.slice(since + 1).flatMap(({ rework, order }) => (rework ? [order] : []));
}

/** When an outcome line first said the work was redone, unless an earlier return or resubmission shows it was. */
function redoneAt(task: Recorded): number[] {
  const { events } = task;
  const [at] = redoneLines(task);
  if (at === undefined) return [];
  const shown =
    events.returns.some(({ reason, order }) => reason === "corrective" && order <= at) ||
    events.submissions.some((row) => row.order <= at && !outstandingAt(events.submissions, at).includes(row));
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
  const evaluated = new Set(established.map(({ of }) => of));
  const open = submissions.filter((row) => !evaluated.has(row));
  if (open.length === 0) return [];
  const verdicts = [...failuresOf(task), ...checksOf(task)];
  const merges = integrations.flatMap((row) =>
    row.head_sha === undefined
      ? []
      : changesOf(task, row).map((change) => ({ change, revision: row.head_sha, order: row.order })),
  );
  const returns = [
    ...events.returns.flatMap(({ reason, order }) => (reason === "corrective" ? [order] : [])),
    ...redoneAt(task),
  ];
  const attempts = [...attemptStarts, ...events.runs, ...submissions, ...evaluations, ...events.usage];
  /** When each later attempt began: the first record of it, whatever that is. */
  const began = new Map<number, number>();
  for (const { attempt = 1, order } of attempts) began.set(attempt, Math.min(order, began.get(attempt) ?? Infinity));
  /** Whether `row` may be what was judged at `at`, where no failure before it that is not `spent` accounts for that. */
  const judgedAt = (row: Submission, at: number, spent: (failed: Submission, since: number) => boolean) => {
    const outstanding = outstandingAt(submissions, at);
    const accounted = established.some(
      (one) =>
        one.row.verdict === "failed" &&
        one.row.order <= at &&
        outstanding.includes(one.of) &&
        !spent(one.of, one.row.order),
    );
    return !accounted && outstanding.includes(row);
  };
  return open.filter((row) => {
    const { order, attempt = 1, change } = row;
    return (
      submissions.some((one) => one.order > order && compatible({ change: one.change }, { change })) ||
      merges.some((one) => one.order >= order && compatible(one, { change, revision: row.revision })) ||
      verdicts.some(
        (one) =>
          one.order >= order &&
          compatible({ change: one.change }, { change }) &&
          (compatible({ revision: one.revision }, { revision: row.revision }) ||
            // A verdict on a revision nobody had submitted may have been on this one.
            !submissions.some((other) => other.order <= one.order && sameRevision(other, one))),
      ) ||
      returns.some(
        (at) => at >= order && judgedAt(row, at, (_, since) => returns.some((other) => other >= since && other < at)),
      ) ||
      [...began].some(
        ([next, at]) =>
          next > attempt &&
          at >= order &&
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

interface Failure extends Judgment {
  attempt: number;
  /** The submission it is established to be of. */
  of?: Submission;
}

/** The submissions a failure is of, or else may be of: the latest of each change that fits all it says. */
function failedBy(submissions: readonly Submission[], failure: Failure, stated?: number): Submission[] {
  if (failure.of) return [failure.of];
  const said = { change: failure.change, revision: failure.revision, attempt: stated };
  const before = submissions.filter((row) => row.order <= failure.order && compatible(said, row));
  return [...Map.groupBy(before, (row) => row.change).values()].flatMap(
    (rows) => rows.findLast((row) => sameRevision(row, failure)) ?? rows.at(-1) ?? [],
  );
}

/**
 * Work submitted again after it failed, and nothing says it was sent back: the return is missing, not
 * absent. Work is submitted again by the next submission of the change that failed, or of a later attempt.
 * Each resubmission needs an explanation of its own. That is a return made between the submission that
 * failed and the resubmission, or an outcome line that says the work was redone. Such a line speaks of the
 * latest resubmission before it, or while there was none of the next one, and never of any other.
 */
export function returnLost(task: Recorded): boolean {
  const { events, history, attemptStarts } = task;
  const { submissions, evaluations, returns } = events;
  const records = [...attemptStarts, ...events.runs, ...submissions, ...evaluations, ...events.usage];
  const reached = (at: number) =>
    Math.max(1, ...records.flatMap(({ attempt = 1, order }) => (order <= at ? [attempt] : [])));
  const failures: Array<{ failure: Failure; stated?: number }> = [
    ...evaluations.flatMap((row) => {
      const { verdict, order, change, revision, attempt } = row;
      const of = establishedSubmission(submissions, row);
      return verdict === "failed"
        ? [{ failure: { order, change, revision, attempt: attempt ?? 1, of }, stated: attempt }]
        : [];
    }),
    // An outcome names no attempt, so it is of the one the work had come to.
    ...failuresOf({ history }).map((row) => ({ failure: { ...row, attempt: reached(row.order) } })),
  ];
  const resubmitted = failures.flatMap(({ failure, stated }) => {
    const failed = failedBy(submissions, failure, stated);
    // Where the submission that failed was never recorded, the failure itself stands for it.
    const causes = failed.length > 0 ? failed : [failure];
    return causes.flatMap(({ order: since, change, attempt = 1 }) => {
      const next = submissions.find(
        (row) =>
          row.order > failure.order && (compatible({ change: row.change }, { change }) || (row.attempt ?? 1) > attempt),
      );
      return next ? [{ since, at: next.order }] : [];
    });
  });
  const places = resubmitted.map(({ at }) => at).toSorted((a, b) => a - b);
  const redone = new Set(redoneLines(task).map((line) => places.findLast((at) => at < line) ?? places[0]));
  return resubmitted.some(
    ({ since, at }) =>
      !redone.has(at) && !returns.some(({ reason, order }) => reason === "corrective" && order >= since && order <= at),
  );
}
