/**
 * Binding fixtures (AK-EFF-09): the runner contract exercised through real processes. Each fixture
 * is a shell wrapper that behaves like one way a runner's judge binding can answer. The deployed
 * operator wrapper's daily cap (exit 75, "daily cap N reached") is one of them. The command judge
 * runs it under `enforce`. No fixture reaches a provider; each counts its own invocations, so a hold
 * that dispatches anyway shows up as an extra run.
 */
import { describe, expect, setSystemTime, test } from "bun:test";
import Ajv from "ajv";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, type LearnConfig } from "../../src/learn/core/config.ts";
import { WORK_EVENTS_FILE } from "../../src/learn/core/executor.ts";
import { commandRuntime } from "../../src/learn/core/judge.ts";
import type { WorkEvent } from "../../src/learn/core/work.ts";
import { scratch } from "./helpers.ts";

const CONTEXT = { loop: "memory", role: "reflector", project: "shop", runId: null } as const;
const META = (scope: string) => ({ ledgerScope: scope, gateVersion: "reflector@1" });
const isEvent = new Ajv({ strict: false }).compile<WorkEvent>({ type: "object", required: ["v", "event"] });

interface Fixture {
  dir: string;
  config: LearnConfig;
  /** How many times the wrapper ran. */
  runs: () => number;
  events: () => WorkEvent[];
}

/** A judge binding whose wrapper runs `body` after recording that it ran. */
function binding(body: string, env: Record<string, string> = {}): Fixture {
  const dir = scratch("ak-binding-");
  const path = join(dir, "wrapper.sh");
  writeFileSync(path, `cat > "${dir}/run-$$-$(date +%s%N)"\n${body}\n`);
  const config = loadConfig({
    CLAUDE_CONFIG_DIR: join(dir, "config"),
    AK_LEARN_JUDGE: `sh ${path}`,
    AK_LEARN_JUDGE_POLICY: "enforce",
    AK_LEARN_JUDGE_TIMEOUT_S: "5",
    ...env,
  });
  return {
    dir,
    config,
    runs: () => readdirSync(dir).filter((name) => name.startsWith("run-")).length,
    events: () => {
      const file = join(config.runtimeDir, WORK_EVENTS_FILE);
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .flatMap((line) => {
          const row: unknown = JSON.parse(line);
          return isEvent(row) ? [row] : [];
        });
    },
  };
}

describe("runner binding fixtures under enforce", () => {
  // Local wall-clock instants, so the expectation holds in any zone: 22:00 resets at the next midnight,
  // 14:00 would wait ten hours and stops at the quota cause's six-hour cap, 20:00 the same day.
  for (const [label, pinned, expected] of [
    ["the next local midnight", new Date(2026, 8, 1, 22, 0, 0), new Date(2026, 8, 2, 0, 0, 0)],
    ["the six-hour quota cap", new Date(2026, 8, 1, 14, 0, 0), new Date(2026, 8, 1, 20, 0, 0)],
  ] as const)
    test(`the wrapper's daily cap (exit 75) holds the binding for every prompt until ${label}`, () => {
      setSystemTime(pinned);
      try {
        const f = binding("echo 'daily cap 24 reached' >&2; exit 75");
        const runtime = commandRuntime(f.config);
        expect(runtime.begin("first prompt", CONTEXT, META("a")).execution).toMatchObject({ kind: "failed" });
        // A single binding keeps its one retry, so the first request may run the wrapper twice.
        const runsAfterFirst = f.runs();
        const other = runtime.begin("another prompt", CONTEXT, META("b")).execution;
        expect(other).toMatchObject({ kind: "deferred", cause: "quota", scope: "binding" });
        expect(f.runs()).toBe(runsAfterFirst);
        const held = f.events().find((event) => event.event === "held");
        expect(Math.abs(Date.parse(held?.next_retry_at ?? "") - expected.getTime())).toBeLessThan(5_000);
      } finally {
        setSystemTime();
      }
    });

  test("exit 75 alone declares the binding unavailable, whatever the wrapper prints", () => {
    const f = binding("echo 'lease busy' >&2; exit 75");
    const runtime = commandRuntime(f.config);
    runtime.begin("p1", CONTEXT, META("a"));
    const runsAfterFirst = f.runs();
    expect(runtime.begin("p2", CONTEXT, META("b")).execution).toMatchObject({
      kind: "deferred",
      cause: "quota",
      scope: "binding",
    });
    expect(f.runs()).toBe(runsAfterFirst);
  });

  test("an exit 1 with nothing on stderr is unknown: it holds that request, not the binding", () => {
    const f = binding("exit 1");
    const runtime = commandRuntime(f.config);
    runtime.begin("silent failure", CONTEXT, META("a"));
    const runsAfterFirst = f.runs();
    expect(runtime.begin("silent failure", CONTEXT, META("a")).execution).toMatchObject({
      kind: "deferred",
      cause: "unknown",
      scope: "request",
    });
    expect(f.runs()).toBe(runsAfterFirst);
    // Control: a different prompt on the same binding is not held, so it runs the wrapper again.
    runtime.begin("different input", CONTEXT, META("b"));
    expect(f.runs()).toBeGreaterThan(runsAfterFirst);
  });

  test("a host envelope asking for login holds the binding as auth", () => {
    const f = binding(`echo '{"result":"Please run /login","is_error":true}'; exit 1`);
    const runtime = commandRuntime(f.config);
    runtime.begin("p1", CONTEXT, META("a"));
    const runsAfterFirst = f.runs();
    expect(runtime.begin("p2", CONTEXT, META("b")).execution).toMatchObject({ kind: "deferred", cause: "auth" });
    expect(f.runs()).toBe(runsAfterFirst);
  });

  test("a declared binding is carried onto the attempt; an undeclared one stays unknown", () => {
    const reply = `echo '{"result":"{\\"memory\\":\\"kept\\"}","is_error":false}'`;
    const declared = binding(reply, {
      AK_LEARN_JUDGE_BINDING: JSON.stringify({
        binding_id: "wsl-primary",
        account_scope: "operator",
        route: "subscription",
      }),
    });
    expect(commandRuntime(declared.config).begin("p", CONTEXT, META("a")).execution.kind).toBe("candidate");
    const attempt = declared.events().find((event) => event.event === "attempt");
    expect(attempt?.binding).toMatchObject({
      binding_id: "wsl-primary",
      account_scope: "operator",
      declared_route: "subscription",
    });
    const bare = binding(reply);
    commandRuntime(bare.config).begin("p", CONTEXT, META("a"));
    expect(bare.events().find((event) => event.event === "attempt")?.binding).toMatchObject({
      binding_id: null,
      declared_route: "unknown",
    });
  });
});
