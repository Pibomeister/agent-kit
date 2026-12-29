import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../src/learn/core/config.ts";
import { commandJudge, commandRuntime, type JudgeTraceRow } from "../../src/learn/core/judge.ts";
import { readJsonl } from "../../src/learn/core/store.ts";
import { exportReplayInput, replayReport } from "../../src/learn/work-report.ts";
import { scratch } from "./helpers.ts";

const CONTEXT = { loop: "memory", role: "reflector", project: "shop", runId: null } as const;

function fixture(primary: string, fallbacks = ['echo \'{"memory":"kept"}\'']) {
  const dir = scratch();
  const commands = [primary, ...fallbacks].map((body, index) => {
    const path = join(dir, `judge-${index}.sh`);
    writeFileSync(path, `cat > '${dir}/input-${index}'\n${body}\n`);
    return `sh ${path}`;
  });
  const config = loadConfig({
    CLAUDE_CONFIG_DIR: join(dir, "config"),
    AK_LEARN_JUDGE: commands[0],
    AK_LEARN_JUDGE_FALLBACKS: JSON.stringify(commands.slice(1)),
  });
  return {
    dir,
    config,
    judge: commandJudge(config),
    rows: () => readJsonl<JudgeTraceRow>(join(config.runtimeDir, "judge-calls.jsonl")),
  };
}

describe("judge fallback configuration", () => {
  test("ordered command strings use the primary command's splitting rules", () => {
    const env = { CLAUDE_CONFIG_DIR: join(scratch(), "config") };
    const config = loadConfig({ ...env, AK_LEARN_JUDGE_FALLBACKS: '["judge-a --json", "judge-b \'two words\'"]' });
    expect(config.judgeFallbackCommands).toEqual([
      ["judge-a", "--json"],
      ["judge-b", "two words"],
    ]);
    expect(loadConfig(env).judgeFallbackCommands).toEqual([]);
    expect(loadConfig({ ...env, AK_LEARN_JUDGE_FALLBACKS: " " }).judgeFallbackCommands).toEqual([]);
  });

  test.each(["bad json", "{}", "[null]", "[1]", "[[]]", '[""]', '[" "]', JSON.stringify(['""']), '["judge \'"]'])(
    "invalid fallback configuration fails closed: %s",
    (value) =>
      expect(() =>
        loadConfig({ CLAUDE_CONFIG_DIR: join(scratch(), "config"), AK_LEARN_JUDGE_FALLBACKS: value }),
      ).toThrow(),
  );
});

describe("judge continuity", () => {
  test("quota failure advances in order with the same prompt and traces the answering binding", () => {
    const f = fixture("echo 'quota exhausted' >&2; exit 1", [
      "echo 'service unavailable' >&2; exit 1",
      'echo \'{"result":"{\\"memory\\":\\"kept\\"}","is_error":false}\'',
    ]);
    expect(f.judge("same prompt", CONTEXT)).toEqual({ memory: "kept" });
    for (let index = 0; index < 3; index += 1) {
      expect(readFileSync(join(f.dir, `input-${index}`), "utf8")).toBe("same prompt");
    }
    const rows = f.rows();
    expect(rows.map((row) => row.outcome)).toEqual(["error", "error", "ok"]);
    expect(rows.map((row) => row.attempt)).toEqual([1, 2, 3]);
    expect(rows.map((row) => row.judge_index)).toEqual([0, 1, 2]);
    expect(rows[2]?.judge_command_sha256).toBe(
      createHash("sha256").update(JSON.stringify(f.config.judgeFallbackCommands[1])).digest("hex"),
    );
    expect(new Set(rows.map((row) => row.trace_id)).size).toBe(1);
    expect(new Set(rows.map((row) => row.span_id)).size).toBe(3);
  });

  test.each([
    "rate limit exceeded",
    "429",
    "HTTP 503",
    "overloaded",
    "insufficient_quota",
    "usage limit reached",
    "hit your limit",
    "rate_limit_error",
    "overloaded_error",
    "RESOURCE_EXHAUSTED",
    "quota_exceeded",
  ])("recognized quota or availability error advances: %s", (message) => {
    const f = fixture(`echo '${message}' >&2; exit 1`);
    expect(f.judge("prompt", CONTEXT)).toEqual({ memory: "kept" });
    expect(f.rows()).toHaveLength(2);
  });

  test("an availability failure retries the same binding when no fallback is configured", () => {
    const dir = scratch();
    const seen = join(dir, "seen");
    const f = fixture(
      `if [ ! -f '${seen}' ]; then echo x > '${seen}'; echo 'service unavailable' >&2; exit 1; fi\necho '{"memory":"kept"}'`,
      [],
    );
    expect(f.config.judgeFallbackCommands).toEqual([]);
    expect(f.judge("prompt", CONTEXT)).toEqual({ memory: "kept" });
    const rows = f.rows();
    expect(rows.map((row) => row.outcome)).toEqual(["error", "ok"]);
    expect(rows.map((row) => row.judge_index)).toEqual([0, 0]);
    expect(rows.map((row) => row.attempt)).toEqual([1, 2]);
    expect(existsSync(join(dir, "input-1"))).toBe(false);
  });

  test.each([
    ["daily cap 24 reached", "quota"],
    ["socket hang up", "transient"],
  ])("policy failure %s advances without retrying the primary", (message, cause) => {
    const f = fixture(`echo '{"error":{"message":"${message}"}}'; exit 1`);
    expect(f.judge("prompt", CONTEXT)).toEqual({ memory: "kept" });
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 1]);
    expect(f.rows()[0]).toMatchObject({ error_class: "service", cause });
  });

  test.each(["", ">&2"])("binding holds clip the summary but honor a later retry time: %s", (redirect) => {
    const message = `quota ${"x".repeat(400)} retry after 120 s`;
    const f = fixture(`echo '${message}' ${redirect}; exit 1`, []);
    const runtime = commandRuntime({ ...f.config, judgePolicy: { ...f.config.judgePolicy, mode: "enforce" } });
    expect(runtime.judgeFn("prompt", CONTEXT)).toBeNull();
    const hold = runtime
      .store()
      ?.holds()
      .find((row) => row.scope === "binding");
    if (!hold) throw new Error("missing quota hold");
    expect(hold.original_failure).toBe(`quota: ${message.slice(0, 300)}`);
    expect(hold.next_retry_at).toBe(hold.failed_at + 120_000);
    const next = runtime.begin("next prompt", CONTEXT, { ledgerScope: "shop", gateVersion: "legacy" });
    expect(next.execution).toMatchObject({ kind: "deferred", original_failure: hold.original_failure });
    expect(f.rows()).toHaveLength(2);
  });

  test("exit 75 declares the binding unavailable and advances to the fallback", () => {
    const f = fixture("echo 'daily cap 24 reached' >&2; exit 75");
    expect(f.judge("prompt", CONTEXT)).toEqual({ memory: "kept" });
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 1]);
    expect(f.rows().map((row) => row.error_class)).toEqual(["service", null]);
  });

  test("exit 75 advances even when it says nothing about why", () => {
    const f = fixture("exit 75");
    expect(f.judge("prompt", CONTEXT)).toEqual({ memory: "kept" });
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 1]);
  });

  test.each([
    '{"error":{"code":"rate_limit_error","message":"quota exhausted"}}',
    '{"error":{"code":"rate_limit_error"}}',
    '{"error":"quota exhausted"}',
    '{"message":"service unavailable"}',
    '{"error":{"status":503}}',
    '{"error":{"errors":[{"message":"Rate limit exceeded","status":429}]}}',
    '{"errors":[{"status_code":503}]}',
    '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["Rate limit exceeded"]}',
  ])("a failed wrapper's diagnostic advances to the fallback: %s", (diagnostic) => {
    const f = fixture(`echo '${diagnostic}'; exit 1`);
    expect(f.judge("prompt", CONTEXT)).toEqual({ memory: "kept" });
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 1]);
    expect(f.rows().map((row) => row.error_class)).toEqual(["service", null]);
  });

  test.each([
    `echo '{"error":{"code":"rate_limit_error","message":"retry after 120 s"}}'; exit 1`,
    `echo '{"error":{"code":"rate_limit_error","message":"retry after 120 s"}}' >&2; exit 1`,
    `echo '{"is_error":true,"errors":["Rate limit exceeded","retry after 120 s"]}'`,
    `echo '{"error":{"errors":["Rate limit exceeded","retry after 120 s"]}}' >&2; exit 1`,
    `echo '{"errors":[{"code":"rate_limit_error","message":"retry after 120 s"}]}' >&2; exit 1`,
    `echo '{"is_error":true,"error":{"errors":[{"status":429,"result":"retry after 120 s"}]}}'`,
  ])("enforce honors a wrapper quota reset across prompts: %s", (body) => {
    const f = fixture(body);
    const runtime = commandRuntime({ ...f.config, judgePolicy: { ...f.config.judgePolicy, mode: "enforce" } });
    expect(runtime.judgeFn("prompt", CONTEXT)).toEqual({ memory: "kept" });
    expect(f.rows()[0]?.error_reason).toContain("retry after 120 s");
    const hold = runtime
      .store()
      ?.holds()
      .find((row) => row.scope === "binding");
    if (!hold) throw new Error("missing quota hold");
    expect(hold.cause).toBe("quota");
    expect(hold.next_retry_at).toBe(hold.failed_at + 120_000);
    expect(runtime.judgeFn("next prompt", CONTEXT)).toEqual({ memory: "kept" });
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 1, 1]);
  });

  test.each(["", ">&2"])("wrapper usage counts do not advance the binding: %s", (redirect) => {
    const diagnostic =
      '{"error":{"message":"bad request","errors":[{"usage":{"input_tokens":429}}]},"usage":{"input_tokens":429}}';
    const f = fixture(`echo '${diagnostic}' ${redirect}; exit 1`);
    const judge = commandJudge({ ...f.config, judgePolicy: { ...f.config.judgePolicy, mode: "enforce" } });
    expect(judge("prompt", CONTEXT)).toBeNull();
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 0]);
    for (const row of f.rows()) expect(row.error_class).not.toBe("service");
    expect(f.rows().map((row) => row.cause)).toEqual(["unknown", "unknown"]);
    expect(judge("next prompt", CONTEXT)).toBeNull();
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 0, 0, 0]);
  });

  test.each(["", ">&2"])("mixed diagnostic records exclude usage and retain real failures: %s", (redirect) => {
    const bad = fixture(
      `{ echo warning; echo '{"error":"bad request","usage":{"input_tokens":429}}'; } ${redirect}; exit 1`,
    );
    const judge = commandJudge({ ...bad.config, judgePolicy: { ...bad.config.judgePolicy, mode: "enforce" } });
    expect(judge("first", CONTEXT)).toBeNull();
    expect(judge("second", CONTEXT)).toBeNull();
    expect(bad.rows().map((row) => row.judge_index)).toEqual([0, 0, 0, 0]);
    expect(bad.rows()[0]).toMatchObject({ cause: "unknown", error_class: "reported" });
    const capped = fixture(
      `{ echo '{"error":{"status":429},"usage":{"input_tokens":401}}'; echo warning; } ${redirect}; exit 1`,
    );
    expect(capped.judge("first", CONTEXT)).toEqual({ memory: "kept" });
    expect(capped.rows().map((row) => row.judge_index)).toEqual([0, 1]);
    expect(capped.rows()[0]?.cause).toBe("quota");
  });

  test.each(["", ">&2"])("mixed multiline errors advance and preserve retry hints: %s", (redirect) => {
    const error = JSON.stringify(
      {
        error: { message: 'warning } "{" retry after 1m30s', status: 429 },
        usage: { input_tokens: 401 },
      },
      null,
      2,
    );
    const f = fixture(`{ echo warning; printf '%s\\n' '${error}'; echo done; } ${redirect}; exit 1`);
    const runtime = commandRuntime({ ...f.config, judgePolicy: { ...f.config.judgePolicy, mode: "enforce" } });
    expect(runtime.judgeFn("first", CONTEXT)).toEqual({ memory: "kept" });
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 1]);
    expect(f.rows()[0]).toMatchObject({ cause: "quota", error_class: "service", retry_hint: "retry after 90 s" });
    const hold = runtime
      .store()
      ?.holds()
      .find((row) => row.scope === "binding");
    if (!hold) throw new Error("missing quota hold");
    expect(hold.next_retry_at).toBe(hold.failed_at + 90_000);
    expect(exportReplayInput(f.config, () => "shop", 0, Date.now()).attempts[0]?.hint).toBe("retry after 90 s");
  });

  test("mixed multiline usage stays out of diagnostics", () => {
    const f = fixture(`echo warning
echo '{
  "error": "bad request",
  "usage": {"input_tokens": 429}
}'
exit 1`);
    expect(f.judge("first", CONTEXT)).toBeNull();
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 0]);
    expect(f.rows()[0]).toMatchObject({ cause: "unknown", error_reason: "bad request" });
  });

  test("a status inside an unfinished reply advances without storing the reply", () => {
    const f = fixture(`echo '{
  "memory": "private reflection",
  "error": {"status": 429}'
exit 1`);
    expect(f.judge("first", CONTEXT)).toEqual({ memory: "kept" });
    expect(f.rows()[0]).toMatchObject({ cause: "quota", error_reason: "exit 1" });
    expect(JSON.stringify(f.rows())).not.toContain("private reflection");
  });

  test.each([
    ["stdout", "exit 75", 'warning\n{"is_error":false,"result":"PRIVATE_REPLY_827"}'],
    ["stderr", "exit 75", '{"error":{"errors":[{"is_error":false,"result":"PRIVATE_REPLY_827"}]}}'],
    ["stdout", "exit 75", '{"result":"PRIVATE_REPLY_827"}'],
    ["stdout", "exit 75", 'PRIVATE_REPLY_827\n{"memory":"unfinished'],
    ["stderr", "exec sleep 10", 'warning\nPRIVATE_REPLY_827\n{"memory":"unfinished'],
    ["stderr", "exec sleep 10", '{"is_error":false,"result":"PRIVATE_REPLY_827"}'],
  ])("private reply stays out of failure records on %s with %s (%#)", (stream, end, reply) => {
    const body = `printf '%s' '${reply}' ${stream === "stderr" ? ">&2" : ""}; ${end}`;
    const legacy = fixture(body, []);
    // Only the sleeping judge may time out; a loaded machine can take longer than that to start a shell.
    const options = { traceFull: false, judgeTimeoutMs: end === "exit 75" ? 20_000 : 500 };
    expect(commandJudge({ ...legacy.config, ...options })("legacy", CONTEXT)).toBeNull();
    const breaker = readFileSync(join(legacy.config.runtimeDir, "judge-breaker.jsonl"), "utf8");
    const f = fixture(body, []);
    const runtime = commandRuntime({
      ...f.config,
      ...options,
      judgePolicy: { ...f.config.judgePolicy, mode: "enforce" },
    });
    expect(runtime.judgeFn("enforced", CONTEXT)).toBeNull();
    const hold = runtime
      .store()
      ?.holds()
      .find((row) => row.scope === "binding");
    expect(hold?.cause).toBe(end === "exit 75" ? "quota" : "timeout");
    for (const rows of [legacy.rows(), f.rows()]) {
      expect(rows.length).toBeGreaterThan(0);
      expect(JSON.stringify(rows)).not.toContain("PRIVATE_REPLY_827");
    }
    expect(breaker).not.toContain("PRIVATE_REPLY_827");
    expect(JSON.stringify(hold)).not.toContain("PRIVATE_REPLY_827");
  });

  test("private reply on stderr stays out of successful fallback metadata", () => {
    const f = fixture(
      `echo 'warning'; echo '{"is_error":false,"result":"PRIVATE_REPLY_827"}'
echo '{"error":"quota exhausted"}' >&2; exit 1`,
      [`echo 'PRIVATE_REPLY_827' >&2; echo '{"memory":"kept"}'`],
    );
    expect(f.judge("first", CONTEXT)).toEqual({ memory: "kept" });
    expect(f.rows()[0]?.error_reason).toBe("quota exhausted");
    expect(JSON.stringify(f.rows())).not.toContain("PRIVATE_REPLY_827");
  });

  test("partial stdout stays out of metadata, breaker records and binding holds", () => {
    const body = `printf '%s' '{"memory":"private reflection'`;
    const failed = fixture(`${body}; exit 1`, []);
    expect(failed.judge("first", CONTEXT)).toBeNull();
    expect(failed.rows()[0]?.error_reason).toBe("exit 1");
    expect(readFileSync(join(failed.config.runtimeDir, "judge-breaker.jsonl"), "utf8")).not.toContain(
      "private reflection",
    );
    const slow = fixture(`${body}; exec sleep 10`, []);
    const runtime = commandRuntime({
      ...slow.config,
      judgeTimeoutMs: 500,
      judgePolicy: { ...slow.config.judgePolicy, mode: "enforce" },
    });
    expect(runtime.judgeFn("first", CONTEXT)).toBeNull();
    expect(slow.rows()[0]).toMatchObject({ error_class: "timeout", error_reason: null });
    expect(JSON.stringify(slow.rows())).not.toContain("private reflection");
    const hold = runtime
      .store()
      ?.holds()
      .find((row) => row.scope === "binding");
    expect(hold?.original_failure).toBe("timeout: no diagnostics");
  });

  test.each(["", "x".repeat(350)])("replay keeps a unitless reset before clipping at offset %#", (prefix) => {
    const f = fixture(`echo '{"error":{"code":"rate_limit_error","message":"${prefix} Retry-After: 120"}}'; exit 1`);
    expect(f.judge("first", CONTEXT)).toEqual({ memory: "kept" });
    writeFileSync(join(f.dir, "judge-0.sh"), `echo '{"memory":"primary"}'`);
    expect(f.judge("second", CONTEXT)).toEqual({ memory: "primary" });
    const exported = exportReplayInput(f.config, () => "shop", 0, Date.now());
    expect(exported.attempts[0]?.hint).toBe("retry after 120 s");
    const attempts = exported.attempts.map((attempt, index) =>
      index === 2 ? { ...attempt, at: new Date(Date.parse(attempt.at) + 180_000).toISOString() } : attempt,
    );
    const input = { ...exported, attempts };
    expect(replayReport(input, JSON.stringify(input)).policies.enforce).toMatchObject({ replies: 2 });
  });

  test("numbers inside a JSON reply do not read as an availability failure", () => {
    const f = fixture(
      `echo '{"is_error":true,"result":"bad request","errors":[{"usage":503}],"duration_ms":503,"usage":{"input_tokens":429}}'`,
    );
    expect(f.judge("prompt", CONTEXT)).toBeNull();
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 0]);
    expect(existsSync(join(f.dir, "input-1"))).toBe(false);
  });

  test.each([
    ["a stray brace before the error", 'note "{" then {"error":{"status":429,"message":"rate limit"}}', "quota"],
    ["a brace in a warning line", "warn { oops\nHTTP 429 rate limit exceeded", "quota"],
    ["unfinished JSON before the error", '{"memory":"private"\n{"error":{"status":429,"message":"slow"}}', "quota"],
    ["an unfinished string before the error", '{"memory":"private\nHTTP 429 rate limit exceeded', "quota"],
    ["an error object cut short", '{"type":"error","error":{"status":429,"message":"rate li', "quota"],
    ["an error object that is not valid JSON", '{"error":{"status":429},}', "quota"],
    ["a string errors field", '{"errors":"Rate limit exceeded"}', "quota"],
    ["an object errors field", '{"errors":{"message":"Rate limit exceeded"}}', "quota"],
    ["a numeric error field", '{"error":429}', "quota"],
    ["a numeric errors entry", '{"errors":[429]}', "quota"],
    ["an array error field", '{"error":[{"status":429}]}', "quota"],
    ["a camel-case status", '{"statusCode":503}', "transient"],
    ["a detail field", '{"detail":"Rate limit exceeded"}', "quota"],
    ["a nested cause", '{"error":{"cause":{"code":"ECONNREFUSED"}}}', "transient"],
    ["a nested response status", '{"response":{"status":429}}', "quota"],
    ["availability and auth words", '{"error":{"status":503,"message":"authentication service unavailable"}}', "auth"],
  ] as const)("an availability failure advances whatever its shape: %s", (_name, output, cause) => {
    for (const redirect of ["", ">&2"]) {
      const f = fixture(`printf '%s' '${output}' ${redirect}; exit 1`);
      expect(f.judge("prompt", CONTEXT)).toEqual({ memory: "kept" });
      expect(f.rows().map((row) => row.judge_index)).toEqual([0, 1]);
      expect(f.rows()[0]?.cause).toBe(cause);
      expect(JSON.stringify(f.rows())).not.toContain("private");
    }
  });

  test.each(["", ">&2"])("a successful envelope's prose is not a diagnostic: %s", (redirect) => {
    const reply = '{"subtype":"success","is_error":false,"result":"rate limit, retry after 120 s, 401 unauthorized"}';
    const f = fixture(`echo '${reply}' ${redirect}; exit 1`);
    expect(f.judge("prompt", CONTEXT)).toBeNull();
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 0]);
    expect(f.rows()[0]).toMatchObject({ cause: "unknown", retry_hint: "" });
  });

  test("an is_error envelope is a failure even when its subtype says success", () => {
    const f = fixture(
      `echo '{"type":"result","subtype":"success","is_error":true,"result":"usage limit reached, retry after 120 s"}'`,
    );
    expect(f.judge("prompt", CONTEXT)).toEqual({ memory: "kept" });
    expect(f.rows()[0]).toMatchObject({ error_class: "service", cause: "quota", retry_hint: "retry after 120 s" });
  });

  test.each([
    `{"memory":"PRIVATE_REPLY_827 {quota PRIVATE_REPLY_827`,
    `{"memory":"use {} quota PRIVATE_REPLY_827`,
    `error: {"memory":"PRIVATE_REPLY_827`,
    `{"lessons":[{"error":"PRIVATE_REPLY_827"},{"type":"error","message":"PRIVATE_REPLY_827"},{"text":"cut`,
    `{\n  "memory": "PRIVATE_REPLY_827: handle ENOENT in loader"`,
    `{"message":"PRIVATE_REPLY_827: handle ENOENT","memory":"kept"}`,
  ])("an unfinished reply is read for the decision but never stored: %s", (output) => {
    for (const redirect of ["", ">&2"]) {
      const f = fixture(`printf '%s' '${output}' ${redirect}; exit 75`, []);
      const runtime = commandRuntime({
        ...f.config,
        traceFull: false,
        judgePolicy: { ...f.config.judgePolicy, mode: "enforce" },
      });
      expect(runtime.judgeFn("prompt", CONTEXT)).toBeNull();
      expect(JSON.stringify(f.rows())).not.toContain("PRIVATE_REPLY_827");
      expect(JSON.stringify(runtime.store()?.holds())).not.toContain("PRIVATE_REPLY_827");
      const legacy = fixture(`printf '%s' '${output}' ${redirect}; exit 75`, []);
      expect(commandJudge({ ...legacy.config, traceFull: false })("prompt", CONTEXT)).toBeNull();
      expect(readFileSync(join(legacy.config.runtimeDir, "judge-breaker.jsonl"), "utf8")).not.toContain(
        "PRIVATE_REPLY_827",
      );
    }
  });

  test("a stream of open braces is read in bounded time and still advances", () => {
    const f = fixture(`awk 'BEGIN { for (i = 0; i < 300000; i++) printf "{ " }'; echo; echo 'HTTP 429'; exit 1`);
    const started = performance.now();
    expect(f.judge("prompt", CONTEXT)).toEqual({ memory: "kept" });
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(f.rows()[0]?.cause).toBe("quota");
  });

  test("measurements in any record do not read as an availability failure", () => {
    const f = fixture(
      `echo '{"error":"bad request","errors":429,"usage":{"input_tokens":429},"retry_count":503,"detail":{"n":504}}'; exit 1`,
    );
    expect(f.judge("prompt", CONTEXT)).toBeNull();
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 0]);
  });

  test("an error envelope with exit zero is a failure, never a usable judgement", () => {
    const f = fixture('echo \'{"is_error":true,"result":"quota exhausted"}\'');
    expect(f.judge("prompt", CONTEXT)).toEqual({ memory: "kept" });
    expect(f.rows().map((row) => row.outcome)).toEqual(["error", "ok"]);
  });

  test("a missing primary executable advances", () => {
    const f = fixture("exit 0");
    f.config.judgeCommand = [join(f.dir, "missing-judge")];
    expect(f.judge("prompt", CONTEXT)).toEqual({ memory: "kept" });
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 1]);
    const failed = f.rows()[0];
    if (failed === undefined) throw new Error("missing failed judge row");
    expect(failed.exit_code).toBe(127);
    expect(failed.stderr_tail).toMatch(/ENOENT|not found|spawnSync/i);
    expect(failed.error_reason).toMatch(/ENOENT|not found|spawnSync/i);
    expect(failed.error_reason).not.toBe("exit 127");
  });

  test("a later error object after a colon is stored when an earlier brace was not an open reply", () => {
    const f = fixture(`printf '%s' '{not json}\nerror: {"error":{"status":429,"message":"rate limit"}}'; exit 1`);
    expect(f.judge("prompt", CONTEXT)).toEqual({ memory: "kept" });
    expect(f.rows()[0]?.cause).toBe("quota");
    expect(f.rows()[0]?.error_reason).toContain("rate limit");
  });

  test.each([
    [401, "quota exceeded, retry after 401 s", ">&2"],
    [403, "quota exceeded, retry after 403 s", ">&2"],
    [401, '{"error":{"status":429,"message":"Rate limit exceeded. Please try again in 401 seconds."}}', ">&2"],
    [403, '{"error":{"status":429,"message":"Rate limit exceeded. Please try again in 403 seconds."}}', ""],
    [403, '{"status_code":429,"message":"Retry in 403 seconds."}', ""],
    [0.5, "HTTP 429. Please try again in 0.5 seconds", ""],
    [90, "HTTP 429. Retry after 1.5 minutes", ">&2"],
    [5400, "HTTP 429. Retry-After: 1.5 hours", ""],
    [90, "HTTP 429. Please try again in 1m30s", ""],
    [120, "HTTP 429. Retry after 2-minutes", ">&2"],
    [3705, "HTTP 429. Retry after 1h 1m 45s", ""],
  ] as const)("quota delay of %i seconds advances and sets the binding reset: %s", (seconds, message, redirect) => {
    const f = fixture(`echo '${message}' ${redirect}; exit 1`);
    const runtime = commandRuntime({ ...f.config, judgePolicy: { ...f.config.judgePolicy, mode: "enforce" } });
    const failures: unknown[] = [];
    const reply = runtime.judgeFn("prompt", { ...CONTEXT, onProcessResult: (failure) => failures.push(failure) });
    expect(reply).toEqual({ memory: "kept" });
    expect(failures).toEqual([null, null]);
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 1]);
    expect(f.rows()[0]).toMatchObject({ error_class: "service", cause: "quota" });
    const hold = runtime
      .store()
      ?.holds()
      .find((row) => row.scope === "binding");
    if (!hold) throw new Error("missing quota hold");
    expect(hold.cause).toBe("quota");
    expect(hold.next_retry_at).toBe(hold.failed_at + seconds * 1000);
  });

  test.each([401, 403])("HTTP %i remains an authentication failure alongside a retry delay", (status) => {
    const f = fixture(`echo '{"error":{"status":${status},"message":"Retry-After: 429"}}'; exit 1`);
    const failures: unknown[] = [];
    expect(f.judge("prompt", { ...CONTEXT, onProcessResult: (failure) => failures.push(failure) })).toBeNull();
    expect(failures).toEqual(["auth", "auth"]);
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 0]);
    expect(f.rows()[0]).toMatchObject({ error_class: "auth", cause: "auth" });
  });

  test.each([429, 503])("a Retry-After value of %i alone does not advance", (seconds) => {
    const f = fixture(`echo '{"error":"Retry-After: ${seconds}"}'; exit 1`);
    expect(f.judge("prompt", CONTEXT)).toBeNull();
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 0]);
    expect(f.rows()[0]?.cause).toBe("unknown");
  });

  test.each([401, 403, 429, 502, 503, 504, 529])("a duration of %i seconds alone is not a status", (seconds) => {
    const f = fixture(`echo 'operation lasted ${seconds} seconds'; exit 1`);
    expect(f.judge("prompt", CONTEXT)).toBeNull();
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 0]);
    expect(f.rows()[0]).toMatchObject({ cause: "unknown", error_class: "reported" });
  });

  test("an authentication error envelope preserves failure reporting and does not advance", () => {
    const f = fixture('echo \'{"is_error":true,"result":"Unauthorized"}\'');
    const failures: unknown[] = [];
    expect(f.judge("prompt", { ...CONTEXT, onProcessResult: (failure) => failures.push(failure) })).toBeNull();
    expect(failures).toEqual(["auth", "auth"]);
    expect(existsSync(join(f.dir, "input-1"))).toBe(false);
  });

  test("timeout advances and a successful fallback clears the process failure", () => {
    const f = fixture("exec sleep 10");
    f.config.judgeTimeoutMs = 1_000;
    const failures: unknown[] = [];
    expect(f.judge("prompt", { ...CONTEXT, onProcessResult: (failure) => failures.push(failure) })).toEqual({
      memory: "kept",
    });
    expect(failures).toEqual(["timeout", null]);
    expect(f.rows().map((row) => row.timed_out)).toEqual([true, false]);
  });

  test("exhausted candidates return null and the next call starts at the primary again", () => {
    const f = fixture("echo 'quota exhausted' >&2; exit 1", ["echo 'service unavailable' >&2; exit 1"]);
    expect(f.judge("prompt", CONTEXT)).toBeNull();
    // A different prompt: the breaker would hold back a resend of the one that just failed.
    expect(f.judge("prompt 2", CONTEXT)).toBeNull();
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 1, 0, 1]);
  });

  test.each([
    ['echo \'{"memory":"quota exhausted in observed work"}\'', 1],
    ['echo \'{"unavailable":"observation ids missing"}\'', 1],
    ["echo 'malformed reply'", 2],
    ["echo 'Unauthorized' >&2; exit 1", 2],
    ["echo 'bad request' >&2; exit 1", 2],
    ['echo \'{"is_error":true,"result":"invalid request"}\'', 2],
  ] as const)("non-availability replies retain their retry rules: %s", (body, attempts) => {
    const f = fixture(body);
    expect(f.judge("prompt", CONTEXT)).toEqual(
      body.includes("observed work") ? { memory: "quota exhausted in observed work" } : null,
    );
    expect(f.rows()).toHaveLength(attempts);
    expect(existsSync(join(f.dir, "input-1"))).toBe(false);
  });

  test("subscription-only mode never runs an unverified alternative command", () => {
    const f = fixture("echo 'quota exhausted' >&2; exit 1");
    expect(commandJudge(f.config, { subscriptionOnly: true })("prompt", CONTEXT)).toEqual({
      unavailable: "a subscription-only judge must be the claude command, not sh",
    });
    expect(existsSync(join(f.dir, "input-0"))).toBe(false);
    expect(existsSync(join(f.dir, "input-1"))).toBe(false);
  });

  test("subscription-only fallback keeps the host restriction after a verified host fails", () => {
    const f = fixture("exit 0");
    const primary = join(f.dir, "claude");
    writeFileSync(primary, "#!/bin/sh\ncat > /dev/null\necho 'quota exhausted' >&2\nexit 1\n", { mode: 0o755 });
    f.config.judgeCommand = [primary];
    expect(commandJudge(f.config, { subscriptionOnly: true })("prompt", CONTEXT)).toEqual({
      unavailable: "a subscription-only judge must be the claude command, not sh",
    });
    expect(f.rows().map((row) => row.judge_index)).toEqual([0]);
    expect(existsSync(join(f.dir, "input-1"))).toBe(false);
  });
});
