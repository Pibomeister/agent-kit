import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  BREAKER_FILE,
  breakerKey,
  breakerRows,
  openFailure,
  recordBreaker,
  suppressedSince,
} from "../../src/learn/core/breaker.ts";
import { loadConfig } from "../../src/learn/core/config.ts";
import { commandJudge, type JudgeTraceRow } from "../../src/learn/core/judge.ts";
import { readJsonl, SECRET_REDACTIONS_FILE } from "../../src/learn/core/store.ts";
import { scratch } from "./helpers.ts";

const CONTEXT = { loop: "memory", role: "reflector", project: "shop", runId: null } as const;
const cat = (...parts: string[]) => parts.join("");

/** A judge script that counts its runs in `runs` and then executes `body`. */
function firstRow(rows: JudgeTraceRow[]): JudgeTraceRow {
  const row = rows[0];
  if (row === undefined) throw new Error("no judge trace row");
  return row;
}

function fixture(body: string, env: Record<string, string> = {}) {
  const dir = scratch();
  const script = join(dir, "judge.sh");
  writeFileSync(script, `cat > /dev/null\necho x >> '${dir}/runs'\n${body}\n`);
  const config = loadConfig({ CLAUDE_CONFIG_DIR: join(dir, "config"), AK_LEARN_JUDGE: `sh ${script}`, ...env });
  return {
    config,
    judge: () => commandJudge(config),
    runs: () => (existsSync(join(dir, "runs")) ? readFileSync(join(dir, "runs"), "utf8").split("\n").length - 1 : 0),
    rows: () => readJsonl<JudgeTraceRow>(join(config.runtimeDir, "judge-calls.jsonl")),
  };
}

const IS_ERROR = `echo '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Credit balance is too low"}'; exit 1`;

describe("judge failure reasons", () => {
  test("an is_error envelope with an empty stderr records the envelope's reason and subtype", () => {
    const f = fixture(IS_ERROR);
    expect(f.judge()("prompt", CONTEXT)).toBeNull();
    const row = firstRow(f.rows());
    expect(row.stderr_tail).toBe("");
    expect(row.outcome).toBe("error");
    expect(row.error_class).toBe("reported");
    expect(row.error_reason).toBe("error_during_execution result");
    expect(row.error_reason).not.toContain("Credit balance is too low");
    expect(row.error_subtype).toBe("error_during_execution");
  });

  test("an exit 0 envelope that says is_error is a failure, not a success", () => {
    const f = fixture(`echo '{"is_error":true,"result":"{\\"memory\\":\\"m\\"}"}'`);
    expect(f.judge()("prompt", CONTEXT)).toBeNull();
    expect(f.rows().map((row) => [row.outcome, row.error_class])).toEqual([
      ["error", "reported"],
      ["error", "reported"],
    ]);
  });

  test("a token count of 401 in the envelope is not an auth failure; the host's words decide the class", () => {
    const f = fixture(`echo '{"is_error":true,"result":"model overloaded","usage":{"input_tokens":401}}'; exit 1`);
    expect(f.judge()("prompt", CONTEXT)).toBeNull();
    expect(firstRow(f.rows()).error_class).toBe("service");
    const auth = fixture(`echo '{"is_error":true,"result":"401 Unauthorized"}'; exit 1`);
    expect(auth.judge()("prompt", CONTEXT)).toBeNull();
    expect(firstRow(auth.rows()).error_class).toBe("auth");
  });

  test("a failure with no diagnostics is class unknown", () => {
    const f = fixture("exit 1");
    expect(f.judge()("prompt", CONTEXT)).toBeNull();
    expect(f.rows()[0]).toMatchObject({ outcome: "error", error_class: "unknown", error_reason: null });
  });

  test("a successful attempt carries no error fields", () => {
    const f = fixture(`echo '{"memory":"m"}'`);
    expect(f.judge()("prompt", CONTEXT)).toEqual({ memory: "m" });
    expect(f.rows()[0]).toMatchObject({ outcome: "ok", error_class: null, error_reason: null, error_subtype: null });
  });

  test("the reason is clipped to 300 characters and a credential in it is redacted", () => {
    const key = cat("sk-", "ant-", "api03-", "inventedKey_".repeat(4));
    const f = fixture(`echo 'error: ${"x".repeat(200)} ${key} ${"y".repeat(400)}' >&2; exit 1`);
    f.judge()("prompt", CONTEXT);
    const row = firstRow(f.rows());
    expect(row.error_reason?.length).toBe(300);
    expect(row.error_reason).toContain("[redacted:anthropic-key]");
    expect(readFileSync(join(f.config.runtimeDir, "judge-calls.jsonl"), "utf8")).not.toContain("inventedKey_");
    expect(readFileSync(join(f.config.runtimeDir, BREAKER_FILE), "utf8")).not.toContain("inventedKey_");
  });

  test("classification redaction is not attributed to the breaker file when no breaker row is written", () => {
    const token = cat("ghp_", "A".repeat(36));
    const f = fixture(`echo 'quota exhausted ${token}' >&2; exit 1`, { AK_LEARN_JUDGE_BREAKER_HOURS: "0" });
    expect(f.judge()("prompt", CONTEXT)).toBeNull();
    expect(existsSync(join(f.config.runtimeDir, BREAKER_FILE))).toBe(false);
    const redactions = readJsonl<{ file: string }>(join(f.config.runtimeDir, SECRET_REDACTIONS_FILE));
    expect(redactions.length).toBeGreaterThan(0);
    expect(redactions.every((row) => row.file !== BREAKER_FILE)).toBe(true);
    expect(redactions.some((row) => row.file === "judge-calls.jsonl")).toBe(true);
    expect(firstRow(f.rows()).error_reason).toContain("[redacted:github-token]");
  });

  test("an is_error result that is a fence or a JSON reply is not stored as the reason", () => {
    const fenceResult = ["```json", '{"memory":"PRIVATE_REPLY_827"}', "```"].join("\n");
    const fence = fixture(
      `printf '%s' '${JSON.stringify({ is_error: true, subtype: "error_during_execution", result: fenceResult })}'`,
    );
    expect(fence.judge()("prompt", CONTEXT)).toBeNull();
    expect(JSON.stringify(fence.rows())).not.toContain("PRIVATE_REPLY_827");
    expect(firstRow(fence.rows()).error_reason).toBe("error_during_execution");

    const prose = fixture(
      `printf '%s' '${JSON.stringify({
        is_error: true,
        subtype: "error_during_execution",
        result: "PRIVATE_REPLY_827 reflection in prose",
      })}'`,
    );
    expect(prose.judge()("prompt", CONTEXT)).toBeNull();
    expect(JSON.stringify(prose.rows())).not.toContain("PRIVATE_REPLY_827");
    expect(firstRow(prose.rows()).error_reason).toBe("error_during_execution");
  });
});

describe("judge circuit breaker", () => {
  test("three identical failing prompts run the judge for the first only and record two suppressions", () => {
    const f = fixture(IS_ERROR);
    for (let call = 0; call < 3; call += 1) expect(f.judge()("same prompt", CONTEXT)).toBeNull();
    // The first call keeps its one retry; the second and third start no process.
    expect(f.runs()).toBe(2);
    const events = breakerRows(f.config).map((row) => row.event);
    expect(events).toEqual(["failed", "suppressed", "suppressed"]);
    expect(breakerRows(f.config)[1]?.reason).toContain("error_during_execution");
    expect(suppressedSince(f.config)).toBe(2);
  });

  test("a different prompt or a different role is sent at once", () => {
    const f = fixture(IS_ERROR);
    f.judge()("prompt", CONTEXT);
    f.judge()("prompt, changed", CONTEXT);
    f.judge()("prompt", { ...CONTEXT, role: "pattern-maintainer" });
    expect(f.runs()).toBe(6);
  });

  test("the breaker state survives a new process: a judge in a second process still suppresses", async () => {
    const f = fixture(IS_ERROR);
    f.judge()("prompt", CONTEXT);
    expect(f.runs()).toBe(2);
    const dir = scratch();
    const child = join(dir, "child.ts");
    writeFileSync(
      child,
      [
        `import { loadConfig } from ${JSON.stringify(resolve(import.meta.dir, "../../src/learn/core/config.ts"))};`,
        `import { commandJudge } from ${JSON.stringify(resolve(import.meta.dir, "../../src/learn/core/judge.ts"))};`,
        `const config = loadConfig({ CLAUDE_CONFIG_DIR: ${JSON.stringify(resolve(f.config.configDir))}, AK_LEARN_JUDGE: ${JSON.stringify(f.config.judgeCommand.join(" "))} });`,
        `process.stdout.write(JSON.stringify(commandJudge(config)("prompt", ${JSON.stringify(CONTEXT)})));`,
      ].join("\n"),
    );
    const proc = Bun.spawn(["bun", child], { stdout: "pipe", stderr: "pipe" });
    expect(await proc.exited).toBe(0);
    expect(await new Response(proc.stdout).text()).toBe("null");
    // Oracle: the second process started no judge, and recorded its suppression in the shared file.
    expect(f.runs()).toBe(2);
    expect(breakerRows(f.config).map((row) => row.event)).toEqual(["failed", "suppressed"]);
  }, 30_000);

  test("a suppression expires after the window", () => {
    const f = fixture(IS_ERROR);
    f.judge()("prompt", CONTEXT);
    const key = breakerKey("reflector", "prompt");
    const hour = 3_600_000;
    expect(openFailure(f.config, key)).not.toBeNull();
    expect(openFailure(f.config, key, Date.now() + 6 * hour - 60_000)).not.toBeNull();
    expect(openFailure(f.config, key, Date.now() + 6 * hour + 60_000)).toBeNull();
    // Age the recorded failure past the window: the next call runs the judge again.
    const path = join(f.config.runtimeDir, BREAKER_FILE);
    const aged = new Date(Date.now() - 7 * hour).toISOString();
    writeFileSync(path, readFileSync(path, "utf8").replace(/"at":"[^"]+"/g, `"at":"${aged}"`));
    f.judge()("prompt", CONTEXT);
    expect(f.runs()).toBe(4);
  });

  test("a successful call clears the key", () => {
    const f = fixture(`echo '{"memory":"m"}'`);
    const key = breakerKey("reflector", "prompt");
    recordBreaker(f.config, key, "reflector", "failed", "unknown: no diagnostics", Date.now() - 1_000);
    expect(f.judge()("prompt", CONTEXT)).toBeNull();
    expect(f.runs()).toBe(0);
    recordBreaker(f.config, key, "reflector", "ok", null);
    expect(f.judge()("prompt", CONTEXT)).toEqual({ memory: "m" });
    expect(breakerRows(f.config).at(-1)).toMatchObject({ key, event: "ok" });
  });

  test("a declared unavailable reply neither trips nor clears the breaker", () => {
    const f = fixture(`echo '{"unavailable":"observation ids missing"}'`);
    f.judge()("prompt", CONTEXT);
    f.judge()("prompt", CONTEXT);
    expect(f.runs()).toBe(2);
    expect(breakerRows(f.config)).toEqual([]);
  });

  test("AK_LEARN_JUDGE_BREAKER_HOURS=0 turns the breaker off and writes no state", () => {
    const f = fixture(IS_ERROR, { AK_LEARN_JUDGE_BREAKER_HOURS: "0" });
    for (let call = 0; call < 3; call += 1) f.judge()("same prompt", CONTEXT);
    expect(f.runs()).toBe(6);
    expect(existsSync(join(f.config.runtimeDir, BREAKER_FILE))).toBe(false);
  });

  test("an open breaker suppresses the call instead of switching to a fallback command", () => {
    const fallbackDir = scratch();
    const fallback = join(fallbackDir, "fallback.sh");
    writeFileSync(fallback, `cat > /dev/null\necho x >> '${fallbackDir}/runs'\necho '{"memory":"m"}'\n`);
    const f = fixture(IS_ERROR, { AK_LEARN_JUDGE_FALLBACKS: JSON.stringify([`sh ${fallback}`]) });
    // A reported error is not a service failure, so the first call retries the primary and stops.
    expect(f.judge()("prompt", CONTEXT)).toBeNull();
    expect(f.judge()("prompt", CONTEXT)).toBeNull();
    expect(f.runs()).toBe(2);
    expect(existsSync(join(fallbackDir, "runs"))).toBe(false);
    expect(f.rows().map((row) => row.judge_index)).toEqual([0, 0]);
    expect(breakerRows(f.config).map((row) => row.event)).toEqual(["failed", "suppressed"]);
  });

  test("concurrent writers past the compaction size leave only whole, parseable lines", async () => {
    const dir = scratch();
    const configDir = join(dir, "config");
    const breaker = resolve(import.meta.dir, "../../src/learn/core/breaker.ts");
    const config = resolve(import.meta.dir, "../../src/learn/core/config.ts");
    const writer = join(dir, "writer.ts");
    writeFileSync(
      writer,
      [
        `import { recordBreaker } from ${JSON.stringify(breaker)};`,
        `import { loadConfig } from ${JSON.stringify(config)};`,
        `const config = loadConfig({ CLAUDE_CONFIG_DIR: ${JSON.stringify(configDir)} });`,
        `const id = process.argv[2];`,
        `for (let i = 0; i < 400; i += 1) recordBreaker(config, id + "-" + i, "reflector", i % 2 === 0 ? "failed" : "suppressed", "reported: " + "r".repeat(120));`,
      ].join("\n"),
    );
    const writers = Array.from({ length: 6 }, (_, index) =>
      Bun.spawn(["bun", writer, `w${index}`], { stdout: "ignore", stderr: "pipe" }),
    );
    const codes = await Promise.all(writers.map((process) => process.exited));
    expect(codes).toEqual([0, 0, 0, 0, 0, 0]);
    const loaded = loadConfig({ CLAUDE_CONFIG_DIR: configDir });
    const files = ["judge-breaker.1.jsonl", "judge-breaker.compacting.jsonl", BREAKER_FILE].flatMap((name) => {
      const path = join(loaded.runtimeDir, name);
      return existsSync(path) ? [path] : [];
    });
    // 6 x 400 rows of ~300 bytes cross the 256 KiB bound, so at least one writer compacted.
    expect(files).toContain(join(loaded.runtimeDir, "judge-breaker.1.jsonl"));
    let lines = 0;
    for (const path of files) {
      const text = readFileSync(path, "utf8");
      if (text !== "") expect(text.endsWith("\n")).toBe(true);
      for (const row of text.split("\n")) {
        if (row === "") continue;
        expect(() => {
          JSON.parse(row);
        }).not.toThrow();
        lines += 1;
      }
    }
    expect(breakerRows(loaded).length).toBe(lines);
    // Every key's failure survives compaction: no row a writer appended was lost.
    for (let index = 0; index < 6; index += 1)
      for (let row = 0; row < 400; row += 2) expect(openFailure(loaded, `w${index}-${row}`)).not.toBeNull();
  }, 60_000);
});
