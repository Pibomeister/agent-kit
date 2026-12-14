import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runLearn } from "../../src/learn/cli.ts";
import { breakerKey, recordBreaker } from "../../src/learn/core/breaker.ts";
import { Ledger } from "../../src/learn/core/ledger.ts";
import { WorkStore } from "../../src/learn/core/work-store.ts";
import { ALERT_FILE, readHealth, recordTick } from "../../src/learn/memory/health.ts";
import { memoryDir, saveState } from "../../src/learn/memory/ledger.ts";
import { registerRoot } from "../../src/learn/memory/registry.ts";
import { tick } from "../../src/learn/memory/tick.ts";
import { gitRepo, testContext, type TestContext } from "./helpers.ts";

const OK_TICK = { status: "ok", reason: null, projects: 1 } as const;

/** Synthetic judge trace rows in the last hour: `ok` usable replies, then `failed` errors. */
function judgeCalls(ctx: TestContext, ok: number, failed: number): void {
  mkdirSync(ctx.config.runtimeDir, { recursive: true });
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const rows = Array.from({ length: ok + failed }, (_, index) => ({
    at,
    call_id: randomUUID(),
    run_id: null,
    loop: "memory",
    role: "reflector",
    outcome: index < ok ? "ok" : "error",
    duration_ms: 10,
    total_cost_usd: null,
  }));
  appendFileSync(
    join(ctx.config.runtimeDir, "judge-calls.jsonl"),
    rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
  );
}

function registered(ctx: TestContext): string {
  const root = gitRepo(join(ctx.cwd, "shop"));
  registerRoot(ctx.config, root);
  return root;
}

function withSource(ctx: TestContext): void {
  writeFileSync(ctx.config.memDb, "");
}

function nightlyFailures(ctx: TestContext, root: string, runs: number): void {
  const dir = memoryDir(ctx.config, root);
  mkdirSync(dir, { recursive: true });
  saveState(new Ledger(dir), { nightly_failures: runs, last_nightly_attempt: Date.now() });
}

async function strict(ctx: TestContext, argv = ["doctor", "--strict"]): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const code = await runLearn(argv, {
    cwd: ctx.cwd,
    io: { out: (line) => out.push(line), err: (line) => out.push(line) },
    env: ctx.env,
    judge: ctx.judge,
  });
  return { code, out: out.join("\n") };
}

/** One logical request enqueued `ageMs` ago and never fulfilled. */
function pendingWork(ctx: TestContext, ageMs: number): WorkStore {
  mkdirSync(ctx.config.runtimeDir, { recursive: true });
  const store = WorkStore.open(ctx.config.runtimeDir);
  store.enqueue(
    { fingerprint: "f1", role: "reflector", project: "shop", ledgerScope: "/l", lineage: "reflector\0/l" },
    Date.now() - ageMs,
  );
  return store;
}

describe("judge work health", () => {
  test("work pending past the threshold alerts on a green tick with no judge calls at all", () => {
    const ctx = testContext();
    pendingWork(ctx, 25 * 3_600_000);
    expect(recordTick(ctx.config, OK_TICK, 2)).toContain("judge work pending since");
    expect(readHealth(ctx.config)).toMatchObject({ alert: true, judge_calls_24h: 0, work: { open: 1 } });
  });

  test("control: younger pending work does not alert, and zero hours turns the alert off", () => {
    const young = testContext();
    pendingWork(young, 3_600_000);
    expect(recordTick(young.config, OK_TICK, 2)).toBeNull();
    const off = testContext({ env: { AK_LEARN_PENDING_ALERT_HOURS: "0" } });
    pendingWork(off, 48 * 3_600_000);
    expect(recordTick(off.config, OK_TICK, 2)).toBeNull();
    expect(readHealth(off.config)?.work?.oldest_pending_age_ms).toBeGreaterThan(47 * 3_600_000);
  });

  test("an accepted result not applied for an hour alerts", () => {
    const ctx = testContext();
    const store = pendingWork(ctx, 60_000);
    store.recordApplication(
      {
        apply_id: "a1",
        result_id: "r1",
        ledger_scope: "/l",
        pre_head: null,
        state: "failed",
        sha: null,
        stage: "commit",
        reason: "x",
        request_id: null,
      },
      Date.now() - 2 * 3_600_000,
    );
    expect(recordTick(ctx.config, OK_TICK, 2)).toContain("1 accepted judge result(s) not applied for over an hour");
  });

  test("a weekly merge pass that failed 3 runs in a row alerts", () => {
    const ctx = testContext();
    const root = registered(ctx);
    const dir = memoryDir(ctx.config, root);
    mkdirSync(dir, { recursive: true });
    saveState(new Ledger(dir), { weekly_failures: 3, last_weekly_attempt: Date.now() });
    expect(recordTick(ctx.config, OK_TICK, 2)).toContain(`weekly merge pass failed 3 runs in a row for ${root}`);
  });

  test("open judge work makes the doctor report healthy or degraded, never idle", async () => {
    const ctx = testContext();
    registered(ctx);
    withSource(ctx);
    pendingWork(ctx, 60_000);
    const { out } = await strict(ctx, ["doctor", "health"]);
    expect(out).toContain("1 open (oldest since");
    expect(out).not.toContain("status: idle");
  });
});

describe("health signals", () => {
  test("a judge ok rate under 90% over 20 or more calls raises the alert", () => {
    const ctx = testContext();
    judgeCalls(ctx, 5, 20);
    const line = recordTick(ctx.config, OK_TICK, 2);
    expect(line).toContain("judge ok rate 20.0% over 25 calls in 24h");
    expect(readHealth(ctx.config)).toMatchObject({
      alert: true,
      judge_calls_24h: 25,
      judge_ok_rate_24h: 0.2,
      consecutive_failures: 0,
    });
    expect(readFileSync(join(ctx.config.runtimeDir, ALERT_FILE), "utf8")).toContain("judge ok rate");
  });

  test("fewer than 20 calls never raise the judge alert, however many failed", () => {
    const ctx = testContext();
    judgeCalls(ctx, 0, 19);
    expect(recordTick(ctx.config, OK_TICK, 2)).toBeNull();
    expect(readHealth(ctx.config)).toMatchObject({ alert: false, judge_calls_24h: 19, judge_ok_rate_24h: 0 });
  });

  test("a ledger whose nightly failed 3 runs in a row raises the alert; 2 runs do not", () => {
    const ctx = testContext();
    const root = registered(ctx);
    nightlyFailures(ctx, root, 2);
    expect(recordTick(ctx.config, OK_TICK, 2)).toBeNull();
    expect(readHealth(ctx.config)?.nightly_failures).toEqual({ [root]: 2 });
    nightlyFailures(ctx, root, 3);
    expect(recordTick(ctx.config, OK_TICK, 2)).toContain(`nightly failed 3 runs in a row for ${root}`);
    nightlyFailures(ctx, root, 0);
    expect(recordTick(ctx.config, OK_TICK, 2)).toBe("alert cleared: tick ok");
    expect(existsSync(join(ctx.config.runtimeDir, ALERT_FILE))).toBe(false);
  });

  test("health counts breaker suppressions and a missing observation source", () => {
    const ctx = testContext();
    const key = breakerKey("reflector", "p");
    recordBreaker(ctx.config, key, "reflector", "failed", "unknown: no diagnostics");
    recordBreaker(ctx.config, key, "reflector", "suppressed", "repeats");
    recordBreaker(ctx.config, key, "reflector", "suppressed", "repeats");
    recordTick(ctx.config, OK_TICK, 2);
    expect(readHealth(ctx.config)).toMatchObject({ suppressed_calls_24h: 2, observation_source_missing: true });
  });

  test("the tick exits 0 while the alert fires", () => {
    const ctx = testContext();
    judgeCalls(ctx, 0, 30);
    expect(tick(ctx)).toBe(0);
    expect(readHealth(ctx.config)?.alerts.some((reason) => reason.startsWith("judge ok rate"))).toBe(true);
    expect(ctx.err.join("\n")).toContain("ALERT:");
  });
});

describe("ak learn doctor --strict", () => {
  test("--help on the bare area lists every doctor verb and exits 0", async () => {
    const result = await strict(testContext(), ["doctor", "--help"]);
    expect(result.code).toBe(0);
    for (const verb of ["health", "run", "collect", "render", "accept", "reject", "impact", "loop"])
      expect(result.out).toContain(`ak learn doctor ${verb}`);
    expect(result.out).not.toContain("status:");
  });

  test("healthy: registered, source present, judge ok rate at or above 90% exits 0", async () => {
    const ctx = testContext();
    registered(ctx);
    withSource(ctx);
    judgeCalls(ctx, 27, 3);
    const result = await strict(ctx);
    expect(result.code).toBe(0);
    expect(result.out).toContain("status: healthy");
    expect(result.out).toContain("30 calls, ok rate 90.0%");
  });

  test("idle: no judge calls and no work due exits 0", async () => {
    const ctx = testContext();
    registered(ctx);
    withSource(ctx);
    const result = await strict(ctx);
    expect(result.code).toBe(0);
    expect(result.out).toContain("status: idle");
  });

  test("degraded: an alert exits 1, and the same state without --strict exits 0", async () => {
    const ctx = testContext();
    registered(ctx);
    withSource(ctx);
    judgeCalls(ctx, 10, 15);
    const result = await strict(ctx);
    expect(result.code).toBe(1);
    expect(result.out).toContain("status: degraded: judge ok rate 40.0% over 25 calls in 24h");
    expect((await strict(ctx, ["doctor", "health"])).code).toBe(0);
  });

  test("degraded: consecutive failed ticks recorded in health.json exit 1", async () => {
    const ctx = testContext();
    registered(ctx);
    withSource(ctx);
    recordTick(ctx.config, { status: "failed", reason: "error", projects: 0 }, 2);
    recordTick(ctx.config, { status: "failed", reason: "error", projects: 0 }, 2);
    const result = await strict(ctx);
    expect(result.code).toBe(1);
    expect(result.out).toContain("2 consecutive failed ticks");
  });

  test("a missing observation source exits 1", async () => {
    const ctx = testContext();
    registered(ctx);
    const result = await strict(ctx);
    expect(result.code).toBe(1);
    expect(result.out).toContain("observation source missing");
  });

  test("an empty registry exits 1", async () => {
    const ctx = testContext();
    withSource(ctx);
    const result = await strict(ctx);
    expect(result.code).toBe(1);
    expect(result.out).toContain("no project is registered");
  });
});
