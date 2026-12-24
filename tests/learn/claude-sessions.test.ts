/**
 * Claude Code transcripts as a worker-session source: what a turn is, what is
 * never a prompt, how usage is counted, where a Windows-side record lands, and
 * that the tick reads them only where claude-mem is absent. Every record here
 * is synthetic.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Ledger } from "../../src/learn/core/ledger.ts";
import { projectFolderName, registryPath } from "../../src/learn/core/paths.ts";
import { writeJson } from "../../src/learn/core/store.ts";
import { loadEpisodes } from "../../src/learn/memory/episodes.ts";
import { ensureMemoryLedger, memoryDir } from "../../src/learn/memory/ledger.ts";
import { tick } from "../../src/learn/memory/tick.ts";
import {
  type CapturedSession,
  parseClaudeSession,
  scanWorkerSessions,
  WorkerSessionSource,
  workerHomes,
  workerRootResolver,
} from "../../src/learn/sources/worker-sessions.ts";
import { gitRepo, MemFixture, projectScratch, removeProjectScratch, scratch, testContext } from "./helpers.ts";

afterAll(removeProjectScratch);

const CWD = "/fixture/worktree";
const QUIET_MS = 2 * 3_600_000;

interface Part {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: Record<string, string>;
  tool_use_id?: string;
  content?: string;
  is_error?: boolean;
}

interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
}

interface Queued {
  commandMode?: string;
  origin?: { kind: string };
  isMeta?: boolean;
  rowSource?: string;
}

/** The fields of a transcript row the parser reads. */
interface Row {
  cwd?: string;
  isSidechain?: boolean;
  type: string;
  message?: {
    role: string;
    content: string | readonly Part[];
    id?: string;
    model?: string;
    stop_reason?: string | null;
    usage?: Usage;
  };
  attachment?: Queued & { type: string; prompt: string };
  origin?: { kind: string };
  forkedFrom?: { sessionId: string };
  isMeta?: boolean;
  isCompactSummary?: boolean;
  isApiErrorMessage?: boolean;
}

function user(content: string | readonly Part[], extra: Partial<Row> = {}): Row {
  return { type: "user", message: { role: "user", content }, ...extra };
}

/** One row of an assistant message. A message's rows share its id and repeat its usage. */
function assistant(id: string, part: Part, stop: string | null, usage?: Usage): Row {
  return { type: "assistant", message: { id, role: "assistant", content: [part], stop_reason: stop, usage } };
}

function say(id: string, text: string, stop: string | null = "end_turn"): Row {
  return assistant(id, { type: "text", text }, stop);
}

/** An assistant row Claude Code wrote itself, with no model behind it. */
function synthetic(id: string, part: Part): Row {
  return {
    type: "assistant",
    message: { id, model: "<synthetic>", role: "assistant", content: [part], stop_reason: "stop_sequence" },
  };
}

function call(id: string, tool: string, name: string, input: Record<string, string>): Row {
  return assistant(id, { type: "tool_use", id: tool, name, input }, "tool_use");
}

function result(tool: string, content: string, flag: { is_error?: boolean } = {}): Row {
  return user([{ type: "tool_result", tool_use_id: tool, content, ...flag }]);
}

function queued(prompt: string, attachment: Queued): Row {
  return { type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt, ...attachment } };
}

/** A transcript under `home`; rows are a second apart, ending a minute ago, behind one row that names no cwd. */
function writeClaude(home: string, id: string, cwd: string, rows: readonly Row[]): string {
  const dir = join(home, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.jsonl`);
  const first = Date.now() - 60_000 - rows.length * 1000;
  writeFileSync(
    path,
    [
      { type: "mode", sessionId: id },
      ...rows.map((row, index) => ({
        cwd,
        sessionId: id,
        timestamp: new Date(first + index * 1000).toISOString(),
        ...row,
      })),
    ]
      .map((row) => JSON.stringify(row))
      .join("\n"),
  );
  return path;
}

function required(value: CapturedSession | null): CapturedSession {
  if (value === null) throw new Error("fixture session did not parse");
  return value;
}

function parsed(rows: readonly Row[], now?: number): CapturedSession {
  return required(parseClaudeSession(writeClaude(scratch("ak-claude-"), "session", CWD, rows), now));
}

const texts = (session: CapturedSession) => session.observations.map((row) => row.text);

function claudeOnly(...claude: string[]) {
  return { claude, codex: [], droid: [], grok: [], kimi: [] };
}

const quotedHomeCommand = (home: string) => `cd "${home}"; pwd\ncd "${home}"\ncd "${home}"`;

describe("Claude Code transcript parser", () => {
  test("condenses the captured fixture, with private reasoning, injections and sub-agent rows left out", () => {
    const session = required(
      parseClaudeSession(
        join(
          import.meta.dir,
          "fixtures/worker-sessions/claude/projects/-fixture-worktree/00000000-0000-4000-8000-000000000005.jsonl",
        ),
      ),
    );
    expect(session).toMatchObject({
      platform: "claude",
      native_id: "00000000-0000-4000-8000-000000000005",
      cwd: CWD,
      request: "Cap the upload retries at three.",
      completed: "The retries stop at three; the cap test still needs its fixture.",
      prompt_count: 1,
      files_modified: ["src/retry.ts"],
      completed_at_epoch: Date.parse("2026-10-04T15:00:08.000Z"),
      // Three messages: the first spans two rows that repeat its usage.
      tokens_in: 100 + 100 + 110,
      tokens_out: 5 + 7 + 11,
      token_split: { input_uncached: 13, cache_read: 260, cache_write: 37, output: 23 },
      usage_basis: "incremental",
    });
    expect(session.observations.map((row) => row.type)).toEqual(["error"]);
    const text = texts(session)[0] ?? "";
    expect(text).toContain("failed: Bash\ntools: Edit x1, Bash x1");
    for (const hidden of ["private chain", "injected", "sub-agent brief"])
      expect(JSON.stringify(session)).not.toContain(hidden);
  });

  test("a message's usage is taken from its last row, once", () => {
    const session = parsed([
      user("count"),
      assistant("m1", { type: "thinking", thinking: "x" }, null, { input_tokens: 4, output_tokens: 1 }),
      assistant("m1", { type: "text", text: "done" }, "end_turn", {
        input_tokens: 4,
        cache_read_input_tokens: 6,
        output_tokens: 9,
      }),
    ]);
    expect([session.tokens_in, session.tokens_out]).toEqual([10, 9]);
    expect(session.token_split).toEqual({ input_uncached: 4, cache_read: 6, cache_write: null, output: 9 });
  });

  test("only the result's flag decides a failure, and results join the call they name", () => {
    const session = parsed([
      user("check"),
      call("m1", "a", "Bash", { command: "first" }),
      call("m1", "b", "Bash", { command: "second" }),
      result("b", "fine", { is_error: true }),
      result("a", "error: 3 tests failed"),
      say("m2", "checked"),
    ]);
    const text = texts(session)[0] ?? "";
    expect(text).toContain('{"command":"first"} -> error: 3 tests failed');
    expect(text).toContain('{"command":"second"} -> fine');
    expect(session.observations[0]?.detail?.calls[0]).toMatchObject({ output: "fine", failed: true });
    expect(text).toContain("tools: Bash x2");
    expect(parsed([user("check"), call("m1", "a", "Bash", {}), result("a", "error"), say("m2", "ok")])).toMatchObject({
      observations: [{ type: "turn" }],
    });
  });

  test("host rows, compaction summaries, forked history and other agents' messages are never prompts", () => {
    const session = parsed([
      user("copied request", { forkedFrom: { sessionId: "other" } }),
      user("<system-reminder>hidden reminder</system-reminder>\nfix the cart"),
      say("m1", "fixed"),
      user("summary of the earlier context", { isCompactSummary: true }),
      user("caveat", { isMeta: true }),
      user("a peer says hello", { origin: { kind: "peer" } }),
      user("<task-notification>build finished</task-notification>"),
      user([{ type: "text", text: "now the checkout" }], { origin: { kind: "human" } }),
      say("m2", "done"),
    ]);
    expect(texts(session)).toEqual(["prompt: fix the cart\nreply: fixed", "prompt: now the checkout\nreply: done"]);
  });

  test("queued prompts wait for every outstanding result before a turn enters the ledger", () => {
    const home = scratch("ak-claude-pending-");
    const rows = [
      user("start"),
      assistant("m1", { type: "tool_use", id: "a", name: "Read" }, "tool_use", { input_tokens: 7, output_tokens: 2 }),
      call("m2", "b", "Read", {}),
      queued("next", {}),
      queued("last", {}),
      result("b", "", { is_error: true }),
    ];
    const path = writeClaude(home, "pending", CWD, rows);
    expect(parseClaudeSession(path)).toBeNull();
    expect(required(parseClaudeSession(path, Date.now() + QUIET_MS)).observations).toHaveLength(3);
    expect(parseClaudeSession(writeClaude(home, "pending", CWD, [...rows, say("m3", "done")]))).toBeNull();
    rows.push(result("a", "contents"));
    const ready = required(parseClaudeSession(writeClaude(home, "pending", CWD, rows)));
    expect(ready.observations).toHaveLength(2);
    expect(ready.tokens_in).toBe(7);
    const stored = WorkerSessionSource.open(ensureMemoryLedger(scratch("ak-claude-pending-ledger-")));
    expect(stored.capture([ready]).observations).toBe(2);
    rows.push(say("m3", "done"));
    const done = required(parseClaudeSession(writeClaude(home, "pending", CWD, rows)));
    expect(stored.capture([done]).observations).toBe(1);
  });

  test("a prompt the user queued mid-turn opens a turn, and a queued host notice does not", () => {
    const session = parsed([
      user("start"),
      call("m1", "a", "Read", { file_path: `${CWD}/a.ts` }),
      queued("use the other file", { origin: { kind: "human" } }),
      queued("an older host's queued prompt", {}),
      queued("from a peer", { origin: { kind: "peer" }, isMeta: true }),
      queued("from the host", { rowSource: "local" }),
      queued("a task ended", { commandMode: "task-notification", origin: { kind: "task-notification" } }),
      result("a", "contents"),
      say("m2", "switched"),
    ]);
    expect(session.observations.map((row) => row.text.split("\n")[0])).toEqual([
      "prompt: start",
      "prompt: use the other file",
      "prompt: an older host's queued prompt",
    ]);
  });

  test("a slash command is the prompt of the work it starts, and one the host answers itself is nothing", () => {
    const command = (name: string, args: string) =>
      user(
        `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`,
      );
    const session = parsed([
      command("model", "fast"),
      user("<local-command-stdout>Set the model</local-command-stdout>"),
      command("verify", "the cart"),
      user([{ type: "text", text: "the skill's body" }], { isMeta: true }),
      say("m1", "verified"),
      command("exit", ""),
      user("<local-command-stdout>Bye</local-command-stdout>"),
    ]);
    expect(texts(session)).toEqual(["prompt: /verify the cart\nreply: verified"]);
    expect(session.completed_at_epoch).not.toBeNull();
  });

  test("a shell command the user ran with `!` and its output are not prompts", () => {
    const shell = [
      user("<bash-input>git status</bash-input>"),
      user("<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>"),
      user("<bash-stderr>not a repository</bash-stderr>"),
    ];
    const session = parsed([...shell, user("fix the cart"), say("m1", "fixed"), ...shell]);
    expect(session).toMatchObject({ request: "fix the cart", prompt_count: 1 });
    expect(texts(session)).toEqual(["prompt: fix the cart\nreply: fixed"]);
    expect(session.completed_at_epoch).not.toBeNull();
  });

  test("what an IDE extension adds ahead of the user's text is not part of the prompt", () => {
    const opened = { type: "text", text: "<ide_opened_file>The user opened src/checkout.ts.</ide_opened_file>" };
    const selected = { type: "text", text: "<ide_selection>The user selected line 4.</ide_selection>" };
    const session = parsed([
      user([opened, selected, { type: "text", text: "fix the cart" }]),
      say("m1", "fixed"),
      user([opened, { type: "text", text: "<command-name>/verify</command-name>" }]),
      say("m2", "verified"),
      user([opened, { type: "text", text: "<bash-input>git status</bash-input>" }]),
      user([opened]),
      queued("<ide_selection>line 9</ide_selection>now the tax", { origin: { kind: "human" } }),
      say("m3", "taxed"),
    ]);
    expect(session.request).toBe("fix the cart");
    expect(texts(session)).toEqual([
      "prompt: fix the cart\nreply: fixed",
      "prompt: /verify\nreply: verified",
      "prompt: now the tax\nreply: taxed",
    ]);
  });

  test("a reminder the host adds to a tool result is not stored as its output", () => {
    const session = parsed([
      user("read both"),
      call("m1", "a", "Read", { file_path: `${CWD}/a.ts` }),
      result("a", "short file\n<system-reminder>\nhidden note\n</system-reminder>"),
      call("m1", "b", "Bash", { command: "cat notes" }),
      result("b", `<system-reminder>${"hidden ".repeat(2_000)}</system-reminder><ide_selection>kept</ide_selection>`),
      say("m2", "read"),
    ]);
    expect(session.observations[0]?.detail?.calls[0]?.output).toBe("short file");
    expect(texts(session)[0]).toContain('{"command":"cat notes"} -> <ide_selection>kept</ide_selection>');
    expect(JSON.stringify(session)).not.toContain("hidden");
    expect(JSON.stringify(session)).not.toContain("system-reminder");
  });

  test("a prompt that quotes a command tag keeps its own words", () => {
    const quoted = "why does <command-name>/foo</command-name> fail?";
    expect(parsed([user(quoted), say("m1", "a typo")]).request).toBe(quoted);
  });

  test("a placeholder the host wrote for the model is neither a reply nor a turn", () => {
    const placeholder = synthetic("s1", { type: "text", text: "No response requested." });
    const closed = parsed([user("fix the cart"), say("m1", "fixed"), placeholder]);
    expect(texts(closed)).toEqual(["prompt: fix the cart\nreply: fixed"]);
    expect(closed.completed).toBe("fixed");
    const open = parsed([user("look"), call("m1", "a", "Read", {}), result("a", "contents"), placeholder]);
    expect(open.observations).toHaveLength(1);
    expect(open.completed).toBeNull();
  });

  test("a tool call the host wrote for the model stays in the turn it runs in", () => {
    const session = parsed([
      user("check"),
      call("m1", "a", "Read", {}),
      result("a", "contents"),
      synthetic("s1", { type: "tool_use", id: "b", name: "Bash", input: { command: "bun test" } }),
      result("b", "passed"),
      say("m2", "checked"),
    ]);
    expect(session.observations).toHaveLength(1);
    expect(texts(session)[0]).toStartWith("prompt: check\nreply: checked");
    expect(texts(session)[0]).toContain("tools: Read x1, Bash x1");
  });

  test.each(["C:\\Users\\John Smith", "/mnt/c/Users/John Smith"])(
    "a quoted home in a serialized command hides %s",
    (path) => {
      const session = parsed([
        user("check"),
        call("m1", "a", "Bash", { command: quotedHomeCommand(path) }),
        result("a", ""),
        say("m2", "done"),
      ]);
      expect(session.observations[0]?.detail?.calls[0]?.input).toBe(
        JSON.stringify({ command: quotedHomeCommand("[redacted:home-path]") }),
      );
      expect(JSON.stringify(session)).not.toContain("Smith");
    },
  );

  test("a Windows account name is stored in none of a session's text or files", () => {
    const session = parsed([
      user("tidy C:\\Users\\alice\\notes.md"),
      call("m1", "a", "Edit", { file_path: "C:\\Users\\alice\\notes.md", old_string: "a", new_string: "b" }),
      result("a", "updated /mnt/c/Users/alice/notes.md"),
      call("m1", "b", "Edit", { file_path: "\\\\?\\C:\\Users\\alice\\plan.md", old_string: "a", new_string: "b" }),
      result("b", "updated"),
      say("m2", "tidied C:/Users/alice/notes.md"),
    ]);
    expect(session.request).toBe("tidy [redacted:home-path]\\notes.md");
    expect(session.files_modified).toHaveLength(2);
    expect(JSON.stringify(session)).not.toContain("alice");
  });

  test.each([
    [CWD, "/home/alice/.claude/projects/-home-alice-shop/memory/a.md", "[redacted:home-path]/.claude/projects/"],
    [CWD, "C:\\Users\\alice\\.claude\\projects\\C--Users-alice-shop\\memory\\a.md", ""],
    [CWD, "/tmp/claude-1000/-home-alice-shop/0000/memory/a.md", "/tmp/claude-1000/"],
    ["/home/alice", "/home/alice/.claude/projects/-home-alice/memory/a.md", ".claude/projects/"],
  ])("a memory file written from %s to %s stores no account name", (cwd, file, before) => {
    const path = writeClaude(scratch("ak-claude-"), "session", cwd, [
      user("remember the cart rule"),
      call("m1", "a", "Write", { file_path: file, content: "rule" }),
      result("a", "written"),
      say("m2", "noted"),
    ]);
    const session = required(parseClaudeSession(path));
    expect(session.files_modified).toHaveLength(1);
    expect(session.files_modified[0]).toContain(`${before}[redacted:home-path]`);
    expect(session.files_modified[0]).toMatch(/memory[\\/]a\.md$/);
    expect(texts(session)[0]).toContain("Write ");
    expect(JSON.stringify([session.files_modified, session.observations])).not.toContain("alice");
  });

  test("a running turn waits, an interrupted one does not, and an error reply is not the answer", () => {
    const first = [user("first"), say("m1", "one")];
    const running = [...first, user("second"), call("m2", "a", "Bash", { command: "bun test" })];
    expect(texts(parsed(running))).toEqual(["prompt: first\nreply: one"]);
    expect(parsed(running, Date.now() + QUIET_MS).observations).toHaveLength(2);
    const interrupted = [...running, user([{ type: "text", text: "[Request interrupted by user for tool use]" }])];
    const stopped = parsed(interrupted);
    const resumed = parsed([...interrupted, user("third"), say("m3", "three"), user("fourth")]);
    expect(texts(resumed)).toEqual([...texts(stopped), "prompt: third\nreply: three"]);
    expect(stopped.observations).toHaveLength(2);
    expect(stopped.prompt_count).toBe(2);
    const failed = parsed([user("first"), { ...say("e", "API Error: overloaded"), isApiErrorMessage: true }]);
    expect(texts(failed)).toEqual(["prompt: first"]);
  });

  test("an interruption ends outstanding work even after prompts queue", () => {
    const session = parsed([
      user("start"),
      call("m1", "a", "Read", {}),
      queued("next", {}),
      queued("last", {}),
      user("[Request interrupted by user for tool use]"),
      user("resume"),
      say("m2", "done"),
    ]);
    expect(session.observations).toHaveLength(4);
    expect(texts(session).at(-1)).toBe("prompt: resume\nreply: done");
  });

  test("a quiet tool result and reply update the original turn and usage once", () => {
    const home = scratch("ak-claude-late-");
    const rows = [
      user("start"),
      assistant("m1", { type: "tool_use", id: "a", name: "Read" }, "tool_use", { input_tokens: 7, output_tokens: 2 }),
    ];
    const parse = (now: number) => required(parseClaudeSession(writeClaude(home, "late", CWD, rows), now));
    const stored = WorkerSessionSource.open(ensureMemoryLedger(scratch("ak-claude-ledger-")));
    expect(stored.capture([parse(Date.now() + QUIET_MS)]).observations).toBe(1);
    const id = stored.observationsSince("", 0)[0]?.id;
    rows.push(result("a", "contents"), say("m2", "done"));
    const complete = parse(Date.now());
    expect(stored.capture([complete]).observations).toBe(0);
    expect(stored.observationsSince("", 0)).toMatchObject([{ id, facts: texts(complete)[0] }]);
    expect(stored.newTokensSince("", 0).tokens).toBe(9);
    expect(stored.capture([complete]).observations).toBe(0);
  });

  test("work resumed after a turn ended is its own turn, so the stored one is not captured twice", () => {
    const home = scratch("ak-claude-resumed-");
    const rows = [
      user("start the build"),
      assistant("m1", { type: "thinking", thinking: "x" }, "end_turn", { input_tokens: 4, output_tokens: 1 }),
      assistant("m1", { type: "text", text: "started" }, "end_turn", { input_tokens: 4, output_tokens: 9 }),
    ];
    const stored = WorkerSessionSource.open(ensureMemoryLedger(scratch("ak-claude-ledger-")));
    expect(parseClaudeSession(writeClaude(home, "resumed", CWD, rows.slice(0, 2)))).toBeNull();
    const first = required(parseClaudeSession(writeClaude(home, "resumed", CWD, rows)));
    expect(stored.capture([first]).observations).toBe(1);
    const path = writeClaude(home, "resumed", CWD, [
      ...rows,
      user("<task-notification>build finished</task-notification>", { origin: { kind: "task-notification" } }),
      say("m2", "the build passed"),
    ]);
    const second = required(parseClaudeSession(path));
    expect(texts(second)).toEqual(["prompt: start the build\nreply: started", "reply: the build passed"]);
    expect(stored.capture([second]).observations).toBe(1);
    expect(stored.newTokensSince("", 0).tokens).toBe(13);
  });

  test("a transcript that names no cwd is not captured", () => {
    const path = join(scratch("ak-claude-bare-"), "bare.jsonl");
    writeFileSync(path, JSON.stringify(user("hello")));
    expect(parseClaudeSession(path)).toBeNull();
  });
});

describe("Claude Code homes and scan", () => {
  test("the store is the configuration directory, or every home a list names", () => {
    expect(workerHomes({ HOME: "/home/dev" }).claude).toEqual(["/home/dev/.claude"]);
    expect(workerHomes({ HOME: "/home/dev", CLAUDE_CONFIG_DIR: "/isolated" }).claude).toEqual(["/isolated"]);
    expect(
      workerHomes({ HOME: "/home/dev", AK_LEARN_CLAUDE_HOMES: "/home/dev/.claude:/mnt/c/Users/dev/.claude" }).claude,
    ).toEqual(["/home/dev/.claude", "/mnt/c/Users/dev/.claude"]);
  });

  test("reads only a project folder's own transcripts, and one copy of a session two homes hold", () => {
    const home = scratch("ak-claude-home-");
    const path = writeClaude(home, "one", CWD, [user("a"), say("m", "b")]);
    for (const nested of [join("one", "subagents", "agent-1.jsonl"), join("agent-kit", "memory", "episodes.jsonl")]) {
      mkdirSync(dirname(join(dirname(path), nested)), { recursive: true });
      copyFileSync(path, join(dirname(path), nested));
    }
    const mirror = scratch("ak-claude-mirror-");
    symlinkSync(join(home, "projects"), join(mirror, "projects"));
    const newer = scratch("ak-claude-newer-");
    const copy = writeClaude(newer, "one", CWD, [user("a"), say("m", "b"), user("c"), say("n", "d")]);
    const later = new Date(Date.now() + 5_000);
    utimesSync(copy, later, later);
    const scan = scanWorkerSessions(claudeOnly(home, mirror, newer), () => CWD);
    expect((scan.sessions.get(CWD) ?? []).map((session) => [session.native_id, session.prompt_count])).toEqual([
      ["one", 2],
    ]);
  });

  test("copied and sidechain directories cannot claim the live conversation", () => {
    const home = scratch("ak-claude-fork-");
    writeClaude(home, "fork", CWD, [
      user("history", { cwd: "/old", forkedFrom: { sessionId: "old" } }),
      user("peer", { cwd: "/peer", isSidechain: true }),
      user("live"),
      say("m", "done"),
    ]);
    const scan = scanWorkerSessions(claudeOnly(home), (cwd) => cwd);
    expect([...scan.sessions.keys()]).toEqual([CWD]);
    expect(scan.sessions.get(CWD)?.[0]?.request).toBe("live");
  });

  test("a transcript replaced after placement cannot enter the original ledger", () => {
    const home = scratch("ak-claude-replaced-");
    const path = writeClaude(home, "one", CWD, [user("original"), say("m", "done")]);
    const scan = scanWorkerSessions(claudeOnly(home), (cwd) => cwd, {
      wanted: () => {
        copyFileSync(writeClaude(home, "two", "/other", [user("private"), say("m", "done")]), path);
        return true;
      },
    });
    expect(scan.sessions.size).toBe(0);
  });

  test("a cwd behind a long first row is found, and an unregistered project is counted without being parsed", () => {
    const home = scratch("ak-claude-long-");
    const path = writeClaude(home, "long", "/unregistered", [user("é".repeat(70_000)), say("m", "b")]);
    const head = { type: "mode", note: "é".repeat(50_000) };
    writeFileSync(
      path,
      `${JSON.stringify(head)}\n${JSON.stringify({ type: "user", cwd: "/unregistered" })}\n{not json`,
    );
    const asked: string[] = [];
    const scan = scanWorkerSessions(claudeOnly(home), (cwd) => {
      asked.push(cwd);
      return null;
    });
    expect(asked).toEqual(["/unregistered"]);
    expect(scan).toMatchObject({ unmatched: 1 });
    expect(scan.sessions.size).toBe(0);
  });

  test("a quiet session with no end recorded is parsed once while its record stands", () => {
    const home = scratch("ak-claude-quiet-");
    const path = writeClaude(home, "quiet", CWD, [user("a"), say("m", "b", null)]);
    const quiet = new Date(Date.now() - QUIET_MS);
    utimesSync(path, quiet, quiet);
    const stored = WorkerSessionSource.open(ensureMemoryLedger(scratch("ak-claude-ledger-")));
    const scan = () =>
      scanWorkerSessions(claudeOnly(home), () => CWD, { stored: () => stored }).sessions.get(CWD) ?? [];
    expect(stored.capture(scan())).toEqual({ observations: 1, sessions: 1 });
    expect(scan()).toEqual([]);
  });

  test("a Windows-side session reaches its registered root under WSL, with its files relative to it", () => {
    if (process.platform === "win32") return;
    const mount = scratch("ak-wsl-mount-");
    const root = join(mount, "c", "code", "shop");
    mkdirSync(root, { recursive: true });
    const home = scratch("ak-claude-windows-");
    writeClaude(home, "windows", "C:\\code\\shop", [
      user("tidy the cart"),
      call("m1", "a", "Edit", { file_path: "C:\\code\\shop\\src\\cart.ts", old_string: "a", new_string: "b" }),
      result("a", "updated"),
      call("m1", "b", "Edit", { file_path: "C:\\Users\\alice\\notes.md", old_string: "a", new_string: "b" }),
      result("b", "updated"),
      say("m2", "tidy"),
    ]);
    const previous = process.env.AK_LEARN_WSL_MOUNT;
    process.env.AK_LEARN_WSL_MOUNT = mount;
    try {
      const rootFor = workerRootResolver(
        { shop: { root, mem_project: "shop", last_seen: 1 } },
        {},
        { home: scratch("ak-fake-home-"), platform: "linux" },
      );
      const sessions = scanWorkerSessions(claudeOnly(home), rootFor).sessions.get(root) ?? [];
      const files = ["[redacted:home-path]\\notes.md", "src/cart.ts"];
      expect(sessions.map((session) => session.files_modified)).toEqual([files]);
      expect(sessions[0]?.observations[0]?.files_modified).toEqual(files);
    } finally {
      if (previous === undefined) delete process.env.AK_LEARN_WSL_MOUNT;
      else process.env.AK_LEARN_WSL_MOUNT = previous;
    }
  });
});

describe("memory tick", () => {
  test("captures Claude Code sessions where claude-mem is absent, and leaves them to claude-mem where it is not", () => {
    const main = gitRepo(join(projectScratch(), "shop"));
    const claude = scratch("ak-claude-tick-");
    writeClaude(claude, "captured", main, [user("tidy the cart module"), say("m", "The cart module is tidy.")]);
    const run = (env: Record<string, string>) => {
      const ctx = testContext({ cwd: main, env: { AK_LEARN_CLAUDE_HOMES: claude, ...env } });
      writeJson(registryPath(ctx.config), {
        [projectFolderName(main)]: { root: main, mem_project: basename(main), last_seen: Date.now() },
      });
      expect(tick(ctx)).toBe(0);
      const ledger = new Ledger(memoryDir(ctx.config, main));
      return ledger.initialized ? loadEpisodes(ledger).map((episode) => episode.platform) : [];
    };
    expect(run({})).toEqual(["claude"]);

    const db = join(scratch("ak-claude-mem-"), "claude-mem.db");
    new MemFixture(db).close();
    expect(run({ AK_LEARN_MEM_DB: db })).toEqual([]);
  });
});
