/**
 * The one order of the records of a task (ADR-0024, "Order"). Every scoped rule compares `order` and none
 * compares times, so no two of them can settle a tie differently. `time` only says on which day a record
 * falls and what coverage reaches it.
 *
 * Records are ordered by time. Those of one instant follow their source: quality events other than merges,
 * then task outcomes, then merges, then the attempts the inventory lists. So an outcome comes after the
 * work it judges, a merge after the outcome it rests on, and a retry after what led to it. Within one
 * source the install decides (`installsInOrder`), and within one install the place in the file.
 */
import { realpathSync } from "node:fs";
import type { LearnConfig } from "../core/config.ts";
import { hasSalt, saltedDraw } from "../core/trace.ts";
import type { TaskHistory } from "../sources/task-outcomes.ts";
import type { TaskEvents } from "./events.ts";

export interface Placed {
  time: number;
  /** The place among the records of its own source, and once arranged among all records of the task. */
  order: number;
}

/** The one path of a directory, however it was spelled. */
function directoryOf({ runtimeDir }: LearnConfig): string {
  try {
    return realpathSync(runtimeDir);
  } catch {
    return runtimeDir;
  }
}

/**
 * The installs in an order of their own, whichever of them runs the report or is named first: by a draw
 * from the salt of each. Installs that share a salt are ordered by their directories.
 */
export function installsInOrder(own: LearnConfig, others: readonly LearnConfig[]): LearnConfig[] {
  const ranked = [own, ...others].map((config) => ({
    config,
    directory: directoryOf(config),
    // A report creates the salt of its own install anyway, and never that of another.
    rank: (config === own || hasSalt(config) ? saltedDraw(config, "install", "order") : null) ?? -1,
  }));
  return ranked.toSorted((a, b) => a.rank - b.rank || (a.directory < b.directory ? -1 : 1)).map(({ config }) => config);
}

/** Gives every record of one task its place in the order, and keeps one of submissions that say the same. */
export function arrange(events: TaskEvents, history: TaskHistory | undefined, attemptStarts: readonly Placed[]): void {
  // Two ids for one submission at one instant are one submission, not a resubmission.
  const sent = new Map(
    events.submissions
      .toReversed()
      .map((row) => [JSON.stringify([row.time, row.attempt, row.change, row.revision?.toLowerCase()]), row]),
  );
  events.submissions = events.submissions.filter((row) => [...sent.values()].includes(row));
  const { runs, submissions, evaluations, returns, attention, usage, integrations } = events;
  const work: Placed[] = [...runs, ...submissions, ...evaluations, ...returns, ...attention, ...usage];
  const sources = [work.toSorted((a, b) => a.order - b.order), history?.timeline ?? [], integrations, attemptStarts];
  // The sort keeps the order of `sources`, and that within each of them, where times are equal.
  for (const [order, row] of sources
    .flat()
    .toSorted((a, b) => a.time - b.time)
    .entries())
    row.order = order;
}
