/**
 * Logical-work accounting (AK-EFF-01) and deterministic replay (AK-EFF-08), under ADR-0019.
 *
 * Accounting reads the logical-work stream (`work-events.jsonl`) and the judge trace
 * (`judge-calls.jsonl`), both retained generations of each. A logical request is counted once,
 * however many triggers reached it. A process attempt is one judge trace row. Observed provider
 * requests are counted only when an attempt's usage lists them. Usage is taken once per process
 * aggregate and never from span totals. Missing usage stays unknown, and a malformed row is
 * counted and skipped.
 *
 * Replay runs the real executor over a sanitized attempt history, with an injected clock and a
 * scripted send. A candidate policy decides whether each historical trigger dispatches. A
 * dispatched trigger receives the outcomes its attempts actually had at that time, so those
 * outcomes are observed. Whether a held trigger would have succeeded is never claimed: the report
 * counts it as a forgone observed success. Self-check: replaying under `legacy` must reproduce the
 * observed history exactly.
 */
import Ajv, { type ValidateFunction } from "ajv";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindingDescriptor } from "./core/binding.ts";
import { loadConfig, type LearnConfig } from "./core/config.ts";
import { WORK_EVENTS_FILE, workRuntime } from "./core/executor.ts";
import type { AttemptRecord, JudgeOutcome, SendFn, SentJudge } from "./core/judge.ts";
import type { Loop } from "./core/paths.ts";
import { classifyAttempt } from "./core/policy.ts";
import type { LearnRole } from "./core/roles.ts";
import { normalizeUsage, usageTotals, type UsageTotal } from "./core/usage.ts";
import { WORK_STORE_FILE, WorkStore } from "./core/work-store.ts";
import type { AttemptUsage, BillingRoute, FailureCause, JsonValue, WorkEvent } from "./core/work.ts";

const DAY_MS = 86_400_000;
const JUDGE_FILES = ["judge-calls.1.jsonl", "judge-calls.jsonl"] as const;
const EVENT_FILES = ["work-events.1.jsonl", WORK_EVENTS_FILE] as const;
const REPLAY_VERSION = 1;
/** The host's own label for the usage it reports, read as recorded; this package never selects one. */
const HOST_LABEL = "model";

const ajv = new Ajv({ strict: false });

const AMOUNT = {
  type: "object",
  required: ["state", "value"],
  properties: { state: { enum: ["known", "unknown", "estimated"] }, value: { type: ["number", "null"] } },
} as const;

const USAGE_SCHEMA = {
  type: "object",
  required: ["scope", "provider_requests", "models"],
  properties: {
    scope: { type: "string" },
    provider_requests: { type: ["integer", "null"], minimum: 0 },
    models: {
      type: "array",
      items: {
        type: "object",
        required: ["input_uncached", "cache_read", "cache_write", "output", "reported_cost_usd"],
        properties: {
          input_uncached: AMOUNT,
          cache_read: AMOUNT,
          cache_write: AMOUNT,
          output: AMOUNT,
          reported_cost_usd: AMOUNT,
        },
      },
    },
  },
} as const;

const ROLES = [
  "pattern-maintainer",
  "reflector",
  "consolidator",
  "lesson-merger",
  "skill-scout",
  "session-scorer",
  "skill-doctor",
] as const;
const CAUSES = [
  "auth",
  "quota",
  "transient",
  "timeout",
  "invalid-output",
  "gate-rejected",
  "missing-evidence",
  "policy-unavailable",
  "unknown",
] as const;
const OUTCOMES = ["ok", "empty", "unparseable", "unavailable", "error"] as const;

/** The judge trace fields accounting and replay read; every other field is ignored. */
interface CallRow {
  at: string;
  call_id: string;
  run_id: string | null;
  loop: Loop;
  role: LearnRole;
  project: string;
  prompt_sha256: string;
  attempt: number;
  judge_index: number;
  outcome: JudgeOutcome;
  exit_code: number;
  timed_out: boolean;
  stderr_tail: string;
  error_reason?: string | null;
  usage?: JsonValue;
  total_cost_usd: number | null;
  [HOST_LABEL]?: string | null;
  logical_request_id?: string | null;
  invocation_id?: string | null;
  binding?: { declared_route: BillingRoute; observed_route: BillingRoute };
  usage_v1?: AttemptUsage;
  cause?: FailureCause | null;
}

const isCallRow = ajv.compile<CallRow>({
  type: "object",
  required: [
    "at",
    "call_id",
    "run_id",
    "loop",
    "role",
    "project",
    "prompt_sha256",
    "attempt",
    "judge_index",
    "outcome",
    "exit_code",
    "timed_out",
    "stderr_tail",
    "total_cost_usd",
  ],
  properties: {
    at: { type: "string" },
    call_id: { type: "string" },
    run_id: { type: ["string", "null"] },
    loop: { enum: ["review", "memory", "skills"] },
    role: { enum: ROLES },
    project: { type: "string" },
    prompt_sha256: { type: "string" },
    attempt: { type: "integer", minimum: 1 },
    judge_index: { type: "integer", minimum: 0 },
    outcome: { enum: OUTCOMES },
    exit_code: { type: "integer" },
    timed_out: { type: "boolean" },
    stderr_tail: { type: "string" },
    error_reason: { type: ["string", "null"] },
    total_cost_usd: { type: ["number", "null"] },
    [HOST_LABEL]: { type: ["string", "null"] },
    logical_request_id: { type: ["string", "null"] },
    invocation_id: { type: ["string", "null"] },
    binding: {
      type: "object",
      required: ["declared_route", "observed_route"],
      properties: {
        declared_route: { enum: ["subscription", "metered", "unknown"] },
        observed_route: { enum: ["subscription", "metered", "unknown"] },
      },
    },
    usage_v1: USAGE_SCHEMA,
    cause: { enum: [...CAUSES, null] },
  },
});

const isEvent = ajv.compile<WorkEvent>({
  type: "object",
  required: ["v", "at", "event", "invocation_id", "logical_request_id", "fingerprint", "role", "project"],
  properties: {
    v: { const: 1 },
    at: { type: "string" },
    event: { type: "string" },
    invocation_id: { type: "string" },
    logical_request_id: { type: "string" },
    first_enqueued_at: { type: "string" },
    decision: { enum: ["change", "noop", "unavailable"] },
    cause: { type: "string" },
    application: { type: "string" },
  },
});

interface Rows<T> {
  rows: T[];
  malformed: number;
  oldest: string | null;
}

/** Rows of both retained generations; a line that is not valid JSON of the expected shape is counted, not read. */
function readRows<T extends { at: string }>(
  dir: string,
  files: readonly string[],
  check: ValidateFunction<T>,
): Rows<T> {
  const rows: T[] = [];
  let malformed = 0;
  for (const name of files) {
    let text: string;
    try {
      text = readFileSync(join(dir, name), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        malformed += 1;
        continue;
      }
      if (check(parsed)) rows.push(parsed);
      else malformed += 1;
    }
  }
  return { rows, malformed, oldest: rows.map((row) => row.at).toSorted()[0] ?? null };
}

/** An attempt's usage: the work-contract field when the row has it, else normalized from the legacy fields. */
function attemptUsage(row: CallRow): AttemptUsage {
  if (row.usage_v1 !== undefined) return row.usage_v1;
  // A null usage or label reads as absent: usage stays unknown and the label `unreported`.
  return normalizeUsage({
    total_cost_usd: row.total_cost_usd,
    usage: row.usage ?? null,
    [HOST_LABEL]: row[HOST_LABEL] ?? null,
  });
}

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? null;
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : Number((numerator / denominator).toFixed(4));
}

function countBy<T>(items: readonly T[], key: (item: T) => string) {
  const counts = new Map<string, number>();
  for (const entry of items) counts.set(key(entry), (counts.get(key(entry)) ?? 0) + 1);
  return Object.fromEntries(counts);
}

interface WorkAccounting {
  window: { days: number; since: string; until: string };
  coverage: {
    events: { rows: number; malformed: number; oldest: string | null; reaches_past: boolean };
    calls: {
      rows: number;
      malformed: number;
      oldest: string | null;
      reaches_past: boolean;
      /** Attempts linked to a logical request; the rest ran outside the executor (legacy rows). */
      linked: number;
      unlinked: number;
    };
  };
  requests: {
    /** Distinct logical requests a trigger reached in the window. */
    eligible: number;
    /** Triggers (invocations), at least one per eligible request. */
    triggers: number;
    fulfilled: number;
    /** Eligible requests with no fulfilment in the window: pending, deferred or censored. */
    unresolved: number;
  };
  outcomes: Record<string, number>;
  decisions: { change: number; noop: number };
  attempts: {
    /** Judge processes: one per trace row, whatever the provider did inside it. */
    processes: number;
    per_eligible_request: number | null;
    per_fulfilled_request: number | null;
    provider_requests: { known: number; known_attempts: number; unknown_attempts: number };
    by_outcome: Record<string, number>;
    by_cause: Record<string, number>;
    /** Declared billing route per attempt; `unknown` when the runner declared none. */
    by_declared_route: Record<string, number>;
    observed_route_known: number;
  };
  usage: Record<string, UsageTotal>;
  fulfilment_ms: { count: number; p50: number | null; p95: number | null };
  /** The correctness store's view, which events cannot give: what is open now. Null without a store. */
  pending: { open: number; oldest_first_enqueued_at: string | null; holds: number } | null;
}

/** What the store says is open now. Read-only: stats never creates a store that does not exist. */
function pendingWork(config: LearnConfig): WorkAccounting["pending"] {
  if (!existsSync(join(config.runtimeDir, WORK_STORE_FILE))) return null;
  try {
    const store = WorkStore.open(config.runtimeDir);
    const open = store.pending();
    const oldest = open.map((row) => row.first_enqueued_at).toSorted((a, b) => a - b)[0];
    return {
      open: open.length,
      oldest_first_enqueued_at: oldest === undefined ? null : new Date(oldest).toISOString(),
      holds: store.holds().length,
    };
  } catch {
    return null;
  }
}

export function workAccounting(config: LearnConfig, now: number, days: number): WorkAccounting {
  const since = now - days * DAY_MS;
  const inWindow = (iso: string) => {
    const t = Date.parse(iso);
    return Number.isFinite(t) && t >= since && t <= now;
  };
  const events = readRows(config.runtimeDir, EVENT_FILES, isEvent);
  const calls = readRows(config.runtimeDir, JUDGE_FILES, isCallRow);
  const windowEvents = events.rows.filter((row) => inWindow(row.at));
  const windowCalls = calls.rows.filter((row) => inWindow(row.at));

  const triggered = windowEvents.filter((row) => row.event === "enqueued" || row.event === "triggered");
  const eligible = new Set(triggered.map((row) => row.logical_request_id));
  const fulfilledAt = new Map<string, number>();
  for (const row of windowEvents)
    if (row.event === "fulfilled" && !fulfilledAt.has(row.logical_request_id))
      fulfilledAt.set(row.logical_request_id, Date.parse(row.at));
  const firstEnqueued = new Map<string, number>();
  for (const row of windowEvents) {
    if (row.first_enqueued_at === undefined) continue;
    const t = Date.parse(row.first_enqueued_at);
    const known = firstEnqueued.get(row.logical_request_id);
    if (Number.isFinite(t) && (known === undefined || t < known)) firstEnqueued.set(row.logical_request_id, t);
  }
  const waits = [...fulfilledAt]
    .flatMap(([id, at]) => {
      const start = firstEnqueued.get(id);
      return start === undefined || !eligible.has(id) ? [] : [Math.max(0, at - start)];
    })
    .toSorted((a, b) => a - b);
  const fulfilled = [...eligible].filter((id) => fulfilledAt.has(id)).length;

  const usages = windowCalls.map(attemptUsage);
  const providerKnown = usages.filter((usage) => usage.provider_requests !== null);
  const linked = windowCalls.filter((row) => row.logical_request_id !== undefined && row.logical_request_id !== null);
  const linkedEligible = linked.filter((row) => eligible.has(row.logical_request_id ?? ""));

  const pending = pendingWork(config);

  return {
    window: { days, since: new Date(since).toISOString(), until: new Date(now).toISOString() },
    coverage: {
      events: {
        rows: events.rows.length,
        malformed: events.malformed,
        oldest: events.oldest,
        reaches_past: events.oldest === null || Date.parse(events.oldest) > since,
      },
      calls: {
        rows: calls.rows.length,
        malformed: calls.malformed,
        oldest: calls.oldest,
        reaches_past: calls.oldest === null || Date.parse(calls.oldest) > since,
        linked: linked.length,
        unlinked: windowCalls.length - linked.length,
      },
    },
    requests: {
      eligible: eligible.size,
      triggers: triggered.length,
      fulfilled,
      unresolved: eligible.size - fulfilled,
    },
    outcomes: countBy(
      windowEvents.filter((row) => row.event !== "attempt"),
      (row) => row.event,
    ),
    decisions: {
      change: windowEvents.filter((row) => row.event === "accepted" && row.decision === "change").length,
      noop: windowEvents.filter((row) => row.event === "accepted" && row.decision === "noop").length,
    },
    attempts: {
      processes: windowCalls.length,
      per_eligible_request: ratio(linkedEligible.length, eligible.size),
      per_fulfilled_request: ratio(linkedEligible.length, fulfilled),
      provider_requests: {
        known: providerKnown.reduce((sum, usage) => sum + (usage.provider_requests ?? 0), 0),
        known_attempts: providerKnown.length,
        unknown_attempts: usages.length - providerKnown.length,
      },
      by_outcome: countBy(windowCalls, (row) => row.outcome),
      by_cause: countBy(
        windowCalls.filter((row) => row.outcome !== "ok"),
        (row) => row.cause ?? "unclassified",
      ),
      by_declared_route: countBy(windowCalls, (row) => row.binding?.declared_route ?? "unknown"),
      observed_route_known: windowCalls.filter((row) => (row.binding?.observed_route ?? "unknown") !== "unknown")
        .length,
    },
    usage: usageTotals(usages),
    fulfilment_ms: { count: waits.length, p50: percentile(waits, 50), p95: percentile(waits, 95) },
    pending,
  };
}

// Replay.

/** One sanitized historical attempt: no prompt, reply or diagnostic text, only what policy reads. */
interface ReplayAttempt {
  at: string;
  /** The trigger this attempt served; attempts of one chain share it. */
  chain: string;
  loop: Loop;
  role: LearnRole;
  /** A salted digest of the project name, so equal projects group without naming them. */
  project: string;
  prompt_sha256: string;
  judge_index: number;
  outcome: JudgeOutcome;
  cause: FailureCause | null;
  /** The retry facts policy reads from diagnostic text, re-stated: `daily cap reached`, `retry after N s`, or empty. */
  hint: string;
  timed_out: boolean;
  usage: AttemptUsage;
}

export interface ReplayInput {
  v: typeof REPLAY_VERSION;
  /** `retained` rows from a runtime, or `synthetic` fixtures; their frequencies mean different things. */
  kind: "retained" | "synthetic";
  note: string;
  attempts: ReplayAttempt[];
}

const isReplayInput = ajv.compile<ReplayInput>({
  type: "object",
  required: ["v", "kind", "note", "attempts"],
  properties: {
    v: { const: REPLAY_VERSION },
    kind: { enum: ["retained", "synthetic"] },
    note: { type: "string" },
    attempts: {
      type: "array",
      items: {
        type: "object",
        required: [
          "at",
          "chain",
          "loop",
          "role",
          "project",
          "prompt_sha256",
          "judge_index",
          "outcome",
          "cause",
          "hint",
          "timed_out",
          "usage",
        ],
        properties: {
          at: { type: "string" },
          chain: { type: "string" },
          loop: { enum: ["review", "memory", "skills"] },
          role: { enum: ROLES },
          project: { type: "string" },
          prompt_sha256: { type: "string" },
          judge_index: { type: "integer", minimum: 0, maximum: 7 },
          outcome: { enum: OUTCOMES },
          cause: { enum: [...CAUSES, null] },
          hint: { type: "string" },
          timed_out: { type: "boolean" },
          usage: USAGE_SCHEMA,
        },
      },
    },
  },
});

/** A replay input read from text; null with the reason when it is not one. */
export function parseReplayInput(text: string): { input: ReplayInput } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { error: `not JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!isReplayInput(parsed))
    return { error: `not a replay input v${REPLAY_VERSION}: ${ajv.errorsText(isReplayInput.errors)}` };
  return { input: parsed };
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The retry facts in diagnostic text, without the text. */
function retryHint(text: string): string {
  if (/daily cap/i.test(text)) return "daily cap reached";
  const seconds = /retry[- ]after[:\s]+(\d{1,6})/i.exec(text)?.[1];
  return seconds === undefined ? "" : `retry after ${seconds} s`;
}

/**
 * Sanitized replay input from the retained judge trace. Attempts of one executor invocation share
 * its id. Older rows are chained by run and prompt, and a new chain starts at a chain's first
 * attempt, whichever binding it ran on.
 */
export function exportReplayInput(
  config: LearnConfig,
  projectDigest: (project: string) => string,
  since: number,
  now: number,
): ReplayInput {
  const calls = readRows(config.runtimeDir, JUDGE_FILES, isCallRow).rows.filter((row) => {
    const t = Date.parse(row.at);
    return t >= since && t <= now;
  });
  const sorted = calls.toSorted((a, b) => a.at.localeCompare(b.at));
  const open = new Map<string, string>();
  const attempts = sorted.map((row): ReplayAttempt => {
    const key = `${row.run_id ?? "-"}\0${row.prompt_sha256}`;
    let chain = row.invocation_id ?? open.get(key);
    if (row.invocation_id === undefined || row.invocation_id === null) {
      if (chain === undefined || row.attempt === 1) chain = digest(row.call_id).slice(0, 16);
      open.set(key, chain);
    }
    const text = `${row.stderr_tail}\n${row.error_reason ?? ""}`;
    const cause =
      row.outcome === "ok" || row.outcome === "unavailable"
        ? null
        : (row.cause ??
          classifyAttempt({
            code: row.exit_code,
            timedOut: row.timed_out,
            spawnError: false,
            text,
            outcome: row.outcome,
          }));
    return {
      at: row.at,
      chain: chain ?? digest(row.call_id).slice(0, 16),
      loop: row.loop,
      role: row.role,
      project: projectDigest(row.project),
      prompt_sha256: row.prompt_sha256,
      judge_index: row.judge_index,
      outcome: row.outcome,
      cause,
      hint: retryHint(text),
      timed_out: row.timed_out,
      usage: attemptUsage(row),
    };
  });
  return {
    v: REPLAY_VERSION,
    kind: "retained",
    note: `retained judge trace, ${new Date(since).toISOString()} to ${new Date(now).toISOString()}`,
    attempts,
  };
}

interface Chain {
  id: string;
  at: number;
  first: ReplayAttempt;
  attempts: ReplayAttempt[];
}

function chainsOf(input: ReplayInput): Chain[] {
  const byId = new Map<string, Chain>();
  for (const attempt of input.attempts.toSorted((a, b) => a.at.localeCompare(b.at))) {
    const found = byId.get(attempt.chain);
    if (found === undefined)
      byId.set(attempt.chain, { id: attempt.chain, at: Date.parse(attempt.at), first: attempt, attempts: [attempt] });
    else found.attempts.push(attempt);
  }
  return [...byId.values()].toSorted((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

interface ReplayCounts {
  /** Historical triggers: one per chain. */
  triggers: number;
  /** Distinct prompts (role and prompt digest): the eligible logical requests. */
  logical_requests: number;
  dispatched: number;
  held: number;
  /** Process attempts executed. */
  attempts: number;
  /** Triggers that received a usable reply. */
  replies: number;
  /** Historical successes this policy did not reach: held, or stopped before the attempt that succeeded. */
  successes_forgone: number;
  /** Dispatches that needed an attempt history never made; their outcome would be modeled, so none is counted. */
  unobserved: number;
  attempts_by_cause: Record<string, number>;
  usage: Record<string, UsageTotal>;
  provider_requests: { known: number; unknown_attempts: number };
}

function countHistory(chains: readonly Chain[]): ReplayCounts {
  const attempts = chains.flatMap((chain) => chain.attempts);
  return {
    triggers: chains.length,
    logical_requests: new Set(chains.map((chain) => `${chain.first.role}\0${chain.first.prompt_sha256}`)).size,
    dispatched: chains.length,
    held: 0,
    attempts: attempts.length,
    replies: chains.filter((chain) => chain.attempts.some((attempt) => attempt.outcome === "ok")).length,
    successes_forgone: 0,
    unobserved: 0,
    attempts_by_cause: countBy(
      attempts.filter((attempt) => attempt.cause !== null),
      (attempt) => attempt.cause ?? "none",
    ),
    usage: usageTotals(attempts.map((attempt) => attempt.usage)),
    provider_requests: providerRequests(attempts),
  };
}

function providerRequests(attempts: readonly ReplayAttempt[]): ReplayCounts["provider_requests"] {
  const known = attempts.filter((attempt) => attempt.usage.provider_requests !== null);
  return {
    known: known.reduce((sum, attempt) => sum + (attempt.usage.provider_requests ?? 0), 0),
    unknown_attempts: attempts.length - known.length,
  };
}

/** The policy environments replay compares; `legacy` is the self-check against observed history. */
const REPLAY_POLICIES = {
  legacy: { AK_LEARN_JUDGE_POLICY: "legacy", AK_LEARN_JUDGE_BREAKER_HOURS: "0" },
  enforce: { AK_LEARN_JUDGE_POLICY: "enforce" },
} as const;

/** Replay every chain under one policy, in a scratch runtime that is removed afterwards. */
function replayUnder(input: ReplayInput, policyEnv: Readonly<Record<string, string>>): ReplayCounts {
  const chains = chainsOf(input);
  const bindings = Math.max(1, ...input.attempts.map((attempt) => attempt.judge_index + 1));
  const scratch = mkdtempSync(join(tmpdir(), "ak-replay-"));
  try {
    const fallbacks = Array.from({ length: bindings - 1 }, (_, index) => `replay-binding-${index + 1}`);
    const config = loadConfig({
      CLAUDE_CONFIG_DIR: join(scratch, "config"),
      AK_LEARN_JUDGE: "replay-binding-0",
      AK_LEARN_JUDGE_FALLBACKS: JSON.stringify(fallbacks),
      ...policyEnv,
    });
    const commands = [config.judgeCommand, ...config.judgeFallbackCommands];
    let now = 0;
    let current: Chain | null = null;
    const executed: ReplayAttempt[] = [];
    let unobserved = 0;
    let forgone = 0;
    let sent = false;
    const send: SendFn = (_prompt, _context, options) => {
      const chain = current;
      if (chain === null) throw new Error("replay send outside a chain");
      sent = true;
      const made: AttemptRecord[] = [];
      let reply: SentJudge["reply"] = null;
      let missing = false;
      let declared: SentJudge["declared"] = null;
      let advance = true;
      for (let index = 0; index < bindings && reply === null && declared === null && advance; index += 1) {
        const command = commands[index] ?? [`replay-binding-${index}`];
        const descriptor = bindingDescriptor(command, index, config.judgeBindings);
        if (options?.eligible !== undefined && !options.eligible(index, descriptor)) continue;
        const recorded = chain.attempts.filter((attempt) => attempt.judge_index === index);
        if (recorded.length === 0) {
          // History stopped before this binding: what it would have done is not observed.
          missing = true;
          break;
        }
        for (const attempt of recorded) {
          executed.push(attempt);
          made.push({
            call_id: `${chain.id}:${made.length}`,
            index,
            binding: descriptor,
            outcome: attempt.outcome,
            cause: attempt.cause,
            text: attempt.hint,
            timed_out: attempt.timed_out,
          });
          if (attempt.outcome === "unavailable") {
            declared = { why: "unavailable", source: "role" };
            break;
          }
          if (attempt.outcome === "ok") {
            reply = { replayed: true };
            break;
          }
        }
        const last = recorded.at(-1);
        advance =
          chain.attempts.some((attempt) => attempt.judge_index > index) ||
          (last?.outcome === "error" && (last.timed_out || last.cause === "quota" || last.cause === "transient"));
      }
      if (declared !== null) return { reply: null, failure: null, cause: null, attempts: made, declared };
      if (missing && reply === null) unobserved += 1;
      const last = made.at(-1);
      return {
        reply,
        failure: reply === null ? (last?.cause ?? "unobserved") : null,
        cause: reply === null ? (last?.cause ?? "unknown") : null,
        attempts: made,
        declared: null,
      };
    };
    const runtime = workRuntime(config, send, undefined, { now: () => now, random: () => 0.5 });
    let dispatched = 0;
    let held = 0;
    let replies = 0;
    for (const chain of chains) {
      current = chain;
      now = chain.at;
      sent = false;
      const judgment = runtime.begin(
        `replay\0${chain.first.prompt_sha256}`,
        { loop: chain.first.loop, role: chain.first.role, project: chain.first.project, runId: null },
        { ledgerScope: chain.first.project, gateVersion: "replay@1" },
      );
      if (sent) dispatched += 1;
      else held += 1;
      if (judgment.execution.kind === "candidate") replies += 1;
      else if (chain.attempts.some((attempt) => attempt.outcome === "ok")) forgone += 1;
    }
    current = null;
    return {
      triggers: chains.length,
      logical_requests: new Set(chains.map((chain) => `${chain.first.role}\0${chain.first.prompt_sha256}`)).size,
      dispatched,
      held,
      attempts: executed.length,
      replies,
      successes_forgone: forgone,
      unobserved,
      attempts_by_cause: countBy(
        executed.filter((attempt) => attempt.cause !== null),
        (attempt) => attempt.cause ?? "none",
      ),
      usage: usageTotals(executed.map((attempt) => attempt.usage)),
      provider_requests: providerRequests(executed),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

interface ReplayReport {
  replay_version: typeof REPLAY_VERSION;
  input: {
    sha256: string;
    kind: ReplayInput["kind"];
    note: string;
    attempts: number;
    first: string | null;
    last: string | null;
  };
  assumptions: string[];
  observed: ReplayCounts;
  policies: Record<string, ReplayCounts>;
  /** `legacy` replay reproduced the observed history exactly. */
  self_check: boolean;
  /** Candidate minus observed, per policy; usage only over buckets known on both sides. */
  avoided: Record<string, { attempts: number; attempts_ratio: number | null; known_usage: Record<string, number> }>;
}

export function replayReport(input: ReplayInput, inputText: string): ReplayReport {
  const chains = chainsOf(input);
  const observed = countHistory(chains);
  const policies: Record<string, ReplayCounts> = {};
  for (const [name, env] of Object.entries(REPLAY_POLICIES)) policies[name] = replayUnder(input, env);
  const legacy = policies.legacy;
  const selfCheck =
    legacy !== undefined &&
    legacy.dispatched === observed.dispatched &&
    legacy.attempts === observed.attempts &&
    legacy.replies === observed.replies &&
    legacy.unobserved === observed.unobserved;
  const avoided: ReplayReport["avoided"] = {};
  for (const [name, counts] of Object.entries(policies)) {
    const knownUsage: Record<string, number> = {};
    for (const [bucket, total] of Object.entries(counts.usage)) {
      const base = observed.usage[bucket];
      if (base === undefined || base.unknown_attempts > 0 || total.unknown_attempts > 0) continue;
      knownUsage[bucket] = Number((base.known - total.known).toFixed(6));
    }
    avoided[name] = {
      attempts: observed.attempts - counts.attempts,
      attempts_ratio: ratio(observed.attempts - counts.attempts, observed.attempts),
      known_usage: knownUsage,
    };
  }
  const times = input.attempts.map((attempt) => attempt.at).toSorted();
  return {
    replay_version: REPLAY_VERSION,
    input: {
      sha256: digest(inputText),
      kind: input.kind,
      note: input.note,
      attempts: input.attempts.length,
      first: times[0] ?? null,
      last: times.at(-1) ?? null,
    },
    assumptions: [
      "Triggers replay at their recorded times with an injected clock; retry jitter is fixed at its midpoint.",
      "A dispatched trigger receives the outcomes its attempts recorded: those outcomes are observed.",
      "Whether a held trigger would have succeeded is not known: a historical success it skipped is counted as forgone, never as saved.",
      "Dispatch decisions under a candidate policy are modeled; held triggers do not change later prompts in this replay.",
      `Input kind ${input.kind}: synthetic frequencies validate mechanics only, not production rates.`,
      "Usage avoided is reported only for buckets known on every attempt of both sides; nothing is priced.",
    ],
    observed,
    policies,
    self_check: selfCheck,
    avoided,
  };
}

/** The human-readable form of a replay report. */
export function renderReplay(report: ReplayReport): string[] {
  const names = Object.keys(report.policies);
  const row = (label: string, pick: (counts: ReplayCounts) => number) =>
    `| ${label} | ${pick(report.observed)} | ${names.map((name) => pick(report.policies[name] ?? report.observed)).join(" | ")} |`;
  return [
    `replay v${report.replay_version}: ${report.input.attempts} attempts (${report.input.kind}), input sha256 ${report.input.sha256.slice(0, 16)}`,
    `window ${report.input.first ?? "-"} .. ${report.input.last ?? "-"}; self-check ${report.self_check ? "passed" : "FAILED"}`,
    "",
    `| measure | observed | ${names.join(" | ")} |`,
    `|---|---|${names.map(() => "---|").join("")}`,
    row("triggers", (counts) => counts.triggers),
    row("logical requests", (counts) => counts.logical_requests),
    row("dispatched", (counts) => counts.dispatched),
    row("held", (counts) => counts.held),
    row("process attempts", (counts) => counts.attempts),
    row("replies", (counts) => counts.replies),
    row("successes forgone", (counts) => counts.successes_forgone),
    row("unobserved dispatches", (counts) => counts.unobserved),
    "",
    ...names.map((name) => {
      const avoided = report.avoided[name];
      return `${name}: ${avoided?.attempts ?? 0} attempts avoided (${avoided?.attempts_ratio ?? "n/a"} of observed)`;
    }),
    "",
    ...report.assumptions.map((line) => `- ${line}`),
  ];
}

/** The human-readable form of the accounting report. */
export function renderAccounting(report: WorkAccounting): string[] {
  const usage = Object.entries(report.usage).map(
    ([bucket, total]) =>
      `${bucket}: ${total.known} known over ${total.known_attempts}, ${total.unknown_attempts} unknown`,
  );
  return [
    `work accounting ${report.window.since} .. ${report.window.until}`,
    `coverage: ${report.coverage.events.rows} events (${report.coverage.events.malformed} malformed${report.coverage.events.reaches_past ? ", window reaches past retention" : ""}); ` +
      `${report.coverage.calls.rows} attempts (${report.coverage.calls.malformed} malformed, ${report.coverage.calls.unlinked} unlinked${report.coverage.calls.reaches_past ? ", window reaches past retention" : ""})`,
    `requests: ${report.requests.eligible} eligible, ${report.requests.triggers} triggers, ${report.requests.fulfilled} fulfilled, ${report.requests.unresolved} unresolved`,
    `decisions: ${report.decisions.change} change, ${report.decisions.noop} no-op`,
    `attempts: ${report.attempts.processes} processes; per eligible request ${report.attempts.per_eligible_request ?? "n/a"}, per fulfilled ${report.attempts.per_fulfilled_request ?? "n/a"}; ` +
      `provider requests ${report.attempts.provider_requests.known} over ${report.attempts.provider_requests.known_attempts} attempts, ${report.attempts.provider_requests.unknown_attempts} unknown`,
    `outcomes: ${
      Object.entries(report.outcomes)
        .map(([name, count]) => `${name} ${count}`)
        .join(", ") || "-"
    }`,
    `routes (declared): ${
      Object.entries(report.attempts.by_declared_route)
        .map(([name, count]) => `${name} ${count}`)
        .join(", ") || "-"
    }; observed route known on ${report.attempts.observed_route_known}`,
    `usage: ${usage.join("; ")}`,
    `fulfilment: ${report.fulfilment_ms.count} requests, p50 ${report.fulfilment_ms.p50 ?? "n/a"} ms, p95 ${report.fulfilment_ms.p95 ?? "n/a"} ms`,
    report.pending === null
      ? "pending: no work store"
      : `pending: ${report.pending.open} open, oldest since ${report.pending.oldest_first_enqueued_at ?? "-"}, ${report.pending.holds} holds`,
  ];
}
