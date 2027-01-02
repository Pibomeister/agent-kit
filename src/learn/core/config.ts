/**
 * Runtime configuration for `ak learn`, read from the environment once per run.
 *
 * No setting names a model. The judge commands are configurable, and which
 * model sits behind each is the runner's binding, not this package's (ruling
 * `learning-judge-is-runner-bound`). The tool-call distiller is bound the same
 * way, one command per worker host, and has no default: a host the operator
 * binds nothing to is never sent anywhere.
 */
import { lstatSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import Ajv from "ajv";
import { bindingDeclarations, type BindingDeclaration } from "./binding.ts";
import { policyConfig, type PolicyConfig } from "./policy.ts";

export interface LearnConfig {
  /** `$CLAUDE_CONFIG_DIR`, else `~/.claude`. Review and skills ledgers live under `<configDir>/projects/`; memory ledgers under `memoryHome` (`paths.ts`). */
  configDir: string;
  /** Runtime-wide state outside any project: the project registry, the tick log and the judge-call trace. */
  runtimeDir: string;
  /** The judge command as argv. The prompt goes to stdin; JSON comes back on stdout. */
  judgeCommand: string[];
  /** Ordered, operator-verified alternatives, with the same stdin/JSON contract as the primary. */
  judgeFallbackCommands: string[][];
  judgeTimeoutMs: number;
  /** `AK_LEARN_PENDING_ALERT_HOURS`: judge work pending this long raises the health alert; zero turns it off. */
  pendingAlertHours: number;
  /**
   * `AK_LEARN_JUDGE_BREAKER_HOURS` (default 6): a role and prompt whose last call failed is not sent
   * again for this many hours (`breaker.ts`). Zero or less turns the breaker off.
   */
  judgeBreakerHours: number;
  /** `AK_LEARN_JUDGE_POLICY`, `AK_LEARN_JUDGE_COALESCE`, `AK_LEARN_JUDGE_REUSE` (`policy.ts`, ADR-0019). */
  judgePolicy: PolicyConfig;
  /**
   * The runner's nonsecret binding declarations (`AK_LEARN_JUDGE_BINDING`), one per configured judge in
   * order: the primary, then the fallbacks. A missing entry declares nothing, and its fields stay unknown.
   */
  judgeBindings: readonly BindingDeclaration[];
  /**
   * The tool-call distiller per worker host, as argv: `AK_LEARN_DISTILL_<HOST>`, the host's name in
   * capitals. The prompt goes to stdin; JSON comes back on stdout. A host with no entry keeps excerpts.
   * The scheduled tick sees a binding only once `ak learn setup schedule` writes the unit again.
   */
  distillCommands: Readonly<Record<string, readonly string[]>>;
  distillTimeoutMs: number;
  /** The most distiller requests one project's capture makes in a run; calls past it keep their excerpts. */
  distillMaxRequests: number;
  /** `AK_LEARN_TRACE=full`: enable body storage in `trace.sqlite`; `core/judge.ts` owns what is stored and retention. */
  traceFull: boolean;
  /** Maximum bytes in the current judge-call metadata file before rotation. Fixed; not an environment option. */
  traceMaxBytes: number;
  /** claude-mem's SQLite database, opened read-only. */
  memDb: string;
  /**
   * `AK_LEARN_FLEET_LEDGER`: Firstmate's fleet activity ledger, read in place for historical
   * attribution and only when `ak learn stats tasks --legacy-fleet-ledger` asks for it
   * (`sources/fleet-ledger.ts`) and never copied. Null when the operator names none.
   */
  fleetLedger: string | null;
  /** Review loop: events needed before a pattern is active, and before it is promoted. */
  activeAt: number;
  promoteAt: number;
  /** Memory loop. */
  idleS: number;
  reflectTokens: number;
  memoryTokens: number;
  nightlyHour: number;
  batch: number;
  /** Print decisions and prompts; write nothing. */
  dryRun: boolean;
  /**
   * The repo scope: the main repo roots the hooks and the scheduled tick may act on, as absolute
   * paths that existed when read. null is unscoped; an empty list allows nothing.
   */
  repos: readonly string[] | null;
  /** Where the scope came from: `AK_LEARN_REPOS` overrides the file `setup scope` writes. */
  reposSource: "none" | "file" | "env";
  /**
   * Client lanes: repository names whose prompts the correction capture never records
   * (`review/client-lanes.ts`). Configured via the runtime's `client-lanes` file and
   * `AK_LEARN_CLIENT_LANES`, which combine additively with `DEFAULT_CLIENT_LANES` (empty by
   * default).
   */
  clientLanes: readonly string[];
}

/** Built-in default client lanes (empty; operators configure lanes via `<runtime>/client-lanes` or `AK_LEARN_CLIENT_LANES`). */
export const DEFAULT_CLIENT_LANES: readonly string[] = [];

/** The client-lane file: names separated by whitespace, commas or colons; `#` starts a comment. */
export function clientLanesFile(runtimeDir: string): string {
  return join(runtimeDir, "client-lanes");
}

/** The client-lane names a variable or file adds, lowercased; none when it is absent or blank. */
export function parseClientLanes(text: string | undefined): string[] {
  if (text === undefined) return [];
  return text
    .replace(/#[^\n]*/g, "")
    .split(/[\s,:]+/)
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name !== "");
}

function clientLanes(env: NodeJS.ProcessEnv, runtimeDir: string): string[] {
  let stored: string | undefined;
  try {
    stored = readFileSync(clientLanesFile(runtimeDir), "utf8");
  } catch {
    stored = undefined;
  }
  return [
    ...new Set([...DEFAULT_CLIENT_LANES, ...parseClientLanes(stored), ...parseClientLanes(env.AK_LEARN_CLIENT_LANES)]),
  ];
}

/** The whole system prompt of a default judge call. */
export const JUDGE_SYSTEM_PROMPT =
  "You are a judge. Follow the role and output contract in the user message, and return only the JSON object it asks for.";

/**
 * The default judge. `--settings` with every hook disabled keeps the judge's own
 * session out of observers such as claude-mem, and out of this runtime's hooks.
 * `--tools ""` leaves the judge no tools at all: its prompt carries text anyone
 * can write (review comments, observations), and a judge that can read files or
 * run commands turns that text into actions. The judgement needs only the prompt.
 * `--tools ""` covers only the built-in tools; `--strict-mcp-config` with no
 * `--mcp-config` keeps the user's and plugins' MCP servers out as well.
 * `--no-session-persistence` keeps each call from leaving a transcript in the
 * operator's project store.
 * `--system-prompt` replaces the host's coding-agent prompt, which describes tools and a
 * workflow the judge does not have and is billed on every call. The role, the output contract
 * and the inputs are all in the prompt itself.
 * `--bare` is deliberately absent: it also drops the login the call needs.
 */
export const DEFAULT_JUDGE = [
  "claude",
  "-p",
  "--system-prompt",
  JUDGE_SYSTEM_PROMPT,
  "--tools",
  "",
  "--strict-mcp-config",
  "--settings",
  '{"disableAllHooks":true}',
  "--no-session-persistence",
  "--output-format",
  "json",
];

function int(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : fallback;
}

/**
 * Split a command string the way a shell would for the simple cases a judge
 * command needs: whitespace separation, single and double quotes, backslash
 * escapes outside single quotes. No expansion of any kind.
 */
export function splitCommand(text: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let started = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      current += text[i + 1];
      i += 1;
      started = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) out.push(current);
      current = "";
      started = false;
      continue;
    }
    current += ch;
    started = true;
  }
  if (quote !== null) throw new Error(`unterminated ${quote} in command: ${text}`);
  if (started) out.push(current);
  return out;
}

const validateJudgeFallbacks = new Ajv().compile<string[]>({ type: "array", items: { type: "string" } });

function judgeFallbacks(text: string | undefined): string[][] {
  if (text === undefined || text.trim() === "") return [];
  const entries: unknown = JSON.parse(text);
  if (!validateJudgeFallbacks(entries))
    throw new Error("AK_LEARN_JUDGE_FALLBACKS must be a JSON array of command strings");
  return entries.map((entry) => {
    const command = splitCommand(entry);
    if (!command[0]?.trim()) throw new Error("AK_LEARN_JUDGE_FALLBACKS commands must name an executable");
    return command;
  });
}

/** One distiller binding: a single-word host name, so the stage's other settings never read as a host. */
const DISTILL_BINDING = /^AK_LEARN_DISTILL_([A-Z][A-Z0-9]*)$/;

/** The variable that binds `host`'s tool-call distiller. */
export function distillVariable(host: string): string {
  return `AK_LEARN_DISTILL_${host.toUpperCase()}`;
}

function distillCommands(env: NodeJS.ProcessEnv) {
  const commands: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(env)) {
    const host = DISTILL_BINDING.exec(key)?.[1];
    if (host === undefined || value === undefined || value.trim() === "") continue;
    commands[host.toLowerCase()] = splitCommand(value);
  }
  return commands;
}

/** The scope file `ak learn setup scope` manages. */
export function scopeFile(runtimeDir: string): string {
  return join(runtimeDir, "repos");
}

/**
 * A path's file identity, read with stat alone: the scheduled tick may stat inside a repository
 * but never open there (`rootOf`), and resolving symlinks opens each directory on the way. Two
 * spellings of one directory, through a symlink or in another case, share an identity.
 */
export function identity(path: string): string | null {
  try {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    return stat === undefined ? null : `${stat.dev}:${stat.ino}`;
  } catch {
    return null;
  }
}

/**
 * A `:`-separated scope. An entry counts only when it is absolute and exists; anything else
 * matches nothing, so a blank or mistyped scope fails closed rather than meaning every repo.
 */
export function parseRepos(text: string): string[] {
  return text
    .split(":")
    .map((entry) => entry.trim())
    .filter((entry) => isAbsolute(entry) && identity(entry) !== null)
    .map((entry) => resolve(entry));
}

/** Whether the hooks and the scheduled tick may act on `root`, a main repo root (null outside any repo). */
export function repoAllowed(config: LearnConfig, root: string | null): boolean {
  if (config.repos === null) return true;
  const id = root === null ? null : identity(root);
  return id !== null && config.repos.some((entry) => identity(entry) === id);
}

/**
 * Whether the scope file is there, by lstat: a dangling symlink or an entry that cannot be checked
 * counts as present, so it reads as a scope that allows nothing rather than as no scope at all.
 */
function scopePresent(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

function identities(roots: readonly string[]): Set<string> {
  return new Set(roots.map((root) => identity(root) ?? root));
}

/** Whether two scopes allow the same repositories, by file identity: spelling and order do not count. */
export function sameScope(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === null || b === null) return a === b;
  const [x, y] = [identities(a), identities(b)];
  return x.size === y.size && [...x].every((id) => y.has(id));
}

/** The scope file's text; one that cannot be read is a scope that allows nothing. */
function readScope(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LearnConfig {
  const configDir =
    env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR.trim() !== "" ? env.CLAUDE_CONFIG_DIR : join(homedir(), ".claude");
  const memDir =
    env.CLAUDE_MEM_DATA_DIR && env.CLAUDE_MEM_DATA_DIR.trim() !== ""
      ? env.CLAUDE_MEM_DATA_DIR
      : join(homedir(), ".claude-mem");
  const judge =
    env.AK_LEARN_JUDGE && env.AK_LEARN_JUDGE.trim() !== "" ? splitCommand(env.AK_LEARN_JUDGE) : DEFAULT_JUDGE;
  const runtimeDir = join(configDir, "agent-kit", "learn");
  // Presence, not content: a blank variable is a scope that allows nothing.
  const scope =
    env.AK_LEARN_REPOS !== undefined
      ? { text: env.AK_LEARN_REPOS, source: "env" as const }
      : scopePresent(scopeFile(runtimeDir))
        ? { text: readScope(scopeFile(runtimeDir)), source: "file" as const }
        : null;
  return {
    configDir,
    runtimeDir,
    judgeCommand: judge,
    judgeFallbackCommands: judgeFallbacks(env.AK_LEARN_JUDGE_FALLBACKS),
    judgeTimeoutMs: int(env, "AK_LEARN_JUDGE_TIMEOUT_S", 300) * 1000,
    pendingAlertHours: int(env, "AK_LEARN_PENDING_ALERT_HOURS", 24),
    judgeBreakerHours: int(env, "AK_LEARN_JUDGE_BREAKER_HOURS", 6),
    judgePolicy: policyConfig(env, int(env, "AK_LEARN_JUDGE_BREAKER_HOURS", 6)),
    judgeBindings: bindingDeclarations(env.AK_LEARN_JUDGE_BINDING),
    distillCommands: distillCommands(env),
    distillTimeoutMs: int(env, "AK_LEARN_DISTILL_TIMEOUT_S", 120) * 1000,
    distillMaxRequests: Math.max(0, int(env, "AK_LEARN_DISTILL_MAX_REQUESTS", 20)),
    traceFull: env.AK_LEARN_TRACE === "full",
    traceMaxBytes: 10 * 1024 * 1024,
    memDb:
      env.AK_LEARN_MEM_DB && env.AK_LEARN_MEM_DB.trim() !== "" ? env.AK_LEARN_MEM_DB : join(memDir, "claude-mem.db"),
    fleetLedger:
      env.AK_LEARN_FLEET_LEDGER && env.AK_LEARN_FLEET_LEDGER.trim() !== "" ? env.AK_LEARN_FLEET_LEDGER.trim() : null,
    activeAt: int(env, "AK_LEARN_ACTIVE_AT", 2),
    promoteAt: int(env, "AK_LEARN_PROMOTE_AT", 3),
    idleS: int(env, "AK_LEARN_IDLE_S", 300),
    reflectTokens: int(env, "AK_LEARN_REFLECT_TOKENS", 25_000),
    memoryTokens: int(env, "AK_LEARN_MEMORY_TOKENS", 2_500),
    nightlyHour: int(env, "AK_LEARN_NIGHTLY_HOUR", 2),
    batch: int(env, "AK_LEARN_BATCH", 24),
    dryRun: env.AK_LEARN_DRY_RUN === "1",
    repos: scope === null ? null : parseRepos(scope.text),
    reposSource: scope?.source ?? "none",
    clientLanes: clientLanes(env, runtimeDir),
  };
}
