/**
 * `ak learn stats tasks`: one row per task, joining what its sessions were shown with what became of
 * it, and the share of tasks whose row is complete.
 *
 * The join runs exposure -> task -> outcome, on salted keys throughout:
 * - a session start's row in `<ledger>/raw/outcomes.jsonl` names its task (`task`), its session
 *   (`sid`) and its arm;
 * - the ids shown come from the start spans and, once those rotate, from `Episode.shown`;
 * - corrections come from the prompt hook's spans (class C1, a user correcting the agent) and from
 *   review-ledger `correction` events of any other detector that names its session and its class
 *   (C1-C7), under that class;
 * - tokens come from the host's own session record (`token_split`), cache reads apart, and are also
 *   reported as ieq: in + 0.1 x cache read + 1.25 x cache write + 5 x out;
 * - the outcome comes from Firstmate's fleet ledger, read in place (`sources/fleet-ledger.ts`).
 *
 * The report is computed on each call and stored nowhere. It holds keys, ids, counts and enum words:
 * no task id, project, prompt or path. A field is filled only when every session of the task has its
 * evidence, so a partly observed task reads as missing rather than as a low count. A field nobody
 * recorded is missing, never zero, and no outcome is inferred.
 */
import Ajv from "ajv";
import { join } from "node:path";
import { type Exposure, exposuresOf, jsonLines, registeredRoots } from "./cohort.ts";
import type { LearnConfig } from "./core/config.ts";
import { EVENTS_FILE } from "./core/ledger.ts";
import { sessionKey, spanRows } from "./core/trace.ts";
import { CORRECTION_SOURCE, type Episode } from "./memory/episodes.ts";
import { shownBySession } from "./memory/exposure.ts";
import type { Arm } from "./memory/holdout.ts";
import { memoryDir } from "./memory/ledger.ts";
import { ledgerId, taskKey } from "./memory/outcomes.ts";
import { RawStore } from "./memory/raw-store.ts";
import { reviewLedgerDir } from "./review/ledger.ts";
import { type FleetTask, readFleetLedger, type VerifiedOutcome } from "./sources/fleet-ledger.ts";
import { addSplits, type StoredObservation, type StoredSession, type TokenSplit } from "./sources/worker-sessions.ts";

const DAY_MS = 86_400_000;
/** The share of a week's tasks the roadmap wants complete, in percent. */
const TARGET_PCT = 80;

/** The fields a complete row carries beside its task key. */
const FIELDS = ["arm", "shown", "corrections", "tokens", "outcome"] as const;
type Field = (typeof FIELDS)[number];

interface TaskOutcome {
  /** What the worker said of its own work. */
  claimed: "done" | "failed" | null;
  /** What Firstmate checked. */
  verified: VerifiedOutcome | null;
}

interface TaskRow {
  /** The salted key of the task id, never the id. */
  task: string;
  kind: string | null;
  started_at: string;
  /** The fleet ledger still shows the task running: no settled outcome, and its worker not cleaned up. */
  open: boolean;
  sessions: number;
  /** `mixed` when its sessions drew different arms, which leaves the task attributable to neither. */
  arm: Arm | "mixed" | null;
  /** `<ledger_id>:<id>` of every guardrail and lesson its sessions were shown. */
  shown: string[] | null;
  /** Corrections per class. A class with no event is absent: only C1 has a detector that reports its silence. */
  corrections: Record<string, number> | null;
  tokens: TokenSplit | null;
  /** The tokens as ieq; null without tokens or without a cache-write counter. */
  tokens_ieq: number | null;
  outcome: TaskOutcome | null;
  missing: Field[];
}

interface TaskLedger {
  window: { days: number; since: string; until: string };
  fleet_ledger: { state: "not-configured" | "unreadable" | "read"; malformed: number };
  tasks: number;
  complete: number;
  /** Complete rows over all tasks started in the window, rounded down to a tenth; null with no task. */
  completeness_pct: number | null;
  target_pct: number;
  /** Tasks in the window still running, which are incomplete for that reason alone. */
  open: number;
  /** Rows missing each field. */
  missing: Record<Field, number>;
  excluded: {
    /** Second mates in the window: long-lived supervisors, not tasks. */
    secondmates: number;
    /** Session starts in the window that name no task. */
    sessions_without_task: number;
  };
  rows: TaskRow[];
}

/** What is known of each session, by its salted key. */
interface SessionEvidence {
  shown: Map<string, string[]>;
  episodeShown: Map<string, string[]>;
  corrections: Map<string, Map<string, number>>;
  tokens: Map<string, TokenSplit>;
  /** Sessions whose C1 count is whole: no start the outcome rows record has rotated out of the spans. */
  watched: Set<string>;
}

const CORRECTION_CLASSES = ["C1", "C2", "C3", "C4", "C5", "C6", "C7"] as const;

interface CorrectionRow {
  kind: "correction";
  class: (typeof CORRECTION_CLASSES)[number];
  source?: string;
  session: string;
}

const isCorrection = new Ajv({ strict: false }).compile<CorrectionRow>({
  type: "object",
  required: ["kind", "class", "session"],
  properties: {
    kind: { const: "correction" },
    class: { enum: [...CORRECTION_CLASSES] },
    source: { type: "string" },
    session: { type: "string" },
  },
});

/** Tokens priced against uncached input; null when the host reports no cache writes. */
function ieqOf(split: TokenSplit): number | null {
  if (split.cache_write === null) return null;
  const ieq = split.input_uncached + 0.1 * split.cache_read + 1.25 * split.cache_write + 5 * split.output;
  return Math.round(ieq * 100) / 100;
}

function count(into: Map<string, Map<string, number>>, session: string, kind: string, by: number): void {
  const classes = into.get(session) ?? new Map<string, number>();
  classes.set(kind, (classes.get(kind) ?? 0) + by);
  into.set(session, classes);
}

/** A shown id in its ledger's namespace; one already qualified stays as it is. */
function qualified(id: string, ledger: string): string {
  return id.includes(":") ? id : `${ledger}:${id}`;
}

function sessionEvidence(config: LearnConfig, starts: readonly Start[]): SessionEvidence {
  const evidence: SessionEvidence = {
    shown: shownBySession(config),
    episodeShown: new Map(),
    corrections: new Map(),
    tokens: new Map(),
    watched: new Set(),
  };
  // Every prompt leaves a span, so a session with none was not watched and its count is unknown.
  const startSpans = new Map<string, number>();
  for (const { name, attrs } of spanRows(config)) {
    if (attrs.session === undefined) continue;
    const session = String(attrs.session);
    // A `--machine-only` prompt (human_detector false) looked for no C1, so it is no evidence of C1 0.
    if (name === "hook.prompt" && attrs.human_detector !== false)
      count(evidence.corrections, session, "C1", attrs.captured === true ? 1 : 0);
    if (name === "hook.session-start") startSpans.set(session, (startSpans.get(session) ?? 0) + 1);
  }
  // Prompts follow their start, so a session whose every recorded start still has its span has every prompt.
  const startRows = Map.groupBy(starts, (row) => row.sid ?? "");
  for (const [sid, rows] of startRows)
    if (evidence.corrections.get(sid)?.has("C1") === true && (startSpans.get(sid) ?? 0) >= rows.length)
      evidence.watched.add(sid);
  const roots = registeredRoots(config);
  const keys = new Map<string, string>();
  for (const root of roots) {
    const dir = memoryDir(config, root);
    const ledger = ledgerId(dir);
    const store = RawStore.of(dir);
    for (const { row } of store.episodes<Episode>()) {
      if (row.session === undefined) continue;
      keys.set(row.sid, row.session);
      if (row.shown !== undefined)
        evidence.episodeShown.set(row.session, [
          ...new Set([
            ...(evidence.episodeShown.get(row.session) ?? []),
            ...row.shown.map((id) => qualified(id, ledger)),
          ]),
        ]);
    }
    for (const row of store.workers<StoredObservation, StoredSession>().sessions) {
      const key = sessionKey(config, row.native_id);
      if (key === null) continue;
      keys.set(row.memory_session_id, key);
      if (row.token_split !== undefined) evidence.tokens.set(key, row.token_split);
    }
  }
  for (const root of roots) {
    // The prompt hook's own events are the spans counted above; any other detector's are counted here.
    for (const event of jsonLines(join(reviewLedgerDir(config, root), EVENTS_FILE)).rows)
      if (isCorrection(event) && event.source !== CORRECTION_SOURCE)
        count(evidence.corrections, keys.get(event.session) ?? event.session, event.class, 1);
  }
  return evidence;
}

interface Start extends Exposure {
  at: number;
}

/** The ids one session was shown, or null when a guardrail it was shown is named by no source left. */
function sessionShown(sid: string, starts: readonly Start[], evidence: SessionEvidence): string[] | null {
  const ledger = starts[0]?.ledger_id ?? "";
  const ids = new Set([
    ...(evidence.shown.get(sid) ?? []).map((id) => qualified(id, ledger)),
    ...(evidence.episodeShown.get(sid) ?? []),
    ...starts.flatMap((row) => row.shown ?? []),
  ]);
  // A start's own row names its lessons and only counts its guardrails.
  const guardrails = [...ids].filter((id) => id.includes(":rp-")).length;
  return guardrails < Math.max(0, ...starts.map((row) => row.guardrails_shown ?? 0)) ? null : [...ids];
}

/** Every session's value, or null when there is no session or any session has none. */
function everySession<T>(sessions: readonly string[], value: (sid: string) => T | null | undefined): T[] | null {
  const values: T[] = [];
  for (const sid of sessions) {
    const found = value(sid);
    if (found === null || found === undefined) return null;
    values.push(found);
  }
  return values.length === 0 ? null : values;
}

function armOf(starts: readonly Start[]): Arm | "mixed" | null {
  const arms = new Set(starts.map((row) => row.arm));
  if (arms.size > 1) return "mixed";
  const [arm] = arms;
  return arm === "control" || arm === "treated" ? arm : null;
}

function taskRow(
  key: string,
  fleet: FleetTask | undefined,
  starts: readonly Start[],
  evidence: SessionEvidence,
): TaskRow {
  // A start with no session key joins nothing, so it stays a session whose evidence is missing.
  const bySession = Map.groupBy(starts, (row) => row.sid ?? "");
  const sessions = [...bySession.keys()];
  const arm = armOf(starts);
  const shown = everySession(sessions, (sid) => sessionShown(sid, bySession.get(sid) ?? [], evidence));
  const corrections = everySession(sessions, (sid) =>
    evidence.watched.has(sid) ? evidence.corrections.get(sid) : null,
  );
  const splits = everySession(sessions, (sid) => evidence.tokens.get(sid));
  const tokens =
    splits === null
      ? null
      : splits.reduce<TokenSplit | null>((sum, split) => (sum === null ? split : addSplits(sum, split)), null);
  const classes = new Map<string, number>();
  for (const session of corrections ?? [])
    for (const [kind, n] of session) classes.set(kind, (classes.get(kind) ?? 0) + n);
  const outcome =
    fleet === undefined || (fleet.claimed === null && fleet.verified === null)
      ? null
      : { claimed: fleet.claimed, verified: fleet.verified };
  // A worker's `done` is a claim until Firstmate checks it; its `failed` has nothing left to check.
  const settled = outcome !== null && (outcome.verified !== null || outcome.claimed === "failed");
  const absent: Record<Field, boolean> = {
    arm: arm === null || arm === "mixed",
    shown: shown === null,
    corrections: corrections === null,
    tokens: tokens === null,
    outcome: !settled,
  };
  return {
    task: key,
    kind: fleet?.kind ?? null,
    started_at: new Date(fleet?.started ?? Math.min(...starts.map((row) => row.at))).toISOString(),
    open: fleet !== undefined && !settled && fleet.cleanedUp === null,
    sessions: sessions.length,
    arm,
    shown: shown === null ? null : [...new Set(shown.flat())].toSorted(),
    corrections: corrections === null ? null : Object.fromEntries(classes),
    tokens,
    tokens_ieq: tokens === null ? null : ieqOf(tokens),
    outcome,
    missing: FIELDS.filter((field) => absent[field]),
  };
}

/** The report for tasks started in the last `days` days; null when the install salt cannot be read. */
export function taskLedger(config: LearnConfig, now: number, days: number): TaskLedger | null {
  if (sessionKey(config, "probe") === null) return null;
  const since = now - days * DAY_MS;
  const inWindow = (at: number) => at >= since && at <= now;
  const fleet = readFleetLedger(config.fleetLedger);
  const dispatched = new Map<string, FleetTask>();
  for (const task of fleet.state === "read" ? fleet.tasks : []) {
    const key = taskKey(config, task.id);
    if (key !== null) dispatched.set(key, task);
  }
  const starts = exposuresOf(config).flatMap((row): Start[] => {
    const at = Date.parse(row.ts ?? "");
    const task = row.task === undefined && row.unit_basis === "task" ? row.unit : row.task;
    return Number.isNaN(at) ? [] : [{ ...row, task, at }];
  });
  const byTask = Map.groupBy(
    starts.filter((row) => row.at >= (dispatched.get(row.task ?? "")?.after ?? 0)),
    (row) => row.task ?? "",
  );
  const evidence = sessionEvidence(config, starts);
  const all = [...new Set([...dispatched.keys(), ...byTask.keys()])]
    .flatMap((key) => {
      const row = key === "" ? null : taskRow(key, dispatched.get(key), byTask.get(key) ?? [], evidence);
      return row !== null && inWindow(Date.parse(row.started_at)) ? [row] : [];
    })
    .toSorted((a, b) => a.started_at.localeCompare(b.started_at) || a.task.localeCompare(b.task));
  const rows = all.filter((row) => row.kind !== "secondmate");
  const complete = rows.filter((row) => row.missing.length === 0).length;
  const without = (field: Field) => rows.filter((row) => row.missing.includes(field)).length;
  return {
    window: { days, since: new Date(since).toISOString(), until: new Date(now).toISOString() },
    fleet_ledger: { state: fleet.state, malformed: fleet.state === "read" ? fleet.malformed : 0 },
    tasks: rows.length,
    complete,
    completeness_pct: rows.length === 0 ? null : Math.floor((complete / rows.length) * 1000) / 10,
    target_pct: TARGET_PCT,
    open: rows.filter((row) => row.open).length,
    missing: {
      arm: without("arm"),
      shown: without("shown"),
      corrections: without("corrections"),
      tokens: without("tokens"),
      outcome: without("outcome"),
    },
    excluded: {
      secondmates: all.length - rows.length,
      sessions_without_task: new Set(
        (byTask.get("") ?? []).filter((row) => inWindow(row.at)).map((row) => row.sid ?? ""),
      ).size,
    },
    rows,
  };
}

const FLEET_LINE = {
  "not-configured": "not configured, so every outcome is missing; AK_LEARN_FLEET_LEDGER names the file",
  unreadable: "AK_LEARN_FLEET_LEDGER cannot be read, so every outcome is missing",
  read: "read",
} as const;

function renderRow(row: TaskRow): string {
  const { tokens, outcome } = row;
  const classes = Object.entries(row.corrections ?? {}).map(([kind, n]) => `${kind}:${n}`);
  const cells = [
    `sessions ${row.sessions}`,
    `arm ${row.arm ?? "-"}`,
    `shown ${row.shown?.length ?? "-"}`,
    `corrections ${classes.join(",") || "-"}`,
    tokens === null
      ? "tokens -"
      : `tokens ${tokens.input_uncached} in, ${tokens.cache_read} cache read, ${tokens.cache_write ?? "?"} cache write, ${tokens.output} out, ieq ${row.tokens_ieq ?? "?"}`,
    `outcome ${outcome === null ? "-" : (outcome.verified?.outcome ?? `${outcome.claimed ?? "-"} (claimed)`)}`,
    row.missing.length === 0 ? "complete" : `missing ${row.missing.join(", ")}${row.open ? " (open)" : ""}`,
  ];
  return `${row.task}  ${row.kind ?? "-"}  ${cells.join("; ")}`;
}

export function renderTaskLedger(report: TaskLedger): string[] {
  const { fleet_ledger: fleet, excluded } = report;
  const pct = report.completeness_pct === null ? "no task in the window" : `${report.completeness_pct}%`;
  return [
    `window ${report.window.since} .. ${report.window.until} (${report.window.days} days), tasks by when they started`,
    `fleet ledger: ${FLEET_LINE[fleet.state]}${fleet.malformed > 0 ? `, ${fleet.malformed} malformed record(s) skipped` : ""}`,
    `complete rows: ${report.complete} of ${report.tasks} (${pct}; target ${report.target_pct}%), ${report.open} still open`,
    `missing: ${FIELDS.map((field) => `${field} ${report.missing[field]}`).join(", ")}`,
    `not counted: ${excluded.secondmates} second mate(s), ${excluded.sessions_without_task} session(s) that name no task`,
    "",
    ...report.rows.map(renderRow),
  ];
}
