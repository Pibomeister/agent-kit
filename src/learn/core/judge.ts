/**
 * The one judgement call the learning runtime makes: a prompt in, a JSON object out.
 *
 * The commands are configuration (`AK_LEARN_JUDGE` and `AK_LEARN_JUDGE_FALLBACKS`), so which model answers is
 * the runner's binding and never this package's (ruling
 * `learning-judge-is-runner-bound`). Whatever comes back is checked by
 * deterministic gates before it touches a ledger; the judge never sets counts,
 * status, ids or rates.
 */
import { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import Ajv from "ajv";
import type { LearnConfig } from "./config.ts";
import type { Loop } from "./paths.ts";
import { run } from "./proc.ts";
import { breakerKey, openFailure, recordBreaker } from "./breaker.ts";
import { scrubSecrets } from "./secrets.ts";
import { gateJsonText, gateText, readText } from "./store.ts";
import type { LearnRole } from "./roles.ts";
import { carrierOf, recordJudgeAttempt } from "./trace.ts";
import { bindingDescriptor } from "./binding.ts";
import { workRuntime, type WorkRuntime } from "./executor.ts";
import {
  authenticationFailure,
  availabilityFailure,
  classifyAttempt,
  EX_TEMPFAIL,
  failureSummary,
  retryHint,
} from "./policy.ts";
import { normalizeUsage } from "./usage.ts";
import type { AttemptUsage, BindingDescriptor, FailureCause } from "./work.ts";

/** Variables that make a nested CLI believe it is running inside the parent session. */
const NESTED_SESSION_VARS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"];
/** Trace context the judge must not inherit: it gets its own child carrier instead. */
const TRACE_CONTEXT_VARS = ["TRACEPARENT", "TRACESTATE", "BAGGAGE"];
const HOST_MODEL_FIELD = "model";
/**
 * Variables that would bill a call to an account instead of the host's signed-in seat:
 * an API key or bearer token for any provider, a provider base URL that reroutes the
 * call, the switches that send the host CLI to a cloud provider, and the proxy and
 * trusted-CA variables that let a middlebox reroute or read it. A subscription-only judge
 * never sees them. Proxy names are honoured in either case, so the match ignores case.
 */
const METERED_VARS =
  /(?:_API_KEY|_AUTH_TOKEN|_BEARER_TOKEN|_BASE_URL)$|^AWS_BEARER_TOKEN|^CLAUDE_CODE_USE_|^(?:HTTPS?|ALL)_PROXY$|^NODE_EXTRA_CA_CERTS$/i;
/**
 * The `METERED_VARS` names the host CLI is known to read, blanked when the user's
 * `settings.json` cannot be read as an object, since its own names are then unknown.
 */
const KNOWN_METERED_NAMES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NODE_EXTRA_CA_CERTS",
];
/** OpenTelemetry switches a subscription-only judge always has off: the prompt is a whole session. */
const OTEL_CONTENT_OFF = { OTEL_LOG_USER_PROMPTS: "0", OTEL_LOG_TOOL_DETAILS: "0" };

/**
 * `env` without the variables that could meter a judge call (`METERED_VARS`), and with
 * OpenTelemetry content logging forced off. Names are compared, values never read.
 */
export function subscriptionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(env).filter(([key]) => !METERED_VARS.test(key))), ...OTEL_CONTENT_OFF };
}

function jsonObject(text: string): HostEnvelope | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return validateHostEnvelope(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The host CLI's command with a `--settings` layer that blanks what the user's
 * `settings.json` or the command's own `--settings` would reapply over `subscriptionEnv`:
 * each `METERED_VARS` name in either `env`, and `apiKeyHelper`. The layer also forces
 * OpenTelemetry content logging off. The flag layer outranks
 * user settings, so the call stays on the signed-in seat. The command's own `--settings` layers, in either form,
 * become one merged layer, the last given winning as the host would read it; a file
 * path is read from `cwd`, where the judge runs. Null for any other command: only `claude`
 * itself is known to read this layer, and a launcher such as `env` or `npx` can set its own
 * environment or run something else.
 */
/**
 * The user's `settings.json` as an object. Only a missing file reads as no settings; a file
 * that is present but unreadable (EACCES, EISDIR, EIO, ...), does not parse, or is not an
 * object reads as null, so the caller fails closed.
 */
function userSettings(path: string): HostEnvelope | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT" ? {} : null;
  }
  return jsonObject(text);
}

export function subscriptionCommand(command: readonly string[], configDir: string, cwd: string): string[] | null {
  if (command[0] === undefined || basename(command[0]) !== "claude") return null;
  // A user settings.json that is present but cannot be read as an object fails closed: which of
  // its keys the host would still apply is unknown, so every known metered name and `apiKeyHelper` are blanked.
  const user = userSettings(join(configDir, "settings.json"));
  const userEnv =
    user === null
      ? Object.fromEntries(KNOWN_METERED_NAMES.map((name) => [name, ""]))
      : validateHostEnvelope(user.env)
        ? user.env
        : {};
  const rest: string[] = [];
  let given: string | undefined;
  for (let index = 1; index < command.length; index += 1) {
    const arg = command[index] ?? "";
    if (arg === "--settings") {
      given = command[index + 1];
      index += 1;
    } else if (arg.startsWith("--settings=")) given = arg.slice("--settings=".length);
    else rest.push(arg);
  }
  const base =
    jsonObject(
      given === undefined || given.trimStart().startsWith("{") ? (given ?? "{}") : readText(resolve(cwd, given)),
    ) ?? {};
  const baseEnv = validateHostEnvelope(base.env) ? base.env : {};
  const blanked = [...Object.keys(userEnv), ...Object.keys(baseEnv)].filter((key) => METERED_VARS.test(key));
  const helper = user === null || "apiKeyHelper" in user || "apiKeyHelper" in base ? { apiKeyHelper: "" } : {};
  const text = JSON.stringify({
    ...base,
    env: { ...baseEnv, ...Object.fromEntries(blanked.map((key) => [key, ""])), ...OTEL_CONTENT_OFF },
    ...helper,
  });
  return [command[0], "--settings", text, ...rest];
}

export interface CommandJudgeOptions {
  /**
   * Drop every metered credential from the judge's environment, so a call runs on the signed-in seat or fails.
   * A command other than `claude` cannot be held to that, so it is not run and the reply declares it unavailable.
   */
  subscriptionOnly?: boolean;
}

export interface JudgeCallContext {
  /** The enclosing span's id (`trace.ts` `runOf`); null outside a span. */
  runId: string | null;
  /** The enclosing span's trace; absent or null roots a fresh trace for the call. */
  traceId?: string | null;
  loop: Loop;
  role: LearnRole;
  project: string;
  onProcessResult?: (failure: "auth" | "timeout" | null) => void;
}

export type JudgeFn = (prompt: string, context: JudgeCallContext) => Record<string, unknown> | null;

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type HostEnvelope = Record<string, JsonValue>;

/** What the caller got: `ok` is a usable reply, every other value is a failed call. */
export type JudgeOutcome = "ok" | "empty" | "unparseable" | "unavailable" | "error";

export interface JudgeTraceRow {
  at: string;
  call_id: string;
  run_id: string | null;
  trace_id: string;
  /** This attempt's own span: the judge receives it as its `TRACEPARENT`. */
  span_id: string;
  parent_span_id: string | null;
  loop: Loop;
  role: LearnRole;
  project: string;
  prompt_sha256: string;
  prompt_chars: number;
  attempt: number;
  /** Zero for the primary; subsequent indices follow the configured fallback order. */
  judge_index: number;
  /** Identifies the configured argv without storing arguments that may contain credentials. */
  judge_command_sha256: string;
  outcome: JudgeOutcome;
  exit_code: number;
  timed_out: boolean;
  stderr_tail: string;
  duration_ms: number;
  [HOST_MODEL_FIELD]: string | null;
  usage: JsonValue;
  total_cost_usd: number | null;
  session_id: string | null;
  is_error: boolean | null;
  /** Null unless `outcome` is `error`; `unknown` when the attempt failed and said nothing about why. */
  error_class: JudgeErrorClass | null;
  /** A filtered failure summary. A generic reason can stand in for omitted diagnostics. */
  error_reason: string | null;
  error_subtype: string | null;
  retry_hint?: string;
  /**
   * Work-contract fields (ADR-0019), additive: older readers ignore them. `cause` is the policy's
   * classification of a failed attempt (`policy.ts`); null for a usable or declared-unavailable reply.
   */
  logical_request_id?: string | null;
  invocation_id?: string | null;
  binding?: BindingDescriptor;
  usage_v1?: AttemptUsage;
  cause?: FailureCause | null;
}

/** Which logical request and trigger an attempt serves; absent for a call made outside the executor. */
export interface AttemptLink {
  logicalRequestId: string;
  invocationId: string;
}

/** One dispatched process, as the executor sees it. */
export interface AttemptRecord {
  call_id: string;
  index: number;
  binding: BindingDescriptor;
  outcome: JudgeOutcome;
  /** Null for `ok` and for a role's declared unavailable. */
  cause: FailureCause | null;
  /** The redacted failure text the cause was read from. */
  text: string;
  timed_out: boolean;
}

/** `reported` means the host supplied diagnostics, even if filtering removed their text. */
type JudgeErrorClass = "timeout" | "auth" | "service" | "reported" | "unknown";

const STDERR_TAIL_BYTES = 2 * 1024;
const TRACE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Retained trace generations, oldest first; `rotateTrace` moves the second over the first. */
const TRACE_GENERATIONS = ["judge-calls.1.jsonl", "judge-calls.jsonl"] as const;
/**
 * The runtime directory's database. With `AK_LEARN_TRACE=full` its one table, `judge_bodies`, holds each
 * retained call's prompt and, for a usable (`ok`) outcome, its reply, keyed by call id; a failed attempt
 * stores only its filtered `error_reason` (or an empty string), never raw `stdout` or `envelope.result`.
 * Created only for full tracing; later metadata-only runs still prune an existing database on rotation.
 */
export const JUDGE_BODIES_FILE = "trace.sqlite";
/** Where an older version wrote one file per body, `<call id>.prompt` and `.reply`. Rotation still removes them. */
const LEGACY_BODIES_DIR = "judge-bodies";
const BODIES_BUSY_MS = 5_000;
const jsonValidator = new Ajv({ strict: false });
const validateHostEnvelope = jsonValidator.compile<HostEnvelope>({ type: "object" });
const validateString = jsonValidator.compile<string>({ type: "string" });
const validateNumber = jsonValidator.compile<number>({ type: "number" });
const validateBoolean = jsonValidator.compile<boolean>({ type: "boolean" });

export interface JudgeTraceSummary {
  calls: number;
  failures: number;
  totalCostUsd: number;
}

/** The fields of a retained judge row that usage metrics read; never `stderr_tail`, usage bodies or prompts. */
export interface JudgeStatsRow {
  at: string;
  run_id: string | null;
  loop: Loop;
  role: LearnRole;
  outcome: JudgeOutcome;
  duration_ms: number;
  total_cost_usd: number | null;
}

interface JudgeTraceSummaryRow extends JudgeStatsRow {
  call_id: string;
}

const validateJudgeTraceSummaryRow = jsonValidator.compile<JudgeTraceSummaryRow>({
  type: "object",
  required: ["at", "call_id", "run_id", "loop", "role", "outcome", "duration_ms", "total_cost_usd"],
  properties: {
    at: { type: "string" },
    call_id: { type: "string", pattern: "^[0-9a-f-]{36}$" },
    run_id: { type: ["string", "null"] },
    loop: { enum: ["review", "memory", "skills"] },
    role: { type: "string" },
    outcome: { enum: ["ok", "empty", "unparseable", "unavailable", "error"] },
    duration_ms: { type: "number", minimum: 0 },
    total_cost_usd: { type: ["number", "null"] },
  },
  additionalProperties: true,
});

function stderrTail(stderr: string): string {
  const bytes = Buffer.from(stderr);
  if (bytes.byteLength <= STDERR_TAIL_BYTES) return stderr;
  let tail = bytes.subarray(bytes.byteLength - STDERR_TAIL_BYTES).toString("utf8");
  while (Buffer.byteLength(tail) > STDERR_TAIL_BYTES) tail = tail.slice(1);
  return tail;
}

function hostEnvelope(stdout: string): HostEnvelope {
  return jsonObject(stdout.trim()) ?? {};
}

function stringField(value: JsonValue | undefined): string | null {
  return validateString(value) ? value : null;
}

function numberField(value: JsonValue | undefined): number | null {
  return validateNumber(value) ? value : null;
}

function booleanField(value: JsonValue | undefined): boolean | null {
  return validateBoolean(value) ? value : null;
}

/** The envelope's own model field, or the names its per-model usage is keyed by. */
function hostModel(envelope: HostEnvelope): string | null {
  const named = stringField(envelope[HOST_MODEL_FIELD]);
  if (named !== null) return named;
  const byModel = envelope.modelUsage;
  if (!validateHostEnvelope(byModel)) return null;
  const names = Object.keys(byModel);
  return names.length === 0 ? null : names.join(",");
}

function usageCount(usage: JsonValue | undefined, field: string): number {
  if (!validateHostEnvelope(usage)) return 0;
  const value = numberField(usage[field]);
  return value !== null && Number.isInteger(value) && value >= 0 ? value : 0;
}

function traceSummaryRow(line: string): JudgeTraceSummaryRow | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return validateJudgeTraceSummaryRow(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function traceRows(path: string): JudgeTraceSummaryRow[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const rows: JudgeTraceSummaryRow[] = [];
  for (const line of text.split("\n")) {
    const row = traceSummaryRow(line);
    if (row !== null) rows.push(row);
  }
  return rows;
}

function openBodies(config: LearnConfig): Database {
  const db = new Database(join(config.runtimeDir, JUDGE_BODIES_FILE), { create: true });
  db.exec(`PRAGMA busy_timeout = ${BODIES_BUSY_MS}`);
  db.exec(
    "CREATE TABLE IF NOT EXISTS judge_bodies (call_id TEXT PRIMARY KEY, prompt TEXT NOT NULL, reply TEXT NOT NULL)",
  );
  return db;
}

/** The body database when a full trace has created it, else null; never creates it. */
function existingBodies(config: LearnConfig): Database | null {
  return existsSync(join(config.runtimeDir, JUDGE_BODIES_FILE)) ? openBodies(config) : null;
}

/** Move the current trace over the previous one, dropping the bodies of the calls that leave with it. */
function rotateTrace(config: LearnConfig, trace: string): void {
  const rotated = join(config.runtimeDir, TRACE_GENERATIONS[0]);
  const leaving = traceRows(rotated).map((row) => row.call_id);
  const db = existingBodies(config);
  if (db !== null) {
    try {
      const drop = db.query<unknown, [string]>("DELETE FROM judge_bodies WHERE call_id = ?1");
      db.transaction(() => {
        for (const callId of leaving) drop.run(callId);
      })();
    } finally {
      db.close();
    }
  }
  const legacy = join(config.runtimeDir, LEGACY_BODIES_DIR);
  for (const callId of leaving) {
    rmSync(join(legacy, `${callId}.prompt`), { force: true });
    rmSync(join(legacy, `${callId}.reply`), { force: true });
  }
  renameSync(trace, rotated);
}

/** Store one call's prompt and reply behind the runtime directory's secret gate. */
function writeBodies(config: LearnConfig, callId: string, prompt: string, reply: string): void {
  const label = join(config.runtimeDir, `${JUDGE_BODIES_FILE}#judge_bodies`, callId);
  const db = openBodies(config);
  try {
    db.query<unknown, [string, string, string]>(
      "INSERT OR REPLACE INTO judge_bodies (call_id, prompt, reply) VALUES (?1, ?2, ?3)",
    ).run(
      callId,
      gateText(config.runtimeDir, `${label}.prompt`, prompt),
      gateText(config.runtimeDir, `${label}.reply`, reply),
    );
  } finally {
    db.close();
  }
}

/**
 * Append one row per attempt to `judge-calls.jsonl` in the runtime directory.
 * Best-effort: a trace that cannot be written never fails the judge call.
 */
function traceAttempt(
  config: LearnConfig,
  prompt: string,
  context: JudgeCallContext,
  carrier: { traceId: string; spanId: string },
  attempt: number,
  startedAt: number,
  result: ReturnType<typeof run>,
  outcome: JudgeOutcome,
  binding: { index: number; command: readonly string[]; descriptor: BindingDescriptor },
  link: AttemptLink | undefined,
  cause: FailureCause | null,
  error: Pick<JudgeTraceRow, "error_class" | "error_reason" | "error_subtype" | "retry_hint">,
): string {
  const callId = randomUUID();
  try {
    const envelope = hostEnvelope(result.stdout);
    // The span's totals come first, so a trace file that cannot be written does not drop the attempt from them.
    recordJudgeAttempt(context.runId, {
      ok: outcome === "ok",
      costUsd: numberField(envelope.total_cost_usd),
      inputTokens: usageCount(envelope.usage, "input_tokens"),
      outputTokens: usageCount(envelope.usage, "output_tokens"),
    });
    mkdirSync(config.runtimeDir, { recursive: true });
    const trace = join(config.runtimeDir, TRACE_GENERATIONS[1]);
    const row: JudgeTraceRow = {
      at: new Date(startedAt).toISOString(),
      call_id: callId,
      run_id: context.runId,
      trace_id: carrier.traceId,
      span_id: carrier.spanId,
      // A run id outside a span (a dated id) names no span, so the attempt has no span parent.
      parent_span_id: context.runId !== null && /^[0-9a-f]{16}$/.test(context.runId) ? context.runId : null,
      loop: context.loop,
      role: context.role,
      project: context.project,
      prompt_sha256: createHash("sha256").update(prompt).digest("hex"),
      prompt_chars: prompt.length,
      attempt,
      judge_index: binding.index,
      judge_command_sha256: createHash("sha256").update(JSON.stringify(binding.command)).digest("hex"),
      outcome,
      exit_code: result.code,
      timed_out: result.timedOut,
      stderr_tail: stderrTail(result.stderr),
      duration_ms: Date.now() - startedAt,
      [HOST_MODEL_FIELD]: hostModel(envelope),
      usage: envelope.usage ?? null,
      total_cost_usd: numberField(envelope.total_cost_usd),
      session_id: stringField(envelope.session_id),
      is_error: booleanField(envelope.is_error),
      ...error,
      logical_request_id: link?.logicalRequestId ?? null,
      invocation_id: link?.invocationId ?? null,
      binding: binding.descriptor,
      usage_v1: normalizeUsage(envelope),
      cause,
    };
    const line = gateJsonText(config.runtimeDir, trace, `${JSON.stringify(row)}\n`);
    if (existsSync(trace) && statSync(trace).size + Buffer.byteLength(line) > config.traceMaxBytes)
      rotateTrace(config, trace);
    appendFileSync(trace, line);
    if (config.traceFull) {
      // Full tracing keeps a usable reply. A failed attempt stores only the filtered reason, never raw stdout.
      const reply = outcome === "ok" ? (stringField(envelope.result) ?? result.stdout) : (error.error_reason ?? "");
      writeBodies(config, callId, prompt, reply);
    }
  } catch {
    return callId;
  }
  return callId;
}

/** Every retained judge row, oldest generation first, reduced to the fields usage metrics read. */
export function judgeRows(config: LearnConfig): JudgeStatsRow[] {
  return TRACE_GENERATIONS.flatMap((name) =>
    traceRows(join(config.runtimeDir, name)).map(
      ({ at, run_id, loop, role, outcome, duration_ms, total_cost_usd }) => ({
        at,
        run_id,
        loop,
        role,
        outcome,
        duration_ms,
        total_cost_usd,
      }),
    ),
  );
}

/** Calls, calls without a usable reply and reported cost in the retained trace over the last 24 hours. */
export function judgeTraceSummary(config: LearnConfig, now = Date.now()): JudgeTraceSummary {
  const summary: JudgeTraceSummary = { calls: 0, failures: 0, totalCostUsd: 0 };
  const cutoff = now - TRACE_WINDOW_MS;
  for (const row of judgeRows(config)) {
    const at = Date.parse(row.at);
    if (!Number.isFinite(at) || at < cutoff || at > now) continue;
    summary.calls += 1;
    if (row.outcome !== "ok") summary.failures += 1;
    if (row.total_cost_usd !== null && Number.isFinite(row.total_cost_usd)) summary.totalCostUsd += row.total_cost_usd;
  }
  return summary;
}

/**
 * Pull the first JSON object out of a judge reply. Accepts the host's JSON
 * envelope (`{"result": "..."}`), a bare object, a fenced block or an object
 * embedded in prose.
 */
export function extractJson(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (trimmed === "") return null;
  let content: unknown;
  try {
    const wrapper = JSON.parse(trimmed) as unknown;
    content =
      wrapper !== null && typeof wrapper === "object" && !Array.isArray(wrapper) && "result" in wrapper
        ? wrapper.result
        : wrapper;
  } catch {
    content = trimmed;
  }
  if (content !== null && typeof content === "object" && !Array.isArray(content))
    return content as Record<string, unknown>;
  if (typeof content !== "string") return null;
  const fenced = /```(?:json)?\s*(\{[\s\S]*\})\s*```/.exec(content);
  const bare = fenced ?? /(\{[\s\S]*\})/.exec(content);
  if (bare === null) return null;
  try {
    const parsed = JSON.parse(bare[1]!) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * A role's declared `unavailable` (`{"unavailable": "<why>"}`). It is a result, not a
 * malformed reply: callers treat it as a failed run that writes nothing, and it is
 * never retried (ruling `required-lane-failure-is-unavailable`).
 */
export function declaredUnavailable(reply: Record<string, unknown> | null): string | null {
  if (reply === null) return null;
  const why = reply.unavailable;
  return typeof why === "string" && Object.keys(reply).length === 1 ? why : null;
}

function judgeOutcome(result: ReturnType<typeof run>, parsed: ReturnType<JudgeFn>): JudgeOutcome {
  if (result.timedOut || result.code !== 0 || hostEnvelope(result.stdout).is_error === true) return "error";
  if (result.stdout.trim() === "") return "empty";
  if (parsed === null) return "unparseable";
  return declaredUnavailable(parsed) === null ? "ok" : "unavailable";
}

const ERROR_LINE =
  /^\s*(?:error:|fatal:|quota\b|rate limit\b|HTTP [45]\d\d\b|unauthorized\b|service unavailable\b|bad request\b|spawnSync\b|ENOENT\b|executable not found\b|command not found\b|no such file\b)/i;

/** A host `result` that is a judge reply, not an error message: JSON, a fence, or prose wrapped around either. */
function judgeReplyResult(result: string): boolean {
  return /```/.test(result) || extractJson(result) !== null || /^\s*(?:\{|\[)/.test(result);
}

function diagnosticResult(result: string): boolean {
  return (
    ERROR_LINE.test(result) ||
    authenticationFailure(result) ||
    availabilityFailure(result) ||
    /\b(?:EACCES|command not found|no such file)\b/i.test(result)
  );
}

function errorResult(field: HostEnvelope): string | null {
  const result = stringField(field.result);
  if (field.is_error !== true || field.subtype === "success" || !result) return null;
  // Reply text stays out of the stored summary. A host error message is kept only when it names a failure.
  if (judgeReplyResult(result) || !diagnosticResult(result)) return null;
  return result;
}

/** The part of a complete record that may be stored: only fields that name an error. */
function storedFields(envelope: HostEnvelope): string {
  const fields = [envelope];
  const values: (string | null)[] = [];
  for (const field of fields) {
    if (field.is_error === false || field.subtype === "success") continue;
    const message = stringField(field.message);
    const identified =
      field.is_error === true ||
      field.type === "error" ||
      (field.result === undefined &&
        (field !== envelope || statusField(field.status ?? field.status_code ?? null) !== null));
    values.push(
      errorResult(field),
      field.is_error === true ? stringField(field.subtype) : null,
      stringField(field.error) ?? statusField(field.error ?? null),
      stringField(field.errors),
      identified || ERROR_LINE.test(message ?? "") ? message : null,
    );
    if (identified)
      for (const value of [field.type, field.code, field.status, field.status_code])
        values.push(validateNumber(value) ? String(value) : stringField(value));
    if (validateHostEnvelope(field.error)) fields.push(field.error);
    if (!Array.isArray(field.errors)) continue;
    for (const entry of field.errors) {
      if (validateString(entry)) values.push(entry);
      else if (validateHostEnvelope(entry)) fields.push(entry);
    }
  }
  return values.filter((value) => value !== null).join("\n");
}

/** An HTTP error status, as the string to match; null for any other value. */
function statusField(value: JsonValue): string | null {
  return (validateNumber(value) || validateString(value)) && /^[45]\d\d$/.test(String(value)) ? String(value) : null;
}

const STATUS_KEY = /(?:error|code|status)(?:s?\[\])?$/i;

/**
 * What a complete record says for the fallback decision. It drops only what is known to say nothing
 * about availability: a successful reply, and a number that is a measurement instead of a status.
 * Error shapes differ by host, so an unfamiliar field still counts.
 */
function signalFields(record: HostEnvelope): string {
  const values: string[] = [];
  const pending: [string, JsonValue][] = [["", record]];
  for (const [key, value] of pending) {
    if (validateString(value)) values.push(value);
    else if (Array.isArray(value)) for (const entry of value) pending.push([`${key}[]`, entry]);
    else if (validateHostEnvelope(value)) {
      // The host can report a failure as `subtype: "success"` with `is_error: true`.
      if (value.is_error === false || (value.subtype === "success" && value.is_error !== true)) continue;
      for (const entry of Object.entries(value)) pending.push(entry);
    } else if (STATUS_KEY.test(key)) values.push(statusField(value) ?? "");
  }
  return values.join("\n");
}

/** Where the scan of the object that opens at `start` stopped, and whether the object closed there. */
function scanObject(output: string, start: number) {
  let depth = 0;
  let quoted = false;
  let at = start;
  for (; at < output.length; at += 1) {
    const char = output[at];
    if (quoted && char === "\\") at += 1;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && char === "{") depth += 1;
    else if (!quoted && char === "}" && (depth -= 1) === 0) return { end: at + 1, closed: true };
  }
  return { end: at, closed: false };
}

/** Characters that failed object scans may read beyond a few passes, so a stream of open braces cannot stall the call. */
const RESCAN_CHARS = 10_000_000;

/**
 * Two views of one stream. `text` feeds the fallback decision and is never stored, so it keeps
 * everything that is not a complete record. `summary` is stored, so it keeps only what names an error.
 */
function diagnostic(output: string) {
  const signals: string[] = [];
  const summaries: string[] = [];
  let plainStart = 0;
  let unfinished = false;
  const plain = (end: number): void => {
    const text = output.slice(plainStart, end);
    signals.push(text);
    const lines = text.split(/\r?\n/);
    // The rest of a line that a record interrupted can be the inside of an unfinished reply.
    if (plainStart > 0) lines.shift();
    // A brace left in plain text can open an unfinished reply.
    for (const line of lines) if (ERROR_LINE.test(line)) summaries.push(line.split("{", 1)[0] ?? "");
  };
  let rescan = RESCAN_CHARS + 8 * output.length;
  let start = output.indexOf("{");
  // Past the limit the rest is plain text, which still counts toward the decision.
  while (start !== -1 && rescan > 0) {
    const { end, closed } = scanObject(output, start);
    const record = closed ? jsonObject(output.slice(start, end)) : null;
    if (record === null) {
      // Latch only while an unclosed JSON-looking object is open. A closed invalid object, or a stray
      // brace, must not hide a later error record that happens to sit after `:`, `,` or `[`.
      if (!closed && /^\{\s*"/.test(output.slice(start))) unfinished = true;
      rescan -= end - start;
      start = output.indexOf("{", start + 1);
      continue;
    }
    plain(start);
    signals.push(signalFields(record));
    // Inside an unfinished reply, an object in value position is part of that reply.
    if (!unfinished || !/[:,[]\s*$/.test(output.slice(plainStart, start))) summaries.push(storedFields(record));
    plainStart = end;
    start = output.indexOf("{", end);
  }
  plain(output.length);
  return { text: signals.join("\n"), summary: summaries.join("\n") };
}

/**
 * Only process failures can advance the binding. A role's unavailable reply and malformed JSON
 * say nothing about service availability. Each alternative's wrapper must check its current capacity.
 * Exit 75 declares the binding unavailable whatever it says. The text decides, not the single cause
 * recorded for the attempt: a failure that also names authentication can still be an outage.
 */
function serviceUnavailable(result: ReturnType<typeof run>, text: string): boolean {
  return result.timedOut || result.code === EX_TEMPFAIL || availabilityFailure(text);
}

/** Redacted before clipping, so a credential cut at the limit cannot slip past the pattern that would match it whole. */
function clipped(text: string | null, scrub: (text: string) => string): string | null {
  return failureSummary(scrub(text ?? "")) || null;
}

/**
 * Classify from the full diagnostic text. Only use filtered fields for the stored reason,
 * since the same streams can carry a judge reply.
 */
function judgeError(
  result: ReturnType<typeof run>,
  outcome: JudgeOutcome,
  text: string,
  summary: string,
  unavailable: boolean,
  scrub: (text: string) => string,
): Pick<JudgeTraceRow, "error_class" | "error_reason" | "error_subtype"> {
  if (outcome !== "error") return { error_class: null, error_reason: null, error_subtype: null };
  const envelope: HostEnvelope = result.timedOut ? {} : hostEnvelope(result.stdout);
  const subtype = envelope.is_error === true ? clipped(stringField(envelope.subtype), scrub) : null;
  const reason =
    clipped(errorResult(envelope), scrub) ??
    clipped(summary, scrub) ??
    (text ? (result.timedOut ? "timeout" : `exit ${result.code}`) : null);
  const error_class: JudgeErrorClass = result.timedOut
    ? "timeout"
    : authenticationFailure(text)
      ? "auth"
      : unavailable
        ? "service"
        : text !== "" || subtype !== null
          ? "reported"
          : "unknown";
  return { error_class, error_reason: reason, error_subtype: subtype };
}

/**
 * One retry on ordinary failures. A quota or service availability failure advances to the
 * next configured binding without retrying the binding that failed. When no fallback is
 * configured, that failure keeps the one retry a single command had before fallbacks
 * existed. A timeout still returns at once in that case. The command runs from the runtime
 * directory, so it discovers no project instructions from its working directory. A role and
 * prompt whose last call failed inside the breaker window is not sent at all (`breaker.ts`).
 */
export function commandJudge(config: LearnConfig, options: CommandJudgeOptions = {}): JudgeFn {
  return commandRuntime(config, options).judgeFn;
}

/**
 * The executor over the configured judge commands. `legacy` and `shadow` dispatch through the PR #330
 * per-prompt breaker exactly as before; `enforce` replaces it with the executor's holds.
 */
export function commandRuntime(config: LearnConfig, options: CommandJudgeOptions = {}): WorkRuntime {
  const send: SendFn = (prompt, context, sendOptions) => sendJudge(config, options, prompt, context, sendOptions);
  return workRuntime(config, send, (prompt, context, link) => {
    // `legacy` and `shadow`: the PR #330 per-prompt breaker decides, exactly as before.
    const key = breakerKey(context.role, prompt);
    const open = openFailure(config, key);
    if (open !== null) {
      recordBreaker(config, key, context.role, "suppressed", `repeats the failure at ${open.at}: ${open.reason}`);
      return { suppressed: `repeats the failure at ${open.at}: ${open.reason ?? "unknown"}` };
    }
    const sent = send(prompt, context, { link });
    if (sent.failure !== null) recordBreaker(config, key, context.role, "failed", sent.failure);
    else if (sent.reply !== null && declaredUnavailable(sent.reply) === null)
      recordBreaker(config, key, context.role, "ok", null);
    return { sent };
  });
}

/** What one dispatch chain did: its reply, its attempts, and the last failure. */
export interface SentJudge {
  reply: ReturnType<JudgeFn>;
  /** The last failed attempt's class and reason; null for a usable or a declared-unavailable reply. */
  failure: string | null;
  /** The last failed attempt's policy cause; null when the chain ended without a failure. */
  cause: FailureCause | null;
  attempts: AttemptRecord[];
  /** The role's own `unavailable` words, or the policy's, when the chain ended that way. */
  declared: { why: string; source: "role" | "policy" } | null;
}

interface SendOptions {
  /** Whether the binding at an index may be dispatched now; absent, every binding may. */
  eligible?: (index: number, descriptor: BindingDescriptor) => boolean;
  link?: AttemptLink;
}

export type SendFn = (prompt: string, context: JudgeCallContext, options?: SendOptions) => SentJudge;

function sendJudge(
  config: LearnConfig,
  options: CommandJudgeOptions,
  prompt: string,
  context: JudgeCallContext,
  sendOptions: SendOptions = {},
): SentJudge {
  mkdirSync(config.runtimeDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {};
  const parent = options.subscriptionOnly === true ? subscriptionEnv(process.env) : process.env;
  for (const [key, value] of Object.entries(parent)) {
    if (!NESTED_SESSION_VARS.includes(key) && !TRACE_CONTEXT_VARS.includes(key)) env[key] = value;
  }

  const traceId = context.traceId ?? randomBytes(16).toString("hex");
  const attempts: AttemptRecord[] = [];
  let attempt = 0;
  let lastFailure = "unknown: no attempt ran";
  let lastCause: FailureCause | null = null;
  const done = (
    reply: ReturnType<JudgeFn>,
    failure: string | null,
    declared: SentJudge["declared"] = null,
  ): SentJudge => ({
    reply,
    failure,
    cause: failure === null ? null : lastCause,
    attempts,
    declared,
  });
  for (const [index, configured] of [config.judgeCommand, ...config.judgeFallbackCommands].entries()) {
    const descriptor = bindingDescriptor(configured, index, config.judgeBindings);
    // A binding the executor holds is passed over as if it had failed with an availability error.
    if (sendOptions.eligible !== undefined && !sendOptions.eligible(index, descriptor)) continue;
    const command =
      options.subscriptionOnly === true
        ? subscriptionCommand(configured, config.configDir, config.runtimeDir)
        : configured;
    if (command === null) {
      const why = `a subscription-only judge must be the claude command, not ${configured[0] ?? "nothing"}`;
      return done({ unavailable: why }, null, { why, source: "policy" });
    }
    let advance = false;
    for (let retry = 0; retry < 2; retry += 1) {
      const carrier = { traceId, spanId: randomBytes(8).toString("hex") };
      const startedAt = Date.now();
      const result = run(command, {
        cwd: config.runtimeDir,
        input: prompt,
        env: { ...env, TRACEPARENT: carrierOf(carrier) },
        timeoutMs: config.judgeTimeoutMs,
      });
      const parsed = result.timedOut || result.code !== 0 ? null : extractJson(result.stdout);
      const outcome = judgeOutcome(result, parsed);
      const scrubStored = (value: string) =>
        gateText(config.runtimeDir, join(config.runtimeDir, TRACE_GENERATIONS[1]), value);
      const stderr = diagnostic(result.stderr);
      const stdout = diagnostic(outcome === "error" && !result.timedOut ? result.stdout : "");
      // Classification text is never stored, so it is scrubbed without a breaker-file redaction record.
      const text = outcome === "error" ? scrubSecrets([stderr.text, stdout.text].join("\n").trim()).text : "";
      const cause =
        outcome === "ok" || outcome === "unavailable"
          ? null
          : classifyAttempt({
              code: result.code,
              timedOut: result.timedOut,
              spawnError: result.code === 127 && !result.timedOut,
              text,
              outcome,
            });
      const unavailable = outcome === "error" && serviceUnavailable(result, text);
      const hint = cause === "quota" ? retryHint(text, startedAt) : "";
      const summary = outcome === "error" ? scrubStored([stderr.summary, stdout.summary].join("\n").trim()) : "";
      const retained = hint && retryHint(summary, startedAt) !== hint ? [hint, summary].join("\n") : summary;
      const error = judgeError(result, outcome, text, retained, unavailable, scrubStored);
      const failure = error.error_class;
      context.onProcessResult?.(failure === "timeout" || failure === "auth" ? failure : null);
      attempt += 1;
      const callId = traceAttempt(
        config,
        prompt,
        context,
        carrier,
        attempt,
        startedAt,
        { ...result, stderr: stderr.summary },
        outcome,
        { index, command: configured, descriptor },
        sendOptions.link,
        cause,
        { ...error, retry_hint: hint },
      );
      attempts.push({
        call_id: callId,
        index,
        binding: descriptor,
        outcome,
        cause,
        text: retained,
        timed_out: result.timedOut,
      });
      if (outcome === "unavailable")
        return done(null, null, { why: declaredUnavailable(parsed) ?? "unavailable", source: "role" });
      if (outcome === "ok") return done(parsed, null);
      lastCause = cause;
      lastFailure =
        outcome === "error" ? `${error.error_class ?? "unknown"}: ${error.error_reason ?? "no diagnostics"}` : outcome;
      if (unavailable) {
        if (config.judgeFallbackCommands.length > 0) {
          advance = true;
          break;
        }
        // A timeout has no second try when no fallback is configured. Other availability failures do.
        if (result.timedOut) return done(null, lastFailure);
      }
    }
    if (!advance) return done(null, lastFailure);
  }
  return done(null, attempts.length === 0 && lastCause === null ? null : lastFailure);
}
