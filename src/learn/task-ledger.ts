/**
 * `ak learn stats tasks`: one row per task, joining what its sessions were shown with what became of
 * it, and the share of tasks whose row is complete.
 *
 * The join runs exposure -> task -> outcome, on keys throughout (`core/task.ts` `taskKey`):
 * - a session start's row in `<ledger>/raw/outcomes.jsonl` names its task (`task`), its session
 *   (`sid`) and its arm;
 * - the ids shown come from the start spans and, once those rotate, from `Episode.shown`;
 * - corrections come from the prompt hook's spans (class C1, a user correcting the agent) and from
 *   review-ledger `correction` events of any other detector that names its session and its class
 *   (C1-C7), under that class;
 * - tokens come from the host's own session record (`token_split`), cache reads apart, and are also
 *   reported as ieq: in + 0.1 x cache read + 1.25 x cache write + 5 x out;
 * - the outcome, and the list of work that should have one, come from the same reader `stats cohort`
 *   uses (`sources/task-outcomes.ts`), which needs no supervisor.
 *
 * Firstmate's fleet ledger (`sources/fleet-ledger.ts`) is read instead of that source only when the
 * caller asks for it, to attribute history from before the outcome file existed. Its word for a checked
 * outcome is `attested`: it names no revision, acceptance version or receipt, so it is never `verified`.
 *
 * The report is computed on each call and stored nowhere. It holds keys, ids, counts and enum words:
 * no task id, project, prompt or path. With no work inventory the share of complete rows is unknown,
 * because a task nobody listed cannot be counted. A field is filled only when every session of the task has its
 * evidence, so a partly observed task reads as missing rather than as a low count. A field nobody
 * recorded is missing, never zero, and no outcome is inferred.
 */
import Ajv from "ajv";
import { join } from "node:path";
import { type Exposure, exposuresOf, jsonLines, registeredRoots } from "./cohort.ts";
import type { LearnConfig } from "./core/config.ts";
import { EVENTS_FILE } from "./core/ledger.ts";
import { reportKey, taskKey } from "./core/task.ts";
import { sessionKey, spanRows } from "./core/trace.ts";
import { CORRECTION_SOURCE, type Episode } from "./memory/episodes.ts";
import { shownBySession } from "./memory/exposure.ts";
import type { Arm } from "./memory/holdout.ts";
import { memoryDir } from "./memory/ledger.ts";
import { ledgerId } from "./memory/outcomes.ts";
import { RawStore } from "./memory/raw-store.ts";
import { reviewLedgerDir } from "./review/ledger.ts";
import { type FleetTask, readFleetLedger } from "./sources/fleet-ledger.ts";
import {
  type Completeness,
  completenessOf,
  type ListedTask,
  type MissingCheck,
  NO_OUTCOME,
  type OutcomeState,
  type OutcomeView,
  percentOf,
  readTaskSource,
  settled,
} from "./sources/task-outcomes.ts";
import { addSplits, type StoredObservation, type StoredSession, type TokenSplit } from "./sources/worker-sessions.ts";

const DAY_MS = 86_400_000;
/** The share of a week's tasks the roadmap wants complete, in percent. */
const TARGET_PCT = 80;

/** The fields a complete row carries beside its task key. */
const FIELDS = ["arm", "shown", "corrections", "tokens", "outcome"] as const;
type Field = (typeof FIELDS)[number];

interface TaskOutcome {
  state: OutcomeState;
  /** What keeps the task from being verified, by name. */
  missing_checks: MissingCheck[];
}

interface TaskRow {
  /** The task as this install reports it (`reportKey`), never its id or the key the join runs on. */
  task: string;
  kind: string | null;
  started_at: string;
  /** The task is reported as still in progress. */
  open: boolean;
  /** Attempts the inventory lists; null when it lists none. */
  attempts: number | null;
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
  outcome: TaskOutcome;
  missing: Field[];
}

interface TaskLedger {
  window: { days: number; since: string; until: string };
  /** Where outcomes and the list of work came from. */
  source: {
    kind: "task-outcomes" | "legacy-fleet-ledger";
    outcomes: { state: "absent" | "unreadable" | "read"; valid: number | null; malformed: number; unmatched: number };
    inventory: { state: "absent" | "unreadable" | "read"; malformed: number };
  };
  /** Installs read, this one included. */
  installs: number;
  tasks: number;
  complete: number;
  /** `through` bounds the figure: no listed or observed task of the window started at or after it. */
  completeness: { state: "known" | "unknown"; reason: string | null; through: string | null };
  /** Complete rows over all rows, in percent; null while unknown or with no task. */
  completeness_pct: number | null;
  target_pct: number;
  /** Rows per outcome state. `verified` counts only tasks whose every check is present. */
  outcomes: Record<OutcomeState, number>;
  /** Tasks in the window still running, which are incomplete for that reason alone. */
  open: number;
  /** Rows missing each field. */
  missing: Record<Field, number>;
  excluded: {
    /** Second mates in the window: long-lived supervisors, not tasks. */
    secondmates: number;
    /** Tasks the inventory excludes, by reason. */
    listed: Record<string, number>;
    /** Session starts in the window that name no task: their attribution is unknown. */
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

/** A task as its source lists it. `running` is set only by a source that watches the worker itself. */
interface SourceTask extends ListedTask {
  running?: boolean;
}

/** What either source gives the report. */
interface Work {
  source: Omit<TaskLedger["source"], "outcomes"> & {
    outcomes: Omit<TaskLedger["source"]["outcomes"], "unmatched">;
  };
  tasks: ReadonlyMap<string, SourceTask>;
  excluded: ReadonlyMap<string, string>;
  outcomes: ReadonlyMap<string, OutcomeView>;
  /** Completeness of the window, whose latest known task started at `last`. */
  completenessTo: (last: number) => Completeness;
}

function currentWork(configs: readonly LearnConfig[], since: number): Work {
  const { inventory, outcomes } = readTaskSource(configs);
  const { state, valid, malformed, byTask } = outcomes;
  return {
    source: {
      kind: "task-outcomes",
      outcomes: { state, valid, malformed },
      inventory: { state: inventory.state, malformed: inventory.malformed },
    },
    tasks: inventory.tasks,
    excluded: inventory.excluded,
    outcomes: byTask,
    completenessTo: (last) => completenessOf(inventory, since, last),
  };
}

/** What Firstmate's ledger says of one task. A checked outcome lacks everything `verified` asks for but the checker. */
function fleetOutcome(task: FleetTask): OutcomeView {
  const unproven: MissingCheck[] = ["tested-revision", "acceptance-version", "receipt"];
  if (task.verified !== null) return { state: "attested", missing_checks: unproven };
  if (task.claimed === "failed") return { state: "failed", missing_checks: [] };
  return task.claimed === "done" ? { state: "claimed", missing_checks: ["verifier", ...unproven] } : NO_OUTCOME;
}

/** History as Firstmate's ledger at `path` recorded it: every dispatch, so it is its own inventory. */
function fleetWork(config: LearnConfig, path: string, since: number): Work {
  const fleet = readFleetLedger(path);
  const tasks = new Map<string, SourceTask>();
  const outcomes = new Map<string, OutcomeView>();
  for (const task of fleet.state === "read" ? fleet.tasks : []) {
    const key = taskKey(config, task.id);
    if (key === null) continue;
    const { kind, started, after, cleanedUp } = task;
    tasks.set(key, { kind, started, after, attempts: null, running: cleanedUp === null });
    outcomes.set(key, fleetOutcome(task));
  }
  const state = fleet.state === "read" ? "read" : "unreadable";
  const malformed = fleet.state === "read" ? fleet.malformed : 0;
  return {
    source: {
      kind: "legacy-fleet-ledger",
      outcomes: { state, valid: null, malformed },
      inventory: { state, malformed },
    },
    tasks,
    excluded: new Map(),
    outcomes,
    completenessTo: () =>
      state === "read"
        ? { state: "known", since, through: Number.POSITIVE_INFINITY }
        : { state: "unknown", reason: "fleet ledger unreadable" },
  };
}

function taskRow(
  key: string,
  listed: SourceTask | undefined,
  outcome: OutcomeView,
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
  const absent: Record<Field, boolean> = {
    arm: arm === null || arm === "mixed",
    shown: shown === null,
    corrections: corrections === null,
    tokens: tokens === null,
    outcome: !settled(outcome),
  };
  return {
    task: key,
    kind: listed?.kind ?? null,
    started_at: new Date(listed?.started ?? Math.min(...starts.map((row) => row.at))).toISOString(),
    open: outcome.state === "pending" || (listed?.running === true && !settled(outcome)),
    attempts: listed?.attempts ?? null,
    sessions: sessions.length,
    arm,
    shown: shown === null ? null : [...new Set(shown.flat())].toSorted(),
    corrections: corrections === null ? null : Object.fromEntries(classes),
    tokens,
    tokens_ieq: tokens === null ? null : ieqOf(tokens),
    outcome: { state: outcome.state, missing_checks: outcome.missing_checks },
    missing: FIELDS.filter((field) => absent[field]),
  };
}

/** Evidence of several installs as one: session keys are salted per install, so none collide. */
function joinedEvidence(parts: readonly SessionEvidence[]): SessionEvidence {
  const merged = <T>(pick: (part: SessionEvidence) => Map<string, T>) =>
    new Map(parts.flatMap((part) => [...pick(part)]));
  return {
    shown: merged((part) => part.shown),
    episodeShown: merged((part) => part.episodeShown),
    corrections: merged((part) => part.corrections),
    tokens: merged((part) => part.tokens),
    watched: new Set(parts.flatMap((part) => [...part.watched])),
  };
}

function startsOf(config: LearnConfig): Start[] {
  return exposuresOf(config).flatMap((row) => {
    const at = Date.parse(row.ts ?? "");
    const task = row.task === undefined && row.unit_basis === "task" ? row.unit : row.task;
    return Number.isNaN(at) ? [] : [{ ...row, task, at }];
  });
}

interface TaskLedgerOptions {
  /** Other installs whose sessions, outcomes and inventory are read beside this one's. */
  others?: readonly LearnConfig[];
  /** Firstmate's fleet ledger, read in place of the task outcomes for historical attribution. */
  legacyFleetLedger?: string;
}

/** The report for tasks started in the last `days` days; null when an install's salt cannot be read. */
export function taskLedger(
  config: LearnConfig,
  now: number,
  days: number,
  options: TaskLedgerOptions = {},
): TaskLedger | null {
  const configs = [config, ...(options.others ?? [])];
  if (configs.some((install) => sessionKey(install, "probe") === null)) return null;
  const since = now - days * DAY_MS;
  const inWindow = (at: number) => at >= since && at <= now;
  const work =
    options.legacyFleetLedger === undefined
      ? currentWork(configs, since)
      : fleetWork(config, options.legacyFleetLedger, since);
  const installs = configs.map((install) => ({ install, starts: startsOf(install) }));
  const byTask = Map.groupBy(
    installs.flatMap(({ starts }) => starts).filter((row) => row.at >= (work.tasks.get(row.task ?? "")?.after ?? 0)),
    (row) => row.task ?? "",
  );
  const evidence = joinedEvidence(installs.map(({ install, starts }) => sessionEvidence(install, starts)));
  const unnamed = byTask.get("") ?? [];
  byTask.delete("");
  const all = [...new Set([...work.tasks.keys(), ...byTask.keys()])]
    .flatMap((key) => {
      const outcome = work.outcomes.get(key) ?? NO_OUTCOME;
      const row = taskRow(key, work.tasks.get(key), outcome, byTask.get(key) ?? [], evidence);
      return inWindow(Date.parse(row.started_at)) ? [row] : [];
    })
    .toSorted((a, b) => a.started_at.localeCompare(b.started_at) || a.task.localeCompare(b.task));
  const listed: Record<string, number> = {};
  const counted = all.filter((row) => {
    const reason = work.excluded.get(row.task);
    if (reason !== undefined) listed[reason] = (listed[reason] ?? 0) + 1;
    return reason === undefined;
  });
  const rows = counted.filter((row) => row.kind !== "secondmate");
  const without = (field: Field) => rows.filter((row) => row.missing.includes(field)).length;
  const ended = (state: OutcomeState) => rows.filter((row) => row.outcome.state === state).length;
  const completeness = work.completenessTo(Math.max(since, ...rows.map((row) => Date.parse(row.started_at))));
  const complete = rows.filter((row) => row.missing.length === 0).length;
  return {
    window: { days, since: new Date(since).toISOString(), until: new Date(now).toISOString() },
    source: {
      ...work.source,
      outcomes: {
        ...work.source.outcomes,
        // An outcome for a task no session named and no inventory lists: counted here, never as a row.
        unmatched: [...work.outcomes.keys()].filter((key) => !work.tasks.has(key) && !byTask.has(key)).length,
      },
    },
    installs: configs.length,
    tasks: rows.length,
    complete,
    completeness: {
      state: completeness.state,
      reason: completeness.state === "unknown" ? completeness.reason : null,
      through: completeness.state === "known" ? new Date(Math.min(completeness.through, now)).toISOString() : null,
    },
    completeness_pct: completeness.state === "known" ? percentOf(complete, rows.length) : null,
    target_pct: TARGET_PCT,
    outcomes: {
      verified: ended("verified"),
      attested: ended("attested"),
      claimed: ended("claimed"),
      failed: ended("failed"),
      abandoned: ended("abandoned"),
      pending: ended("pending"),
      missing: ended("missing"),
    },
    open: rows.filter((row) => row.open).length,
    missing: {
      arm: without("arm"),
      shown: without("shown"),
      corrections: without("corrections"),
      tokens: without("tokens"),
      outcome: without("outcome"),
    },
    excluded: {
      secondmates: counted.length - rows.length,
      listed,
      sessions_without_task: new Set(unnamed.filter((row) => inWindow(row.at)).map((row) => row.sid ?? "")).size,
    },
    rows: rows.map((row) => ({ ...row, task: reportKey(config, row.task) ?? "" })),
  };
}

function skipped(malformed: number): string {
  return malformed > 0 ? `, ${malformed} malformed record(s) skipped` : "";
}

function sourceLine({ kind, outcomes, inventory }: TaskLedger["source"]): string {
  if (kind === "legacy-fleet-ledger")
    return `legacy fleet ledger, for historical attribution only: ${outcomes.state}${skipped(outcomes.malformed)}`;
  return `task outcomes: ${outcomes.state}${skipped(outcomes.malformed)}, ${outcomes.unmatched} for no known task; work inventory: ${inventory.state}${skipped(inventory.malformed)}`;
}

function completenessText(report: TaskLedger): string {
  const { completeness } = report;
  if (completeness.state === "unknown") return `completeness unknown: ${completeness.reason}`;
  const pct = report.completeness_pct === null ? "no task in the window" : `${report.completeness_pct}%`;
  return `${pct} through ${completeness.through}; target ${report.target_pct}%`;
}

function outcomeText({ state, missing_checks: checks }: TaskOutcome): string {
  return checks.length === 0 || state === "missing" ? state : `${state} (lacks ${checks.join(", ")})`;
}

function renderRow(row: TaskRow): string {
  const { tokens } = row;
  const classes = Object.entries(row.corrections ?? {}).map(([kind, n]) => `${kind}:${n}`);
  const cells = [
    `sessions ${row.sessions}`,
    `arm ${row.arm ?? "-"}`,
    `shown ${row.shown?.length ?? "-"}`,
    `corrections ${classes.join(",") || "-"}`,
    tokens === null
      ? "tokens -"
      : `tokens ${tokens.input_uncached} in, ${tokens.cache_read} cache read, ${tokens.cache_write ?? "?"} cache write, ${tokens.output} out, ieq ${row.tokens_ieq ?? "?"}`,
    `outcome ${outcomeText(row.outcome)}`,
    row.missing.length === 0 ? "complete" : `missing ${row.missing.join(", ")}${row.open ? " (open)" : ""}`,
  ];
  return `${row.task}  ${row.kind ?? "-"}  ${cells.join("; ")}`;
}

export function renderTaskLedger(report: TaskLedger): string[] {
  const { excluded, outcomes } = report;
  const listed = Object.entries(excluded.listed).map(([reason, n]) => `, ${n} excluded as ${reason}`);
  return [
    `window ${report.window.since} .. ${report.window.until} (${report.window.days} days), tasks by when they started, ${report.installs} install(s)`,
    sourceLine(report.source),
    `complete rows: ${report.complete} of ${report.tasks} (${completenessText(report)}), ${report.open} still open`,
    `outcomes: ${Object.entries(outcomes)
      .map(([state, n]) => `${state} ${n}`)
      .join(", ")}`,
    `missing: ${FIELDS.map((field) => `${field} ${report.missing[field]}`).join(", ")}`,
    `not counted: ${excluded.secondmates} second mate(s), ${excluded.sessions_without_task} session(s) that name no task (attribution unknown)${listed.join("")}`,
    "",
    ...report.rows.map(renderRow),
  ];
}
