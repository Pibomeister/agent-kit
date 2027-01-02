/**
 * Shared scaffolding for the learning-runtime tests: a scratch config
 * directory, a scripted judge, a stub roles directory and a claude-mem
 * fixture database carrying only the columns the runtime reads.
 */
import { Database } from "bun:sqlite";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, userInfo } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { type LearnConfig, loadConfig } from "../../src/learn/core/config.ts";
import type { LearnContext } from "../../src/learn/core/context.ts";
import { judgeFnSend, type WorkRuntime, workRuntime } from "../../src/learn/core/executor.ts";
import type { Ledger } from "../../src/learn/core/ledger.ts";
import type { JudgeCallContext, JudgeFn } from "../../src/learn/core/judge.ts";
import { run } from "../../src/learn/core/proc.ts";
import { reportKey, taskKey } from "../../src/learn/core/task.ts";
import { ensureMemoryLedger, SECTIONS } from "../../src/learn/memory/ledger.ts";
import type { ReflectReply } from "../../src/learn/memory/reflect.ts";
import { processScratch } from "../helpers/process-tmp.ts";

/** A fresh directory inside the process temporary directory, with one canonical spelling. */
export function scratch(prefix = "ak-learn-"): string {
  return processScratch(prefix);
}

/** Run a probe from `dir` without git discovering a repository above that scratch directory. */
export function withGitCeiling<T>(dir: string, probe: () => T): T {
  const previous = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = dir;
  try {
    return probe();
  } finally {
    if (previous === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previous;
  }
}

/** A child directory whose own scratch root is git's discovery ceiling for the duration of `probe`. */
export function inOutsideRepo<T>(probe: (cwd: string) => T): T {
  const ceiling = scratch();
  const cwd = join(ceiling, "outside");
  mkdirSync(cwd);
  return withGitCeiling(ceiling, () => probe(cwd));
}

/** `inOutsideRepo` for an async probe: the ceiling stays set until the probe settles. */
export async function inOutsideRepoAsync<T>(probe: (cwd: string) => Promise<T>): Promise<T> {
  const ceiling = scratch();
  const cwd = join(ceiling, "outside");
  mkdirSync(cwd);
  const previous = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = ceiling;
  try {
    return await probe(cwd);
  } finally {
    if (previous === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previous;
  }
}

const projectScratches: string[] = [];
const projectScratchBase =
  process.platform === "darwin"
    ? run(["getconf", "DARWIN_USER_TEMP_DIR"]).stdout.trim()
    : process.platform === "linux"
      ? "/dev/shm"
      : userInfo().homedir;

/**
 * A fixture project that discovery must find. On macOS use the native user
 * temporary directory, outside managed gate paths even when TMPDIR is /tmp.
 * On Linux use shared-memory scratch: discovery skips /tmp and managed
 * worktrees. Other platforms use the user home directory. Remove with
 * `removeProjectScratch`.
 */
export function projectScratch(): string {
  if (!isAbsolute(projectScratchBase)) throw new Error("Project scratch needs an absolute parent directory");
  mkdirSync(projectScratchBase, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(projectScratchBase, "ak-learn-")));
  projectScratches.push(dir);
  return dir;
}

export function removeProjectScratch(): void {
  for (const dir of projectScratches.splice(0)) rmSync(dir, { recursive: true, force: true });
}

const startScratches: string[] = [];

/**
 * A fresh directory for a script a test starts with bun, and for that run's
 * HOME. It uses processScratch; see `../helpers/process-tmp.ts` for the path
 * policy and Bun startup constraint. Remove early with `removeStartScratch`;
 * otherwise the process directory's cleanup removes it.
 */
export function startScratch(prefix = "ak-learn-"): string {
  const dir = processScratch(prefix);
  startScratches.push(dir);
  return dir;
}

export function removeStartScratch(): void {
  for (const dir of startScratches.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** A runtime with nothing prepared to reconcile, for helpers driven without a context. */
export const NO_WORK: Pick<WorkRuntime, "reconcile"> = { reconcile: () => [] };

export const ROLE_IDS = [
  "pattern-maintainer",
  "reflector",
  "consolidator",
  "lesson-merger",
  "skill-scout",
  "session-scorer",
  "skill-doctor",
] as const;

/** A roles directory whose ROLE.md files are one line each, so tests never depend on catalog prose. */
export function stubRoles(dir: string): string {
  for (const id of ROLE_IDS) {
    mkdirSync(join(dir, id), { recursive: true });
    writeFileSync(join(dir, id, "ROLE.md"), `# learn/${id}\n\nStub role for tests.\n`);
  }
  return dir;
}

function projectTemplate(): string {
  const dir = scratch("ak-learn-template-");
  mkdirSync(dir, { recursive: true });
  run(["git", "init", "-q"], { cwd: dir });
  run(["git", "config", "user.name", "t"], { cwd: dir });
  run(["git", "config", "user.email", "t@t"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "fixture\n");
  run(["git", "add", "-A"], { cwd: dir });
  run(["git", "commit", "-qm", "init", "--no-gpg-sign"], { cwd: dir });
  return dir;
}

const PROJECT_TEMPLATE = projectTemplate();

/** A private copy of a one-commit project, including its own index and objects. */
export function gitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  cpSync(PROJECT_TEMPLATE, dir, { recursive: true });
  return dir;
}

const MEMORY_TEMPLATE = ensureMemoryLedger(join(scratch("ak-memory-template-"), "memory"));

/** A fresh seeded ledger without repeating initialization and the seed commit. */
export function memoryFixture(dir: string) {
  mkdirSync(dir, { recursive: true });
  cpSync(MEMORY_TEMPLATE.dir, dir, { recursive: true });
  return ensureMemoryLedger(dir);
}

export interface TestContext extends LearnContext {
  out: string[];
  err: string[];
  prompts: string[];
  judgeContexts: Array<JudgeCallContext | undefined>;
}

/**
 * A context rooted in scratch space. `replies` are returned by the judge in
 * order; a function reply sees the prompt. Every prompt is recorded.
 */
export function testContext(
  options: {
    cwd?: string;
    env?: Record<string, string>;
    replies?: Array<Record<string, unknown> | null | ((prompt: string) => Record<string, unknown> | null)>;
  } = {},
): TestContext {
  const base = scratch();
  const rolesDir = stubRoles(join(base, "roles"));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Blanked so a test run inside one of these hosts never resolves the developer's real host home.
    FACTORY_HOME_OVERRIDE: "",
    GROK_HOME: "",
    KIMI_CODE_HOME: "",
    FM_BOARD_CLI: "",
    FM_BOARD_URL: "",
    AK_LEARN_BOARD_CLI: "",
    AK_LEARN_BOARD_CHANNEL: "",
    BOARD_URL: "",
    BOARD_TOKEN: "",
    BOARD_PROFILE: "",
    CLAUDE_CONFIG_DIR: join(base, "config"),
    AK_LEARN_MEM_DB: join(base, "no-claude-mem.db"),
    AK_LEARN_CLAUDE_HOMES: join(base, "no-claude"),
    AK_LEARN_CODEX_HOMES: join(base, "no-codex"),
    AK_LEARN_DROID_HOMES: join(base, "no-droid"),
    AK_LEARN_GROK_HOMES: join(base, "no-grok"),
    AK_LEARN_KIMI_HOMES: join(base, "no-kimi"),
    AK_LEARN_ROLES_DIR: rolesDir,
    // Every session is treated unless a test sets the holdout share: an arm drawn from a random salt would vary per run.
    AK_LEARN_HOLDOUT_PERCENT: "0",
    ...options.env,
  };
  const out: string[] = [];
  const err: string[] = [];
  const prompts: string[] = [];
  const judgeContexts: Array<JudgeCallContext | undefined> = [];
  const queue = [...(options.replies ?? [])];
  const judge: JudgeFn = (prompt, context) => {
    prompts.push(prompt);
    judgeContexts.push(context);
    const next = queue.shift();
    if (next === undefined) return null;
    return typeof next === "function" ? next(prompt) : next;
  };
  return {
    cwd: options.cwd ?? base,
    io: { out: (line) => out.push(line), err: (line) => err.push(line) },
    config: loadConfig(env),
    judge,
    env,
    out,
    err,
    prompts,
    judgeContexts,
  };
}

/**
 * The context under `enforce` with coalescing, where every judgment it begins loses its claim to
 * another live owner before the role can accept it: the fence moves under the role (ADR-0019), so
 * the role's acceptance is refused as stale.
 */
export function claimsTakenOver<T extends LearnContext>(ctx: T): T {
  const policy = loadConfig({ ...ctx.env, AK_LEARN_JUDGE_POLICY: "enforce", AK_LEARN_JUDGE_COALESCE: "1" });
  const work = workRuntime(
    { ...ctx.config, judgePolicy: policy.judgePolicy },
    judgeFnSend((prompt, context) => ctx.judge(prompt, context)),
  );
  const other = { id: "newer-owner", pid: process.pid, pidStart: null, host: hostname() };
  const later = Date.now() + 365 * 86_400_000;
  return {
    ...ctx,
    work: {
      ...work,
      begin(prompt, context, meta) {
        const judgment = work.begin(prompt, context, meta);
        const store = work.store();
        const request = store?.request(judgment.execution.logical_request_id);
        if (store === null || request === null || request === undefined)
          throw new Error("claim takeover needs the work store");
        store.claim(request.fingerprint, request.logical_request_id, other, later + 3_600_000, later);
        return judgment;
      },
    },
  };
}

/** Every file under each ledger, byte for byte, and each ledger's HEAD: what a stale result must leave alone. */
export function ledgerBytes(...ledgers: Ledger[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const ledger of ledgers) {
    out.set(`${ledger.dir}#HEAD`, ledger.head() ?? "");
    const gitDir = join(ledger.dir, ".git");
    for (const entry of readdirSync(ledger.dir, { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      if (!entry.isFile() || path === gitDir || path.startsWith(gitDir + sep)) continue;
      out.set(path, readFileSync(path).toString("base64"));
    }
  }
  return out;
}

/**
 * A reflector reply every gate accepts: one bullet citing the newest
 * observation the prompt showed that is not in `flagged`, and a security note
 * for each flagged observation the prompt showed.
 */
export function reflectorReply(prompt: string, flagged: readonly number[] = []) {
  const shown = [...prompt.matchAll(/^obs:(\d+) /gm)].map((match) => Number(match[1]));
  const cited = shown.findLast((id) => !flagged.includes(id));
  const [first, ...rest] = SECTIONS;
  return {
    memory: `${first}\n${cited === undefined ? "" : `- seen [obs:${cited}]\n`}${rest.join("\n")}\n`,
    security_notes: flagged.flatMap((id) =>
      shown.includes(id) ? [{ obs: `obs:${id}`, kind: "instruction-in-data" }] : [],
    ),
  } satisfies ReflectReply;
}

/** A judge that answers the reflector with `reflectorReply` and every other role with an empty batch. */
export function reflectorOrEmptyJudge(prompt: string) {
  return prompt.includes("# learn/reflector") ? reflectorReply(prompt) : { lessons: [], review_events: [] };
}

/** The subset of claude-mem's schema the runtime reads. Column names match upstream exactly. */
const MEM_SCHEMA = `
create table sdk_sessions (
  id integer primary key autoincrement, content_session_id text not null, memory_session_id text unique,
  project text not null, platform_source text not null default 'claude', user_prompt text,
  started_at text not null default '', started_at_epoch integer not null, completed_at text,
  completed_at_epoch integer, status text not null default 'active');
create table observations (
  id integer primary key autoincrement, memory_session_id text not null, project text not null, text text,
  type text not null, title text, subtitle text, facts text, narrative text, concepts text, files_read text,
  files_modified text, prompt_number integer, discovery_tokens integer default 0,
  created_at text not null default '', created_at_epoch integer not null);
create table session_summaries (
  id integer primary key autoincrement, memory_session_id text not null, project text not null, request text,
  investigated text, learned text, completed text, next_steps text, files_read text, files_edited text, notes text,
  prompt_number integer, discovery_tokens integer default 0, created_at text not null default '',
  created_at_epoch integer not null default 0);
create table user_prompts (
  id integer primary key autoincrement, session_db_id integer, content_session_id text not null,
  prompt_number integer not null, prompt_text text not null, created_at text not null default '',
  created_at_epoch integer not null default 0);
create table tool_uses (
  id integer primary key autoincrement, tool_use_id text not null default '', content_session_id text not null default '',
  memory_session_id text, session_db_id integer, project text not null, platform_source text not null default 'claude',
  tool_name text not null, tool_input text, tool_response text, cwd text, created_at_epoch integer not null default 0);
`;

export class MemFixture {
  readonly db: Database;
  constructor(readonly path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec(MEM_SCHEMA);
  }

  session(row: {
    sid: string;
    project: string;
    started: number;
    completed?: number | null;
    platform?: string;
    prompt?: string;
    content?: string;
  }): number {
    const result = this.db
      .query(
        "insert into sdk_sessions (content_session_id, memory_session_id, project, platform_source, user_prompt, started_at_epoch, completed_at_epoch, status) values (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        row.content ?? row.sid,
        row.sid,
        row.project,
        row.platform ?? "claude",
        row.prompt ?? null,
        row.started,
        row.completed ?? null,
        row.completed === undefined || row.completed === null ? "active" : "completed",
      );
    return Number(result.lastInsertRowid);
  }

  observation(row: {
    sid: string;
    project: string;
    type: string;
    title?: string;
    subtitle?: string;
    narrative?: string;
    facts?: string[];
    concepts?: string[];
    filesRead?: string[];
    filesModified?: string[];
    tokens?: number;
    at: number;
  }): number {
    const result = this.db
      .query(
        `insert into observations (memory_session_id, project, type, title, subtitle, narrative, facts, concepts, files_read, files_modified, discovery_tokens, created_at, created_at_epoch)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.sid,
        row.project,
        row.type,
        row.title ?? null,
        row.subtitle ?? null,
        row.narrative ?? null,
        JSON.stringify(row.facts ?? []),
        JSON.stringify(row.concepts ?? []),
        JSON.stringify(row.filesRead ?? []),
        JSON.stringify(row.filesModified ?? []),
        row.tokens ?? 0,
        new Date(row.at).toISOString(),
        row.at,
      );
    return Number(result.lastInsertRowid);
  }

  summary(row: { sid: string; project: string; request?: string; completed?: string; next?: string }): void {
    this.db
      .query(
        "insert into session_summaries (memory_session_id, project, request, completed, next_steps) values (?, ?, ?, ?, ?)",
      )
      .run(row.sid, row.project, row.request ?? null, row.completed ?? null, row.next ?? null);
  }

  prompt(row: { sessionDbId: number; content: string; n: number; text: string }): void {
    this.db
      .query(
        "insert into user_prompts (session_db_id, content_session_id, prompt_number, prompt_text) values (?, ?, ?, ?)",
      )
      .run(row.sessionDbId, row.content, row.n, row.text);
  }

  toolUse(row: {
    sid: string;
    project: string;
    tool: string;
    input?: Record<string, unknown>;
    cwd?: string;
    at: number;
  }): void {
    this.db
      .query(
        "insert into tool_uses (memory_session_id, project, tool_name, tool_input, cwd, created_at_epoch) values (?, ?, ?, ?, ?, ?)",
      )
      .run(row.sid, row.project, row.tool, JSON.stringify(row.input ?? {}), row.cwd ?? null, row.at);
  }

  close(): void {
    this.db.close();
  }
}

/** The name `config`'s own reports give the task `id`. */
export function reportedTask(config: LearnConfig, id: string): string {
  return reportKey(config, taskKey(config, id) ?? "") ?? "";
}
