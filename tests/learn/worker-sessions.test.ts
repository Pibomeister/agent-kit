/**
 * Regressions for the worker-session evidence repairs: native host token
 * counters, failure classification, tool-call pairing, and worktree placement.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { inProtectedFolder } from "../../src/learn/core/paths.ts";
import * as proc from "../../src/learn/core/proc.ts";
import { ensureMemoryLedger } from "../../src/learn/memory/ledger.ts";
import { buildEpisodes, loadEpisodes, unconsolidatedEpisodes } from "../../src/learn/memory/episodes.ts";
import { readWorktrees, type Registry } from "../../src/learn/memory/registry.ts";
import { RawStore } from "../../src/learn/memory/raw-store.ts";
import {
  WorkerSessionSource,
  MAX_OBSERVATIONS,
  PROTECTED_FOLDER,
  parseCodexSession,
  parseDroidSession,
  parseGrokSession,
  parseKimiSession,
  workerRootResolver,
  scanWorkerSessions,
  type CapturedObservation,
  type CapturedSession,
  type StoredObservation,
  type StoredSession,
} from "../../src/learn/sources/worker-sessions.ts";
import { projectScratch, removeProjectScratch, scratch, testContext, withGitCeiling } from "./helpers.ts";

afterAll(removeProjectScratch);

const { appendFileSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } = fs;
const { run } = proc;

function requiredSession(value: CapturedSession | null): CapturedSession {
  if (value === null) throw new Error("fixture session did not parse");
  return value;
}

function writeJsonl(path: string, rows: readonly object[]): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n"));
  return path;
}

function codexMessage(role: "user" | "assistant", text: string) {
  return { type: "response_item", payload: { type: "message", role, content: [{ type: "input_text", text }] } };
}

function writeRollout(home: string, id: string, cwd: string, rows: readonly object[]): string {
  return writeJsonl(join(home, "sessions", `rollout-${id}.jsonl`), [
    { type: "session_meta", payload: { id, cwd } },
    ...rows,
  ]);
}

const CODEX_TASK_COMPLETE = { type: "event_msg", payload: { type: "task_complete" } };

function tokenCount(input: number, output: number) {
  return {
    type: "event_msg",
    payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, output_tokens: output } } },
  };
}

function kimiUsage(scope: string, other: number, read: number, created: number, output: number) {
  return {
    type: "usage.record",
    usageScope: scope,
    agentId: "main",
    model: "private-record-model",
    usage: {
      inputOther: other,
      inputCacheRead: read,
      inputCacheCreation: created,
      output,
      raw: { model: "private-raw-model" },
    },
  };
}

/** A Codex cumulative counter that says how much of its input was read from the cache. */
function cachedTotal(input: number, cached: number, output: number) {
  return {
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } },
    },
  };
}

function repeatedCodexUsage(input: number, output: number) {
  return {
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: 1200, output_tokens: 300 },
        total_token_usage: { input_tokens: input, output_tokens: output },
      },
    },
  };
}

function lastCodexUsage(input: number, output: number) {
  return {
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: input, output_tokens: output },
      },
    },
  };
}

function rejectStoredRewrite(): never {
  throw new Error("stored evidence must not be distilled again");
}

/** The first observation of a one-turn rollout whose only tool call, named `name`, returned `output`. */
function turnWith(name: string, output: string) {
  const path = writeRollout(scratch("ak-ws-fail-"), `${name}-case`, "/fixture/worktree", [
    codexMessage("user", "check it"),
    { type: "response_item", payload: { type: "custom_tool_call", call_id: "c1", name, input: "{}" } },
    {
      type: "response_item",
      payload: { type: "custom_tool_call_output", call_id: "c1", output: [{ type: "input_text", text: output }] },
    },
    codexMessage("assistant", "done"),
    CODEX_TASK_COMPLETE,
  ]);
  return requiredSession(parseCodexSession(path)).observations[0];
}

interface KimiWireMessage {
  role: string;
  content: ReadonlyArray<{ type: string; text: string }>;
  origin?: { kind: string };
  toolCalls?: ReadonlyArray<{ id: string; name: string; arguments: string }>;
  toolCallId?: string;
}

function kimiAppended(message: KimiWireMessage) {
  return { type: "agent.message.appended", message: { message } };
}

function linkedRepo() {
  const main = join(projectScratch(), "registered");
  mkdirSync(main, { recursive: true });
  run(["git", "init", "-q"], { cwd: main });
  writeFileSync(join(main, "README.md"), "fixture\n");
  run(["git", "add", "-A"], { cwd: main });
  run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init", "--no-gpg-sign"], { cwd: main });
  const linked = join(projectScratch(), "linked");
  const linkedGit = join(main, ".git", "worktrees", "fixture");
  mkdirSync(linkedGit, { recursive: true });
  mkdirSync(linked, { recursive: true });
  writeFileSync(join(linked, ".git"), `gitdir: ${linkedGit}\n`);
  writeFileSync(join(linkedGit, "commondir"), "../..\n");
  writeFileSync(join(linkedGit, "gitdir"), `${join(linked, ".git")}\n`);
  writeFileSync(join(linkedGit, "HEAD"), readFileSync(join(main, ".git", "HEAD"), "utf8"));
  return { main, linked };
}

function storedRows(ledger: ReturnType<typeof ensureMemoryLedger>) {
  return WorkerSessionSource.open(ledger).observationsSince("", 0);
}

function gateFixture(base: string, origin: string) {
  const common = join(base, ".no-mistakes", "repos", "gate.git");
  const administrative = join(common, "worktrees", "gate");
  const worktree = join(base, ".no-mistakes", "worktrees", "gate");
  mkdirSync(administrative, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(common, "config"), `[remote "origin"]\nurl = ${origin}\n`);
  writeFileSync(join(administrative, "commondir"), "../..\n");
  writeFileSync(join(worktree, ".git"), `gitdir: ${administrative}\n`);
  return { common, administrative, worktree };
}

interface ToolOutcome {
  is_error?: boolean;
  isError?: boolean;
  status?: string;
  exit_code?: number;
}

function toolSessions(name: string, content: string, outcome: ToolOutcome = {}) {
  const base = scratch("ak-ws-outcome-");
  const codex = writeRollout(join(base, "codex"), "outcome", "/fixture/worktree", [
    codexMessage("user", "check"),
    { type: "response_item", payload: { type: "function_call", name, call_id: "a" } },
    { type: "response_item", payload: { type: "function_call_output", call_id: "a", output: content, ...outcome } },
    CODEX_TASK_COMPLETE,
  ]);
  const droid = writeJsonl(join(base, "droid", "session.jsonl"), [
    { type: "session_start", id: "outcome", cwd: "/fixture/worktree" },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "check" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "tool_use", name, id: "a" }] } },
    {
      type: "message",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content, ...outcome }] },
    },
    { type: "agent_turn_outcome" },
  ]);
  const grok = join(base, "grok");
  writeJsonl(join(grok, "chat_history.jsonl"), [
    { type: "user", content: "check" },
    { type: "assistant", tool_calls: [{ id: "a", function: { name } }] },
    { type: "tool_result", tool_call_id: "a", content, ...outcome },
    { type: "assistant", content: "done" },
  ]);
  writeFileSync(join(grok, "summary.json"), JSON.stringify({ info: { id: "outcome", cwd: "/fixture/worktree" } }));
  const kimi = join(base, "kimi");
  writeJsonl(join(kimi, "agents", "main", "wire.jsonl"), [
    kimiAppended({ role: "user", content: [{ type: "text", text: "check" }], origin: { kind: "user" } }),
    kimiAppended({ role: "assistant", content: [], toolCalls: [{ id: "a", name, arguments: "{}" }] }),
    { type: "agent.message.appended", message: { message: { role: "tool", toolCallId: "a", content, ...outcome } } },
    { type: "turn.ended" },
  ]);
  writeFileSync(join(kimi, "state.json"), JSON.stringify({ id: "outcome", cwd: "/fixture/worktree" }));
  return [parseCodexSession(codex), parseDroidSession(droid), parseGrokSession(grok), parseKimiSession(kimi)].map(
    requiredSession,
  );
}

describe("native token counters", () => {
  test("Kimi durable usage records include cache input and exclude duplicated status counters", () => {
    const dir = scratch("ak-ws-kimi-native-usage-");
    const started = Date.now() - 10_000;
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({
        id: "native-usage",
        cwd: "/fixture/worktree",
        createdAt: started,
        model: "private-state-model",
      }),
    );
    writeJsonl(join(dir, "agents", "main", "wire.jsonl"), [
      { ...kimiUsage("session", 10, 20, 30, 5), time: started - 1 },
      kimiAppended({ role: "user", origin: { kind: "user" }, content: [{ type: "text", text: "first" }] }),
      kimiUsage("turn", 100, 200, 300, 40),
      kimiUsage("session", 10, 20, 30, 4),
      { type: "StatusUpdate", token_usage: { input_tokens: 720, output_tokens: 49 } },
      {
        type: "agent.status.updated",
        usage: { total: { inputOther: 120, inputCacheRead: 240, inputCacheCreation: 360, output: 49 } },
      },
      { ...kimiAppended({ role: "assistant", content: [{ type: "text", text: "one" }] }), time: started + 1 },
      { type: "turn.ended" },
      kimiAppended({ role: "user", origin: { kind: "user" }, content: [{ type: "text", text: "second" }] }),
      kimiUsage("turn", 7, 11, 13, 17),
      kimiUsage("turn", 0, 0, 0, 0),
      kimiUsage("turn", -1, 0, 0, 0),
      {
        type: "agent.message.appended",
        message: {
          message: { role: "assistant", content: "done", usage: { input_tokens: 99999, output_tokens: 99999 } },
        },
      },
      { type: "turn.ended" },
    ]);
    const parsed = requiredSession(parseKimiSession(dir));
    expect(parsed.observations.map((row) => [row.tokens_in, row.tokens_out, row.usage_basis])).toEqual([
      [60, 5, "incremental"],
      [660, 44, "incremental"],
      [31, 17, "incremental"],
    ]);
    expect(parsed.observations.slice(0, 2).map((row) => row.at)).toEqual([started - 1, started + 1]);
    expect([parsed.tokens_in, parsed.tokens_out, parsed.prompt_count]).toEqual([751, 66, 2]);
    expect(parsed.token_split).toEqual({ input_uncached: 127, cache_read: 251, cache_write: 373, output: 66 });
    expect(JSON.stringify(parsed)).not.toContain("private-");
    const ledger = ensureMemoryLedger(scratch("ak-ws-kimi-native-ledger-"));
    const source = WorkerSessionSource.open(ledger);
    source.capture([parsed]);
    expect(source.newTokensSince("", 0)).toEqual({ tokens: 817, count: 3 });
    expect(JSON.stringify(RawStore.of(ledger.dir).workers())).not.toContain("private-");
    expect(source.capture([parsed])).toEqual({ observations: 0, sessions: 0 });
  });

  test.each([false, true])(
    "ordinary capture preserves repeated occurrences as the excerpt cap moves (timestamps: %s)",
    (timestamps) => {
      const home = scratch("ak-ws-ordinary-occurrences-");
      const started = Date.now() - 2 * 3_600_000;
      const capture = (count: number) => {
        const rows: object[] = [
          {
            type: "session_meta",
            payload: { id: "ordinary", cwd: "/fixture/worktree", timestamp: timestamps ? started : undefined },
          },
        ];
        for (let i = 0; i < count; i++)
          rows.push(
            { ...codexMessage("user", "continue"), timestamp: timestamps ? started + i * 1000 : undefined },
            tokenCount(((i + 1) * (i + 2)) / 2, (i + 1) * (i + 2)),
            { ...codexMessage("assistant", "done"), timestamp: timestamps ? started + i * 1000 + 9 : undefined },
          );
        rows.push(CODEX_TASK_COMPLETE);
        const path = writeJsonl(join(home, "rollout.jsonl"), rows);
        if (!timestamps) {
          const modified = new Date(started + count * 1000);
          utimesSync(path, modified, modified);
        }
        return requiredSession(parseCodexSession(path));
      };
      const ledger = ensureMemoryLedger(join(home, "ledger"));
      const source = WorkerSessionSource.open(ledger);
      source.capture([capture(999)]);
      const previous = source.observationsSince("", 0);
      const last = previous.at(-1)?.id ?? 0;
      const after = capture(1000);
      expect(source.capture([after])).toEqual({ observations: 2, sessions: 1 });
      expect(source.observationsById(previous.map((row) => row.id))).toEqual(previous);
      const stored = RawStore.of(ledger.dir).workers<StoredObservation, { memory_session_id: string }>().observations;
      expect(stored.reduce((sum, row) => sum + (row.tokens_in ?? 0), 0)).toBe(500500);
      expect(stored.reduce((sum, row) => sum + (row.tokens_out ?? 0), 0)).toBe(1001000);
      expect(source.newTokensSince("", last).tokens).toBe(3000);
      expect(source.capture([after])).toEqual({ observations: 0, sessions: 0 });
    },
  );

  test("ordinary capture retains identical observations once per occurrence", () => {
    const parsed = toolSessions("read_file", "specimen")[0];
    if (parsed === undefined) throw new Error("fixture session did not parse");
    const ledger = ensureMemoryLedger(scratch("ak-ws-identical-occurrences-"));
    const source = WorkerSessionSource.open(ledger);
    expect(source.capture([parsed])).toEqual({ observations: 1, sessions: 1 });
    const twice = { ...parsed, observations: [...parsed.observations, ...parsed.observations] };
    expect(source.capture([twice])).toEqual({ observations: 1, sessions: 1 });
    expect(source.observationsSince("", 0)).toHaveLength(2);
    expect(source.capture([twice])).toEqual({ observations: 0, sessions: 0 });
  });
  test("a session's cache split keeps cached input apart, across a counter reset, and is stored", () => {
    const home = scratch("ak-ws-codex-split-");
    const path = writeRollout(home, "split", "/fixture/worktree", [
      codexMessage("user", "first"),
      cachedTotal(1000, 800, 50),
      codexMessage("assistant", "one"),
      CODEX_TASK_COMPLETE,
      codexMessage("user", "second"),
      cachedTotal(1500, 1100, 80),
      // The rollout's counters started again, as after a compaction: all of the new total is new.
      cachedTotal(300, 200, 10),
      codexMessage("assistant", "two"),
      CODEX_TASK_COMPLETE,
    ]);
    const parsed = requiredSession(parseCodexSession(path));
    expect(parsed.tokens_in).toBe(1800);
    // Codex reports no cache writes, so that bucket is unknown rather than zero.
    expect(parsed.token_split).toEqual({ input_uncached: 500, cache_read: 1300, cache_write: null, output: 90 });
    const ledger = ensureMemoryLedger(join(scratch("ak-ws-split-ledger-"), "memory"));
    WorkerSessionSource.open(ledger).capture([parsed]);
    expect(RawStore.of(ledger.dir).workers<StoredObservation, StoredSession>().sessions[0]).toMatchObject({
      token_split: parsed.token_split,
    });
  });

  test("a counter beside the input is added to it; a record with no cache counter leaves the split unknown", () => {
    const dir = scratch("ak-ws-grok-split-");
    const write = (rows: readonly object[]) =>
      writeJsonl(join(dir, "chat_history.jsonl"), [{ type: "user", content: "go" }, ...rows]);
    writeFileSync(join(dir, "summary.json"), JSON.stringify({ info: { id: "g", cwd: "/fixture/worktree" } }));
    const usage = {
      input_tokens: 194,
      output_tokens: 23,
      cache_read_input_tokens: 15616,
      cache_creation_input_tokens: 4,
    };
    write([{ type: "assistant", content: "ok", usage }]);
    expect(requiredSession(parseGrokSession(dir)).token_split).toEqual({
      input_uncached: 194,
      cache_read: 15616,
      cache_write: 4,
      output: 23,
    });
    write([
      { type: "assistant", content: "ok", usage },
      { type: "assistant", content: "more", usage: { input_tokens: 5, output_tokens: 1 } },
    ]);
    const parsed = requiredSession(parseGrokSession(dir));
    expect(parsed.tokens_in).toBe(199);
    expect(parsed.token_split).toBeUndefined();
  });

  test("Codex repeated last-usage reports do not advance unchanged cumulative totals", () => {
    const path = writeRollout(scratch("ak-ws-repeated-codex-"), "repeated", "/fixture/worktree", [
      codexMessage("user", "first"),
      repeatedCodexUsage(1200, 300),
      repeatedCodexUsage(1200, 300),
      codexMessage("assistant", "one"),
      codexMessage("user", "second"),
      repeatedCodexUsage(1200, 300),
      repeatedCodexUsage(1500, 400),
      codexMessage("assistant", "two"),
      CODEX_TASK_COMPLETE,
    ]);
    const parsed = requiredSession(parseCodexSession(path));
    expect(parsed.observations.map((row) => [row.tokens_in, row.tokens_out])).toEqual([
      [1200, 300],
      [300, 100],
    ]);
    expect([parsed.tokens_in, parsed.tokens_out]).toEqual([1500, 400]);
    const ledger = ensureMemoryLedger(scratch("ak-ws-repeated-codex-ledger-"));
    const source = WorkerSessionSource.open(ledger);
    source.capture([parsed]);
    expect(source.newTokensSince("", 0).tokens).toBe(1900);
    expect(source.capture([parsed])).toEqual({ observations: 0, sessions: 0 });
  });

  test("Codex tracks mixed last-only counters, cumulative totals, and counter resets", () => {
    const path = writeRollout(scratch("ak-ws-mixed-codex-"), "mixed", "/fixture/worktree", [
      codexMessage("user", "first"),
      lastCodexUsage(100, 10),
      tokenCount(150, 15),
      codexMessage("assistant", "one"),
      codexMessage("user", "second"),
      lastCodexUsage(20, 2),
      tokenCount(200, 20),
      codexMessage("assistant", "two"),
      codexMessage("user", "reset"),
      tokenCount(5, 1),
      codexMessage("assistant", "three"),
      CODEX_TASK_COMPLETE,
    ]);
    const parsed = requiredSession(parseCodexSession(path));
    expect(parsed.observations.map((row) => [row.tokens_in, row.tokens_out])).toEqual([
      [150, 15],
      [50, 5],
      [5, 1],
    ]);
    expect([parsed.tokens_in, parsed.tokens_out]).toEqual([205, 21]);
  });
  test("a Codex token_count row lands in the stored row beside the excerpt size", () => {
    const path = writeRollout(scratch("ak-ws-codex-tokens-"), "tok", "/fixture/worktree", [
      codexMessage("user", "Run the checks."),
      {
        type: "response_item",
        payload: { type: "custom_tool_call", call_id: "call_1", name: "shell", input: "bun test" },
      },
      {
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "call_1",
          output: [{ type: "input_text", text: "4 pass" }],
        },
      },
      {
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 1200, output_tokens: 300 },
            total_token_usage: { input_tokens: 1200, output_tokens: 300 },
          },
        },
      },
      codexMessage("assistant", "Done."),
      CODEX_TASK_COMPLETE,
    ]);
    const session = requiredSession(parseCodexSession(path));
    expect(session.tokens_in).toBe(1200);
    expect(session.tokens_out).toBe(300);
    expect(session.observations[0]).toMatchObject({ tokens_in: 1200, tokens_out: 300, usage_basis: "incremental" });

    const ledger = ensureMemoryLedger(scratch("ak-ws-ledger-"));
    WorkerSessionSource.open(ledger).capture([session]);
    const rows = storedRows(ledger);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tokens_in: 1200, tokens_out: 300, usage_basis: "incremental" });
    // The excerpt size stays the excerpt size and is never the consumption figure.
    expect(rows[0]?.discovery_tokens).toBe(Math.ceil((rows[0]?.facts ?? "").length / 4));
    expect(WorkerSessionSource.open(ledger).newTokensSince("", 0)).toEqual({ tokens: 1500, count: 1 });
  });

  test("cumulative Codex totals are split into per-turn increments", () => {
    const path = writeRollout(scratch("ak-ws-codex-total-"), "tot", "/fixture/worktree", [
      codexMessage("user", "first"),
      tokenCount(1000, 100),
      codexMessage("assistant", "one"),
      codexMessage("user", "second"),
      tokenCount(1500, 150),
      codexMessage("assistant", "two"),
      CODEX_TASK_COMPLETE,
    ]);
    const session = requiredSession(parseCodexSession(path));
    expect(session.observations.map((row) => [row.tokens_in, row.tokens_out])).toEqual([
      [1000, 100],
      [500, 50],
    ]);
    expect(session.tokens_in).toBe(1500);
    expect(session.tokens_out).toBe(150);
  });

  test("a session with no host counter is stored as estimated with no native tokens", () => {
    const path = writeRollout(scratch("ak-ws-codex-est-"), "est", "/fixture/worktree", [
      codexMessage("user", "hello"),
      codexMessage("assistant", "hi"),
      CODEX_TASK_COMPLETE,
    ]);
    const ledger = ensureMemoryLedger(scratch("ak-ws-ledger-"));
    WorkerSessionSource.open(ledger).capture([requiredSession(parseCodexSession(path))]);
    const rows = storedRows(ledger);
    expect(rows[0]).toMatchObject({ tokens_in: null, tokens_out: null, usage_basis: "estimated" });
    expect(WorkerSessionSource.open(ledger).newTokensSince("", 0)).toEqual({ tokens: 0, count: 1 });
  });

  test("Droid row usage and settings counters are stored, without their provider fields", () => {
    const home = scratch("ak-ws-droid-tokens-");
    const byRow = writeJsonl(join(home, "sessions", "-fixture-worktree", "rowusage.jsonl"), [
      { type: "session_start", id: "rowusage", cwd: "/fixture/worktree" },
      { type: "message", message: { role: "user", content: [{ type: "text", text: "work" }] } },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          usage: { input_tokens: 700, output_tokens: 70 },
        },
      },
      { type: "agent_turn_outcome" },
    ]);
    expect(requiredSession(parseDroidSession(byRow)).observations[0]).toMatchObject({
      tokens_in: 700,
      tokens_out: 70,
      usage_basis: "incremental",
    });

    const bySettings = writeJsonl(join(home, "sessions", "-fixture-worktree", "setusage.jsonl"), [
      { type: "session_start", id: "setusage", cwd: "/fixture/worktree" },
      { type: "message", message: { role: "user", content: [{ type: "text", text: "work" }] } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
      { type: "agent_turn_outcome" },
    ]);
    writeFileSync(
      join(home, "sessions", "-fixture-worktree", "setusage.settings.json"),
      JSON.stringify({ provider: "provider-secret-name", usage: { input_tokens: 900, output_tokens: 90 } }),
    );
    const fromSettings = requiredSession(parseDroidSession(bySettings));
    expect(fromSettings.observations[0]).toMatchObject({ tokens_in: 900, tokens_out: 90, usage_basis: "raw_total" });
    expect(JSON.stringify(fromSettings)).not.toContain("provider-secret-name");
  });

  test("a Grok summary total and a Kimi StatusUpdate counter are stored", () => {
    const grokDir = join(scratch("ak-ws-grok-tokens-"), "grok-session");
    mkdirSync(grokDir, { recursive: true });
    writeFileSync(
      join(grokDir, "summary.json"),
      JSON.stringify({
        info: { id: "grok-tok", cwd: "/fixture/worktree" },
        created_at: "2026-10-04T13:00:00.000Z",
        last_active_at: "2026-10-04T13:05:00.000Z",
        usage: { input_tokens: 5000, output_tokens: 500 },
      }),
    );
    writeJsonl(join(grokDir, "chat_history.jsonl"), [
      { type: "user", content: [{ type: "text", text: "review it" }] },
      { type: "assistant", content: "looked" },
    ]);
    expect(requiredSession(parseGrokSession(grokDir)).observations[0]).toMatchObject({
      tokens_in: 5000,
      tokens_out: 500,
      usage_basis: "raw_total",
    });

    const kimiDir = join(scratch("ak-ws-kimi-tokens-"), "kimi-session");
    mkdirSync(join(kimiDir, "agents", "main"), { recursive: true });
    writeFileSync(join(kimiDir, "state.json"), JSON.stringify({ id: "kimi-tok", cwd: "/fixture/worktree" }));
    writeJsonl(join(kimiDir, "agents", "main", "wire.jsonl"), [
      {
        type: "agent.message.appended",
        message: { message: { role: "user", content: [{ type: "text", text: "work" }], origin: { kind: "user" } } },
      },
      { type: "StatusUpdate", token_usage: { input_tokens: 2000, output_tokens: 200 } },
      {
        type: "agent.message.appended",
        message: { message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
      },
      { type: "turn.ended" },
    ]);
    expect(requiredSession(parseKimiSession(kimiDir)).observations[0]).toMatchObject({
      tokens_in: 2000,
      tokens_out: 200,
      usage_basis: "incremental",
    });
  });

  test.each(["grok", "droid"])("resumed %s snapshots add only uncaptured input and output usage", (host) => {
    const dir = scratch("ak-ws-resumed-usage-");
    const ledger = ensureMemoryLedger(join(dir, "ledger"));
    const path = join(dir, host === "grok" ? "chat_history.jsonl" : "session.jsonl");
    const capture = (turns: number, input: number, output: number) => {
      const rows: object[] =
        host === "droid" ? [{ type: "session_start", id: "resume", cwd: "/fixture/worktree" }] : [];
      for (let i = 0; i < turns; i++) {
        if (host === "grok")
          rows.push({ type: "user", content: `prompt ${i}` }, { type: "assistant", content: `reply ${i}` });
        else
          rows.push(
            { type: "message", message: { role: "user", content: [{ type: "text", text: `prompt ${i}` }] } },
            { type: "message", message: { role: "assistant", content: [{ type: "text", text: `reply ${i}` }] } },
            { type: "agent_turn_outcome" },
          );
      }
      writeJsonl(path, rows);
      writeFileSync(
        join(dir, host === "grok" ? "summary.json" : "session.settings.json"),
        JSON.stringify({
          info: { id: "resume", cwd: "/fixture/worktree" },
          usage: { input_tokens: input, output_tokens: output },
        }),
      );
      return requiredSession(host === "grok" ? parseGrokSession(dir) : parseDroidSession(path));
    };
    WorkerSessionSource.open(ledger).capture([capture(1, 1000, 100)]);
    const firstId = storedRows(ledger).at(-1)?.id ?? 0;
    const resumed = capture(2, 1500, 170);
    const source = WorkerSessionSource.open(ledger);
    source.capture([resumed], { dryRun: true });
    expect(source.newTokensSince("", 0).tokens).toBe(1100);
    source.capture([resumed]);
    expect(source.newTokensSince("", firstId).tokens).toBe(570);
    expect(WorkerSessionSource.open(ledger).newTokensSince("", 0).tokens).toBe(1670);
    source.capture([resumed]);
    expect(source.newTokensSince("", 0).tokens).toBe(1670);
    source.capture([capture(3, 1900, 200)]);
    expect(WorkerSessionSource.open(ledger).newTokensSince("", 0).tokens).toBe(2100);
  });

  test("the observation cap retains native usage without recounting a moving omission window", () => {
    const home = scratch("ak-ws-capped-usage-");
    const ledger = ensureMemoryLedger(join(home, "ledger"));
    const capture = (turns: number) => {
      const rows: object[] = [];
      for (let i = 0; i < turns; i++)
        rows.push(
          codexMessage("user", `prompt ${i}`),
          tokenCount((i + 1) * 10, (i + 1) * 2),
          codexMessage("assistant", `reply ${i}`),
        );
      rows.push(CODEX_TASK_COMPLETE);
      return requiredSession(parseCodexSession(writeRollout(home, "capped", "/fixture/worktree", rows)));
    };
    const session = capture(1005);
    expect(session.observations).toHaveLength(MAX_OBSERVATIONS);
    expect(session.observations.find((row) => row.type === "truncated")).toMatchObject({
      tokens_in: 70,
      tokens_out: 14,
    });
    WorkerSessionSource.open(ledger).capture([session]);
    const firstId = storedRows(ledger).at(-1)?.id ?? 0;
    expect(WorkerSessionSource.open(ledger).newTokensSince("", 0).tokens).toBe(1005 * 12);
    const resumed = capture(1006);
    const source = WorkerSessionSource.open(ledger);
    source.capture([resumed]);
    expect(source.newTokensSince("", firstId).tokens).toBe(12);
    expect(WorkerSessionSource.open(ledger).newTokensSince("", 0).tokens).toBe(1006 * 12);
    source.capture([resumed]);
    expect(source.newTokensSince("", 0).tokens).toBe(1006 * 12);
  });
});

describe("stored evidence refresh", () => {
  test.each([
    "codex-total",
    "codex-last",
    "droid-row",
    "droid-settings",
    "grok-row",
    "grok-summary",
    "kimi-record",
    "kimi-status",
    "kimi-message",
  ])("late %s usage refreshes legacy distilled evidence without moving its turn", (format) => {
    const dir = scratch("ak-ws-late-usage-");
    const started = Date.parse("2026-10-04T13:00:00.000Z");
    const usage = { input_tokens: 900, output_tokens: 90 };
    const content = "error prose in a specimen";
    const parse = (withUsage: boolean) => {
      if (format.startsWith("codex")) {
        const path = writeJsonl(join(dir, "rollout.jsonl"), [
          { type: "session_meta", payload: { id: "late", cwd: "/fixture/worktree", timestamp: started } },
          { ...codexMessage("user", "check"), timestamp: started },
          {
            type: "response_item",
            timestamp: started + 1,
            payload: { type: "function_call", name: "read_file", call_id: "a" },
          },
          {
            type: "response_item",
            timestamp: started + 2,
            payload: { type: "function_call_output", call_id: "a", output: content },
          },
          { ...codexMessage("assistant", "done"), timestamp: started + 3 },
          {
            type: "event_msg",
            timestamp: started + 4,
            payload: {
              type: "token_count",
              info: withUsage
                ? {
                    [format === "codex-total" ? "total_token_usage" : "last_token_usage"]: usage,
                  }
                : {},
            },
          },
          { ...CODEX_TASK_COMPLETE, timestamp: started + 5 },
        ]);
        return requiredSession(parseCodexSession(path));
      }
      if (format.startsWith("droid")) {
        const path = writeJsonl(join(dir, "session.jsonl"), [
          { type: "session_start", id: "late", cwd: "/fixture/worktree", timestamp: started },
          {
            type: "message",
            timestamp: started,
            message: { role: "user", content: [{ type: "text", text: "check" }] },
          },
          {
            type: "message",
            timestamp: started + 1,
            message: { role: "assistant", content: [{ type: "tool_use", name: "read_file", id: "a" }] },
          },
          {
            type: "message",
            timestamp: started + 2,
            message: { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content }] },
          },
          {
            type: "message",
            timestamp: started + 3,
            message: { role: "assistant", content: [{ type: "text", text: "done" }] },
          },
          { type: "notice", timestamp: started + 4, usage: withUsage && format === "droid-row" ? usage : undefined },
          { type: "agent_turn_outcome", timestamp: started + 5 },
        ]);
        if (withUsage && format === "droid-settings")
          writeFileSync(join(dir, "session.settings.json"), JSON.stringify({ usage }));
        return requiredSession(parseDroidSession(path));
      }
      if (format.startsWith("grok")) {
        writeJsonl(join(dir, "chat_history.jsonl"), [
          { type: "user", content: "check" },
          { type: "assistant", tool_calls: [{ id: "a", function: { name: "read_file" } }] },
          { type: "tool_result", tool_call_id: "a", content },
          { type: "assistant", content: "done" },
          ...(format === "grok-row" ? [{ type: "usage", usage: withUsage ? usage : undefined }] : []),
        ]);
        writeFileSync(
          join(dir, "summary.json"),
          JSON.stringify({
            info: { id: "late", cwd: "/fixture/worktree" },
            created_at: started,
            usage: withUsage && format === "grok-summary" ? usage : undefined,
          }),
        );
        return requiredSession(parseGrokSession(dir));
      }
      const counter =
        format === "kimi-record"
          ? {
              type: "usage.record",
              usage: { inputOther: 600, inputCacheRead: 200, inputCacheCreation: 100, output: 90 },
            }
          : format === "kimi-status"
            ? { type: "StatusUpdate", token_usage: usage }
            : {
                type: "agent.message.appended",
                message: { message: { role: "assistant", content: [], usage } },
              };
      writeJsonl(join(dir, "agents", "main", "wire.jsonl"), [
        {
          ...kimiAppended({ role: "user", content: [{ type: "text", text: "check" }], origin: { kind: "user" } }),
          time: started,
        },
        {
          ...kimiAppended({
            role: "assistant",
            content: [],
            toolCalls: [{ id: "a", name: "read_file", arguments: "{}" }],
          }),
          time: started + 1,
        },
        {
          ...kimiAppended({ role: "tool", toolCallId: "a", content: [{ type: "text", text: content }] }),
          time: started + 2,
        },
        { ...kimiAppended({ role: "assistant", content: [{ type: "text", text: "done" }] }), time: started + 3 },
        { ...(withUsage ? counter : { type: "notice" }), time: started + 4 },
        { type: "turn.ended", time: started + 5 },
      ]);
      writeFileSync(
        join(dir, "state.json"),
        JSON.stringify({ id: "late", cwd: "/fixture/worktree", createdAt: started }),
      );
      return requiredSession(parseKimiSession(dir));
    };
    const before = parse(false);
    const legacy: CapturedSession = {
      ...before,
      observations: before.observations.map((row) => ({
        ...row,
        type: "error",
        text: row.text.replace("tools:", "failed: read_file\ntools:"),
      })),
    };
    const ledger = ensureMemoryLedger(join(dir, "ledger"));
    WorkerSessionSource.open(ledger).capture([legacy], {
      rewrite: (_item, rows) =>
        rows.map((row) => ({
          ...row,
          text: [
            ...row.text.split("\n").filter((line) => /^(?:prompt:|reply:|failed:|tools:)/.test(line)),
            "read_file inspected a specimen -> found documented examples",
          ].join("\n"),
        })),
    });
    const store = RawStore.of(ledger.dir);
    const old = store.workers<StoredObservation, { memory_session_id: string; capture_version?: number }>();
    for (const row of old.observations) Reflect.deleteProperty(row, "identity_key");
    store.addWorkers(
      old.observations,
      old.sessions.map((row) => ({ ...row, capture_version: 1 })),
      ledger.dir,
    );
    const current = parse(true);
    const basis = format === "grok-summary" || format === "droid-settings" ? "raw_total" : "incremental";
    expect(before.observations[0]?.at).toBe(started + 3);
    expect(current.observations[0]).toMatchObject({
      at: started + 3,
      tokens_in: 900,
      tokens_out: 90,
      usage_basis: basis,
    });
    const source = WorkerSessionSource.open(ledger);
    expect(
      source.capture([current], {
        rewrite: () => {
          throw new Error("already distilled evidence");
        },
      }),
    ).toEqual({ observations: 0, sessions: 1 });
    expect(source.observationsSince("", 0)).toHaveLength(1);
    expect(source.observationsSince("", 0)[0]).toMatchObject({
      id: old.observations[0]?.id,
      type: "turn",
      created_at_epoch: started + 3,
      tokens_in: 900,
      tokens_out: 90,
      usage_basis: basis,
    });
    expect(source.observationsSince("", 0)[0]?.facts).not.toContain("failed:");
    expect(source.capture([current])).toEqual({ observations: 0, sessions: 0 });
  });

  test("legacy distilled evidence refreshes its original id without another rewrite", () => {
    const current = toolSessions("read_file", "error prose in a specimen")[0];
    if (current === undefined) throw new Error("fixture session did not parse");
    const legacy: CapturedSession = {
      ...current,
      observations: current.observations.map((row) => ({
        ...row,
        type: "error",
        text: row.text.replace("tools:", "failed: read_file\ntools:"),
      })),
    };
    const ledger = ensureMemoryLedger(scratch("ak-ws-distilled-legacy-"));
    WorkerSessionSource.open(ledger).capture([legacy], {
      rewrite: (_item, rows) =>
        rows.map((row) => ({
          ...row,
          text: [
            ...row.text.split("\n").filter((line) => /^(?:prompt:|reply:|failed:|tools:)/.test(line)),
            "read_file inspected a specimen -> found documented examples",
          ].join("\n"),
        })),
    });
    const store = RawStore.of(ledger.dir);
    const old = store.workers<StoredObservation, { memory_session_id: string; capture_version?: number }>();
    for (const row of old.observations) Reflect.deleteProperty(row, "identity_key");
    store.addWorkers(
      old.observations,
      old.sessions.map((row) => ({ ...row, capture_version: 1 })),
      ledger.dir,
    );
    const source = WorkerSessionSource.open(ledger);
    expect(
      source.capture([current], {
        rewrite: () => {
          throw new Error("already distilled evidence");
        },
      }),
    ).toEqual({ observations: 0, sessions: 1 });
    expect(source.observationsSince("", 0)).toHaveLength(1);
    expect(source.observationsSince("", 0)[0]).toMatchObject({ id: old.observations[0]?.id, type: "turn" });
    expect(source.observationsSince("", 0)[0]?.facts).not.toContain("failed:");
    expect(source.capture([current])).toEqual({ observations: 0, sessions: 0 });
  });
  test.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ] as const)(
    "uncapped refresh preserves repeated occurrences (same calls: %s, distilled: %s)",
    (sameCalls, distilled) => {
      const home = scratch("ak-ws-occurrence-refresh-");
      const started = Date.now() - 3_600_000;
      const rows: object[] = [];
      for (let i = 0; i < 1000; i++) {
        const file = sameCalls ? "same.ts" : `file-${i}.ts`;
        rows.push(
          { ...codexMessage("user", "continue"), timestamp: started + i * 1000 },
          {
            type: "response_item",
            payload: {
              type: "custom_tool_call",
              call_id: `write-${i}`,
              name: "apply_patch",
              input: `*** Update File: ${file}\n@@\n-old\n+new`,
            },
          },
          {
            type: "response_item",
            payload: { type: "custom_tool_call_output", call_id: `write-${i}`, output: "updated" },
          },
          {
            type: "response_item",
            payload: {
              type: "function_call",
              call_id: `read-${i}`,
              name: "read_file",
              arguments: JSON.stringify({ file_path: file }),
            },
          },
          {
            type: "response_item",
            payload: { type: "function_call_output", call_id: `read-${i}`, output: `error prose in ${file}` },
          },
          tokenCount(((i + 1) * (i + 2)) / 2, (i + 1) * (i + 2)),
          { ...codexMessage("assistant", "done"), timestamp: started + i * 1000 + 9 },
        );
      }
      rows.push(CODEX_TASK_COMPLETE);
      const parsed = requiredSession(parseCodexSession(writeRollout(home, "occurrences", "/fixture/worktree", rows)));
      const legacy: CapturedSession = {
        ...parsed,
        observations: parsed.observations.map((row) => {
          if (row.type === "truncated") return row;
          const lines = row.text.replace("tools:", "failed: read_file\ntools:").split("\n");
          return {
            ...row,
            type: "error",
            text: [...lines.slice(0, -2), ...lines.slice(-2).toReversed()].join("\n"),
            tokens_in: null,
            tokens_out: null,
            usage_basis: "estimated",
          };
        }),
      };
      const ledger = ensureMemoryLedger(join(home, "ledger"));
      WorkerSessionSource.open(ledger).capture([legacy], {
        rewrite: distilled
          ? (_item, observations) =>
              observations.map((row) => ({
                ...row,
                text:
                  row.type === "truncated"
                    ? row.text
                    : [
                        ...row.text.split("\n").filter((line) => /^(?:prompt:|reply:|failed:|tools:)/.test(line)),
                        "apply_patch changed code -> updated file",
                        "read_file checked a file -> saved specimen",
                      ].join("\n"),
              }))
          : undefined,
      });
      const store = RawStore.of(ledger.dir);
      const old = store.workers<StoredObservation, { memory_session_id: string; capture_version?: number }>();
      for (const row of old.observations) Reflect.deleteProperty(row, "identity_key");
      store.addWorkers(
        old.observations,
        old.sessions.map((row) => ({ ...row, capture_version: 1 })),
        ledger.dir,
      );
      const source = WorkerSessionSource.open(ledger);
      expect(source.capture([parsed])).toEqual({ observations: 0, sessions: 1 });
      for (let i = 0; i < parsed.observations.length; i++) {
        const expected = parsed.observations[i];
        const previous = old.observations[i];
        if (expected === undefined || previous === undefined || expected.type === "truncated") continue;
        const actual = source.observationsById([previous.id])[0];
        expect(actual).toMatchObject({
          id: previous.id,
          type: "turn",
          facts: expected.text,
          created_at_epoch: expected.at,
          files_modified: JSON.stringify(expected.files_modified),
          tokens_in: expected.tokens_in,
          tokens_out: expected.tokens_out,
        });
      }
      expect(source.capture([parsed])).toEqual({ observations: 0, sessions: 0 });
    },
  );

  const encoded = `inspect -home-alice-${"x".repeat(89)}…`;
  const shortCut = `${"x".repeat(103)} `;
  const longPrefix = `${"x".repeat(94)} `;
  test.each([
    ["prompt", `${shortCut}C:/Us…`, `${shortCut}[reda…`],
    ["reply", `${shortCut}C:/Us…`, `${shortCut}[reda…`],
    ["prompt", encoded, "inspect [redacted:home-path]/memory/a.md"],
    ["reply", encoded, "inspect [redacted:home-path]/memory/a.md"],
    ["prompt", `${longPrefix}C:/Users/bob/x…`, `${longPrefix}[redacted:home…`],
    ["reply", `${longPrefix}C:/Users/bob/x…`, `${longPrefix}[redacted:home…`],
  ])("refresh matches a %s cut inside a home or its redaction only once", (field, previous, fresh) => {
    const session = toolSessions("read_file", "contents")[0];
    const turn = session?.observations[0];
    if (session === undefined || turn === undefined) throw new Error("fixture turn did not parse");
    const row: CapturedObservation = { ...turn, tokens_in: 7, tokens_out: 3, usage_basis: "incremental" };
    const old = { ...row, text: `${field}: ${previous}` };
    const current = { ...row, text: `${field}: ${fresh}` };
    const ledger = ensureMemoryLedger(scratch("ak-ws-cut-home-"));
    WorkerSessionSource.open(ledger).capture([{ ...session, observations: [old] }]);
    const store = RawStore.of(ledger.dir);
    const held = store.workers<StoredObservation, { memory_session_id: string; capture_version?: number }>();
    const db = new Database(store.path);
    db.query("UPDATE worker_observations SET body = json_set(body, '$.facts', ?1)").run(old.text);
    db.query("UPDATE worker_sessions SET body = json_set(body, '$.capture_version', 3)").run();
    db.close();
    const source = WorkerSessionSource.open(ledger);
    const refreshed = { ...session, observations: [current], observationsForRefresh: () => [current] };
    expect(source.capture([refreshed]).observations).toBe(0);
    expect(source.observationsSince("", 0)).toMatchObject([{ id: held.observations[0]?.id, facts: current.text }]);
    expect(source.newTokensSince("", 0).tokens).toBe(10);
    expect(source.capture([refreshed]).observations).toBe(0);
  });

  test("refresh keeps distinct turns with the same timestamp and opening words", () => {
    const session = toolSessions("read_file", "contents")[0];
    const turn = session?.observations[0];
    if (session === undefined || turn === undefined) throw new Error("fixture turn did not parse");
    const prefix = "prompt: inspect the notes under the current project and update ";
    const first = { ...turn, text: `${prefix}the index` };
    const next = { ...turn, text: `${prefix}the contents` };
    const ledger = ensureMemoryLedger(scratch("ak-ws-common-lead-"));
    WorkerSessionSource.open(ledger).capture([{ ...session, observations: [first] }]);
    const db = new Database(RawStore.of(ledger.dir).path);
    db.query("UPDATE worker_sessions SET body = json_set(body, '$.capture_version', 3)").run();
    db.close();
    const source = WorkerSessionSource.open(ledger);
    expect(
      source.capture([{ ...session, observations: [next], observationsForRefresh: () => [next] }]).observations,
    ).toBe(1);
    expect(source.observationsSince("", 0).map((row) => row.facts)).toEqual([first.text, next.text]);
  });

  const LONG_REQUEST = "and then keep going through every remaining section of the document until all are tidy ".repeat(
    2,
  );
  test.each([
    ["a call", "tidy the notes", "C:\\Users\\alice\\notes.md"],
    ["the prompt", "tidy C:\\Users\\alice\\notes.md", "notes.md"],
    ["a prompt cut to its excerpt", `tidy C:\\Users\\alice\\notes.md ${LONG_REQUEST}`, "notes.md"],
  ])("a turn stored before its Windows home path in %s was redacted is refreshed in place", (_where, prompt, file) => {
    const home = scratch("ak-ws-rescrub-");
    const at = Date.now() - 3_600_000;
    const turn = (request: string, path: string, offset: number, usage: ReturnType<typeof tokenCount>) => [
      { ...codexMessage("user", request), timestamp: at + offset },
      {
        type: "response_item",
        timestamp: at + offset + 1,
        payload: {
          type: "function_call",
          call_id: `read-${offset}`,
          name: "read_file",
          arguments: JSON.stringify({ path }),
        },
      },
      {
        type: "response_item",
        timestamp: at + offset + 2,
        payload: { type: "function_call_output", call_id: `read-${offset}`, output: "contents" },
      },
      { ...usage, timestamp: at + offset + 3 },
      { ...codexMessage("assistant", "done"), timestamp: at + offset + 4 },
    ];
    const first = turn(prompt, file, 0, tokenCount(400, 100));
    const parse = (rows: readonly object[]) =>
      requiredSession(parseCodexSession(writeRollout(home, "rescrub", "/fixture/worktree", rows)));
    const ledger = ensureMemoryLedger(join(home, "ledger"));
    WorkerSessionSource.open(ledger).capture([parse([...first, CODEX_TASK_COMPLETE])]);

    // What version 3 stored: the excerpt of the text with its path still in it, and digests of that text.
    const line = prompt.length > 110 ? `${prompt.slice(0, 109)}…` : prompt;
    const facts = [
      `prompt: ${line}`,
      "reply: done",
      "tools: read_file x1",
      `read_file ${JSON.stringify({ path: file })} -> contents`,
    ].join("\n");
    const db = new Database(RawStore.of(ledger.dir).path);
    db.query(
      "UPDATE worker_observations SET body = json_set(body, '$.facts', ?1, '$.key', 'old', '$.identity_key', 'old')",
    ).run(facts);
    db.query("UPDATE worker_sessions SET body = json_set(body, '$.capture_version', 3)").run();
    db.close();
    const old = WorkerSessionSource.open(ledger).observationsSince("", 0);
    expect(JSON.stringify(old)).toContain("alice");

    const second = turn("now the index", "index.md", 1000, tokenCount(600, 150));
    const resumed = parse([...first, ...second, CODEX_TASK_COMPLETE]);
    expect(WorkerSessionSource.open(ledger).capture([resumed])).toEqual({ observations: 1, sessions: 1 });
    const source = WorkerSessionSource.open(ledger);
    const rows = source.observationsSince("", 0);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.id).toBe(old[0]?.id);
    expect(rows[0]?.facts).toContain("[redacted:home-path]");
    expect(JSON.stringify(rows)).not.toContain("alice");
    expect(source.newTokensSince("", 0).tokens).toBe(750);
    expect(source.capture([resumed])).toEqual({ observations: 0, sessions: 0 });
  });

  test("a distilled turn stored before its Windows home path was redacted keeps its distilled text", () => {
    const home = scratch("ak-ws-rescrub-distilled-");
    const path = "C:\\Users\\alice\\notes.md";
    const at = Date.now() - 3_600_000;
    const parse = () =>
      requiredSession(
        parseCodexSession(
          writeRollout(home, "distilled", "/fixture/worktree", [
            { ...codexMessage("user", "tidy the notes"), timestamp: at },
            {
              type: "response_item",
              timestamp: at + 1,
              payload: { type: "function_call", call_id: "a", name: "read_file", arguments: JSON.stringify({ path }) },
            },
            {
              type: "response_item",
              timestamp: at + 2,
              payload: { type: "function_call_output", call_id: "a", output: "contents" },
            },
            { ...codexMessage("assistant", "done"), timestamp: at + 3 },
            CODEX_TASK_COMPLETE,
          ]),
        ),
      );
    const ledger = ensureMemoryLedger(join(home, "ledger"));
    WorkerSessionSource.open(ledger).capture([parse()]);
    const [original] = WorkerSessionSource.open(ledger).observationsSince("", 0);
    if (original === undefined) throw new Error("fixture turn was not captured");
    const distilledFacts = [
      "prompt: tidy the notes",
      "reply: done",
      "tools: read_file x1",
      `read_file ${path} -> a summary of the notes`,
    ].join("\n");
    const db = new Database(RawStore.of(ledger.dir).path);
    db.query(
      "UPDATE worker_observations SET body = json_set(body, '$.facts', ?1, '$.key', 'old', '$.identity_key', 'old')",
    ).run(distilledFacts);
    db.query("UPDATE worker_sessions SET body = json_set(body, '$.capture_version', 3)").run();
    db.close();

    WorkerSessionSource.open(ledger).capture([parse()]);
    const rows = WorkerSessionSource.open(ledger).observationsSince("", 0);
    expect(rows.map((row) => [row.id, row.facts])).toEqual([
      [
        original.id,
        [
          "prompt: tidy the notes",
          "reply: done",
          "tools: read_file x1",
          "read_file [redacted:home-path]\\notes.md -> a summary of the notes",
        ].join("\n"),
      ],
    ]);
  });

  test("a distilled turn whose excerpt alone held a Windows home path keeps its distilled text", () => {
    const home = scratch("ak-ws-rescrub-paraphrased-");
    const at = Date.now() - 3_600_000;
    const parse = () =>
      requiredSession(
        parseCodexSession(
          writeRollout(home, "paraphrased", "/fixture/worktree", [
            { ...codexMessage("user", "tidy the notes"), timestamp: at },
            {
              type: "response_item",
              timestamp: at + 1,
              payload: {
                type: "function_call",
                call_id: "a",
                name: "read_file",
                arguments: JSON.stringify({ path: "C:\\Users\\alice\\notes.md" }),
              },
            },
            {
              type: "response_item",
              timestamp: at + 2,
              payload: { type: "function_call_output", call_id: "a", output: "contents" },
            },
            { ...codexMessage("assistant", "done"), timestamp: at + 3 },
            CODEX_TASK_COMPLETE,
          ]),
        ),
      );
    const ledger = ensureMemoryLedger(join(home, "ledger"));
    WorkerSessionSource.open(ledger).capture([parse()]);
    const [original] = WorkerSessionSource.open(ledger).observationsSince("", 0);
    if (original === undefined) throw new Error("fixture turn was not captured");
    const distilledFacts = ["prompt: tidy the notes", "reply: done", "tools: read_file x1", "read the notes file"].join(
      "\n",
    );
    const db = new Database(RawStore.of(ledger.dir).path);
    db.query(
      "UPDATE worker_observations SET body = json_set(body, '$.facts', ?1, '$.key', 'old', '$.identity_key', 'old')",
    ).run(distilledFacts);
    db.query("UPDATE worker_sessions SET body = json_set(body, '$.capture_version', 3)").run();
    db.close();

    WorkerSessionSource.open(ledger).capture([parse()]);
    const rows = WorkerSessionSource.open(ledger).observationsSince("", 0);
    expect(rows.map((row) => [row.id, row.facts])).toEqual([[original.id, distilledFacts]]);
  });

  test("a stored turn its record no longer holds is still redacted by a refresh", () => {
    const home = scratch("ak-ws-rescrub-gone-");
    const parse = (request: string) =>
      requiredSession(
        parseCodexSession(
          writeRollout(home, "gone", "/fixture/worktree", [
            codexMessage("user", request),
            codexMessage("assistant", "done"),
            CODEX_TASK_COMPLETE,
          ]),
        ),
      );
    const ledger = ensureMemoryLedger(join(home, "ledger"));
    WorkerSessionSource.open(ledger).capture([parse("the first request")]);
    const db = new Database(RawStore.of(ledger.dir).path);
    db.query("UPDATE worker_observations SET body = json_set(body, '$.facts', ?1)").run(
      "prompt: tidy C:\\Users\\alice\\notes.md\nreply: done",
    );
    db.query("UPDATE worker_sessions SET body = json_set(body, '$.capture_version', 3)").run();
    db.close();
    WorkerSessionSource.open(ledger).capture([parse("an unrelated request")]);
    expect(
      WorkerSessionSource.open(ledger)
        .observationsSince("", 0)
        .map((row) => row.facts),
    ).toEqual([
      "prompt: tidy [redacted:home-path]\\notes.md\nreply: done",
      "prompt: an unrelated request\nreply: done",
    ]);
  });

  test("a stored turn from a session whose host record is gone is redacted on the next capture", () => {
    const home = scratch("ak-ws-rescrub-deleted-");
    const ledger = ensureMemoryLedger(join(home, "ledger"));
    WorkerSessionSource.open(ledger).capture([
      requiredSession(
        parseCodexSession(
          writeRollout(home, "deleted", "/fixture/worktree", [
            codexMessage("user", "the first request"),
            codexMessage("assistant", "done"),
            CODEX_TASK_COMPLETE,
          ]),
        ),
      ),
    ]);
    const db = new Database(RawStore.of(ledger.dir).path);
    const windowsFile = "C:\\Users\\mary-jane\\notes.md";
    db.query("UPDATE worker_observations SET body = json_set(body, '$.facts', ?1, '$.files_modified', ?2)").run(
      'prompt: tidy "C:\\Users\\Mary Jane"\nreply: done',
      JSON.stringify([windowsFile]),
    );
    db.query(
      "UPDATE worker_sessions SET body = json_set(body, '$.capture_version', 3, '$.request', ?1, '$.files_modified', json_array(?2))",
    ).run('tidy "C:\\Users\\Mary Jane"', windowsFile);
    db.close();
    expect(WorkerSessionSource.open(ledger).capture([], { dryRun: true })).toEqual({ observations: 0, sessions: 1 });
    expect(JSON.stringify(RawStore.of(ledger.dir).workers())).toContain("mary-jane");
    WorkerSessionSource.open(ledger).capture([]);
    const rows = WorkerSessionSource.open(ledger).observationsSince("", 0);
    expect(rows.map((row) => row.facts)).toEqual(['prompt: tidy "[redacted:home-path]"\nreply: done']);
    expect(rows.map((row) => row.files_modified)).toEqual([JSON.stringify(["[redacted:home-path]\\notes.md"])]);
    const stored = RawStore.of(ledger.dir).workers<
      StoredObservation,
      { memory_session_id: string; request: string; files_modified: string[] }
    >();
    expect(stored.sessions.map((row) => [row.request, row.files_modified])).toEqual([
      ['tidy "[redacted:home-path]"', ["[redacted:home-path]\\notes.md"]],
    ]);
    expect(JSON.stringify(RawStore.of(ledger.dir).workers())).not.toContain("mary-jane");
    expect(WorkerSessionSource.open(ledger).capture([])).toEqual({ observations: 0, sessions: 0 });
  });

  test("refresh leaves ambiguous occurrences unchanged", () => {
    const parsed = toolSessions("read_file", "error prose")[0];
    if (parsed === undefined) throw new Error("fixture session did not parse");
    const first = parsed.observations[0];
    if (first === undefined) throw new Error("fixture turn did not parse");
    const observations = [first, { ...first }];
    const current: CapturedSession = { ...parsed, observations, observationsForRefresh: () => observations };
    const legacy: CapturedSession = {
      ...current,
      observations: observations.map((row) => ({
        ...row,
        type: "error",
        text: row.text.replace("tools:", "failed: read_file\ntools:"),
      })),
    };
    const ledger = ensureMemoryLedger(scratch("ak-ws-ambiguous-refresh-"));
    WorkerSessionSource.open(ledger).capture([legacy]);
    const store = RawStore.of(ledger.dir);
    const old = store.workers<StoredObservation, { memory_session_id: string; capture_version?: number }>();
    store.addWorkers(
      [],
      old.sessions.map((row) => ({ ...row, capture_version: 1 })),
      ledger.dir,
    );
    const source = WorkerSessionSource.open(ledger);
    expect(source.capture([current])).toEqual({ observations: 0, sessions: 1 });
    expect(source.observationsById(old.observations.map((row) => row.id))).toEqual(old.observations);
    expect(WorkerSessionSource.open(ledger).completedAt(current.memory_session_id, current.modified_at_epoch)).toBe(
      current.completed_at_epoch,
    );
  });
  test.each(["grok", "droid"])("a compacted %s session completes its legacy refresh once", (host) => {
    const home = scratch("ak-ws-compacted-refresh-");
    const dir = join(home, "sessions", "fixture");
    const record = join(dir, host === "grok" ? "chat_history.jsonl" : "session.jsonl");
    const quiet = new Date(Date.now() - 2 * 3_600_000);
    const writeHistory = (indices: readonly number[]) => {
      const rows: object[] =
        host === "droid" ? [{ type: "session_start", id: "compacted", cwd: "/fixture/worktree" }] : [];
      for (const i of indices) {
        if (host === "grok")
          rows.push(
            { type: "user", content: `request ${i}` },
            { type: "assistant", content: `reply ${i}`, usage: { input_tokens: 100, output_tokens: 10 } },
          );
        else
          rows.push(
            { type: "message", message: { role: "user", content: [{ type: "text", text: `request ${i}` }] } },
            {
              type: "message",
              message: {
                role: "assistant",
                content: [{ type: "text", text: `reply ${i}` }],
                usage: { input_tokens: 100, output_tokens: 10 },
              },
            },
          );
      }
      writeJsonl(record, rows);
      utimesSync(record, quiet, quiet);
    };
    writeHistory([0, 1, 2, 3, 4, 5]);
    if (host === "grok")
      writeFileSync(
        join(dir, "summary.json"),
        JSON.stringify({
          info: { id: "compacted", cwd: "/fixture/worktree" },
          created_at: quiet.toISOString(),
        }),
      );
    const parsed = requiredSession(host === "grok" ? parseGrokSession(dir) : parseDroidSession(record));
    const ledger = ensureMemoryLedger(join(home, "ledger"));
    WorkerSessionSource.open(ledger).capture([parsed]);
    const store = RawStore.of(ledger.dir);
    const old = store.workers<StoredObservation, { memory_session_id: string; capture_version?: number }>();
    store.addWorkers(
      [],
      old.sessions.map((row) => ({ ...row, capture_version: 1 })),
      ledger.dir,
    );
    writeHistory([4, 5]);
    const homes = {
      claude: [],
      codex: [],
      droid: host === "droid" ? [home] : [],
      grok: host === "grok" ? [home] : [],
      kimi: [],
    };
    const source = WorkerSessionSource.open(ledger);
    const scanned = scanWorkerSessions(homes, () => "/fixture/worktree", { stored: () => source });
    const changed = scanned.sessions.get("/fixture/worktree") ?? [];
    expect(changed).toHaveLength(1);
    expect(source.capture(changed)).toEqual({ observations: 0, sessions: 1 });
    expect(source.sessionObservations(parsed.memory_session_id).map((row) => row.id)).toEqual(
      old.observations.map((row) => row.id),
    );
    expect(source.newTokensSince("", 0).tokens).toBe(660);
    expect(source.capture(changed)).toEqual({ observations: 0, sessions: 0 });
    for (let i = 0; i < 2; i++)
      expect(
        scanWorkerSessions(homes, () => "/fixture/worktree", {
          stored: () => WorkerSessionSource.open(ledger),
        }).sessions.size,
      ).toBe(0);
  });
  test.each([1000, 2100])("legacy refresh covers stored turns outside the %s-turn session's excerpt cap", (turns) => {
    const home = scratch("ak-ws-legacy-cap-");
    const makeSession = (count: number) => {
      const rows: object[] = [];
      for (let i = 0; i < count; i++) {
        rows.push(codexMessage("user", `request ${i}`));
        if (i === 1)
          rows.push(
            { type: "response_item", payload: { type: "function_call", call_id: "read", name: "read_file" } },
            {
              type: "response_item",
              payload: { type: "function_call_output", call_id: "read", output: "error in saved code" },
            },
          );
        rows.push(tokenCount((i + 1) * 10, (i + 1) * 2), codexMessage("assistant", `reply ${i}`));
      }
      rows.push(CODEX_TASK_COMPLETE);
      return requiredSession(parseCodexSession(writeRollout(home, "legacy-cap", "/fixture/worktree", rows)));
    };
    const before = makeSession(999);
    const legacy: CapturedSession = {
      ...before,
      observations: before.observations.map((row, i) => ({
        ...row,
        type: i === 1 ? "error" : row.type,
        text: i === 1 ? row.text.replace("tools:", "failed: read_file\ntools:") : row.text,
        tokens_in: null,
        tokens_out: null,
        usage_basis: "estimated",
      })),
    };
    const ledger = ensureMemoryLedger(join(home, "ledger"));
    WorkerSessionSource.open(ledger).capture([legacy]);
    const store = RawStore.of(ledger.dir);
    const old = store.workers<StoredObservation, { memory_session_id: string; capture_version?: number }>();
    store.addWorkers(
      [],
      old.sessions.map((row) => ({ ...row, capture_version: 1 })),
      ledger.dir,
    );
    const after = makeSession(turns);
    expect(after.observations).toHaveLength(MAX_OBSERVATIONS);
    expect(after.observations.some((row) => row.text.startsWith("prompt: request 1\n"))).toBe(false);
    const source = WorkerSessionSource.open(ledger);
    const written = source.capture([after]);
    expect(written.observations).toBeLessThanOrEqual(MAX_OBSERVATIONS);
    const secondId = old.observations[1]?.id ?? 0;
    expect(source.observationsById([secondId])[0]).toMatchObject({
      id: secondId,
      type: "turn",
      tokens_in: 10,
      tokens_out: 2,
      usage_basis: "incremental",
    });
    expect(source.observationsById([secondId])[0]?.facts).not.toContain("failed:");
    expect(source.newTokensSince("", 0).tokens).toBe(turns * 12);
    expect(
      source.capture([
        {
          ...after,
          observationsForRefresh: () => {
            throw new Error("already refreshed");
          },
        },
      ]),
    ).toEqual({ observations: 0, sessions: 0 });
    expect(
      scanWorkerSessions({ claude: [], codex: [home], droid: [], grok: [], kimi: [] }, () => "/fixture/worktree", {
        stored: () => WorkerSessionSource.open(ledger),
      }).sessions.size,
    ).toBe(0);
  });
  test("legacy evidence is refreshed once without changing ids or invoking the distiller", () => {
    const home = scratch("ak-ws-legacy-");
    const path = writeRollout(home, "legacy", "/fixture/worktree", [
      codexMessage("user", "inspect the file"),
      { type: "response_item", payload: { type: "function_call", name: "read_file", call_id: "a" } },
      {
        type: "response_item",
        payload: { type: "function_call_output", call_id: "a", output: "error in sample code" },
      },
      tokenCount(1200, 300),
      codexMessage("assistant", "done"),
      CODEX_TASK_COMPLETE,
    ]);
    const parsed = requiredSession(parseCodexSession(path));
    const legacy: CapturedSession = {
      ...parsed,
      observations: parsed.observations.map((row) => ({
        ...row,
        type: "error",
        text: row.text.replace("tools:", "failed: read_file\ntools:"),
        tokens_in: null,
        tokens_out: null,
        usage_basis: "estimated",
      })),
    };
    const untouched = { ...legacy, memory_session_id: "not-scanned", native_id: "not-scanned" };
    const ledger = ensureMemoryLedger(join(home, "ledger"));
    WorkerSessionSource.open(ledger).capture([legacy, untouched]);
    const store = RawStore.of(ledger.dir);
    const old = store.workers<StoredObservation, { memory_session_id: string; capture_version?: number }>();
    for (const row of old.observations) {
      Reflect.deleteProperty(row, "tokens_in");
      Reflect.deleteProperty(row, "tokens_out");
      Reflect.deleteProperty(row, "usage_basis");
    }
    for (const row of old.sessions) Reflect.deleteProperty(row, "capture_version");
    store.addWorkers(old.observations, old.sessions, ledger.dir);
    const source = WorkerSessionSource.open(ledger);
    const now = Date.now() + 60_000;
    const initialEpisode = buildEpisodes(source, ledger, "", [], { now, shown: () => ["ls-001"] }).find(
      (episode) => episode.sid === parsed.memory_session_id,
    );
    expect(initialEpisode?.failure_signals).toBe(1);
    const homes = { claude: [], codex: [home], droid: [], grok: [], kimi: [] };
    const scanned = scanWorkerSessions(homes, () => "/fixture/worktree", { stored: () => source });
    const sessions = scanned.sessions.get("/fixture/worktree") ?? [];
    expect(sessions).toHaveLength(1);
    expect(source.capture(sessions, { dryRun: true, rewrite: rejectStoredRewrite })).toEqual({
      observations: 0,
      sessions: 1,
    });
    expect(source.sessionObservations(parsed.memory_session_id)[0]?.type).toBe("error");
    expect(source.capture(sessions, { rewrite: rejectStoredRewrite })).toEqual({ observations: 0, sessions: 1 });
    const refreshed = WorkerSessionSource.open(ledger);
    expect(refreshed.sessionObservations(parsed.memory_session_id)[0]).toMatchObject({
      id: old.observations[0]?.id,
      type: "turn",
      tokens_in: 1200,
      tokens_out: 300,
      usage_basis: "incremental",
    });
    expect(refreshed.sessionObservations(parsed.memory_session_id)[0]?.facts).not.toContain("failed:");
    expect(refreshed.sessionObservations("not-scanned")[0]).toEqual(old.observations[1]);
    expect(refreshed.newTokensSince("", 0).tokens).toBe(1500);
    const dryEpisodes = buildEpisodes(refreshed, ledger, "", [], { now, dryRun: true });
    expect(dryEpisodes).toHaveLength(1);
    expect(dryEpisodes[0]?.failure_signals).toBe(0);
    expect(loadEpisodes(ledger).find((episode) => episode.sid === parsed.memory_session_id)?.failure_signals).toBe(1);
    const episodes = buildEpisodes(refreshed, ledger, "", [], { now });
    expect(episodes).toHaveLength(1);
    expect(episodes[0]).toMatchObject({ sid: parsed.memory_session_id, obs: 1, failure_signals: 0, shown: ["ls-001"] });
    expect(episodes[0]?.priority ?? 1).toBeLessThan(initialEpisode?.priority ?? 0);
    expect(
      unconsolidatedEpisodes(ledger).find((episode) => episode.sid === parsed.memory_session_id)?.failure_signals,
    ).toBe(0);
    expect(buildEpisodes(refreshed, ledger, "", [], { now })).toEqual([]);
    expect(scanWorkerSessions(homes, () => "/fixture/worktree", { stored: () => refreshed }).sessions.size).toBe(0);
    expect(refreshed.capture(sessions)).toEqual({ observations: 0, sessions: 0 });
  });

  test.each(["codex", "droid"] as const)(
    "version-4 %s sessions refresh once on upgrade to persist token_split",
    (host) => {
      const home = scratch(`ak-ws-v4-${host}-`);
      const quiet = new Date(Date.now() - 2 * 3_600_000);
      if (host === "codex") {
        writeRollout(home, "v4-codex", "/fixture/worktree", [
          codexMessage("user", "inspect"),
          cachedTotal(1000, 750, 120),
          codexMessage("assistant", "done"),
          CODEX_TASK_COMPLETE,
        ]);
      } else {
        const record = writeJsonl(join(home, "sessions", "fixture", "v4-droid.jsonl"), [
          { type: "session_start", id: "v4-droid", cwd: "/fixture/worktree" },
          { type: "message", message: { role: "user", content: [{ type: "text", text: "inspect" }] } },
          {
            type: "message",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "done" }],
              usage: {
                input_tokens: 250,
                cache_read_input_tokens: 750,
                cache_creation_input_tokens: 50,
                output_tokens: 120,
              },
            },
          },
        ]);
        utimesSync(record, quiet, quiet);
      }
      const homes = {
        claude: [],
        codex: host === "codex" ? [home] : [],
        droid: host === "droid" ? [home] : [],
        grok: [],
        kimi: [],
      };
      const ledger = ensureMemoryLedger(join(home, "ledger"));
      const initial = WorkerSessionSource.open(ledger);
      initial.capture(
        scanWorkerSessions(homes, () => "/fixture/worktree", { stored: () => initial }).sessions.get(
          "/fixture/worktree",
        ) ?? [],
      );
      const store = RawStore.of(ledger.dir);
      const before = store.workers<StoredObservation, StoredSession>();
      const priorId = before.observations[0]?.id;
      const downgraded = before.sessions.map((row) => {
        const copy: StoredSession = { ...row, capture_version: 4 };
        Reflect.deleteProperty(copy, "token_split");
        return copy;
      });
      store.addWorkers([], downgraded, ledger.dir);

      const source = WorkerSessionSource.open(ledger);
      const rescanned =
        scanWorkerSessions(homes, () => "/fixture/worktree", { stored: () => source }).sessions.get(
          "/fixture/worktree",
        ) ?? [];
      expect(rescanned).toHaveLength(1);
      expect(source.capture(rescanned, { rewrite: rejectStoredRewrite })).toEqual({ observations: 0, sessions: 1 });
      const after = store.workers<StoredObservation, StoredSession>();
      expect(after.observations[0]?.id).toBe(priorId);
      expect(after.sessions[0]?.token_split).toEqual({
        input_uncached: 250,
        cache_read: 750,
        cache_write: host === "codex" ? null : 50,
        output: 120,
      });
      const reloaded = WorkerSessionSource.open(ledger);
      expect(scanWorkerSessions(homes, () => "/fixture/worktree", { stored: () => reloaded }).sessions.size).toBe(0);
      expect(reloaded.capture(rescanned, { rewrite: rejectStoredRewrite })).toEqual({ observations: 0, sessions: 0 });
    },
  );

  test.each(["grok", "droid"])("late %s counter metadata invalidates a cached session", (host) => {
    const home = scratch("ak-ws-late-counters-");
    const dir = join(home, "sessions", "fixture");
    const record = join(dir, host === "grok" ? "chat_history.jsonl" : "session.jsonl");
    const counters = join(dir, host === "grok" ? "summary.json" : "session.settings.json");
    const quiet = new Date(Date.now() - 2 * 3_600_000);
    const summary = { info: { id: "late", cwd: "/fixture/worktree" } };
    writeJsonl(
      record,
      host === "grok"
        ? [
            { type: "user", content: "work" },
            { type: "assistant", content: "done" },
          ]
        : [
            { type: "session_start", id: "late", cwd: "/fixture/worktree" },
            { type: "message", message: { role: "user", content: [{ type: "text", text: "work" }] } },
            { type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
          ],
    );
    utimesSync(record, quiet, quiet);
    if (host === "grok") {
      writeFileSync(counters, JSON.stringify(summary));
      utimesSync(counters, quiet, quiet);
    }
    const homes = {
      claude: [],
      codex: [],
      droid: host === "droid" ? [home] : [],
      grok: host === "grok" ? [home] : [],
      kimi: [],
    };
    const ledger = ensureMemoryLedger(join(home, "ledger"));
    const scan = (source: WorkerSessionSource) =>
      scanWorkerSessions(homes, () => "/fixture/worktree", { stored: () => source });
    let source = WorkerSessionSource.open(ledger);
    source.capture(scan(source).sessions.get("/fixture/worktree") ?? []);
    const original = source.observationsSince("", 0)[0];
    expect(original).toBeDefined();
    expect(scan(source).sessions.size).toBe(0);
    for (const input of [900, 1200]) {
      writeFileSync(
        counters,
        JSON.stringify({ ...summary, usage: { input_tokens: input, output_tokens: input / 10 } }),
      );
      const modified = new Date(quiet.getTime() + 2 * 3_600_000 + input);
      utimesSync(counters, modified, modified);
      source = WorkerSessionSource.open(ledger);
      const changed = scan(source).sessions.get("/fixture/worktree") ?? [];
      expect(changed).toHaveLength(1);
      expect(source.capture(changed)).toEqual({ observations: 0, sessions: 1 });
      expect(source.observationsSince("", 0)).toHaveLength(1);
      expect(source.observationsSince("", 0)[0]).toMatchObject({
        id: original?.id,
        tokens_in: input,
        tokens_out: input / 10,
        usage_basis: "raw_total",
      });
      expect(source.newTokensSince("", 0).tokens).toBe(input + input / 10);
      expect(scan(WorkerSessionSource.open(ledger)).sessions.size).toBe(0);
    }
  });

  test("shortened histories keep the native counters of newly appended incremental turns", () => {
    const home = scratch("ak-ws-shorter-usage-");
    const path = join(home, "session.jsonl");
    const capture = (indices: readonly number[]) =>
      requiredSession(
        parseDroidSession(
          writeJsonl(path, [
            { type: "session_start", id: "shorter", cwd: "/fixture/worktree" },
            ...indices.flatMap((i) => [
              { type: "message", message: { role: "user", content: [{ type: "text", text: `prompt ${i}` }] } },
              {
                type: "message",
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: `reply ${i}` }],
                  usage: { input_tokens: 100, output_tokens: 10 },
                },
              },
              { type: "agent_turn_outcome" },
            ]),
          ]),
        ),
      );
    const ledger = ensureMemoryLedger(join(home, "ledger"));
    const source = WorkerSessionSource.open(ledger);
    source.capture([capture([0, 1, 2, 3, 4, 5])]);
    const lastId = source.observationsSince("", 0).at(-1)?.id ?? 0;
    const shorter = capture([4, 5, 6]);
    expect(source.capture([shorter])).toEqual({ observations: 1, sessions: 1 });
    expect(source.observationsSince("", lastId)[0]).toMatchObject({
      tokens_in: 100,
      tokens_out: 10,
      usage_basis: "incremental",
    });
    expect(source.newTokensSince("", lastId).tokens).toBe(110);
    expect(source.newTokensSince("", 0).tokens).toBe(770);
    expect(source.capture([shorter])).toEqual({ observations: 0, sessions: 0 });
  });

  test("Droid counters belong only to their session sidecar", () => {
    const dir = scratch("ak-ws-owned-counters-");
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ usage: { input_tokens: 900, output_tokens: 90 } }));
    const paths = ["one", "two"].map((id) =>
      writeJsonl(join(dir, `${id}.jsonl`), [
        { type: "session_start", id, cwd: "/fixture/worktree" },
        { type: "message", message: { role: "user", content: [{ type: "text", text: "work" }] } },
        { type: "agent_turn_outcome" },
      ]),
    );
    for (const path of paths)
      expect(requiredSession(parseDroidSession(path)).observations[0]).toMatchObject({
        tokens_in: null,
        tokens_out: null,
        usage_basis: "estimated",
      });
    writeFileSync(join(dir, "one.settings.json"), JSON.stringify({ usage: { input_tokens: 700, output_tokens: 70 } }));
    expect(paths.map((path) => requiredSession(parseDroidSession(path)).tokens_in)).toEqual([700, undefined]);
  });
});

describe("failure classification", () => {
  test("only commands infer failures for every host", () => {
    for (const name of ["apply_patch", "Write", "Edit", "custom_tool"]) {
      for (const item of toolSessions(name, "M src/errors.ts\nerror budget warning")) {
        expect(item.observations[0]?.type).toBe("turn");
      }
    }
    for (const name of ["shell", "Execute", "exec_command"]) {
      for (const item of toolSessions(name, "2 tests failed")) expect(item.observations[0]?.type).toBe("error");
    }
  });
  test("read and search tools never fail on their output's wording", () => {
    for (const name of ["read_file", "Read", "Grep", "grep", "Glob", "LS"]) {
      const row = turnWith(name, "error: finding violation in schemas/finding.schema.json");
      expect(row?.type).toBe("turn");
      expect(row?.detail?.calls[0]?.failed).toBe(false);
    }
  });

  test("a command tool still fails on its wording and exit wrapper", () => {
    expect(turnWith("shell", "error: preview quota exceeded")?.type).toBe("error");
    expect(turnWith("bash", "3 tests failed")?.type).toBe("error");
    expect(turnWith("shell", "Process exited with code 2\nnothing")?.type).toBe("error");
  });

  test("recorded outcomes override output wording and command wrappers for every host", () => {
    for (const name of ["shell", "read_file"]) {
      for (const outcome of [{ is_error: false }, { isError: false }, { status: "success" }, { exit_code: 0 }]) {
        for (const item of toolSessions(
          name,
          "Process exited with code 2\nerror budget ok\n[Process exited with code 3]",
          outcome,
        )) {
          expect(item.observations[0]?.type).toBe("turn");
        }
      }
      for (const outcome of [{ is_error: true }, { isError: true }, { status: "error" }, { exit_code: 2 }]) {
        for (const item of toolSessions(
          name,
          "Process exited with code 0\nall fine\n[Process exited with code 0]",
          outcome,
        )) {
          expect(item.observations[0]?.type).toBe("error");
        }
      }
    }
  });

  test("read payloads cannot become exit statuses, while command wrappers retain their outcomes", () => {
    for (const name of ["read_file", "Grep", "Glob", "LS"]) {
      for (const content of [
        "Process exited with code 2\nsaved log",
        "Exit code: 2\nsaved log",
        "exit: 2\nsaved log",
        '[{"chunk_id":"a","wall_time_seconds":0.1,"exit_code":2}]',
        "saved log\n[Process exited with code 2]",
      ])
        for (const item of toolSessions(name, content)) {
          expect(item.observations[0]?.type).toBe("turn");
        }
    }
    for (const status of [0, 2]) {
      const items = toolSessions(
        "shell",
        `Process exited with code ${status}\nerror budget\n[Process exited with code ${status}]`,
      );
      for (const item of items) expect(item.observations[0]?.type).toBe(status === 0 ? "turn" : "error");
      const footer = toolSessions("Execute", `error budget\n[Process exited with code ${status}]`)[1];
      expect(footer?.observations[0]?.type).toBe(status === 0 ? "turn" : "error");
    }
  });

  test("empty unmatched outputs retain recorded success and failure", () => {
    for (const failed of [false, true]) {
      const path = writeRollout(scratch("ak-ws-empty-outcome-"), "empty-outcome", "/fixture/worktree", [
        codexMessage("user", "check"),
        {
          type: "response_item",
          payload: { type: "function_call_output", call_id: "unknown", output: "", is_error: failed },
        },
        CODEX_TASK_COMPLETE,
      ]);
      const observation = requiredSession(parseCodexSession(path)).observations[0];
      expect(observation?.type).toBe(failed ? "error" : "turn");
      expect(observation?.detail?.calls[0]).toMatchObject({ output: "[empty]", failed });
    }
  });

  test("JSON error fields in returned text are content, while host envelopes are failures", () => {
    for (const content of ['27: const sample = {"status": "error"};', '{"is_error":true}', '{"status":"error"}']) {
      for (const failed of [false, true]) {
        const codex = writeRollout(scratch("ak-ws-json-codex-"), "json", "/fixture/worktree", [
          codexMessage("user", "search"),
          { type: "response_item", payload: { type: "function_call", name: "grep", call_id: "a" } },
          {
            type: "response_item",
            payload: { type: "function_call_output", call_id: "a", output: content, is_error: failed },
          },
          CODEX_TASK_COMPLETE,
        ]);
        const droid = writeJsonl(join(scratch("ak-ws-json-droid-"), "session.jsonl"), [
          { type: "session_start", id: "json", cwd: "/fixture/worktree" },
          { type: "message", message: { role: "user", content: [{ type: "text", text: "search" }] } },
          { type: "message", message: { role: "assistant", content: [{ type: "tool_use", name: "Grep", id: "a" }] } },
          {
            type: "message",
            message: { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content, is_error: failed }] },
          },
          { type: "agent_turn_outcome" },
        ]);
        const grok = scratch("ak-ws-json-grok-");
        writeFileSync(join(grok, "summary.json"), JSON.stringify({ info: { id: "json", cwd: "/fixture/worktree" } }));
        writeJsonl(join(grok, "chat_history.jsonl"), [
          { type: "user", content: "search" },
          { type: "assistant", tool_calls: [{ id: "a", function: { name: "grep" } }] },
          { type: "tool_result", tool_call_id: "a", content, status: failed ? "error" : "success" },
          { type: "assistant", content: "done" },
        ]);
        const kimi = scratch("ak-ws-json-kimi-");
        writeFileSync(join(kimi, "state.json"), JSON.stringify({ id: "json", cwd: "/fixture/worktree" }));
        writeJsonl(join(kimi, "agents", "main", "wire.jsonl"), [
          kimiAppended({ role: "user", content: [{ type: "text", text: "search" }], origin: { kind: "user" } }),
          kimiAppended({ role: "assistant", content: [], toolCalls: [{ id: "a", name: "grep", arguments: "{}" }] }),
          {
            type: "agent.message.appended",
            message: { message: { role: "tool", toolCallId: "a", content, isError: failed } },
          },
          { type: "turn.ended" },
        ]);
        for (const session of [
          parseCodexSession(codex),
          parseDroidSession(droid),
          parseGrokSession(grok),
          parseKimiSession(kimi),
        ]) {
          expect(requiredSession(session).observations[0]?.type).toBe(failed ? "error" : "turn");
        }
      }
    }
  });
});

describe("tool-call pairing", () => {
  test("Codex outputs join the call their id names, out of order", () => {
    const path = writeRollout(scratch("ak-ws-pair-"), "pair", "/fixture/worktree", [
      codexMessage("user", "gather"),
      { type: "response_item", payload: { type: "custom_tool_call", call_id: "a", name: "shell", input: "first" } },
      {
        type: "response_item",
        payload: { type: "custom_tool_call", call_id: "b", name: "read_file", input: "second" },
      },
      {
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "b",
          output: [{ type: "input_text", text: "beta result" }],
        },
      },
      {
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "a",
          output: [{ type: "input_text", text: "alpha result" }],
        },
      },
      codexMessage("assistant", "done"),
      CODEX_TASK_COMPLETE,
    ]);
    const text = requiredSession(parseCodexSession(path)).observations[0]?.text ?? "";
    expect(text).toContain("shell first -> alpha result");
    expect(text).toContain("read_file second -> beta result");
  });

  test("an empty Codex output resolves its call instead of shifting the next output onto it", () => {
    const path = writeRollout(scratch("ak-ws-empty-"), "empty", "/fixture/worktree", [
      codexMessage("user", "gather"),
      { type: "response_item", payload: { type: "custom_tool_call", name: "shell", input: "first" } },
      { type: "response_item", payload: { type: "custom_tool_call", name: "shell", input: "second" } },
      {
        type: "response_item",
        payload: { type: "custom_tool_call_output", output: [{ type: "input_text", text: "" }] },
      },
      {
        type: "response_item",
        payload: { type: "custom_tool_call_output", output: [{ type: "input_text", text: "second result" }] },
      },
      codexMessage("assistant", "done"),
      CODEX_TASK_COMPLETE,
    ]);
    const text = requiredSession(parseCodexSession(path)).observations[0]?.text ?? "";
    expect(text).toContain("shell first -> [empty]");
    expect(text).toContain("shell second -> second result");
  });

  test("Grok and Kimi outputs join the call their id names", () => {
    const grokDir = join(scratch("ak-ws-grok-pair-"), "grok-session");
    mkdirSync(grokDir, { recursive: true });
    writeFileSync(
      join(grokDir, "summary.json"),
      JSON.stringify({
        info: { id: "grok-pair", cwd: "/fixture/worktree" },
        created_at: "2026-10-04T13:00:00.000Z",
        last_active_at: "2026-10-04T13:05:00.000Z",
      }),
    );
    writeJsonl(join(grokDir, "chat_history.jsonl"), [
      { type: "user", content: [{ type: "text", text: "gather" }] },
      {
        type: "assistant",
        content: "working",
        tool_calls: [
          { id: "g1", function: { name: "shell", arguments: "first" } },
          { id: "g2", function: { name: "read_file", arguments: "second" } },
        ],
      },
      { type: "tool_result", tool_call_id: "g2", content: "beta result" },
      { type: "tool_result", tool_call_id: "g1", content: "alpha result" },
      { type: "assistant", content: "done" },
    ]);
    const grokText = requiredSession(parseGrokSession(grokDir)).observations[0]?.text ?? "";
    expect(grokText).toContain("shell first -> alpha result");
    expect(grokText).toContain("read_file second -> beta result");

    const kimiDir = join(scratch("ak-ws-kimi-pair-"), "kimi-session");
    mkdirSync(join(kimiDir, "agents", "main"), { recursive: true });
    writeFileSync(join(kimiDir, "state.json"), JSON.stringify({ id: "kimi-pair", cwd: "/fixture/worktree" }));
    writeJsonl(join(kimiDir, "agents", "main", "wire.jsonl"), [
      kimiAppended({ role: "user", content: [{ type: "text", text: "gather" }], origin: { kind: "user" } }),
      kimiAppended({
        role: "assistant",
        content: [{ type: "text", text: "working" }],
        toolCalls: [
          { id: "k1", name: "shell", arguments: "first" },
          { id: "k2", name: "read_file", arguments: "second" },
        ],
      }),
      kimiAppended({ role: "tool", toolCallId: "k2", content: [{ type: "text", text: "beta result" }] }),
      kimiAppended({ role: "tool", toolCallId: "k1", content: [{ type: "text", text: "alpha result" }] }),
      kimiAppended({ role: "assistant", content: [{ type: "text", text: "done" }] }),
      { type: "turn.ended" },
    ]);
    const kimiText = requiredSession(parseKimiSession(kimiDir)).observations[0]?.text ?? "";
    expect(kimiText).toContain("shell first -> alpha result");
    expect(kimiText).toContain("read_file second -> beta result");
  });
});

describe("worktree placement", () => {
  test.each([false, true])("resolved worktree persistence never invokes foreground Git (gate: %s)", (gate) => {
    const { main, linked } = linkedRepo();
    const home = projectScratch();
    const include = join(home, "Documents", "git.inc");
    mkdirSync(dirname(include), { recursive: true });
    writeFileSync(include, "[user]\nname = fixture\n");
    const origin = "https://github.com/team/shop.git";
    appendFileSync(
      join(main, ".git", "config"),
      `\n[remote "origin"]\nurl = ${origin}\n[include]\npath = ${include}\n`,
    );
    const generated = gate ? gateFixture(home, origin) : null;
    if (generated !== null) appendFileSync(join(generated.common, "config"), `\n[include]\npath = ${include}\n`);
    const worktree = generated?.worktree ?? linked;
    const registry: Registry = { shop: { root: main, mem_project: "shop", last_seen: 1 } };
    const ctx = testContext({ cwd: worktree });
    const dry = testContext({ cwd: worktree });
    const git = spyOn(proc, "run").mockImplementation(() => {
      throw new Error("foreground Git invoked");
    });
    const read = spyOn(fs, "readFileSync");
    try {
      const dryConfig = { ...dry.config, dryRun: true };
      expect(workerRootResolver(registry, {}, { home, platform: "darwin", config: dryConfig })(worktree)).toBe(main);
      expect(readWorktrees(dryConfig)).toEqual({});
      expect(workerRootResolver(registry, {}, { home, platform: "darwin", config: ctx.config })(worktree)).toBe(main);
      expect(readWorktrees(ctx.config)).toEqual({ [worktree]: main });
      expect(git.mock.calls).toHaveLength(0);
      expect(read.mock.calls.some(([path]) => inProtectedFolder(String(path), home, "darwin"))).toBe(false);
      rmSync(worktree, { recursive: true });
      expect(workerRootResolver(registry, readWorktrees(ctx.config), { home, platform: "darwin" })(worktree)).toBe(
        main,
      );
    } finally {
      read.mockRestore();
      git.mockRestore();
    }
  });
  test("resolving a linked worktree persists it, so its sessions still place after it is removed", () => {
    const { main, linked } = linkedRepo();
    const registry: Registry = { registered: { root: main, mem_project: "registered", last_seen: 1 } };
    const ctx = testContext({ cwd: linked });
    const worktrees: Record<string, string> = {};
    const rootFor = workerRootResolver(registry, worktrees, {
      home: ctx.config.configDir,
      config: ctx.config,
    });
    withGitCeiling(dirname(linked), () => expect(rootFor(join(linked, "src"))).toBe(main));
    expect(readWorktrees(ctx.config)).toEqual({ [linked]: main });
    expect(worktrees).toEqual({ [linked]: main });

    rmSync(linked, { recursive: true });
    expect(workerRootResolver(registry, readWorktrees(ctx.config))(join(linked, "src"))).toBe(main);
  });

  test("with a config, resolving a linked worktree records it in the worktree record", () => {
    const { main, linked } = linkedRepo();
    const ctx = testContext({ cwd: linked });
    const registry: Registry = { registered: { root: main, mem_project: "registered", last_seen: 1 } };
    const rootFor = workerRootResolver(registry, {}, { home: ctx.config.configDir, config: ctx.config });
    withGitCeiling(dirname(linked), () => expect(rootFor(linked)).toBe(main));
    expect(readWorktrees(ctx.config)).toEqual({ [linked]: main });
  });

  test.each([false, true])("a no-mistakes worktree resolves origin through its common directory (bare: %s)", (bare) => {
    const base = scratch("ak-ws-nm-");
    const parent = join(base, "projects", "shop");
    const clone = join(base, ".no-mistakes", "repos", bare ? "abc123.git" : "abc123");
    const common = bare ? clone : join(clone, ".git");
    const worktree = join(base, ".no-mistakes", "worktrees", "gate-1");
    mkdirSync(parent, { recursive: true });
    expect(run(["git", "init", "-q"], { cwd: parent }).code).toBe(0);
    mkdirSync(dirname(clone), { recursive: true });
    expect(run(["git", "clone", "-q", ...(bare ? ["--bare"] : []), parent, clone]).code).toBe(0);
    for (const dir of [join(parent, ".git"), common]) {
      writeFileSync(
        join(dir, "config"),
        `[remote "upstream"]\n\turl = https://github.com/other/${dir === common ? "gate" : "parent"}.git\n${readFileSync(join(dir, "config"), "utf8")}\n[remote "origin"]\n\turl = https://github.com/owner/shop.git\n`,
      );
    }
    const administrative = join(common, "worktrees", "gate-1");
    mkdirSync(administrative, { recursive: true });
    writeFileSync(join(administrative, "commondir"), "../..\n");
    writeFileSync(join(administrative, "HEAD"), readFileSync(join(common, "HEAD"), "utf8"));
    writeFileSync(join(administrative, "gitdir"), `${join(worktree, ".git")}\n`);
    mkdirSync(join(worktree, "src"), { recursive: true });
    writeFileSync(join(worktree, ".git"), `gitdir: ${administrative}\n`);
    const registry: Registry = { shop: { root: parent, mem_project: "shop", last_seen: 1 } };
    const ctx = testContext();
    expect(workerRootResolver(registry, {}, { home: base, config: ctx.config })(join(worktree, "src"))).toBe(parent);
    rmSync(worktree, { recursive: true });
    expect(workerRootResolver(registry, readWorktrees(ctx.config), { home: base })(join(worktree, "src"))).toBe(parent);
  });

  test.each([
    ["https://git.company.example/team/shop.git", false],
    ["https://github.com/another/team/shop.git", false],
    ["ssh://git@github.com:2222/team/shop.git", false],
    ["https://github.com/Team/shop.git", false],
    ["/code/team/shop.git", false],
    ["git@github.com:team/shop.git", true],
    ["ssh://git@github.com:22/team/shop.git", true],
    ["https://GITHUB.com/team/shop.git/", true],
  ] as const)("origin matching preserves host and complete repository path: %s", (origin, matches) => {
    const base = projectScratch();
    const root = join(base, "registered");
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".git", "config"), '[remote "origin"]\nurl = https://github.com/team/shop.git\n');
    const { worktree } = gateFixture(base, origin);
    const registry: Registry = { shop: { root, mem_project: "shop", last_seen: 1 } };
    const worktrees: Record<string, string> = {};
    const rootFor = workerRootResolver(registry, worktrees, { home: base });
    expect(rootFor(worktree)).toBe(matches ? root : null);
    expect(worktrees).toEqual(matches ? { [worktree]: root } : {});
    rmSync(worktree, { recursive: true });
    expect(rootFor(worktree)).toBe(matches ? root : null);
  });

  test.each(["Documents", "Desktop", "Downloads"])(
    "origin matching skips protected registered configs in %s",
    (folder) => {
      const home = projectScratch();
      const root = join(home, folder, "shop");
      mkdirSync(join(root, ".git"), { recursive: true });
      writeFileSync(join(root, ".git", "config"), '[remote "origin"]\nurl = https://github.com/team/shop.git\n');
      const { worktree } = gateFixture(home, "git@github.com:team/shop.git");
      const registry: Registry = { shop: { root, mem_project: "shop", last_seen: 1 } };
      const worktrees: Record<string, string> = {};
      const rootFor = workerRootResolver(registry, worktrees, { home, platform: "darwin" });
      const read = spyOn(fs, "readFileSync");
      try {
        expect(rootFor(worktree)).toBe(PROTECTED_FOLDER);
        expect(rootFor(worktree)).toBe(PROTECTED_FOLDER);
        expect(read.mock.calls.length).toBeGreaterThan(0);
        expect(read.mock.calls.some(([path]) => inProtectedFolder(String(path), home, "darwin"))).toBe(false);
        expect(worktrees).toEqual({});
      } finally {
        read.mockRestore();
      }
      expect(workerRootResolver(registry, {}, { home, platform: "linux" })(worktree)).toBe(root);
      expect(workerRootResolver(registry, { [worktree]: root }, { home, platform: "darwin" })(worktree)).toBe(root);
    },
  );

  test.each(["root", "commondir", "common"])(
    "a protected candidate %s cannot hide a readable origin match",
    (target) => {
      for (const protectedFirst of [false, true]) {
        const home = projectScratch();
        const protectedRoot = target === "root" ? join(home, "Documents", "other") : join(home, "other");
        const common = target === "root" ? join(protectedRoot, ".git") : join(home, "Documents", "other.git");
        mkdirSync(common, { recursive: true });
        writeFileSync(join(common, "config"), '[remote "origin"]\nurl = https://github.com/team/other.git\n');
        if (target !== "root") {
          const administrative =
            target === "commondir" ? join(common, "worktrees", "other") : join(home, "metadata", "other");
          mkdirSync(administrative, { recursive: true });
          mkdirSync(protectedRoot, { recursive: true });
          writeFileSync(join(protectedRoot, ".git"), `gitdir: ${administrative}\n`);
          writeFileSync(join(administrative, "commondir"), `${common}\n`);
        }
        const root = join(home, "readable", "shop");
        mkdirSync(join(root, ".git"), { recursive: true });
        writeFileSync(join(root, ".git", "config"), '[remote "origin"]\nurl = https://github.com/team/shop.git\n');
        const protectedEntry = { root: protectedRoot, mem_project: "other", last_seen: 1 };
        const readableEntry = { root, mem_project: "shop", last_seen: 1 };
        const registry: Registry = protectedFirst
          ? { other: protectedEntry, shop: readableEntry }
          : { shop: readableEntry, other: protectedEntry };
        const first = gateFixture(join(home, "first"), "git@github.com:team/shop.git");
        const second = gateFixture(join(home, "second"), "https://github.com/team/shop.git");
        const worktrees: Record<string, string> = {};
        const rootFor = workerRootResolver(registry, worktrees, { home, platform: "darwin" });
        const read = spyOn(fs, "readFileSync");
        try {
          expect(rootFor(first.worktree)).toBe(root);
          expect(rootFor(second.worktree)).toBe(root);
          expect(read.mock.calls.length).toBeGreaterThan(0);
          expect(read.mock.calls.some(([path]) => inProtectedFolder(String(path), home, "darwin"))).toBe(false);
          expect(worktrees).toEqual({ [first.worktree]: root, [second.worktree]: root });
          rmSync(first.worktree, { recursive: true });
          expect(rootFor(first.worktree)).toBe(root);
        } finally {
          read.mockRestore();
        }
      }
    },
  );

  test.each(["commondir", "common"])("linked worktree discovery guards the resolved %s target", (target) => {
    const home = projectScratch();
    const root = join(home, "Documents", "shop");
    const common = join(root, ".git");
    const { worktree, administrative } = gateFixture(home, "https://github.com/team/shop.git");
    const gitdir = target === "commondir" ? join(common, "worktrees", "external") : administrative;
    mkdirSync(gitdir, { recursive: true });
    writeFileSync(join(gitdir, "commondir"), `${common}\n`);
    writeFileSync(join(worktree, ".git"), `gitdir: ${gitdir}\n`);
    const worktrees: Record<string, string> = {};
    const rootFor = workerRootResolver({ shop: { root, mem_project: "shop", last_seen: 1 } }, worktrees, {
      home,
      platform: "darwin",
    });
    const read = spyOn(fs, "readFileSync");
    try {
      expect(rootFor(worktree)).toBe(PROTECTED_FOLDER);
      expect(read.mock.calls.length).toBeGreaterThan(0);
      expect(read.mock.calls.some(([path]) => inProtectedFolder(String(path), home, "darwin"))).toBe(false);
      expect(worktrees).toEqual({});
    } finally {
      read.mockRestore();
    }
  });

  test("origin matching guards pointers in candidate registered worktrees", () => {
    const home = projectScratch();
    const root = join(home, "registered");
    const common = join(home, "Downloads", "shop.git");
    const administrative = join(common, "worktrees", "registered");
    mkdirSync(administrative, { recursive: true });
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, ".git"), `gitdir: ${administrative}\n`);
    writeFileSync(join(administrative, "commondir"), "../..\n");
    writeFileSync(join(common, "config"), '[remote "origin"]\nurl = https://github.com/team/shop.git\n');
    const { worktree } = gateFixture(home, "https://github.com/team/shop.git");
    const worktrees: Record<string, string> = {};
    const rootFor = workerRootResolver({ shop: { root, mem_project: "shop", last_seen: 1 } }, worktrees, {
      home,
      platform: "darwin",
    });
    const read = spyOn(fs, "readFileSync");
    try {
      expect(rootFor(worktree)).toBe(PROTECTED_FOLDER);
      expect(read.mock.calls.length).toBeGreaterThan(0);
      expect(read.mock.calls.some(([path]) => inProtectedFolder(String(path), home, "darwin"))).toBe(false);
      expect(worktrees).toEqual({});
    } finally {
      read.mockRestore();
    }
  });

  test("container names cannot place an unrecorded worktree", () => {
    const registry: Registry = {
      shop: { root: "/code/shop", mem_project: "shop", last_seen: 1 },
      admin: { root: "/code/shop-admin", mem_project: "shop-admin", last_seen: 1 },
    };
    const rootFor = workerRootResolver(registry, {}, { home: "/home/dev" });
    expect(rootFor("/Users/dev/orca/workspaces/shop/fix-cart/src")).toBeNull();
    expect(rootFor("/Users/dev/.treehouse/shop-admin-a1b2c3/src")).toBeNull();
    expect(rootFor("/Users/dev/.treehouse/blog-feature/shop/src")).toBeNull();
    expect(rootFor("/workspaces/shop/other-branch")).toBeNull();
    expect(rootFor("/elsewhere/shop")).toBeNull();
    const base = projectScratch();
    const live = join(base, ".treehouse", "shop-feature");
    mkdirSync(join(live, ".git"), { recursive: true });
    withGitCeiling(base, () => expect(rootFor(join(live, "shop", "src"))).toBeNull());
  });
});
