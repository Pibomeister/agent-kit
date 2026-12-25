/**
 * Logical-work accounting and replay (AK-EFF-01, AK-EFF-08). Every input here is a synthetic
 * fixture with a hand-derived oracle, so each count reconciles exactly. No judge process runs.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, type LearnConfig } from "../../src/learn/core/config.ts";
import { WORK_EVENTS_FILE } from "../../src/learn/core/executor.ts";
import { WORK_STORE_FILE } from "../../src/learn/core/work-store.ts";
import type { JsonValue } from "../../src/learn/core/work.ts";
import {
  exportReplayInput,
  parseReplayInput,
  type ReplayInput,
  replayReport,
  workAccounting,
} from "../../src/learn/work-report.ts";
import { scratch } from "./helpers.ts";

/** The judge trace field holding the host's usage label, as the host reports it. */
const HOST_LABEL = "model";
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const known = (value: number) => ({ state: "known", value, method: null });
const unknown = { state: "unknown", value: null, method: null };

function runtime(): LearnConfig {
  const config = loadConfig({ CLAUDE_CONFIG_DIR: join(scratch("ak-work-report-"), "config") });
  mkdirSync(config.runtimeDir, { recursive: true });
  return config;
}

function event(name: string, request: string, at: number, extra: Readonly<Record<string, JsonValue>> = {}) {
  return {
    v: 1,
    at: iso(at),
    event: name,
    invocation_id: `${request}-${at}`,
    logical_request_id: request,
    fingerprint: `fp-${request}`,
    role: "reflector",
    project: "shop",
    ...extra,
  };
}

function call(callId: string, at: number, extra: Readonly<Record<string, JsonValue>>) {
  return {
    at: iso(at),
    call_id: callId,
    run_id: null,
    trace_id: "t",
    span_id: "s",
    parent_span_id: null,
    loop: "memory",
    role: "reflector",
    project: "shop",
    prompt_sha256: "a".repeat(64),
    prompt_chars: 10,
    attempt: 1,
    judge_index: 0,
    judge_command_sha256: "b".repeat(64),
    outcome: "ok",
    exit_code: 0,
    timed_out: false,
    stderr_tail: "",
    duration_ms: 1000,
    usage: null,
    total_cost_usd: null,
    session_id: null,
    is_error: null,
    error_class: null,
    error_reason: null,
    error_subtype: null,
    ...extra,
  };
}

const lines = (rows: readonly unknown[], extra: readonly string[] = []) =>
  [...rows.map((row) => JSON.stringify(row)), ...extra].join("\n") + "\n";

/** A mixed cohort: executed, held, reused, coalesced and failed work, with one legacy row and malformed lines. */
function mixedCohort(config: LearnConfig): void {
  const events = [
    event("enqueued", "R1", T0, { first_enqueued_at: iso(T0) }),
    event("attempt", "R1", T0 + 1000),
    event("triggered", "R1", T0 + 5 * MIN, { first_enqueued_at: iso(T0) }),
    event("held", "R1", T0 + 5 * MIN, { cause: "auth", first_enqueued_at: iso(T0) }),
    event("triggered", "R1", T0 + 9 * MIN, { first_enqueued_at: iso(T0) }),
    event("accepted", "R1", T0 + 9 * MIN, { decision: "change" }),
    event("applied", "R1", T0 + 9 * MIN),
    event("fulfilled", "R1", T0 + 10 * MIN),
    event("enqueued", "R2", T0 + 20 * MIN, { first_enqueued_at: iso(T0 + 20 * MIN) }),
    event("reused", "R2", T0 + 20 * MIN),
    event("accepted", "R2", T0 + 20 * MIN, { decision: "noop" }),
    event("fulfilled", "R2", T0 + 21 * MIN),
    event("enqueued", "R3", T0 + 30 * MIN, { first_enqueued_at: iso(T0 + 30 * MIN) }),
    event("coalesced", "R3", T0 + 30 * MIN, { cause: "coalesced" }),
    event("failed", "R3", T0 + 31 * MIN, { cause: "timeout" }),
  ];
  writeFileSync(join(config.runtimeDir, WORK_EVENTS_FILE), lines(events, ["not json", '{"v":1}']));
  const calls = [
    // One process that reports two provider requests and known usage.
    call("c1", T0 + 1000, {
      logical_request_id: "R1",
      invocation_id: "i1",
      binding: { declared_route: "subscription", observed_route: "unknown" },
      usage_v1: {
        scope: "process_aggregate",
        provider_requests: 2,
        models: [
          {
            reported_as: "r",
            input_uncached: known(100),
            cache_read: known(0),
            cache_write: known(0),
            output: known(10),
            reasoning_subset_of_output: unknown,
            reported_cost_usd: known(0.01),
          },
        ],
      },
    }),
    // A timeout that reported no usage: unknown, never zero.
    call("c2", T0 + 31 * MIN, {
      logical_request_id: "R3",
      invocation_id: "i3",
      outcome: "error",
      exit_code: 124,
      timed_out: true,
      cause: "timeout",
      usage_v1: { scope: "process_aggregate", provider_requests: null, models: [] },
    }),
    // A legacy row written before the work contract: usage normalized from its own fields.
    call("c3", T0 + 40 * MIN, {
      usage: { input_tokens: 50, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      total_cost_usd: 0.005,
      [HOST_LABEL]: "r",
    }),
  ];
  writeFileSync(join(config.runtimeDir, "judge-calls.jsonl"), lines(calls, ["{broken"]));
}

describe("work accounting", () => {
  test("a mixed cohort reconciles exactly against its oracle", () => {
    const config = runtime();
    mixedCohort(config);
    const report = workAccounting(config, T0 + 60 * MIN, 1);
    expect(report.coverage.events).toMatchObject({ rows: 15, malformed: 2 });
    expect(report.coverage.calls).toMatchObject({ rows: 3, malformed: 1, linked: 2, unlinked: 1 });
    expect(report.requests).toEqual({ eligible: 3, triggers: 5, fulfilled: 2, unresolved: 1 });
    expect(report.decisions).toEqual({ change: 1, noop: 1 });
    expect(report.outcomes).toEqual({
      enqueued: 3,
      triggered: 2,
      held: 1,
      accepted: 2,
      applied: 1,
      fulfilled: 2,
      reused: 1,
      coalesced: 1,
      failed: 1,
    });
    expect(report.attempts).toMatchObject({
      processes: 3,
      per_eligible_request: 0.6667,
      per_fulfilled_request: 1,
      provider_requests: { known: 2, known_attempts: 1, unknown_attempts: 2 },
      by_outcome: { ok: 2, error: 1 },
      by_cause: { timeout: 1 },
      by_declared_route: { subscription: 1, unknown: 2 },
      observed_route_known: 0,
    });
    expect(report.usage.input_uncached).toEqual({ known: 150, known_attempts: 2, unknown_attempts: 1 });
    expect(report.usage.output).toEqual({ known: 15, known_attempts: 2, unknown_attempts: 1 });
    expect(report.usage.reported_cost_usd).toEqual({ known: 0.015, known_attempts: 2, unknown_attempts: 1 });
    expect(report.fulfilment_ms).toEqual({ count: 2, p50: 60_000, p95: 600_000 });
    // No executor ever ran here, so there is no store, and stats does not create one.
    expect(report.pending).toBeNull();
    expect(Bun.file(join(config.runtimeDir, WORK_STORE_FILE)).size).toBe(0);
  });

  test("attempts and waits count only requests eligible in the window, not one enqueued before it", () => {
    const config = runtime();
    const now = T0 + 60 * MIN;
    const before = now - 2 * 24 * 60 * MIN;
    const events = [
      event("enqueued", "R1", T0, { first_enqueued_at: iso(T0) }),
      event("fulfilled", "R1", T0 + 10 * MIN),
      // R0 was enqueued two days ago; only its retry, attempt and fulfilment fall in the window.
      event("held", "R0", T0 + 1 * MIN, { cause: "transient", first_enqueued_at: iso(before) }),
      event("fulfilled", "R0", T0 + 20 * MIN),
    ];
    writeFileSync(join(config.runtimeDir, WORK_EVENTS_FILE), lines(events));
    const calls = [
      call("c1", T0 + 1000, { logical_request_id: "R1", invocation_id: "i1" }),
      call("c0", T0 + 15 * MIN, { logical_request_id: "R0", invocation_id: "i0" }),
    ];
    writeFileSync(join(config.runtimeDir, "judge-calls.jsonl"), lines(calls));
    const report = workAccounting(config, now, 1);
    expect(report.requests).toMatchObject({ eligible: 1, fulfilled: 1 });
    expect(report.attempts).toMatchObject({ processes: 2, per_eligible_request: 1, per_fulfilled_request: 1 });
    expect(report.fulfilment_ms).toEqual({ count: 1, p50: 600_000, p95: 600_000 });
  });

  test("an empty runtime reports zero work and unknown ratios, never a division by zero", () => {
    const report = workAccounting(runtime(), T0, 30);
    expect(report.requests).toEqual({ eligible: 0, triggers: 0, fulfilled: 0, unresolved: 0 });
    expect(report.attempts.per_eligible_request).toBeNull();
    expect(report.attempts.per_fulfilled_request).toBeNull();
    expect(report.coverage.events.reaches_past).toBe(true);
  });
});

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", "replay", name), "utf8");

function input(name: string) {
  const text = fixture(name);
  const parsed = parseReplayInput(text);
  if ("error" in parsed) throw new Error(parsed.error);
  return { input: parsed.input satisfies ReplayInput, text };
}

describe("replay", () => {
  test("holds: the oracle counts for observed history, legacy replay and enforce replay", () => {
    const { input: holds, text } = input("holds.json");
    const report = replayReport(holds, text);
    expect(report.observed).toMatchObject({
      triggers: 12,
      logical_requests: 3,
      dispatched: 12,
      held: 0,
      attempts: 12,
      replies: 1,
      attempts_by_cause: { auth: 8, "invalid-output": 3 },
      provider_requests: { known: 2, unknown_attempts: 11 },
    });
    expect(report.self_check).toBe(true);
    expect(report.policies.legacy).toMatchObject({ dispatched: 12, attempts: 12, replies: 1 });
    // Auth holds the binding: probes at 0, 30 and 90 minutes; the success at 300 runs once the hold is due.
    // The schema rejection holds its request for an hour: only the first of three triggers runs.
    expect(report.policies.enforce).toMatchObject({
      triggers: 12,
      dispatched: 5,
      held: 7,
      attempts: 5,
      replies: 1,
      successes_forgone: 0,
      unobserved: 0,
      attempts_by_cause: { auth: 3, "invalid-output": 1 },
    });
    expect(report.avoided.enforce).toMatchObject({ attempts: 7, attempts_ratio: 0.5833 });
    // Usage is unknown on most attempts, so no bucket's avoided usage can be stated.
    expect(report.avoided.enforce?.known_usage).toEqual({});
  });

  test("fallback: a primary held by a stated reset leaves the healthy fallback eligible", () => {
    const { input: fallback, text } = input("fallback.json");
    const report = replayReport(fallback, text);
    expect(report.observed).toMatchObject({ triggers: 2, attempts: 4, replies: 2 });
    expect(report.self_check).toBe(true);
    expect(report.policies.enforce).toMatchObject({ dispatched: 2, attempts: 3, replies: 2, successes_forgone: 0 });
  });

  test("a failure the real judge does not fall back from, and a declared unavailable, are not unobserved", () => {
    const { input: fallback } = input("fallback.json");
    const base = fallback.attempts[0];
    if (base === undefined) throw new Error("fixture has attempts");
    // judge.ts falls back only after a service-availability failure; a schema failure and a role's
    // declared unavailable end the call on the binding that produced them.
    const lone = (chain: string, minutes: number, outcome: "unparseable" | "unavailable") => ({
      ...base,
      chain,
      at: iso(Date.parse(base.at) + minutes * MIN),
      prompt_sha256: chain.repeat(32).slice(0, 64),
      judge_index: 0,
      outcome,
      cause: outcome === "unavailable" ? null : ("invalid-output" as const),
      hint: "",
    });
    const extended = {
      ...fallback,
      attempts: [...fallback.attempts, lone("e1", 600, "unparseable"), lone("f1", 700, "unavailable")],
    };
    const report = replayReport(extended, JSON.stringify(extended));
    expect(report.self_check).toBe(true);
    expect(report.policies.legacy).toMatchObject({ unobserved: 0 });
    expect(report.policies.enforce).toMatchObject({ unobserved: 0 });
  });

  test("a declared unavailable is replayed as the live judge returns it, so a retry 45 minutes on stays held", () => {
    const { input: fallback } = input("fallback.json");
    const base = fallback.attempts[0];
    if (base === undefined) throw new Error("fixture has attempts");
    const at = (minutes: number) => iso(Date.parse(base.at) + minutes * MIN);
    const prompt = "u".repeat(64);
    // The role declares itself unavailable; the same prompt is triggered again 45 minutes later.
    const declared = {
      ...base,
      chain: "u1",
      at: at(600),
      prompt_sha256: prompt,
      judge_index: 0,
      outcome: "unavailable" as const,
      cause: null,
      hint: "",
    };
    const retried = {
      ...base,
      chain: "u2",
      at: at(645),
      prompt_sha256: prompt,
      judge_index: 0,
      outcome: "ok" as const,
      cause: null,
      hint: "",
    };
    const extended = { ...fallback, attempts: [...fallback.attempts, declared, retried] };
    const report = replayReport(extended, JSON.stringify(extended));
    expect(report.self_check).toBe(true);
    // Under enforce a declared unavailable holds the request for missing evidence, which outlasts the
    // 45 minutes; read as an unknown failure, its 30-minute hold would have let the retry through.
    expect(report.policies.enforce).toMatchObject({ held: 1, successes_forgone: 1 });
  });

  test("a history missing an attempt the live judge would have made fails the self-check", () => {
    const { input: fallback } = input("fallback.json");
    const base = fallback.attempts[0];
    if (base === undefined) throw new Error("fixture has attempts");
    // A timed-out primary with a fallback configured is followed by a fallback attempt; this history
    // records none, so legacy replay needs an attempt history never made.
    const timedOut = {
      ...base,
      chain: "t1",
      at: iso(Date.parse(base.at) + 600 * MIN),
      prompt_sha256: "t".repeat(64),
      judge_index: 0,
      outcome: "error" as const,
      cause: "timeout" as const,
      hint: "",
      timed_out: true,
    };
    const extended = { ...fallback, attempts: [...fallback.attempts, timedOut] };
    const report = replayReport(extended, JSON.stringify(extended));
    expect(report.policies.legacy).toMatchObject({
      dispatched: report.observed.dispatched,
      attempts: report.observed.attempts,
      replies: report.observed.replies,
      unobserved: 1,
    });
    expect(report.self_check).toBe(false);
  });

  test("control: a success inside an auth hold is counted as forgone, never as saved", () => {
    const { input: holds } = input("holds.json");
    const moved = holds.attempts.map((attempt) =>
      attempt.chain === "b0" ? { ...attempt, at: iso(T0 + 20 * MIN) } : attempt,
    );
    const shifted = { ...holds, attempts: moved };
    const report = replayReport(shifted, JSON.stringify(shifted));
    expect(report.policies.enforce).toMatchObject({ replies: 0, successes_forgone: 1 });
    expect(report.observed.replies).toBe(1);
  });

  test("an input that is not a replay input is refused with the reason", () => {
    expect(JSON.stringify(parseReplayInput('{"v":2}'))).toContain("not a replay input");
    expect(JSON.stringify(parseReplayInput("nope"))).toContain("not JSON");
  });

  test.each([
    ["Please try again in 401 seconds", "retry after 401 s"],
    ["retry in 0.5 seconds", "retry after 0.5 s"],
    ["retry_after: 1.5 minutes", "retry after 90 s"],
    ["Please try again in 1m30s", "retry after 90 s"],
    ["Retry after 2-minutes", "retry after 120 s"],
    ["daily cap reached, retry after 0.1 hours", "retry after 360 s"],
  ])("export and replay honor the quota delay in %s", (message, hint) => {
    const config = runtime();
    const rows = [
      call("first", T0, { outcome: "error", exit_code: 1, error_reason: `HTTP 429. ${message}` }),
      call("next", T0 + 410_000, { prompt_sha256: "b".repeat(64) }),
    ];
    writeFileSync(join(config.runtimeDir, "judge-calls.jsonl"), lines(rows));
    const exported = exportReplayInput(config, () => "shop", T0, T0 + 411_000);
    expect(exported.attempts[0]?.hint).toBe(hint);
    expect(replayReport(exported, JSON.stringify(exported)).policies.enforce).toMatchObject({ replies: 1 });
  });

  test("export sanitizes: no prompt, reply or diagnostic text, projects digested, causes and hints kept", () => {
    const config = runtime();
    const secret = "token=abc123 /home/someone/project";
    const rows = [
      call("x1", T0, {
        outcome: "error",
        exit_code: 75,
        stderr_tail: `daily cap 24 reached ${secret}`,
        error_reason: secret,
      }),
      call("x2", T0 + 1000, { attempt: 2, judge_index: 1 }),
    ];
    writeFileSync(join(config.runtimeDir, "judge-calls.jsonl"), lines(rows));
    const exported = exportReplayInput(config, (project) => `d-${project.length}`, T0 - 1, T0 + MIN);
    const text = JSON.stringify(exported);
    expect(text).not.toContain("abc123");
    expect(text).not.toContain("someone");
    expect(exported.attempts.map((attempt) => [attempt.cause, attempt.hint, attempt.project])).toEqual([
      ["quota", "daily cap reached", "d-4"],
      [null, "", "d-4"],
    ]);
    // Both attempts belong to one chain: the second is a fallback, not a new trigger.
    expect(new Set(exported.attempts.map((attempt) => attempt.chain)).size).toBe(1);
    expect(parseReplayInput(text)).toMatchObject({ input: { kind: "retained" } });
  });

  test("export starts a chain at every first attempt, even one whose primary binding was passed over", () => {
    const config = runtime();
    const rows = [
      call("a1", T0, {}),
      call("b1", T0 + 1000, { attempt: 1, judge_index: 1 }),
      call("b2", T0 + 2000, { attempt: 2, judge_index: 2 }),
    ];
    writeFileSync(join(config.runtimeDir, "judge-calls.jsonl"), lines(rows));
    const exported = exportReplayInput(config, (project) => project, T0 - 1, T0 + MIN);
    const [a1, b1, b2] = exported.attempts.map((attempt) => attempt.chain);
    expect(b1).not.toBe(a1);
    expect(b2).toBe(b1);
  });
});
