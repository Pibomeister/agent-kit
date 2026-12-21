/**
 * Offline capture for worker hosts that already persist their own sessions.
 * The parser never calls a host or a model: it reads Claude Code transcripts,
 * Codex rollouts, Droid session records, Grok session folders and Kimi wire
 * logs, then condenses their public transcript into one observation per turn, in the
 * observation-source shape used by the memory loop. Captured text is scrubbed
 * of credentials and home directories and cut to short excerpts before it is
 * stored; full tool output never is. Each turn also carries its scrubbed calls
 * in memory, for the distillation stage (`tool-distill.ts`) to rewrite the rows
 * the ledger does not hold yet.
 */
import { createHash } from "node:crypto";
import Ajv from "ajv";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { normalizeOrigin } from "../core/identity.ts";
import type { Ledger } from "../core/ledger.ts";
import { hostPath, inProtectedFolder, linkedWorktree } from "../core/paths.ts";
import { redactionMarker } from "../core/secrets.ts";
import { sid8 } from "../memory/ledger.ts";
import { RawStore } from "../memory/raw-store.ts";
import { scrubCaptured } from "../memory/redact.ts";
import type { LearnConfig } from "../core/config.ts";
import { recordResolvedWorktree, type Registry, type Worktrees } from "../memory/registry.ts";
import type { MemoryObservationSource, ObservationRow, SessionRow, SummaryRow } from "./claude-mem.ts";
import { ClaudeMemSource } from "./claude-mem.ts";

export type WorkerHost = "claude" | "codex" | "droid" | "grok" | "kimi";

/** How a stored token count was obtained: a host-reported session total, a host-reported per-turn increment, or no host counter at all. */
export type UsageBasis = "raw_total" | "incremental" | "estimated";

/**
 * A host's token counters as disjoint buckets, so a cached read is never summed as fresh input.
 * Present only where the host itself reports what it read from the cache.
 */
export interface TokenSplit {
  input_uncached: number;
  cache_read: number;
  /** Null when the host reports no cache-write counter, as Codex does not. */
  cache_write: number | null;
  output: number;
}

interface NativeUsage {
  tokensIn: number;
  tokensOut: number;
  split: TokenSplit | null;
}

export interface WorkerHomes {
  claude: string[];
  codex: string[];
  droid: string[];
  grok: string[];
  kimi: string[];
}

/** One tool call as captured: its arguments and output already scrubbed and cut to the stored length. */
export interface CapturedCall {
  name: string;
  input: string;
  output: string;
  failed: boolean;
}

/**
 * What the distillation stage rewrites a turn row from: its summary lines, the leading calls whose
 * records land whole inside what the reflector shows of the row, then the excerpt lines of the calls
 * after them, as far as the stored text reaches.
 */
export interface TurnDetail {
  lead: readonly string[];
  calls: readonly CapturedCall[];
  rest: readonly string[];
}

export interface CapturedObservation {
  type: string;
  title: string;
  text: string;
  at: number;
  files_modified: string[];
  /** Native host token counters for this turn, when the host reported them; null when it reported none. */
  tokens_in?: number | null;
  tokens_out?: number | null;
  /** How `tokens_in` and `tokens_out` were obtained; `estimated` when the host reported no counter. */
  usage_basis?: UsageBasis;
  /** In memory only, never stored: what the distillation stage rewrites the row from. */
  detail?: TurnDetail;
}

export interface CapturedSession {
  native_id: string;
  memory_session_id: string;
  platform: WorkerHost;
  cwd: string;
  started_at_epoch: number;
  completed_at_epoch: number | null;
  /** When the host last wrote the record. */
  modified_at_epoch: number;
  /** A Claude Code or Droid record's size, set when it was read whole with no end recorded in it. */
  quiet_bytes?: number;
  prompt_count: number;
  request: string | null;
  completed: string | null;
  next_steps: string | null;
  files_modified: string[];
  observations: CapturedObservation[];
  observationsForRefresh?: () => Iterable<CapturedObservation>;
  /** Session totals of the native counters in `observations`, when the host reported any. */
  tokens_in?: number | null;
  tokens_out?: number | null;
  usage_basis?: UsageBasis;
  /** The same counters with cache reads apart; absent when any counted record did not report them. */
  token_split?: TokenSplit;
}

export interface StoredSession extends SessionRow {
  capture_version?: number;
  native_id: string;
  modified_at_epoch: number;
  quiet_bytes?: number;
  prompt_count: number;
  request: string | null;
  completed: string | null;
  next_steps: string | null;
  files_modified: string[];
  token_split?: TokenSplit;
}

export interface StoredObservation extends ObservationRow {
  /**
   * Digest of the row's title and its excerpt-form text, which is how a later scan recognizes it.
   * A distilled row keeps the digest of the excerpt form it replaced, since that is what a scan rebuilds.
   */
  key: string;
  identity_key?: string;
  /** Native host input tokens for this turn, or null when the host reported no counter. `discovery_tokens` stays the excerpt size and is never this. */
  tokens_in: number | null;
  /** Native host output tokens for this turn, or null when the host reported no counter. */
  tokens_out: number | null;
  /** How the native counters were obtained; `estimated` when the host reported none, as claude-mem's rows are. */
  usage_basis: UsageBasis;
}

type JsonScalar = string | number | boolean | null;
type JsonValue = JsonScalar | JsonValue[] | JsonObject;
interface JsonObject {
  [key: string]: JsonValue;
}

interface ParsedToolInput {
  text: string;
  parsed: JsonValue;
}

interface ToolOutput {
  text: string;
  failed: boolean;
  /** How `failed` was decided: a recorded status or error envelope, or the output's wording. */
  fidelity: "observed" | "inferred" | "none";
}

/** One user prompt and everything the worker did until the next one. */
interface Turn {
  closed?: boolean;
  prompt: string;
  reply: string;
  calls: CapturedCall[];
  files: string[];
  at: number;
  tokensIn: number;
  tokensOut: number;
  split: TokenSplit | null;
  tokenBasis: UsageBasis | null;
}

export const CAPTURE_ID_BASE = 4_000_000_000_000_000;
/** How far back the scan reads host records, and how long the ledger keeps a session its host stopped writing. */
export const CAPTURE_WINDOW_MS = 30 * 86_400_000;
export const MAX_OBSERVATIONS = 999;
const CAPTURE_VERSION = 4;
/** A turn nobody ended counts as over once its record has been quiet this long. */
const IDLE_MS = 3_600_000;
const READ_TEXT = 8_000;
const MAX_TEXT = 2_000;
/**
 * How much of an observation's facts the reflector shows (`formatObservation`), and so how far into
 * a turn row a distilled record may end. A record past it would be paid for and never read.
 */
export const FACTS_SHOWN = 600;
/** The most a distilled record's two statements run: the prompt asks for these, and the stage cuts to them. */
export const RECORD_INPUT_CHARS = 100;
export const RECORD_OUTPUT_CHARS = 200;
/** A tool's name as it heads a call in the distiller's prompt and in a distilled line. */
const NAME_CHARS = 80;
const PROMPT_CHARS = 110;
const REPLY_CHARS = 110;
const FAILED_CHARS = 50;
const INPUT_CHARS = 120;
const OUTPUT_CHARS = 300;
const FAILURE_WORDS =
  "(?:errors?|fail(?:s|ed|ures?|ing)?|warnings?|regressions?|timeouts?|blocked|findings?|violations?)";
const FAILURE_TEXT = new RegExp(`\\b${FAILURE_WORDS}\\b`, "i");
const ZERO_FAILURES = new RegExp(`\\b(?:0|no)\\s+${FAILURE_WORDS}\\b`, "gi");
const EXIT_HEADER = /^(?:Process exited with code|Exit code:|exit:) (-?\d+)$/;
const EXIT_FIELD = /"chunk_id":"[^"]*","wall_time_seconds":[\d.]+,"exit_code":(-?\d+)/g;
const CODEX_INJECTED = /^\s*(?:# AGENTS\.md instructions\b|<environment_context>|<skill>)/;
const WRITE_TOOLS = /(?:apply[_-]?patch|write|edit|replace|search_replace|notebookedit)/i;
/** The blocks Droid injects into a user message. */
const DROID_INJECTED = /<(system-reminder|system-notification)>[\s\S]*?<\/\1>/g;
/** The blocks Claude Code and its IDE extensions inject into a user message. */
const CLAUDE_INJECTED = /<(system-reminder|ide_[a-z_]+)>[\s\S]*?<\/\1>/g;
/** The block Claude Code injects into a tool result. */
const CLAUDE_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
/** A user row that holds no prompt: a finished background task, or a `!` shell command and what it printed. */
const CLAUDE_NOTICE = /^\s*<(?:task-notification|bash-input|bash-stdout|bash-stderr)>/;
/** The notice that the user stopped the turn. */
const CLAUDE_INTERRUPT = /^\s*\[Request interrupted by user/;
const CLAUDE_COMMAND =
  /^\s*(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/;
const CLAUDE_COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;
/** What a command the host answered itself printed, such as `/model`: no turn follows it. */
const CLAUDE_COMMAND_OUTPUT = /^\s*<local-command-(?:stdout|stderr)>/;
const DROID_EXIT = /\[Process exited with code (-?\d+)\]\s*$/;
const jsonValidator = new Ajv({ strict: false });
const validateJsonValue = jsonValidator.compile<JsonValue>({
  $defs: {
    value: {
      anyOf: [
        { type: "string" },
        { type: "number" },
        { type: "boolean" },
        { type: "null" },
        { type: "array", items: { $ref: "#/$defs/value" } },
        { type: "object", additionalProperties: { $ref: "#/$defs/value" } },
      ],
    },
  },
  $ref: "#/$defs/value",
});
const validateObject = jsonValidator.compile<JsonObject>({ type: "object" });
const validateString = jsonValidator.compile<string>({ type: "string" });
const validateNumber = jsonValidator.compile<number>({ type: "number" });
const validateStrings = jsonValidator.compile<string[]>({ type: "array", items: { type: "string" } });

function object(value: JsonValue | undefined): JsonObject | null {
  return value !== undefined && validateObject(value) ? value : null;
}

function string(value: JsonValue | undefined): string | null {
  return value !== undefined && validateString(value) && value.trim() !== "" ? value : null;
}

function number(value: JsonValue | undefined): number | null {
  return value !== undefined && validateNumber(value) && Number.isFinite(value) ? value : null;
}

function parseJson(value: string): JsonValue | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return validateJsonValue(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readObject(path: string): JsonObject | null {
  if (!existsSync(path)) return null;
  return object(parseJson(readFileSync(path, "utf8")));
}

function readJsonLines(path: string): JsonObject[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .flatMap((line) => {
      if (line.trim() === "") return [];
      const row = object(parseJson(line));
      return row === null ? [] : [row];
    });
}

/** A file's lines in order, read in chunks, so a caller that stops early leaves the rest unread. */
function* linesOf(path: string): Generator<string> {
  const fd = openSync(path, "r");
  try {
    let chunks: Buffer[] = [];
    const buffer = Buffer.alloc(65_536);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      let from = 0;
      for (let end = buffer.indexOf(10); end !== -1 && end < read; end = buffer.indexOf(10, from)) {
        chunks.push(Buffer.from(buffer.subarray(from, end)));
        yield Buffer.concat(chunks).toString("utf8");
        chunks = [];
        from = end + 1;
      }
      chunks.push(Buffer.from(buffer.subarray(from, read)));
    }
    yield Buffer.concat(chunks).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** The first line of a file, read without loading the rest. */
function firstLine(path: string): string {
  for (const line of linesOf(path)) return line;
  return "";
}

function epoch(value: JsonValue | undefined, fallback: number): number {
  const direct = number(value);
  if (direct !== null) return direct > 10_000_000_000 ? direct : Math.round(direct * 1000);
  const text = string(value);
  if (text === null) return fallback;
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? fallback : parsed;
}

/** Host text made storable: control characters dropped, scrubbed, then cut. Scrubbing runs before the cut so no cut leaves half a credential. */
function clipped(value: string): string {
  return scrubCaptured(
    value
      .replace(/\p{Cc}/gu, (character) => (character === "\n" || character === "\t" ? character : " "))
      .trim()
      .slice(0, READ_TEXT),
  ).slice(0, MAX_TEXT);
}

function excerpt(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** One call's line in a turn row: the tool, then its arguments and its output, each one line cut to its limit. */
export function callLine(name: string, input: string, output: string): string {
  return `${name} ${excerpt(input, INPUT_CHARS)} -> ${excerpt(output, OUTPUT_CHARS)}`;
}

/** A tool's name as the distillation stage uses it: scrubbed, made one line and cut. */
export function callName(name: string): string {
  return scrubCaptured(name).replace(/\s+/g, " ").trim().slice(0, NAME_CHARS);
}

/** A distilled call's line in a turn row, in the excerpt's shape and within the record's allowances. */
export function recordLine(name: string, input: string, output: string): string {
  return `${name} ${excerpt(input, RECORD_INPUT_CHARS)} -> ${excerpt(output, RECORD_OUTPUT_CHARS)}`;
}

/** The longest line a call's record can make: its name, and both statements at their allowance. */
function recordMax(call: CapturedCall): number {
  return recordLine(callName(call.name), "", "").length + RECORD_INPUT_CHARS + RECORD_OUTPUT_CHARS;
}

/** A turn row's text: the summary lines, then one line per call, cut to the stored length. */
export function turnText(lead: readonly string[], callLines: readonly string[]): string {
  return [...lead, ...callLines].join("\n").slice(0, MAX_TEXT);
}

/**
 * A turn's detail: the leading calls whose records, each counted at its longest, end inside
 * `FACTS_SHOWN`, and the excerpt lines that can follow them inside the stored text however short
 * those records come back.
 */
export function turnDetail(lead: readonly string[], calls: readonly CapturedCall[]): TurnDetail {
  const head = lead.length > 0 ? lead.join("\n").length + 1 : 0;
  const leading: CapturedCall[] = [];
  let used = head;
  for (const call of calls) {
    const end = used + recordMax(call);
    if (end > FACTS_SHOWN) break;
    leading.push(call);
    used = end + 1;
  }
  // A record may come back far shorter than its longest, so the excerpt lines are kept as if it took no room.
  const rest: string[] = [];
  used = head;
  for (const call of calls.slice(leading.length)) {
    if (used >= MAX_TEXT) break;
    const line = callLine(call.name, call.input, call.output);
    rest.push(line);
    used += line.length + 1;
  }
  return { lead, calls: leading, rest };
}

/** Public text parts only. Encrypted content and Kimi `think` parts are deliberately excluded. */
function publicText(value: JsonValue | undefined): string {
  return clipped(rawPublicText(value));
}

function rawPublicText(value: JsonValue | undefined): string {
  if (value !== undefined && validateString(value)) return value;
  if (!Array.isArray(value)) return "";
  return value
    .flatMap((part) => {
      const item = object(part);
      if (item === null || item.type === "encrypted_content" || item.type === "think") return [];
      const text = string(item.text);
      return text === null ? [] : [text];
    })
    .join("\n");
}

function stableSessionId(host: WorkerHost, nativeId: string): string {
  return createHash("sha256").update(`${host}:${nativeId}`).digest("hex").slice(0, 32);
}

function reportsFailure(text: string): boolean {
  return FAILURE_TEXT.test(text.replace(ZERO_FAILURES, ""));
}

/** Command-execution tools, whose output wording may carry an inferred failure. */
const COMMAND_TOOLS = new Set([
  "bash",
  "shell",
  "execute",
  "exec",
  "exec_command",
  "run_terminal_command",
  "run_command",
  "terminal",
  "execute_command",
  "shell_command",
]);

function normalizedTool(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

export function isCommandTool(name: string): boolean {
  const tool = normalizedTool(name);
  return COMMAND_TOOLS.has(tool) || tool.endsWith("_bash") || tool.endsWith("_shell") || tool.endsWith("_exec");
}

/** Whether a value carries an explicit host error envelope: an `is_error` flag or an error status. */
function recordedFailure(value: JsonValue | undefined): boolean | null {
  const record = object(value);
  if (record === null) return null;
  if (record.is_error === true || record.isError === true || record.status === "error") return true;
  if (record.is_error === false || record.isError === false || record.status === "success") return false;
  const status = number(record.exit_code);
  return status === null ? null : status !== 0;
}

const USAGE_IN_KEYS = ["input_tokens", "prompt_tokens", "inputTokens", "promptTokens", "tokens_in", "input", "prompt"];
const USAGE_OUT_KEYS = [
  "output_tokens",
  "completion_tokens",
  "outputTokens",
  "completionTokens",
  "tokens_out",
  "output",
  "completion",
];
const USAGE_TOTAL_KEYS = ["total_tokens", "totalTokens", "total"];

const NO_TOKENS: TokenSplit = { input_uncached: 0, cache_read: 0, cache_write: 0, output: 0 };

/** Both splits summed; unknown when either is. */
export function addSplits(a: TokenSplit | null, b: TokenSplit | null): TokenSplit | null {
  if (a === null || b === null) return null;
  return {
    input_uncached: a.input_uncached + b.input_uncached,
    cache_read: a.cache_read + b.cache_read,
    cache_write: a.cache_write === null || b.cache_write === null ? null : a.cache_write + b.cache_write,
    output: a.output + b.output,
  };
}

/** What a cumulative counter gained since `before`; a counter that went down started again, so all of it is new. */
function splitSince(total: TokenSplit | null, before: TokenSplit | null): TokenSplit | null {
  if (total === null || before === null) return null;
  const gained: TokenSplit = {
    input_uncached: total.input_uncached - before.input_uncached,
    cache_read: total.cache_read - before.cache_read,
    cache_write:
      total.cache_write === null || before.cache_write === null ? null : total.cache_write - before.cache_write,
    output: total.output - before.output,
  };
  return Object.values(gained).some((count) => count !== null && count < 0) ? total : gained;
}

/** A token counter as whole tokens, or null for anything that is not one. */
function counter(value: JsonValue | undefined): number | null {
  const found = number(value);
  return found !== null && found >= 0 ? Math.round(found) : null;
}

/**
 * The cache split of a usage record. `cache_read_input_tokens` is counted beside the input;
 * `cached_input_tokens` and a details record's `cached_tokens` are counted inside it. A record with
 * none of them says nothing about its cache, so its split is unknown rather than all uncached.
 */
function cacheSplit(record: JsonObject, tokensIn: number, output: number): TokenSplit | null {
  const beside = counter(record.cache_read_input_tokens);
  if (beside !== null)
    return {
      input_uncached: tokensIn,
      cache_read: beside,
      cache_write: counter(record.cache_creation_input_tokens),
      output,
    };
  const details = object(record.input_tokens_details) ?? object(record.prompt_tokens_details);
  const inside = counter(record.cached_input_tokens) ?? counter(details?.cached_tokens);
  if (inside === null || inside > tokensIn) return null;
  return { input_uncached: tokensIn - inside, cache_read: inside, cache_write: null, output };
}

/** Native token counters in a host usage record, keeping only the integers and never a model name. */
export function nativeUsage(value: JsonValue | undefined): NativeUsage | null {
  const record = object(value);
  if (record === null) return null;
  const pick = (keys: readonly string[]): number | null => {
    for (const key of keys) {
      const found = number(record[key]);
      if (found !== null && found >= 0) return Math.round(found);
    }
    return null;
  };
  const tokensIn = pick(USAGE_IN_KEYS);
  const tokensOut = pick(USAGE_OUT_KEYS);
  if (tokensIn !== null || tokensOut !== null)
    return {
      tokensIn: tokensIn ?? 0,
      tokensOut: tokensOut ?? 0,
      split: tokensIn === null || tokensOut === null ? null : cacheSplit(record, tokensIn, tokensOut),
    };
  const total = pick(USAGE_TOTAL_KEYS);
  return total === null ? null : { tokensIn: total, tokensOut: 0, split: null };
}

/** The first native usage record nested under the keys hosts use for one, at most three levels down. */
export function findUsage(value: JsonValue | undefined, depth = 0): NativeUsage | null {
  const direct = nativeUsage(value);
  if (direct !== null) return direct;
  if (depth >= 3) return null;
  const record = object(value);
  if (record === null) return null;
  for (const key of [
    "usage",
    "token_usage",
    "tokenUsage",
    "total_token_usage",
    "last_token_usage",
    "info",
    "data",
    "payload",
  ]) {
    const found = findUsage(record[key], depth + 1);
    if (found !== null) return found;
  }
  return null;
}

/** The exit statuses the host recorded in a tool output: a header line, or a Codex exec result's `exit_code`. */
function exitStatuses(raw: string): number[] {
  const headers = raw.split("\n", 4).flatMap((line) => EXIT_HEADER.exec(line.trim())?.[1] ?? []);
  return [...headers, ...[...raw.matchAll(EXIT_FIELD)].flatMap((match) => match[1] ?? [])].map(Number);
}

/**
 * Structured exit codes and error envelopes are observed evidence. Textual exit lines and error
 * wording are inferred evidence, which `turnLog` accepts only for command-execution tools.
 */
function toolOutput(value: JsonValue | undefined, envelope: JsonObject): ToolOutput {
  const raw = rawPublicText(value);
  const text = clipped(raw);
  const failed = recordedFailure(envelope) ?? recordedFailure(value);
  if (failed !== null) return { text, failed, fidelity: "observed" };
  const statuses = exitStatuses(raw);
  if (statuses.length > 0) return { text, failed: statuses.some((status) => status !== 0), fidelity: "inferred" };
  if (reportsFailure(text)) return { text, failed: true, fidelity: "inferred" };
  return { text, failed: false, fidelity: "none" };
}

function normalizedFile(path: string, cwd: string): string | null {
  const original = path.trim();
  const clean = hostPath(original);
  if (clean === "" || clean.includes("\n")) return null;
  if (!isAbsolute(clean)) return scrubCaptured(original.replace(/^\.\//, ""));
  const rel = relative(hostPath(cwd), clean);
  return scrubCaptured(rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel : original);
}

function filesFromValue(value: JsonValue | undefined, cwd: string): string[] {
  const found = new Set<string>();
  const visit = (item: JsonValue | undefined, key = "") => {
    if (item !== undefined && validateString(item)) {
      if (/^(?:file_path|notebook_path|path|filename)$/i.test(key)) {
        const path = normalizedFile(item, cwd);
        if (path !== null) found.add(path);
      }
      for (const match of item.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) {
        const matchedPath = match[1];
        if (matchedPath === undefined) continue;
        const path = normalizedFile(matchedPath, cwd);
        if (path !== null) found.add(path);
      }
      return;
    }
    if (Array.isArray(item)) {
      for (const child of item) visit(child, key);
      return;
    }
    const record = object(item);
    if (record !== null) for (const [childKey, child] of Object.entries(record)) visit(child, childKey);
  };
  visit(value);
  return [...found].toSorted();
}

function toolInput(value: JsonValue | undefined): ParsedToolInput {
  if (value !== undefined && validateString(value)) return { text: clipped(value), parsed: parseJson(value) ?? value };
  return { text: clipped(JSON.stringify(value ?? {})), parsed: value ?? {} };
}

/**
 * Collects a session's events into turns. A prompt opens a turn; a tool output joins the call its
 * host named by id, or else the oldest call still waiting for one.
 */
function turnLog() {
  const turns: Turn[] = [];
  const named = new Map<string, CapturedCall>();
  const start = (prompt: string, at: number): Turn => {
    const turn: Turn = {
      prompt,
      reply: "",
      calls: [],
      files: [],
      at,
      tokensIn: 0,
      tokensOut: 0,
      split: NO_TOKENS,
      tokenBasis: null,
    };
    turns.push(turn);
    return turn;
  };
  const current = (at: number): Turn => {
    const turn = turns.at(-1) ?? start("", at);
    turn.at = at;
    return turn;
  };
  return {
    turns,
    prompt(text: string, at: number): void {
      start(text, at);
    },
    reply(text: string, at: number): void {
      current(at).reply = text;
    },
    call(
      name: string,
      input: ParsedToolInput,
      cwd: string,
      at: number,
      host: { id?: string | null; writes?: boolean } = {},
    ): void {
      const turn = current(at);
      const call: CapturedCall = { name, input: input.text, output: "", failed: false };
      turn.calls.push(call);
      if (host.id !== undefined && host.id !== null) named.set(host.id, call);
      if (host.writes === true || WRITE_TOOLS.test(name)) turn.files.push(...filesFromValue(input.parsed, cwd));
    },
    /** Record native counters the host reported, against the turn they belong to. */
    usage(tokensIn: number, tokensOut: number, basis: UsageBasis, at: number, split: TokenSplit | null = null): void {
      const turn = turns.at(-1) ?? start("", at);
      turn.tokensIn += tokensIn;
      turn.tokensOut += tokensOut;
      turn.split = addSplits(turn.split, split);
      turn.tokenBasis = basis;
    },
    output(output: ToolOutput, at: number, id: string | null = null): void {
      const settle = (call: CapturedCall): void => {
        call.output = output.text === "" ? "[empty]" : output.text;
        call.failed = output.failed && (output.fidelity === "observed" || isCommandTool(call.name));
      };
      const answered = id === null ? undefined : named.get(id);
      if (answered !== undefined) {
        settle(answered);
        return;
      }
      const turn = current(at);
      const waiting = turn.calls.find((call) => call.output === "");
      if (waiting !== undefined) {
        settle(waiting);
        return;
      }
      if (output.text === "" && output.fidelity !== "observed") return;
      const call: CapturedCall = { name: "tool", input: "", output: "", failed: false };
      settle(call);
      turn.calls.push(call);
    },
  };
}

/**
 * One turn as one observation. It leads with a summary of at most 300 characters, which is as far
 * as the shortest judge excerpt reads: the prompt, the last reply and the names of the calls that
 * failed. The detail follows: how often each tool ran, then each call with short excerpts of its
 * arguments and output, failing calls first. A turn with a failing call is typed `error`.
 */
function turnObservation(turn: Turn): CapturedObservation {
  const failing = turn.calls.filter((call) => call.failed);
  const counts = new Map<string, number>();
  for (const call of turn.calls) counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  const lead: string[] = [];
  if (turn.prompt !== "") lead.push(`prompt: ${excerpt(turn.prompt, PROMPT_CHARS)}`);
  if (turn.reply !== "") lead.push(`reply: ${excerpt(turn.reply, REPLY_CHARS)}`);
  if (failing.length > 0)
    lead.push(`failed: ${excerpt([...new Set(failing.map((call) => call.name))].join(", "), FAILED_CHARS)}`);
  if (counts.size > 0) lead.push(`tools: ${[...counts].map(([name, count]) => `${name} x${count}`).join(", ")}`);
  const calls = [...failing, ...turn.calls.filter((item) => !failing.includes(item))];
  const row: CapturedObservation = {
    type: failing.length > 0 ? "error" : "turn",
    title: "worker turn",
    text: turnText(
      lead,
      calls.map((call) => callLine(call.name, call.input, call.output)),
    ),
    at: turn.at,
    files_modified: [...new Set(turn.files)].toSorted(),
    tokens_in: turn.tokenBasis === null ? null : turn.tokensIn,
    tokens_out: turn.tokenBasis === null ? null : turn.tokensOut,
    usage_basis: turn.tokenBasis ?? "estimated",
  };
  const detail = turnDetail(lead, calls);
  if (detail.calls.length > 0) row.detail = detail;
  return row;
}

/**
 * The session as stored. A last turn still running is left for a later scan, since its outcome is
 * not written yet. `bytes` is kept as `quiet_bytes` when no turn was left out and no end was read. Past `MAX_OBSERVATIONS` the first prompt and the newest turns are kept, with a
 * marker row counting what was left out between them.
 */
function session(
  host: WorkerHost,
  nativeId: string,
  cwd: string,
  times: { started: number; ended: number | null; modified: number; now: number; bytes?: number; freshness?: number },
  log: readonly Turn[],
): CapturedSession | null {
  const idle = times.now - times.modified > IDLE_MS;
  const pending =
    host === "claude" ? log.findIndex((turn) => !turn.closed && turn.calls.some((call) => call.output === "")) : -1;
  const ended = pending < 0 ? times.ended : null;
  const settled = ended !== null || idle;
  const turns = (settled ? log : log.slice(0, pending)).filter(
    (turn) => turn.prompt !== "" || turn.reply !== "" || turn.calls.length > 0 || turn.tokenBasis !== null,
  );
  if (turns.length === 0) return null;
  const prompts = turns.filter((turn) => turn.prompt !== "");
  const tail = turns.length > MAX_OBSERVATIONS ? turns.slice(2 - MAX_OBSERVATIONS) : turns;
  const head = prompts.slice(0, 1).filter((turn) => !tail.includes(turn));
  const dropped = turns.length - tail.length - head.length;
  const retained = new Set([...head, ...tail]);
  const omitted = turns.filter((turn) => !retained.has(turn) && turn.tokenBasis !== null);
  const marker: CapturedObservation[] =
    dropped > 0
      ? [
          {
            type: "truncated",
            title: "worker turns omitted",
            text: `${dropped} earlier turns of this session were left out`,
            at: tail[0]?.at ?? times.started,
            files_modified: [],
            tokens_in: omitted.length === 0 ? null : omitted.reduce((sum, turn) => sum + turn.tokensIn, 0),
            tokens_out: omitted.length === 0 ? null : omitted.reduce((sum, turn) => sum + turn.tokensOut, 0),
            usage_basis: omitted.length === 0 ? "estimated" : "incremental",
          },
        ]
      : [];
  const captured: CapturedSession = {
    native_id: nativeId,
    memory_session_id: stableSessionId(host, nativeId),
    platform: host,
    cwd,
    started_at_epoch: times.started,
    completed_at_epoch: ended === null ? null : Math.max(times.started, ended),
    modified_at_epoch: times.freshness ?? times.modified,
    prompt_count: prompts.length,
    request: prompts[0]?.prompt ?? null,
    completed: turns.findLast((turn) => turn.reply !== "")?.reply ?? null,
    next_steps: null,
    files_modified: [...new Set(turns.flatMap((turn) => turn.files))].toSorted(),
    observations: [...head.map(turnObservation), ...marker, ...tail.map(turnObservation)],
    observationsForRefresh: function* () {
      for (const turn of turns) yield turnObservation(turn);
      yield* marker;
    },
  };
  const nativeTurns = turns.filter((turn) => turn.tokenBasis !== null);
  if (nativeTurns.length > 0) {
    captured.tokens_in = nativeTurns.reduce((sum, turn) => sum + turn.tokensIn, 0);
    captured.tokens_out = nativeTurns.reduce((sum, turn) => sum + turn.tokensOut, 0);
    captured.usage_basis = nativeTurns.some((turn) => turn.tokenBasis === "raw_total") ? "raw_total" : "incremental";
    const split = nativeTurns.reduce<TokenSplit | null>((sum, turn) => addSplits(sum, turn.split), NO_TOKENS);
    if (split !== null) captured.token_split = split;
  }
  if (ended === null && settled && times.bytes !== undefined) captured.quiet_bytes = times.bytes;
  return captured;
}

/** A Codex user message without the instruction and environment blocks the host injects. */
function codexUserContent(value: JsonValue | undefined): JsonValue | undefined {
  if (Array.isArray(value)) return value.filter((part) => !CODEX_INJECTED.test(string(object(part)?.text) ?? ""));
  return CODEX_INJECTED.test(string(value) ?? "") ? undefined : value;
}

/** A rollout opens with its `session_meta` line, which is all the scan reads to place a session. */
function codexMeta(row: JsonObject | null | undefined): JsonObject | null {
  return row?.type === "session_meta" ? object(row.payload) : null;
}

function codexNativeId(payload: JsonObject | null): string | null {
  return string(payload?.id) ?? string(payload?.session_id);
}

/** A Droid record opens with its `session_start` row, which is all the scan reads to place a session. */
function droidStart(row: JsonObject | null | undefined): JsonObject | null {
  return row?.type === "session_start" ? row : null;
}

/** The `text` parts of a Droid or Claude Code message. Its `thinking` parts are private and its tool parts are read apart. */
function messageText(parts: readonly JsonObject[], injected?: RegExp): string {
  const texts = parts.flatMap((part) => {
    const text = part.type === "text" ? string(part.text) : null;
    const kept = injected === undefined ? text : (text?.replace(injected, "").trim() ?? null);
    return kept === null || kept === "" ? [] : [kept];
  });
  return clipped(texts.join("\n"));
}

/**
 * A Droid tool result, failing by the error flag its host recorded on it. A result with no flag
 * fails by the exit line that closes its output, and by its wording where it has neither.
 */
function droidOutput(part: JsonObject): ToolOutput {
  const output = toolOutput(part.content, part);
  if (output.fidelity === "observed") return output;
  const status = DROID_EXIT.exec(rawPublicText(part.content))?.[1];
  return status === undefined ? output : { text: output.text, failed: Number(status) !== 0, fidelity: "inferred" };
}

function liveClaudeRow(row: JsonObject): boolean {
  return row.isSidechain !== true && object(row.forkedFrom) === null;
}

/** The working directory of the first Claude Code row that names one; the rows before it carry host settings only. */
function claudeCwd(path: string): string | null {
  for (const line of linesOf(path)) {
    const row = object(parseJson(line));
    if (row === null || !liveClaudeRow(row)) continue;
    const cwd = string(row.cwd);
    if (cwd !== null) return cwd;
  }
  return null;
}

/** Claude Code names a transcript after the session id its hooks report. */
function claudeNativeId(path: string): string {
  return basename(path, ".jsonl");
}

/** The content parts of a Claude Code message, whose content is a string or a list of parts. */
function claudeParts(content: JsonValue | undefined): JsonObject[] {
  const text = string(content);
  if (text !== null) return [{ type: "text", text }];
  return (Array.isArray(content) ? content : []).flatMap((part) => {
    const item = object(part);
    return item === null ? [] : [item];
  });
}

/** A message's input with what it read from and wrote to the cache, and its output. */
function claudeUsage(value: JsonValue | undefined): { tokensIn: number; tokensOut: number } | null {
  const usage = object(value);
  const direct = nativeUsage(usage ?? undefined);
  if (direct === null) return null;
  const cached = [usage?.cache_creation_input_tokens, usage?.cache_read_input_tokens]
    .map((count) => number(count) ?? 0)
    .reduce((sum, count) => sum + Math.max(0, Math.round(count)), 0);
  return { tokensIn: direct.tokensIn + cached, tokensOut: direct.tokensOut };
}

/** The prompt a user sent while a turn was running, which Claude Code records as an attachment. */
function claudeQueuedPrompt(row: JsonObject): string {
  const queued = row.type === "attachment" ? object(row.attachment) : null;
  if (queued?.type !== "queued_command" || queued.commandMode !== "prompt" || queued.isMeta === true) return "";
  const origin = object(queued.origin);
  if (origin === null ? queued.rowSource !== undefined : origin.kind !== "human") return "";
  return messageText(claudeParts(queued.prompt), CLAUDE_INJECTED);
}

function grokNativeId(dir: string, summary: JsonObject | null): string {
  return string(object(summary?.info)?.id) ?? basename(dir);
}

function kimiNativeId(dir: string, state: JsonObject | null): string {
  return string(state?.id) ?? basename(dir);
}

/** Where a Claude Code transcript stands as its rows are read. */
interface ClaudeProgress {
  ended: number | null;
  /** What ended the last turn: a message id, or "" for an end no message carries. Null while a turn is open. */
  closedBy: string | null;
  /** A slash command waiting for the work it starts. */
  command: { text: string; at: number } | null;
}

/**
 * A Claude Code transcript. One API message spans several rows that repeat its id and its usage, so
 * usage is counted once per id, from the last row that carries it. After a turn ends, keep later
 * rows of the same message together. Resumed work in a new message gets its own turn so a later
 * scan does not change the stored turn.
 * Text the host wrote in the model's place, an API error or a `<synthetic>` placeholder, is no reply
 * and opens no turn; a tool call it wrote there is kept, and the turn goes on.
 * Rows of a sub-agent (`isSidechain`), rows copied from a forked session, host rows (`isMeta`), the
 * summary that opens a compacted context and messages from anyone but the user are not prompts.
 */
export function parseClaudeSession(path: string, now = Date.now()): CapturedSession | null {
  const before = statSync(path, { throwIfNoEntry: false });
  if (before === undefined) return null;
  const rows = readJsonLines(path).filter(liveClaudeRow);
  const cwd = string(rows.find((row) => string(row.cwd) !== null)?.cwd);
  if (cwd === null) return null;
  const { mtimeMs: modified, size: bytes } = statSync(path);
  if (before.mtimeMs !== modified || before.size !== bytes) return null;
  const started = epoch(rows.find((row) => row.timestamp !== undefined)?.timestamp, modified);
  const usages = new Map<string, { tokensIn: number; tokensOut: number }>();
  for (const row of rows) {
    const message = row.type === "assistant" ? object(row.message) : null;
    const id = string(message?.id);
    const usage = claudeUsage(message?.usage);
    if (id !== null && usage !== null) usages.set(id, usage);
  }
  const open: ClaudeProgress = { ended: null, closedBy: null, command: null };
  let at = started;
  const log = turnLog();
  const prompt = (text: string, when: number): void => {
    log.prompt(text, when);
    open.command = null;
    open.closedBy = null;
    open.ended = null;
  };
  const close = (by: string): void => {
    const turn = log.turns.at(-1);
    if (turn !== undefined) turn.closed = true;
    open.ended = at;
    open.closedBy = by;
  };
  for (const row of rows) {
    at = epoch(row.timestamp, at);
    const queued = claudeQueuedPrompt(row);
    if (queued !== "") prompt(queued, at);
    if (row.type === "system" && row.subtype === "turn_duration" && open.closedBy === null) close("");
    const message = object(row.message);
    if (message === null) continue;
    const parts = claudeParts(message.content);
    if (row.type === "user") {
      for (const part of parts)
        if (part.type === "tool_result")
          // Claude Code flags a failed result; one with no flag succeeded, whatever it says.
          log.output(
            {
              text: clipped(rawPublicText(part.content).replace(CLAUDE_REMINDER, "")),
              failed: part.is_error === true,
              fidelity: "observed",
            },
            at,
            string(part.tool_use_id),
          );
      if (row.isMeta === true || row.isCompactSummary === true) continue;
      const raw = rawPublicText(parts.filter((part) => part.type === "text")).replace(CLAUDE_INJECTED, "");
      const name = CLAUDE_COMMAND.exec(raw)?.[1];
      if (CLAUDE_INTERRUPT.test(raw)) {
        for (const turn of log.turns) if (turn.calls.some((call) => call.output === "")) turn.closed = true;
        close("");
      } else if (CLAUDE_COMMAND_OUTPUT.test(raw)) open.command = null;
      else if (name !== undefined)
        open.command = { text: clipped(`/${name} ${CLAUDE_COMMAND_ARGS.exec(raw)?.[1] ?? ""}`), at };
      else if (!CLAUDE_NOTICE.test(raw) && (object(row.origin)?.kind ?? "human") === "human") {
        const text = messageText(parts, CLAUDE_INJECTED);
        if (text !== "") prompt(text, at);
      }
    } else if (row.type === "assistant") {
      const id = string(message.id) ?? "";
      const calls = parts.filter((part) => part.type === "tool_use");
      const hostWritten = row.isApiErrorMessage === true || message.model === "<synthetic>";
      if (open.command !== null) prompt(open.command.text, open.command.at);
      else if (open.closedBy !== null && (id === "" || id !== open.closedBy)) {
        if (hostWritten && calls.length === 0) continue;
        prompt("", at);
      }
      const usage = id === "" ? claudeUsage(message.usage) : usages.get(id);
      usages.delete(id);
      if (usage !== undefined && usage !== null && usage.tokensIn + usage.tokensOut > 0)
        log.usage(usage.tokensIn, usage.tokensOut, "incremental", at);
      const text = hostWritten ? "" : messageText(parts);
      if (text !== "") log.reply(text, at);
      for (const part of calls)
        log.call(string(part.name) ?? "tool", toolInput(part.input), cwd, at, { id: string(part.id) });
      const stop = string(message.stop_reason);
      if (
        (hostWritten || text !== "") &&
        calls.length === 0 &&
        stop !== null &&
        stop !== "tool_use" &&
        stop !== "pause_turn"
      )
        close(id);
    }
  }
  return session("claude", claudeNativeId(path), cwd, { started, ended: open.ended, modified, now, bytes }, log.turns);
}

export function parseCodexSession(path: string, now = Date.now()): CapturedSession | null {
  const rows = readJsonLines(path);
  const meta = rows[0];
  const payload = codexMeta(meta);
  const cwd = string(payload?.cwd);
  const nativeId = codexNativeId(payload);
  if (cwd === null || nativeId === null) return null;
  const modified = statSync(path).mtimeMs;
  const started = epoch(payload?.timestamp ?? meta?.timestamp, modified);
  let ended: number | null = null;
  const log = turnLog();
  const agentPath = string(payload?.agent_path);
  let briefed = rows.some((row) => {
    const event = object(row.payload);
    return event?.type === "message" && event.role === "user" && publicText(codexUserContent(event.content)) !== "";
  });
  let offset = 0;
  let codexTotal: NativeUsage = { tokensIn: 0, tokensOut: 0, split: NO_TOKENS };
  for (const row of rows) {
    const event = object(row.payload);
    if (event === null) continue;
    const at = epoch(row.timestamp ?? event.timestamp, started + offset++);
    if (event.type === "token_count") {
      const info = object(event.info) ?? event;
      const total = nativeUsage(object(info.total_token_usage) ?? undefined);
      if (total !== null) {
        const inDelta = total.tokensIn - codexTotal.tokensIn;
        const outDelta = total.tokensOut - codexTotal.tokensOut;
        log.usage(
          inDelta < 0 ? total.tokensIn : inDelta,
          outDelta < 0 ? total.tokensOut : outDelta,
          "incremental",
          at,
          splitSince(total.split, codexTotal.split),
        );
        codexTotal = total;
      } else {
        const last = nativeUsage(object(info.last_token_usage) ?? undefined) ?? findUsage(event);
        if (last !== null) {
          log.usage(last.tokensIn, last.tokensOut, "incremental", at, last.split);
          codexTotal = {
            tokensIn: codexTotal.tokensIn + last.tokensIn,
            tokensOut: codexTotal.tokensOut + last.tokensOut,
            split: addSplits(codexTotal.split, last.split),
          };
        }
      }
      continue;
    }
    if (!briefed && agentPath !== null && event.type === "agent_message" && event.recipient === agentPath) {
      const parts = Array.isArray(event.content) ? event.content : [];
      const text = publicText(parts.filter((part) => object(part)?.type === "input_text"));
      if (text === "") continue;
      log.prompt(text, at);
      briefed = true;
      continue;
    }
    if (event.type === "task_started") ended = null;
    if (event.type === "task_complete") ended = Math.max(ended ?? 0, epoch(event.completed_at, at));
    if (event.type === "message" && (event.role === "user" || event.role === "assistant")) {
      const text = publicText(event.role === "user" ? codexUserContent(event.content) : event.content);
      if (text === "") continue;
      if (event.role === "user") log.prompt(text, at);
      else log.reply(text, at);
      continue;
    }
    if (event.type === "custom_tool_call" || event.type === "function_call") {
      log.call(string(event.name) ?? "tool", toolInput(event.input ?? event.arguments), cwd, at, {
        id: string(event.call_id) ?? string(event.callId) ?? string(event.id),
      });
      continue;
    }
    if (event.type === "custom_tool_call_output" || event.type === "function_call_output") {
      log.output(
        toolOutput(event.output, event),
        at,
        string(event.call_id) ?? string(event.callId) ?? string(event.id),
      );
    }
  }
  return session("codex", nativeId, cwd, { started, ended, modified, now }, log.turns);
}

/**
 * A message row is public when it carries no `visibility`: Droid marks its hook runs, its notices
 * and the context it injects with one. Provider fields are excluded except for native usage;
 * the settings sidecar supplies fallback usage only. A turn ends where
 * the record holds its outcome or the session's end, and any later public message reopens it.
 * `Create` writes a file under a name the shared write-tool pattern does not cover.
 */
export function parseDroidSession(path: string, now = Date.now()): CapturedSession | null {
  const rows = readJsonLines(path);
  const start = droidStart(rows[0]);
  const cwd = string(start?.cwd);
  const nativeId = string(start?.id);
  if (cwd === null || nativeId === null) return null;
  const { mtimeMs: modified, size: bytes } = statSync(path);
  const started = epoch(rows.find((row) => row.timestamp !== undefined)?.timestamp, modified);
  let ended: number | null = null;
  let at = started;
  const log = turnLog();
  for (const row of rows) {
    at = epoch(row.timestamp, at);
    if (row.type === "agent_turn_outcome" || row.type === "session_end") {
      ended = Math.max(ended ?? 0, at);
      continue;
    }
    const rowUsage = findUsage(row.usage ?? object(row.message)?.usage ?? row.token_usage);
    if (rowUsage !== null) log.usage(rowUsage.tokensIn, rowUsage.tokensOut, "incremental", at, rowUsage.split);
    const message = row.type === "message" ? object(row.message) : null;
    if (message === null || message.visibility !== undefined) continue;
    const parts = (Array.isArray(message.content) ? message.content : []).flatMap((part) => {
      const item = object(part);
      return item === null ? [] : [item];
    });
    if (message.role === "user") {
      ended = null;
      const text = messageText(parts, DROID_INJECTED);
      if (text !== "") log.prompt(text, at);
      for (const part of parts)
        if (part.type === "tool_result") log.output(droidOutput(part), at, string(part.tool_use_id));
    } else if (message.role === "assistant") {
      ended = null;
      const text = messageText(parts);
      if (text !== "") log.reply(text, at);
      for (const part of parts) {
        if (part.type !== "tool_use") continue;
        const name = string(part.name) ?? "tool";
        log.call(name, toolInput(part.input), cwd, at, { id: string(part.id), writes: name === "Create" });
      }
    }
  }
  if (!log.turns.some((turn) => turn.tokenBasis !== null)) {
    const settingsUsage = findUsage(readObject(droidSettingsPath(path)) ?? undefined);
    if (settingsUsage !== null)
      log.usage(settingsUsage.tokensIn, settingsUsage.tokensOut, "raw_total", at, settingsUsage.split);
  }
  return session(
    "droid",
    nativeId,
    cwd,
    { started, ended, modified, now, bytes, freshness: workerModified("droid", path) },
    log.turns,
  );
}

function grokCwd(dir: string, summary: JsonObject | null): string | null {
  const recorded = string(object(summary?.info)?.cwd);
  if (recorded !== null) return recorded;
  try {
    return decodeURIComponent(basename(dirname(dir)));
  } catch {
    return null;
  }
}

export function parseGrokSession(dir: string, now = Date.now()): CapturedSession | null {
  const historyPath = join(dir, "chat_history.jsonl");
  if (!existsSync(historyPath)) return null;
  const summary = readObject(join(dir, "summary.json"));
  const cwd = grokCwd(dir, summary);
  if (cwd === null) return null;
  const nativeId = grokNativeId(dir, summary);
  const modified = statSync(historyPath).mtimeMs;
  const started = epoch(summary?.created_at, modified);
  let ended: number | null = null;
  const log = turnLog();
  let offset = 0;
  const history = readJsonLines(historyPath);
  for (const row of history) {
    const at = started + offset++;
    const rowUsage = findUsage(row.usage ?? row.token_usage);
    if (rowUsage !== null) log.usage(rowUsage.tokensIn, rowUsage.tokensOut, "incremental", at, rowUsage.split);
    if (row.type === "user" && row.synthetic_reason === undefined) {
      const text = publicText(row.content);
      if (text !== "") log.prompt(text, at);
    } else if (row.type === "assistant") {
      const text = publicText(row.content);
      if (text !== "") log.reply(text, at);
      for (const call of Array.isArray(row.tool_calls) ? row.tool_calls : []) {
        const tool = object(call);
        const fn = object(tool?.function);
        log.call(string(fn?.name ?? tool?.name) ?? "tool", toolInput(fn?.arguments ?? tool?.arguments), cwd, at, {
          id: string(tool?.id) ?? string(tool?.tool_call_id) ?? string(tool?.call_id),
        });
      }
    } else if (row.type === "tool_result") {
      log.output(
        toolOutput(row.content, row),
        at,
        string(row.tool_call_id) ?? string(row.call_id) ?? string(row.id) ?? string(row.name),
      );
    }
  }
  if (!log.turns.some((turn) => turn.tokenBasis !== null)) {
    const summaryUsage = summary === null ? null : findUsage(summary);
    if (summaryUsage !== null)
      log.usage(summaryUsage.tokensIn, summaryUsage.tokensOut, "raw_total", started + offset, summaryUsage.split);
  }
  const lastPublic = history.findLast(
    (row) => row.type === "user" || row.type === "assistant" || row.type === "tool_result",
  );
  if (
    lastPublic?.type === "assistant" &&
    publicText(lastPublic.content) !== "" &&
    (!Array.isArray(lastPublic.tool_calls) || lastPublic.tool_calls.length === 0)
  )
    ended = epoch(summary?.last_active_at ?? summary?.updated_at, modified);
  return session(
    "grok",
    nativeId,
    cwd,
    { started, ended, modified, now, freshness: workerModified("grok", historyPath) },
    log.turns,
  );
}

function kimiUsage(value: JsonValue | undefined): NativeUsage | null {
  const usage = object(value);
  const other = number(usage?.inputOther);
  const read = number(usage?.inputCacheRead);
  const created = number(usage?.inputCacheCreation);
  const output = number(usage?.output);
  if (
    other === null ||
    read === null ||
    created === null ||
    output === null ||
    other < 0 ||
    read < 0 ||
    created < 0 ||
    output < 0
  )
    return null;
  return {
    tokensIn: Math.round(other + read + created),
    tokensOut: Math.round(output),
    split: {
      input_uncached: Math.round(other),
      cache_read: Math.round(read),
      cache_write: Math.round(created),
      output: Math.round(output),
    },
  };
}

export function parseKimiSession(dir: string, now = Date.now()): CapturedSession | null {
  const state = readObject(join(dir, "state.json"));
  const path = join(dir, "agents", "main", "wire.jsonl");
  if (state === null || !existsSync(path)) return null;
  const cwd = string(state.cwd);
  const nativeId = kimiNativeId(dir, state);
  if (cwd === null) return null;
  const modified = statSync(path).mtimeMs;
  const started = epoch(state.createdAt, modified);
  let ended: number | null = null;
  const log = turnLog();
  let kimiTotal: NativeUsage | null = null;
  const rows = readJsonLines(path);
  const recordedUsage = rows.some((row) => row.type === "usage.record" && kimiUsage(row.usage) !== null);
  for (const row of rows) {
    const at = epoch(row.time, started);
    if (row.type === "turn.prompt" || row.type === "agent.turn.started" || row.type === "turn.steer") ended = null;
    if (row.type === "turn.ended" || row.type === "agent.turn.ended") {
      ended = Math.max(ended ?? 0, at);
      continue;
    }
    if (row.type === "usage.record") {
      const usage = kimiUsage(row.usage);
      if (usage !== null) log.usage(usage.tokensIn, usage.tokensOut, "incremental", at, usage.split);
      continue;
    }
    // Kimi reports counters on StatusUpdate rows beside the message flow; they are cumulative, so each turn takes the delta.
    const rowType = string(row.type);
    const statusUsage = recordedUsage
      ? null
      : (findUsage(row.token_usage ?? row.tokenUsage ?? object(row.payload)?.token_usage) ??
        (rowType !== null && rowType.toLowerCase().includes("status") ? findUsage(row) : null));
    if (statusUsage !== null) {
      const inDelta = statusUsage.tokensIn - (kimiTotal?.tokensIn ?? 0);
      const outDelta = statusUsage.tokensOut - (kimiTotal?.tokensOut ?? 0);
      log.usage(
        inDelta < 0 ? statusUsage.tokensIn : inDelta,
        outDelta < 0 ? statusUsage.tokensOut : outDelta,
        "incremental",
        at,
        splitSince(statusUsage.split, kimiTotal === null ? NO_TOKENS : kimiTotal.split),
      );
      kimiTotal = statusUsage;
      if (row.type !== "agent.message.appended") continue;
    }
    if (row.type !== "agent.message.appended") continue;
    const envelope = object(row.message);
    const message = object(envelope?.message);
    if (message === null) continue;
    const role = string(message.role);
    const origin = object(message.origin) ?? object(object(envelope?.meta)?.origin);
    if (role === "user" && origin?.kind !== "user") continue;
    const messageUsage = recordedUsage ? null : findUsage(message.usage ?? message.token_usage);
    if (messageUsage !== null)
      log.usage(messageUsage.tokensIn, messageUsage.tokensOut, "incremental", at, messageUsage.split);
    const text = publicText(message.content);
    if (role === "tool")
      log.output(
        toolOutput(message.content, message),
        at,
        string(message.toolCallId) ??
          string(message.tool_call_id) ??
          string(message.call_id) ??
          string(object(envelope?.meta)?.toolCallId),
      );
    else if (text !== "") {
      if (role === "user") log.prompt(text, at);
      else if (role === "assistant") log.reply(text, at);
    }
    if (role !== "assistant") continue;
    for (const call of Array.isArray(message.toolCalls) ? message.toolCalls : []) {
      const tool = object(call);
      if (tool !== null)
        log.call(string(tool.name) ?? "tool", toolInput(tool.arguments), cwd, at, {
          id: string(tool.id) ?? string(tool.tool_call_id) ?? string(tool.call_id) ?? string(tool.toolCallId),
        });
    }
  }
  const parsed = session("kimi", nativeId, cwd, { started, ended, modified, now }, log.turns);
  const lastPrompt = string(state.lastPrompt);
  if (parsed !== null && parsed.request === null && lastPrompt !== null) parsed.request = clipped(lastPrompt);
  return parsed;
}

function splitHomes(value: string | undefined, fallback: string): string[] {
  const homes =
    value
      ?.split(delimiter)
      .map((entry) => entry.trim())
      .filter((entry) => entry !== "") ?? [];
  return homes.length > 0 ? [...new Set(homes.map((entry) => resolve(entry)))] : [fallback];
}

export function userHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME && env.HOME.trim() !== "" ? env.HOME : homedir();
}

export function workerHomes(env: NodeJS.ProcessEnv = process.env): WorkerHomes {
  const home = userHome(env);
  const claude =
    env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR.trim() !== "" ? env.CLAUDE_CONFIG_DIR : join(home, ".claude");
  const codex = env.CODEX_HOME && env.CODEX_HOME.trim() !== "" ? env.CODEX_HOME : join(home, ".codex");
  // Droid's override replaces the home directory, not the folder in it.
  const factory =
    env.FACTORY_HOME_OVERRIDE && env.FACTORY_HOME_OVERRIDE.trim() !== "" ? env.FACTORY_HOME_OVERRIDE : home;
  const grok = env.GROK_HOME && env.GROK_HOME.trim() !== "" ? env.GROK_HOME : join(home, ".grok");
  const kimi = env.KIMI_HOME && env.KIMI_HOME.trim() !== "" ? env.KIMI_HOME : join(home, ".kimi-code");
  return {
    claude: splitHomes(env.AK_LEARN_CLAUDE_HOMES, claude),
    codex: splitHomes(env.AK_LEARN_CODEX_HOMES, codex),
    droid: splitHomes(env.AK_LEARN_DROID_HOMES, join(factory, ".factory")),
    grok: splitHomes(env.AK_LEARN_GROK_HOMES, grok),
    kimi: splitHomes(env.AK_LEARN_KIMI_HOMES, kimi),
  };
}

/** The accepted files under `dir`, at most `depth` directories below it. */
function walk(dir: string, accept: (path: string) => boolean, depth = Infinity): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const pending = [{ at: dir, below: depth }];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) break;
    let entries;
    try {
      entries = readdirSync(current.at, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(current.at, entry.name);
      if (entry.isDirectory()) {
        if (current.below > 0) pending.push({ at: path, below: current.below - 1 });
      } else if (entry.isFile() && accept(path)) out.push(path);
    }
  }
  return out.toSorted();
}

/**
 * The transcripts under each Claude Code home, one per session id: two homes can name one folder or a
 * copy of it, and the copy written last is read. The learning ledgers and the sub-agent records sit
 * deeper in the same project folders, so nothing below a folder's own files is listed.
 */
function claudeTranscripts(homes: readonly string[]): string[] {
  const newest = new Map<string, string>();
  for (const home of homes)
    for (const path of walk(join(home, "projects"), (file) => file.endsWith(".jsonl"), 1)) {
      const id = claudeNativeId(path);
      const known = newest.get(id);
      if (known === undefined || writtenAt(path) > writtenAt(known)) newest.set(id, path);
    }
  return [...newest.values()];
}

/** What a resolver answers for a cwd it left unplaced because placing it would open a file in a macOS protected folder. */
export const PROTECTED_FOLDER = Symbol("protected-folder");

export type WorkerPlace = string | typeof PROTECTED_FOLDER | null;

/** Origin identity from Git config text, without following includes that could trigger protected-folder reads. */
function repoOrigin(root: string, canRead: (path: string) => boolean): string | null {
  try {
    if (!canRead(root)) return null;
    const marker = statSync(join(root, ".git"), { throwIfNoEntry: false });
    const main = marker?.isFile() === true ? linkedWorktree(root, canRead)?.root : root;
    if (main === undefined) return null;
    const config =
      statSync(join(main, ".git"), { throwIfNoEntry: false })?.isDirectory() === true
        ? join(main, ".git", "config")
        : join(main, "config");
    if (!canRead(config)) return null;
    let origin = false;
    let url: string | undefined;
    for (const line of readFileSync(config, "utf8").split("\n")) {
      if (/^\s*\[/.test(line)) origin = /^\s*\[remote\s+"origin"\]\s*$/i.test(line);
      else if (origin) url = /^\s*url\s*=\s*(.+)$/i.exec(line)?.[1]?.trim() ?? url;
    }
    return url === undefined ? null : normalizeOrigin(url);
  } catch {
    return null;
  }
}

function isNoMistakesPath(path: string): boolean {
  return `${path}${sep}`.includes(`${sep}.no-mistakes${sep}`);
}

/**
 * Place by the deepest recorded path, then linked-worktree metadata or a gate repository's origin.
 * Metadata reads under macOS protected folders are refused to avoid a privacy prompt while the
 * tick holds its lock. See `adapters/observation-source/CONTRACT.md` §3 for placement and persistence.
 */
export function workerRootResolver(
  registry: Registry,
  worktrees: Worktrees,
  guard: {
    home?: string;
    platform?: NodeJS.Platform;
    /** When set, a newly resolved linked worktree is persisted for later ticks. */
    config?: LearnConfig;
  } = {},
): (cwd: string) => WorkerPlace {
  const entries = Object.values(registry);
  const roots = new Set(entries.map((entry) => entry.root));
  const places: Array<[string, string]> = [
    ...[...roots].map((root): [string, string] => [root, root]),
    ...Object.entries(worktrees).filter(([, root]) => roots.has(root)),
  ].toSorted((a, b) => b[0].length - a[0].length);
  const home = guard.home ?? userHome();
  const origins = new Map<string, string | null>();
  const persist = (worktree: string, root: string): void => {
    if (worktrees[worktree] !== root) {
      worktrees[worktree] = root;
      const place: [string, string] = [worktree, root];
      const at = places.findIndex(([known]) => known.length < worktree.length);
      if (at === -1) places.push(place);
      else places.splice(at, 0, place);
    }
    try {
      if (guard.config !== undefined) recordResolvedWorktree(guard.config, worktree, root);
    } catch {
      // Persistence is a hint for later scans; placing this session never depends on it.
    }
  };
  return (cwd) => {
    const path = resolve(hostPath(cwd));
    const placed = places.find(([place]) => path === place || path.startsWith(`${place}${sep}`))?.[1];
    if (placed !== undefined) return placed;
    let protectedRead = false;
    const canRead = (target: string): boolean => {
      if (!inProtectedFolder(target, home, guard.platform)) return true;
      protectedRead = true;
      return false;
    };
    const originOf = (root: string): string | null => {
      if (origins.has(root)) return origins.get(root) ?? null;
      const origin = repoOrigin(root, canRead);
      if (!protectedRead) origins.set(root, origin);
      return origin;
    };
    if (!canRead(path)) return PROTECTED_FOLDER;
    const linked = linkedWorktree(path, canRead);
    if (protectedRead) return PROTECTED_FOLDER;
    if (linked !== null && roots.has(linked.root)) {
      persist(linked.worktree, linked.root);
      return linked.root;
    }
    if (linked !== null && (isNoMistakesPath(path) || isNoMistakesPath(linked.root))) {
      // A gate worktree of a registered repository, matched by the origin both clones name.
      const origin = originOf(linked.root);
      if (protectedRead) return PROTECTED_FOLDER;
      const parent = origin === null ? undefined : entries.find((entry) => originOf(entry.root) === origin);
      if (parent !== undefined) {
        persist(linked.worktree, parent.root);
        return parent.root;
      }
      if (protectedRead) return PROTECTED_FOLDER;
    }
    return null;
  };
}

function writtenAt(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function droidSettingsPath(path: string): string {
  return `${path.replace(/\.jsonl$/, "")}.settings.json`;
}

function workerModified(host: WorkerHost, record: string): number {
  const counters =
    host === "droid" ? droidSettingsPath(record) : host === "grok" ? join(dirname(record), "summary.json") : null;
  return Math.max(writtenAt(record), counters === null ? 0 : writtenAt(counters));
}

export interface WorkerScan {
  /** Parsed sessions by the registered root their cwd resolved to, oldest first. */
  sessions: Map<string, CapturedSession[]>;
  /** When a worker was last active under each root, counting the sessions left unparsed because the ledger holds them. */
  activity: Map<string, number>;
  /** Recent sessions whose cwd resolved to no registered root; these are never parsed. */
  unmatched: number;
  /** Working directories of recent sessions that `rootFor` answered `PROTECTED_FOLDER` for; their sessions are never parsed and are not in `unmatched`. */
  protectedFolders: number;
}

/**
 * Recent host sessions under a registered root. Only a record's cwd and id are read before `rootFor`
 * places it, so a session of an unregistered project costs one small read. Every record is placed
 * before any is parsed: `wanted` is asked once per root with the newest time a host wrote under it,
 * and a root it refuses has none of its sessions parsed. A session the root's `stored` rows already
 * hold complete as its record stands is not parsed either, nor is a Claude Code or Droid session they hold whole
 * with no end recorded while its record keeps its size and time. An unreadable record is skipped and
 * reported through `warn`.
 */
export function scanWorkerSessions(
  homes: WorkerHomes,
  rootFor: (cwd: string) => WorkerPlace,
  options: {
    sinceMs?: number;
    warn?: (line: string) => void;
    wanted?: (root: string, newestMs: number) => boolean;
    stored?: (root: string) => WorkerSessionSource | null;
  } = {},
): WorkerScan {
  const sinceMs = options.sinceMs ?? Date.now() - CAPTURE_WINDOW_MS;
  const scan: WorkerScan = { sessions: new Map(), activity: new Map(), unmatched: 0, protectedFolders: 0 };
  const protectedCwds = new Set<string>();
  const active = (root: string, at: number) => scan.activity.set(root, Math.max(scan.activity.get(root) ?? 0, at));
  const placed = new Map<string, { newest: number; read: Array<() => void> }>();
  const guarded = (path: string, step: () => void) => {
    try {
      step();
    } catch (error) {
      options.warn?.(`worker session skipped: ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const collect = (
    host: WorkerHost,
    path: string,
    record: string,
    identify: () => { cwd: string | null; nativeId: string | null },
    parse: () => CapturedSession | null,
  ) => {
    const touched = Math.max(writtenAt(path), workerModified(host, record));
    if (touched < sinceMs) return;
    guarded(path, () => {
      const { cwd, nativeId } = identify();
      if (cwd === null) return;
      const root = rootFor(cwd);
      if (root === PROTECTED_FOLDER) {
        protectedCwds.add(cwd);
        scan.protectedFolders = protectedCwds.size;
        return;
      }
      if (root === null) {
        scan.unmatched += 1;
        return;
      }
      const { size } = statSync(record);
      const modified = workerModified(host, record);
      const place = placed.get(root) ?? { newest: 0, read: [] };
      placed.set(root, place);
      place.newest = Math.max(place.newest, touched, modified);
      place.read.push(() =>
        guarded(path, () => {
          const stored = nativeId !== null && modified >= sinceMs ? options.stored?.(root) : null;
          const sid = stableSessionId(host, nativeId ?? "");
          const held =
            stored?.completedAt(sid, modified) ??
            (host === "claude" || host === "droid" ? stored?.quietAt(sid, modified, size) : null) ??
            null;
          if (held !== null) {
            active(root, held);
            return;
          }
          const parsed = parse();
          if (parsed === null || (parsed.cwd !== cwd && rootFor(parsed.cwd) !== root)) return;
          scan.sessions.set(root, [...(scan.sessions.get(root) ?? []), parsed]);
          active(root, parsed.completed_at_epoch ?? parsed.observations.at(-1)?.at ?? parsed.started_at_epoch);
        }),
      );
    });
  };
  for (const path of claudeTranscripts(homes.claude))
    collect(
      "claude",
      path,
      path,
      () => ({ cwd: claudeCwd(path), nativeId: claudeNativeId(path) }),
      () => parseClaudeSession(path),
    );
  for (const home of homes.codex) {
    for (const path of walk(
      join(home, "sessions"),
      (file) => basename(file).startsWith("rollout-") && file.endsWith(".jsonl"),
    ))
      collect(
        "codex",
        path,
        path,
        () => {
          const meta = codexMeta(object(parseJson(firstLine(path))));
          return { cwd: string(meta?.cwd), nativeId: codexNativeId(meta) };
        },
        () => parseCodexSession(path),
      );
  }
  for (const home of homes.droid) {
    for (const path of walk(join(home, "sessions"), (file) => file.endsWith(".jsonl")))
      collect(
        "droid",
        path,
        path,
        () => {
          const start = droidStart(object(parseJson(firstLine(path))));
          return { cwd: string(start?.cwd), nativeId: string(start?.id) };
        },
        () => parseDroidSession(path),
      );
  }
  for (const home of homes.grok) {
    for (const path of walk(join(home, "sessions"), (file) => basename(file) === "chat_history.jsonl")) {
      const dir = dirname(path);
      collect(
        "grok",
        path,
        path,
        () => {
          const summary = readObject(join(dir, "summary.json"));
          return { cwd: grokCwd(dir, summary), nativeId: grokNativeId(dir, summary) };
        },
        () => parseGrokSession(dir),
      );
    }
  }
  for (const home of homes.kimi) {
    for (const path of walk(join(home, "sessions"), (file) => basename(file) === "state.json")) {
      const dir = dirname(path);
      const wire = join(dir, "agents", "main", "wire.jsonl");
      if (existsSync(wire))
        collect(
          "kimi",
          path,
          wire,
          () => {
            const state = readObject(path);
            return { cwd: string(state?.cwd), nativeId: kimiNativeId(dir, state) };
          },
          () => parseKimiSession(dir),
        );
    }
  }
  for (const [root, place] of placed)
    if (options.wanted?.(root, place.newest) !== false) for (const read of place.read) read();
  for (const rows of scan.sessions.values())
    rows.sort(
      (a, b) => a.started_at_epoch - b.started_at_epoch || a.memory_session_id.localeCompare(b.memory_session_id),
    );
  return scan;
}

function rowKey(row: Pick<CapturedObservation, "title" | "text">): string {
  return createHash("sha256").update(`${row.title}\n${row.text}`).digest("hex").slice(0, 16);
}

function refreshKey(title: string, text: string): string {
  const lines = text.split("\n").filter((line) => !line.startsWith("failed:"));
  return rowKey({ title, text: lines.toSorted().join("\n") });
}

function leadLines(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => /^(?:prompt:|reply:|tools:)/.test(line))
    .map((line) => {
      if (line.startsWith("prompt: ")) return `prompt: ${excerpt(line.slice("prompt: ".length), PROMPT_CHARS)}`;
      if (line.startsWith("reply: ")) return `reply: ${excerpt(line.slice("reply: ".length), REPLY_CHARS)}`;
      return line;
    })
    .toSorted();
}

function matchesCutLead(line: string, other: string): boolean {
  if (line.startsWith("tools:") || !line.endsWith("…")) return false;
  const marker = redactionMarker("home-path");
  if (line.includes(marker) && other.startsWith(line.slice(0, -1))) return true;
  const start = line.lastIndexOf("[");
  if (start < 0 || line.length !== other.length || !other.endsWith("…")) return false;
  if (!marker.startsWith(line.slice(start, -1)) || line.slice(0, start) !== other.slice(0, start)) return false;
  const path = other
    .slice(start, -1)
    .toLowerCase()
    .replace(/\\+/g, "/")
    .replace(/^([a-z])(?=[:-]|$)/, "c")
    .replace(/^([/-](?:mnt[/-])?)[a-z](?=[/-]|$)/, "$1c");
  return [
    "c:/users/",
    "/c/users/",
    "/mnt/c/users/",
    "/users/",
    "/home/",
    "/var/home/",
    "/root",
    "c--users-",
    "-c-users-",
    "-mnt-c-users-",
    "-users-",
    "-home-",
    "-var-home-",
    "/?/c:/users/",
  ].some((prefix) => prefix.startsWith(path));
}

function sameLead(stored: readonly string[], current: readonly string[]): boolean {
  return (
    stored.length > 0 &&
    stored.length === current.length &&
    stored.every((line, index) => {
      const other = current[index];
      return other !== undefined && (line === other || matchesCutLead(line, other) || matchesCutLead(other, line));
    })
  );
}

/** Whether a stored row holds distilled text rather than the excerpt its identity was taken from. */
function distilled(row: StoredObservation): boolean {
  return row.identity_key !== undefined && row.identity_key !== refreshKey(row.title ?? "", row.facts ?? "");
}

/**
 * A stored row as today's scrub leaves it, identified by that text where the scrub changed it. A distilled
 * row keeps its identity, since its text is not the excerpt the identity digests.
 */
function rescrubbed(row: StoredObservation): StoredObservation {
  const title = scrubCaptured(row.title ?? "");
  const facts = scrubCaptured(row.facts ?? "");
  const files = row.files_modified === null ? null : rescrubbedFiles(row.files_modified);
  if (title === (row.title ?? "") && facts === (row.facts ?? "") && files === row.files_modified) return row;
  return {
    ...row,
    title,
    facts,
    files_modified: files,
    identity_key: distilled(row) ? row.identity_key : refreshKey(title, facts),
    discovery_tokens: Math.ceil(facts.length / 4),
  };
}

function rescrubbedFiles(json: string): string {
  const files = parseJson(json);
  if (files === null || !validateStrings(files)) return json;
  const scrubbed = JSON.stringify(files.map((file) => scrubCaptured(file)));
  return scrubbed === JSON.stringify(files) ? json : scrubbed;
}

function scrubbedText(value: string | null): string | null {
  return value === null ? null : scrubCaptured(value);
}

/** A stored session row as today's scrub leaves it, or the same row where the scrub changed nothing. */
function rescrubbedSession(row: StoredSession): StoredSession {
  const current = {
    ...row,
    request: scrubbedText(row.request),
    completed: scrubbedText(row.completed),
    next_steps: scrubbedText(row.next_steps),
    files_modified: row.files_modified.map((file) => scrubCaptured(file)),
  };
  return JSON.stringify(current) === JSON.stringify(row) ? row : current;
}

function incrementalKey(row: Pick<CapturedObservation, "usage_basis" | "tokens_in" | "tokens_out">): string | null {
  return row.usage_basis === "incremental" &&
    row.tokens_in !== undefined &&
    row.tokens_in !== null &&
    row.tokens_out !== undefined &&
    row.tokens_out !== null
    ? `usage:${row.tokens_in}:${row.tokens_out}`
    : null;
}

function storedObservation(
  item: CapturedSession,
  row: CapturedObservation,
  id: number,
  key: string,
  rewrite?: CapturedObservation,
): StoredObservation {
  const text = rewrite === undefined ? row.text : rewrite.text.slice(0, MAX_TEXT);
  return {
    id,
    key,
    identity_key: refreshKey(row.title, row.text),
    memory_session_id: item.memory_session_id,
    project: "",
    type: row.type,
    title: row.title,
    subtitle: null,
    narrative: null,
    facts: text,
    concepts: JSON.stringify([]),
    files_read: JSON.stringify([]),
    files_modified: JSON.stringify(row.files_modified),
    discovery_tokens: Math.ceil(text.length / 4),
    tokens_in: row.tokens_in ?? null,
    tokens_out: row.tokens_out ?? null,
    usage_basis: row.usage_basis ?? "estimated",
    created_at: new Date(row.at).toISOString(),
    created_at_epoch: row.at,
    platform_source: item.platform,
  };
}

function storedSession(item: CapturedSession, observationCount: number): StoredSession {
  const stored: StoredSession = {
    capture_version: CAPTURE_VERSION,
    id: 0,
    memory_session_id: item.memory_session_id,
    platform_source: item.platform,
    started_at_epoch: item.started_at_epoch,
    completed_at_epoch: item.completed_at_epoch,
    modified_at_epoch: item.modified_at_epoch,
    observation_count: observationCount,
    native_id: item.native_id,
    prompt_count: item.prompt_count,
    request: item.request,
    completed: item.completed,
    next_steps: item.next_steps,
    files_modified: item.files_modified,
  };
  if (item.quiet_bytes !== undefined) stored.quiet_bytes = item.quiet_bytes;
  if (item.token_split !== undefined) stored.token_split = item.token_split;
  return stored;
}

export function isCapturedObservation(row: Pick<ObservationRow, "id">): boolean {
  return row.id >= CAPTURE_ID_BASE;
}

/**
 * A project's captured worker rows, read from its ledger's raw store (`memory/raw-store.ts`) once and
 * kept in step with what `capture` writes.
 */
export class WorkerSessionSource implements MemoryObservationSource {
  private observations: StoredObservation[] = [];
  private readonly bySession = new Map<string, StoredObservation[]>();
  private sessionRows = new Map<string, StoredSession>();

  private constructor(
    private readonly store: RawStore,
    private readonly gate: string,
  ) {
    const { observations, sessions } = store.workers<StoredObservation, StoredSession>();
    this.hold(observations, sessions);
  }

  static open(ledger: Ledger): WorkerSessionSource {
    return new WorkerSessionSource(RawStore.of(ledger.dir), ledger.dir);
  }

  private hold(observations: readonly StoredObservation[], sessions: readonly StoredSession[]): void {
    this.observations = observations.toSorted((a, b) => a.id - b.id);
    this.sessionRows = new Map(sessions.map((row) => [row.memory_session_id, row]));
    this.bySession.clear();
    for (const row of this.observations) {
      const rows = this.bySession.get(row.memory_session_id);
      if (rows === undefined) this.bySession.set(row.memory_session_id, [row]);
      else rows.push(row);
    }
  }

  /**
   * Append unseen turns and update identifiable stored turns, matching raw digests and occurrence
   * evidence rather than position, since a host may rewrite its record. Older capture versions
   * refresh available stored turns before the excerpt cap, matching and keeping stored text as today's
   * scrub leaves it, and the stored turns of an older-version session that is not in `sessions` are
   * rescrubbed in place. A stored session that is not
   * in `sessions` and whose host last wrote it before `sinceMs` is dropped, so the store holds the same
   * window the scan reads; the newest row stays until a newer one is appended, which keeps ids rising.
   * A finished session whose record changed without a new row has its session row rewritten, so the
   * scan can tell the ledger is level with the record, and so has a Claude Code or Droid session read whole with
   * no end recorded. Returns observations appended and session rows
   * written; a dry run counts them and changes nothing.
   *
   * `rewrite` is handed the rows of one session the ledger does not hold yet, and only those, and
   * returns them in the same order. Only a row's text, cut to the stored length, is taken from what
   * it returns. A row is matched by the digest of the text the
   * parser built, before any rewrite, so a rewritten row is recognized by every later scan and is
   * rewritten once. It is called on a dry run too, and writes nothing there itself.
   */
  capture(
    sessions: readonly CapturedSession[],
    options: {
      dryRun?: boolean;
      sinceMs?: number;
      rewrite?: (item: CapturedSession, rows: readonly CapturedObservation[]) => readonly CapturedObservation[];
    } = {},
  ) {
    const held = this.observations;
    const scanned = new Set(sessions.map((item) => item.memory_session_id));
    const expired = (sid: string) =>
      !scanned.has(sid) && (this.sessionRows.get(sid)?.modified_at_epoch ?? 0) < (options.sinceMs ?? 0);
    const newestId = held.at(-1)?.id ?? CAPTURE_ID_BASE - 1;
    let nextId = newestId;
    const fresh: StoredObservation[] = [];
    const updates = new Map<number, StoredObservation>();
    const revisions: StoredSession[] = [];
    for (const item of sessions) {
      const before = this.bySession.get(item.memory_session_id) ?? [];
      const sessionRow = this.sessionRows.get(item.memory_session_id);
      const refresh = sessionRow !== undefined && sessionRow.capture_version !== CAPTURE_VERSION;
      const stored = refresh ? before.map(rescrubbed) : before;
      const used = new Set<number>();
      const identities = new Map<number, string>(
        stored.map((entry) => [entry.id, entry.identity_key ?? refreshKey(entry.title ?? "", entry.facts ?? "")]),
      );
      const quiet = item.platform === "claude" && sessionRow?.quiet_bytes !== undefined;
      const byTime = Map.groupBy(refresh || quiet ? stored : [], (entry) => entry.created_at_epoch);
      const last = quiet ? stored.findLast((entry) => entry.type !== "truncated") : undefined;
      const matchingLeads = (row: CapturedObservation) => {
        const entries = byTime.get(row.at);
        if (entries === undefined && last === undefined) return [];
        const lines = leadLines(row.text);
        const matches =
          entries?.filter((entry) => entry.title === row.title && sameLead(leadLines(entry.facts ?? ""), lines)) ?? [];
        if (matches.length > 0 || last === undefined) return matches;
        const unfinished = entries?.includes(last) ? entries : [...(entries ?? []), last];
        const prompt = lines.find((line) => line.startsWith("prompt:"));
        return unfinished.filter((entry) => {
          if (entry.title !== row.title) return false;
          const facts = entry.facts ?? "";
          const prior = leadLines(facts);
          if (prior.find((line) => line.startsWith("prompt:")) !== prompt) return false;
          const calls = facts.split("\n").filter((line) => line.endsWith(" -> "));
          if (calls.length > 0 && !distilled(entry))
            return calls.every((call) => row.text.split("\n").some((line) => line.startsWith(call)));
          const tools = prior.find((line) => line.startsWith("tools:"));
          return tools === undefined ? prompt !== undefined : lines.includes(tools);
        });
      };
      const occurrences = new Map<string, number>();
      {
        const known = new Set([...stored.map((entry) => entry.key), ...identities.values()]);
        const observations =
          refresh || quiet ? (item.observationsForRefresh?.() ?? item.observations) : item.observations;
        for (const observation of observations) {
          const identity = refreshKey(observation.title, observation.text);
          for (const entry of matchingLeads(observation)) {
            const key = `lead:${entry.id}`;
            occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
          }
          if (!known.has(identity) && !known.has(rowKey(observation))) continue;
          const usage = incrementalKey(observation);
          for (const key of [
            identity,
            `${identity}:${observation.at}`,
            ...(usage === null ? [] : [`${identity}:${usage}`]),
          ])
            occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
        }
      }
      const matched = new Map<number, StoredObservation>();
      const aggregates: StoredObservation[] = [];
      const pending: Array<{ row: CapturedObservation; key: string }> = [];
      const eligible = new Map<string, number>();
      for (const observation of item.observations) {
        const key = `${rowKey(observation)}:${observation.at}`;
        eligible.set(key, (eligible.get(key) ?? 0) + 1);
      }
      const observations =
        refresh || quiet ? (item.observationsForRefresh?.() ?? item.observations) : item.observations;
      for (const row of observations) {
        const key = rowKey(row);
        const eligibility = `${key}:${row.at}`;
        const available = eligible.get(eligibility) ?? 0;
        if (available > 0) eligible.set(eligibility, available - 1);
        const identity = refreshKey(row.title, row.text);
        const candidates = stored.filter(
          (entry) => !used.has(entry.id) && (entry.key === key || identities.get(entry.id) === identity),
        );
        const timed = candidates.filter((entry) => entry.created_at_epoch === row.at);
        const usage = incrementalKey(row);
        const counted = !refresh && usage !== null ? candidates.filter((entry) => incrementalKey(entry) === usage) : [];
        const rewritten = candidates.length === 0 ? matchingLeads(row) : [];
        const unique = rewritten.length === 1 ? rewritten[0] : undefined;
        const previous =
          (timed.length === 1 && occurrences.get(`${identity}:${row.at}`) === 1 ? timed[0] : undefined) ??
          (counted.length === 1 && occurrences.get(`${identity}:${usage}`) === 1 ? counted[0] : undefined) ??
          (candidates.length === 1 && occurrences.get(identity) === 1 ? candidates[0] : undefined) ??
          (!refresh
            ? timed.find(
                (entry) =>
                  entry.key === key &&
                  entry.type === row.type &&
                  entry.tokens_in === (row.tokens_in ?? null) &&
                  entry.tokens_out === (row.tokens_out ?? null) &&
                  entry.files_modified === JSON.stringify(row.files_modified),
              )
            : undefined) ??
          (unique !== undefined && !used.has(unique.id) && occurrences.get(`lead:${unique.id}`) === 1
            ? unique
            : undefined);
        if (previous === undefined) {
          if (
            available > 0 &&
            rewritten.length === 0 &&
            (candidates.length === 0 || (timed.length === 0 && occurrences.get(`${identity}:${row.at}`) === 1))
          )
            pending.push({ row, key });
          continue;
        }
        used.add(previous.id);
        const current = storedObservation(item, row, previous.id, key);
        if (key === previous.key || (refresh && distilled(previous))) {
          current.facts = previous.facts;
          current.discovery_tokens = previous.discovery_tokens;
          current.created_at = previous.created_at;
          current.created_at_epoch = previous.created_at_epoch;
        }
        if (!refresh && current.usage_basis === "estimated" && previous.usage_basis !== "estimated") {
          current.tokens_in = previous.tokens_in;
          current.tokens_out = previous.tokens_out;
          current.usage_basis = previous.usage_basis;
        }
        matched.set(previous.id, current);
        if (row.usage_basis === "raw_total" || row.type === "truncated") aggregates.push(current);
      }
      const rows = pending.map((entry) => entry.row);
      const rewritten = pending.length > 0 && options.rewrite !== undefined ? options.rewrite(item, rows) : rows;
      const appended = pending.map((entry, index) =>
        storedObservation(item, entry.row, ++nextId, entry.key, rewritten[index]),
      );
      aggregates.push(...appended.filter((row) => row.usage_basis === "raw_total" || row.type === "truncated"));
      const aggregateIds = new Set(aggregates.map((row) => row.id));
      for (const field of ["tokens_in", "tokens_out"] as const) {
        const total = item[field];
        if (total === undefined || total === null) continue;
        const counted = [...stored.map((row) => matched.get(row.id) ?? row), ...appended]
          .filter((row) => !aggregateIds.has(row.id))
          .reduce((sum, row) => sum + (row[field] ?? 0), 0);
        let remaining = Math.max(0, total - counted);
        for (const row of aggregates) {
          if (row[field] === null) continue;
          row[field] = Math.min(row[field], remaining);
          remaining -= row[field];
        }
      }
      stored.forEach((row, index) => {
        const current = matched.get(row.id) ?? row;
        if (JSON.stringify(current) !== JSON.stringify(before[index])) updates.set(current.id, current);
      });
      if (
        !refresh &&
        !stored.some((entry) => updates.has(entry.id)) &&
        appended.length === 0 &&
        (sessionRow === undefined ||
          (item.completed_at_epoch === null && item.quiet_bytes === undefined) ||
          (sessionRow.modified_at_epoch === item.modified_at_epoch &&
            sessionRow.completed_at_epoch === item.completed_at_epoch &&
            sessionRow.quiet_bytes === item.quiet_bytes))
      )
        continue;
      fresh.push(...appended);
      revisions.push(storedSession(item, stored.length + appended.length));
    }
    for (const [sid, rows] of this.bySession) {
      const sessionRow = this.sessionRows.get(sid);
      if (scanned.has(sid) || sessionRow?.capture_version === CAPTURE_VERSION) continue;
      for (const row of rows) {
        const current = rescrubbed(row);
        if (current !== row) updates.set(row.id, current);
      }
      const revised = sessionRow === undefined ? undefined : rescrubbedSession(sessionRow);
      if (revised !== undefined && revised !== sessionRow) revisions.push(revised);
    }
    const written = { observations: fresh.length, sessions: revisions.length };
    if (options.dryRun === true) return written;
    const kept = held
      .filter((row) => !expired(row.memory_session_id) || (fresh.length === 0 && row.id === newestId))
      .map((row) => updates.get(row.id) ?? row);
    const pruned = kept.length < held.length;
    const latest = [...this.sessionRows.values(), ...revisions].filter(
      (row) => !pruned || !expired(row.memory_session_id),
    );
    if (pruned)
      this.store.replaceWorkers(
        [...kept, ...fresh],
        [...new Map(latest.map((row) => [row.memory_session_id, row])).values()],
        this.gate,
      );
    else this.store.addWorkers([...updates.values(), ...fresh], revisions, this.gate);
    this.hold([...kept, ...fresh], latest);
    return written;
  }

  /** When the stored session ended, if the ledger holds it complete as its host record stood at `modifiedMs`. */
  completedAt(memorySessionId: string, modifiedMs: number): number | null {
    const row = this.sessionRows.get(memorySessionId);
    return row !== undefined && row.capture_version === CAPTURE_VERSION && row.modified_at_epoch === modifiedMs
      ? row.completed_at_epoch
      : null;
  }

  /**
   * When the stored Claude Code or Droid session was last active, if the ledger holds it whole, with no end
   * recorded, as its host record stood at `modifiedMs` and `bytes`.
   */
  quietAt(memorySessionId: string, modifiedMs: number, bytes: number): number | null {
    const row = this.sessionRows.get(memorySessionId);
    if (
      row === undefined ||
      row.capture_version !== CAPTURE_VERSION ||
      row.modified_at_epoch !== modifiedMs ||
      row.quiet_bytes !== bytes
    )
      return null;
    return this.sessionObservations(memorySessionId).reduce(
      (latest, item) => Math.max(latest, item.created_at_epoch),
      row.started_at_epoch,
    );
  }

  close(): void {}

  lastActivityMs(_project: string): number {
    return this.observations.reduce((latest, row) => Math.max(latest, row.created_at_epoch), 0);
  }

  newTokensSince(_project: string, afterId: number) {
    const rows = this.observations.filter((row) => row.id > afterId);
    // Native counters only: `discovery_tokens` is the excerpt size, never consumption.
    const tokens = rows.reduce(
      (sum, row) => sum + (row.usage_basis === "estimated" ? 0 : (row.tokens_in ?? 0) + (row.tokens_out ?? 0)),
      0,
    );
    return { tokens, count: rows.length };
  }

  observationsSince(
    _project: string,
    afterId: number,
    options: { sinceEpochMs?: number; newestFirst?: boolean } = {},
  ): ObservationRow[] {
    const rows = this.observations.filter(
      (row) => row.id > afterId && row.created_at_epoch >= (options.sinceEpochMs ?? 0),
    );
    return rows.toSorted((a, b) => (options.newestFirst === true ? b.id - a.id : a.id - b.id));
  }

  observationsById(ids: readonly number[]): ObservationRow[] {
    const wanted = new Set(ids);
    return this.observations.filter((row) => wanted.has(row.id));
  }

  sessionObservations(memorySessionId: string): ObservationRow[] {
    return this.bySession.get(memorySessionId) ?? [];
  }

  observationSessions(ids: readonly number[]): Map<number, string> {
    const wanted = new Set(ids);
    const sessions = new Map<number, string>();
    for (const row of this.observations) if (wanted.has(row.id)) sessions.set(row.id, row.memory_session_id);
    return sessions;
  }

  /** Whether a lesson evidence id names a worker row: an `obs:N` in the captured range, held or dropped, or an `S<sid>` of a session held here. */
  owns(evidence: string): boolean {
    if (evidence.startsWith("obs:")) return isCapturedObservation({ id: Number(evidence.slice(4)) });
    return this.sessionRows.keys().some((sid) => sid8(sid) === evidence);
  }

  sessions(_project: string, sinceMs: number, staleBeforeMs: number): SessionRow[] {
    return [...this.sessionRows.values()]
      .filter(
        (row) =>
          row.started_at_epoch >= sinceMs && (row.completed_at_epoch !== null || row.started_at_epoch < staleBeforeMs),
      )
      .toSorted((a, b) => a.started_at_epoch - b.started_at_epoch);
  }

  latestSummary(memorySessionId: string): SummaryRow | null {
    const row = this.sessionRows.get(memorySessionId);
    return row === undefined
      ? null
      : {
          memory_session_id: row.memory_session_id,
          request: row.request,
          completed: row.completed,
          next_steps: row.next_steps,
        };
  }

  summaries(memorySessionIds: readonly string[]): SummaryRow[] {
    return memorySessionIds.flatMap((sid) => {
      const row = this.latestSummary(sid);
      return row === null ? [] : [row];
    });
  }

  promptCount(_sessionDbId: number, memorySessionId?: string): number {
    return memorySessionId === undefined ? 0 : (this.sessionRows.get(memorySessionId)?.prompt_count ?? 0);
  }

  editedFiles(memorySessionId: string): string[] {
    return this.sessionRows.get(memorySessionId)?.files_modified ?? [];
  }
}

/** The memory loop sees claude-mem and this project's captured workers as one read-only source. */
export class ProjectMemorySource implements MemoryObservationSource {
  constructor(
    private readonly claude: ClaudeMemSource | null,
    readonly workers: WorkerSessionSource,
  ) {}

  close(): void {
    // The tick owns the shared claude-mem handle; a per-project view does not close it.
  }

  lastActivityMs(project: string): number {
    return Math.max(this.claude?.lastActivityMs(project) ?? 0, this.workers.lastActivityMs(project));
  }

  newTokensSince(project: string, afterId: number) {
    return this.claude?.newTokensSince(project, afterId) ?? { tokens: 0, count: 0 };
  }

  capturedTokensSince(project: string, afterId: number) {
    return this.workers.newTokensSince(project, afterId);
  }

  observationsSince(
    project: string,
    afterId: number,
    options: { sinceEpochMs?: number; newestFirst?: boolean } = {},
  ): ObservationRow[] {
    return this.claude?.observationsSince(project, afterId, options) ?? [];
  }

  capturedObservationsSince(
    project: string,
    afterId: number,
    options: { sinceEpochMs?: number; newestFirst?: boolean } = {},
  ): ObservationRow[] {
    return this.workers.observationsSince(project, afterId, options);
  }

  observationsById(ids: readonly number[]): ObservationRow[] {
    const native = ids.filter((observationId) => observationId < CAPTURE_ID_BASE);
    const captured = ids.filter((observationId) => observationId >= CAPTURE_ID_BASE);
    return [...(this.claude?.observationsById(native) ?? []), ...this.workers.observationsById(captured)].toSorted(
      (a, b) => a.id - b.id,
    );
  }

  sessionObservations(memorySessionId: string): ObservationRow[] {
    const captured = this.workers.sessionObservations(memorySessionId);
    return captured.length > 0 ? captured : (this.claude?.sessionObservations(memorySessionId) ?? []);
  }

  observationSessions(ids: readonly number[]): Map<number, string> {
    const out =
      this.claude?.observationSessions(ids.filter((observationId) => observationId < CAPTURE_ID_BASE)) ??
      new Map<number, string>();
    for (const [observationId, sid] of this.workers.observationSessions(
      ids.filter((candidateId) => candidateId >= CAPTURE_ID_BASE),
    ))
      out.set(observationId, sid);
    return out;
  }

  sessions(project: string, sinceMs: number, staleBeforeMs: number): SessionRow[] {
    return [
      ...(this.claude?.sessions(project, sinceMs, staleBeforeMs) ?? []),
      ...this.workers.sessions(project, sinceMs, staleBeforeMs),
    ].toSorted((a, b) => a.started_at_epoch - b.started_at_epoch);
  }

  latestSummary(memorySessionId: string): SummaryRow | null {
    return this.workers.latestSummary(memorySessionId) ?? this.claude?.latestSummary(memorySessionId) ?? null;
  }

  summaries(memorySessionIds: readonly string[]): SummaryRow[] {
    return memorySessionIds.flatMap((sid) => {
      const row = this.latestSummary(sid);
      return row === null ? [] : [row];
    });
  }

  promptCount(sessionDbId: number, memorySessionId?: string): number {
    return this.workers.promptCount(sessionDbId, memorySessionId) || this.claude?.promptCount(sessionDbId) || 0;
  }

  editedFiles(memorySessionId: string): string[] {
    return [
      ...new Set([...this.workers.editedFiles(memorySessionId), ...(this.claude?.editedFiles(memorySessionId) ?? [])]),
    ].toSorted();
  }
}
