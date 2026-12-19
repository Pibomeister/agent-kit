/**
 * Task outcomes from Firstmate's fleet activity ledger, the opt-in JSON Lines file a Firstmate home
 * publishes for outside tools (its `docs/fleet-ledger.md` is the contract). The operator names the
 * file in `AK_LEARN_FLEET_LEDGER`. It is read in place on every report: nothing here writes to it,
 * copies it or keeps a row of it.
 *
 * The ledger tells a worker's claim (`task.finished`) from an outcome Firstmate checked
 * (`task.verified_outcome`), and so does this reader. Status text, projects, PR links and evidence
 * are never taken from a record. Events and members this reader does not know are ignored, as the
 * contract asks of a reader.
 */
import Ajv from "ajv";
import { readFileSync } from "node:fs";

export interface VerifiedOutcome {
  /** What was checked, in the ledger's own word: `pr_ready`, `merged`, `report`. */
  outcome: string;
  checker: string;
}

/** One task's latest dispatch. Times are epoch milliseconds. */
export interface FleetTask {
  id: string;
  kind: string | null;
  /** When it was dispatched, or its first record when the ledger was turned on later. */
  started: number;
  /** When an earlier dispatch of the same id was cleaned up, so sessions before it are another task's; 0 without one. */
  after: number;
  cleanedUp: number | null;
  /** The worker's latest own report. */
  claimed: "done" | "failed" | null;
  /** The latest outcome Firstmate checked against evidence. */
  verified: VerifiedOutcome | null;
}

type FleetRead =
  | { state: "not-configured" }
  | { state: "unreadable" }
  | { state: "read"; malformed: number; tasks: FleetTask[] };

interface FleetRecord {
  v: 1;
  ts: number;
  event: string;
  task: string;
  event_id?: string;
}

interface Dispatched extends FleetRecord {
  kind?: string | null;
}

interface Finished extends FleetRecord {
  outcome: "done" | "failed";
}

interface Verified extends FleetRecord, VerifiedOutcome {}

const ajv = new Ajv({ strict: false });
const isRecord = ajv.compile<FleetRecord>({
  type: "object",
  required: ["v", "ts", "event", "task"],
  properties: {
    v: { const: 1 },
    ts: { type: "number", minimum: 0 },
    event: { type: "string" },
    task: { type: "string", minLength: 1 },
    event_id: { type: "string" },
  },
});
/** A short identifier, so no record can carry prose into a report. */
const WORD = { type: "string", pattern: "^[A-Za-z][A-Za-z0-9_-]{0,39}$" };
const isDispatched = ajv.compile<Dispatched>({
  properties: { event: { const: "task.dispatched" }, kind: { anyOf: [WORD, { type: "null" }] } },
});
const isFinished = ajv.compile<Finished>({
  required: ["outcome"],
  properties: { event: { const: "task.finished" }, outcome: { enum: ["done", "failed"] } },
});
const isVerified = ajv.compile<Verified>({
  required: ["outcome", "checker"],
  properties: { event: { const: "task.verified_outcome" }, outcome: WORD, checker: WORD },
});

/** The complete lines of the file: a last line with no newline is still being written. */
function completeLines(text: string): string[] {
  return text
    .split("\n")
    .slice(0, -1)
    .filter((line) => line.trim() !== "");
}

function parsed(line: string): FleetRecord | null {
  try {
    const row: unknown = JSON.parse(line);
    return isRecord(row) ? row : null;
  } catch {
    return null;
  }
}

/** Every task the ledger at `path` names, each as its latest dispatch left it. */
export function readFleetLedger(path: string | null): FleetRead {
  if (path === null) return { state: "not-configured" };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { state: "unreadable" };
  }
  const tasks = new Map<string, FleetTask>();
  const seen = new Set<string>();
  let malformed = 0;
  for (const line of completeLines(text)) {
    const row = parsed(line);
    if (row === null) {
      malformed += 1;
      continue;
    }
    // A repeated event id is a retried write of one record.
    if (row.event_id !== undefined) {
      if (seen.has(row.event_id)) continue;
      seen.add(row.event_id);
    }
    const at = row.ts * 1000;
    const before = tasks.get(row.task);
    const fresh = { id: row.task, kind: null, started: at, cleanedUp: null, claimed: null, verified: null };
    if (isDispatched(row)) {
      tasks.set(row.task, { ...fresh, kind: row.kind ?? null, after: before?.cleanedUp ?? before?.after ?? 0 });
      continue;
    }
    const ensure = () => {
      const task = before ?? { ...fresh, after: 0 };
      tasks.set(row.task, task);
      return task;
    };
    if (isFinished(row)) ensure().claimed = row.outcome;
    else if (isVerified(row)) ensure().verified = { outcome: row.outcome, checker: row.checker };
    else if (row.event === "task.cleaned_up") ensure().cleanedUp = at;
    else if (["task.dispatched", "task.finished", "task.verified_outcome"].includes(row.event)) malformed += 1;
  }
  return { state: "read", malformed, tasks: [...tasks.values()] };
}
