/**
 * The judge executor's correctness cases (ADR-0019; mission brief section 9). Every judge here is a
 * scripted send, so no process runs and nothing is billed. Each case states the observation the
 * brief requires; the controls beside them show the same assertion failing when the guarded
 * behavior is absent.
 */
import { describe, expect, test } from "bun:test";
import Ajv from "ajv";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { bindingDescriptor } from "../../src/learn/core/binding.ts";
import { breakerKey, recordBreaker } from "../../src/learn/core/breaker.ts";
import { loadConfig, type LearnConfig } from "../../src/learn/core/config.ts";
import {
  applyId,
  judgeFnSend,
  WORK_EVENTS_FILE,
  workRuntime,
  type RuntimeDeps,
} from "../../src/learn/core/executor.ts";
import type { AttemptRecord, JudgeCallContext, SendFn, SentJudge } from "../../src/learn/core/judge.ts";
import { Ledger } from "../../src/learn/core/ledger.ts";
import { WorkStore, type Owner } from "../../src/learn/core/work-store.ts";
import { type FailureCause, type JsonObject, type WorkEvent, workFingerprint } from "../../src/learn/core/work.ts";
import { scratch } from "./helpers.ts";

const CONTEXT: JudgeCallContext = { loop: "memory", role: "reflector", project: "shop", runId: null };
const T0 = Date.parse("2026-12-13T12:00:00Z");

function config(env: Record<string, string> = {}): LearnConfig {
  const dir = scratch("ak-work-");
  return loadConfig({ CLAUDE_CONFIG_DIR: join(dir, "config"), AK_LEARN_JUDGE_POLICY: "enforce", ...env });
}

/** A scripted judge: each call pops the next scripted outcome (the last one repeats) and counts itself. */
function scripted(cfg: LearnConfig, outcomes: Array<JsonObject | FailureCause | "role-unavailable">) {
  const calls: Array<{ prompt: string; eligible: number[] }> = [];
  let n = 0;
  const send: SendFn = (prompt, _context, options) => {
    const eligible = [0, 1, 2].filter((index) =>
      options?.eligible === undefined ? index === 0 : options.eligible(index, bindingDescriptor(["x"], index, [])),
    );
    calls.push({ prompt, eligible });
    const outcome = item(outcomes, Math.min(n, outcomes.length - 1));
    n += 1;
    const index = eligible[0] ?? 0;
    const command = item([cfg.judgeCommand, ...cfg.judgeFallbackCommands], index);
    const binding = bindingDescriptor(command, index, cfg.judgeBindings);
    const attempt = (cause: FailureCause | null): AttemptRecord => ({
      call_id: `call-${n}`,
      index,
      binding,
      outcome: cause === null ? "ok" : "error",
      cause,
      text: cause ?? "",
      timed_out: cause === "timeout",
    });
    if (isReply(outcome))
      return { reply: outcome, failure: null, cause: null, attempts: [attempt(null)], declared: null };
    if (outcome === "role-unavailable")
      return {
        reply: null,
        failure: null,
        cause: null,
        attempts: [{ ...attempt(null), outcome: "unavailable" }],
        declared: { why: "no observation shown", source: "role" },
      };
    return {
      reply: null,
      failure: `${outcome}: scripted`,
      cause: outcome,
      attempts: [attempt(outcome)],
      declared: null,
    } satisfies SentJudge;
  };
  return { send, calls };
}

function clock(start = T0) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms), set: (ms: number) => (now = ms) };
}

function deps(time: ReturnType<typeof clock>, owner?: Owner): RuntimeDeps {
  const out: RuntimeDeps = { now: time.now, random: () => 0.5 };
  if (owner !== undefined) out.owner = owner;
  return out;
}

function events(cfg: LearnConfig): WorkEvent[] {
  const path = join(cfg.runtimeDir, WORK_EVENTS_FILE);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .flatMap((line) => {
      const parsed: unknown = JSON.parse(line);
      return isEvent(parsed) ? [parsed] : [];
    });
}

const ajv = new Ajv({ strict: false });
const isReply = ajv.compile<JsonObject>({ type: "object" });
const isEvent = ajv.compile<WorkEvent>({ type: "object", required: ["v", "event"] });

/** The element at `index`, or a thrown error naming the missing index. */
function item<T>(list: readonly T[], index = 0): T {
  const found = list[index];
  if (found === undefined) throw new Error(`no element at ${index}`);
  return found;
}

function storeOf(runtime: { store(): WorkStore | null }): WorkStore {
  const store = runtime.store();
  if (store === null) throw new Error("no work store");
  return store;
}

function ledger(): Ledger {
  return new Ledger(join(scratch("ak-work-ledger-"), "ledger")).ensure({ "memory.md": "start\n" });
}

const META = (scope: string) => ({ ledgerScope: scope, gateVersion: "reflector@1" });

describe("logical work identity", () => {
  test("100 triggers for one unchanged failing input are one logical request with its first enqueue time kept", () => {
    const cfg = config();
    const time = clock();
    const { send, calls } = scripted(cfg, ["unknown"]);
    const runtime = workRuntime(cfg, send, undefined, deps(time));
    const ids = new Set<string>();
    for (let i = 0; i < 100; i += 1) {
      const judgment = runtime.begin("same prompt", CONTEXT, META("scope-a"));
      ids.add(judgment.execution.logical_request_id);
      time.advance(60_000);
    }
    expect(ids.size).toBe(1);
    // One dispatch; the request hold suppresses the other 99 until its retry time (30 min base, then one probe).
    expect(calls.length).toBeLessThan(10);
    const store = storeOf(runtime);
    const request = item(store.pending());
    expect(request.first_enqueued_at).toBe(T0);
    expect(request.triggers).toBe(100);
    expect(request.attempts).toBe(calls.length);
    expect(request.original_failure).toBe("unknown: scripted");
  });

  test("control: in legacy policy without the #330 breaker every trigger dispatches", () => {
    const cfg = config({ AK_LEARN_JUDGE_POLICY: "legacy", AK_LEARN_JUDGE_BREAKER_HOURS: "0" });
    const time = clock();
    const { send, calls } = scripted(cfg, ["unknown"]);
    const runtime = workRuntime(cfg, send, undefined, deps(time));
    for (let i = 0; i < 100; i += 1) runtime.begin("same prompt", CONTEXT, META("scope-a"));
    expect(calls.length).toBe(100);
    // Telemetry still sees one logical request.
    expect(new Set(events(cfg).map((event) => event.logical_request_id)).size).toBe(1);
  });

  test("changed evidence is a new fingerprint and stays eligible; the successor inherits the wait", () => {
    const cfg = config();
    const time = clock();
    const { send, calls } = scripted(cfg, ["unknown"]);
    const runtime = workRuntime(cfg, send, undefined, deps(time));
    runtime.begin("evidence v1", CONTEXT, META("scope-a"));
    time.advance(60_000);
    const second = runtime.begin("evidence v2", CONTEXT, META("scope-a"));
    expect(calls.length).toBe(2);
    const store = storeOf(runtime);
    const open = store.pending();
    expect(open).toHaveLength(1);
    expect(item(open).logical_request_id).toBe(second.execution.logical_request_id);
    expect(item(open).first_enqueued_at).toBe(T0);
    expect(item(open).predecessor_id).not.toBeNull();
  });
});

describe("acceptance and application", () => {
  test("parseable wrong-schema JSON is a process success but a rejected decision: nothing cached, evidence pending", () => {
    const cfg = config({ AK_LEARN_JUDGE_REUSE: "reflector" });
    const time = clock();
    const { send, calls } = scripted(cfg, [{ wrong: "shape" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(time));
    const judgment = runtime.begin("prompt", CONTEXT, META("scope-a"));
    expect(judgment.execution.kind).toBe("candidate");
    judgment.reject("memory missing", "invalid-output");
    const store = storeOf(runtime);
    expect(store.db.query("SELECT COUNT(*) AS n FROM results").get()).toEqual({ n: 0 });
    expect(item(store.pending()).cause).toBe("invalid-output");
    // The rejection holds this request only: no binding hold opens.
    expect(store.holds().map((hold) => hold.scope)).toEqual(["request"]);
    time.advance(60_000);
    expect(runtime.begin("prompt", CONTEXT, META("scope-a")).execution.kind).toBe("deferred");
    expect(calls.length).toBe(1);
  });

  test("a scripted reply with an undefined field is a candidate, as the same reply through JSON would be", () => {
    const cfg = config();
    const runtime = workRuntime(
      cfg,
      judgeFnSend(() => ({ memory: "m", security_notes: undefined })),
      undefined,
      deps(clock()),
    );
    const judgment = runtime.begin("prompt", CONTEXT, META("scope-a"));
    expect(judgment.execution.kind).toBe("candidate");
    expect(judgment.reply).toEqual({ memory: "m" });
  });

  test("control: a reply that cannot become JSON fails as invalid output, not as a missing binding", () => {
    const cfg = config();
    const runtime = workRuntime(
      cfg,
      judgeFnSend(() => ({ memory: 1n })),
      undefined,
      deps(clock()),
    );
    const execution = runtime.begin("prompt", CONTEXT, META("scope-a")).execution;
    expect(execution).toMatchObject({ kind: "failed", cause: "invalid-output", failure: "reply is not a JSON object" });
  });

  test("a role's unavailable is not a no-op: it cannot be accepted or applied", () => {
    const cfg = config();
    const { send } = scripted(cfg, ["role-unavailable"]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    const judgment = runtime.begin("prompt", CONTEXT, META("scope-a"));
    expect(judgment.execution.kind).toBe("unavailable");
    expect(judgment.reply).toBeNull();
    expect(judgment.accept("noop")).toBeNull();
    expect(judgment.apply(ledger(), "x").kind).toBe("failed");
    expect(item(storeOf(runtime).pending()).cause).toBe("missing-evidence");
  });

  test("a valid no-op with screening bookkeeping commits a receipt and fulfils the request", () => {
    const cfg = config();
    const { send } = scripted(cfg, [{ memory: "same" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    const book = ledger();
    const judgment = runtime.begin("prompt", CONTEXT, META(book.dir));
    expect(judgment.accept("noop")).not.toBeNull();
    writeFileSync(book.path("state.json"), '{"screened":[1,2]}\n');
    const receipt = judgment.apply(book, "backfill: screened 2");
    expect(receipt.kind).toBe("committed");
    expect(storeOf(runtime).pending()).toHaveLength(0);
  });

  test("a no-op with nothing to write is a verified no_change, and still fulfils", () => {
    const cfg = config();
    const { send } = scripted(cfg, [{ memory: "same" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    const book = ledger();
    const judgment = runtime.begin("prompt", CONTEXT, META(book.dir));
    judgment.accept("noop");
    expect(judgment.apply(book, "nothing").kind).toBe("no_change");
    expect(storeOf(runtime).pending()).toHaveLength(0);
  });

  test("a staging failure is never no-op, and the accepted result is applied later without a new judgment", () => {
    const cfg = config();
    const { send, calls } = scripted(cfg, [{ memory: "new" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    const book = ledger();
    const judgment = runtime.begin("prompt", CONTEXT, META(book.dir));
    judgment.accept("change");
    writeFileSync(book.path("memory.md"), "new\n");
    writeFileSync(join(book.dir, ".git", "index.lock"), "");
    const failed = judgment.apply(book, "reflect");
    expect(failed.kind).toBe("failed");
    expect(storeOf(runtime).pending()).toHaveLength(1);

    rmIndexLock(book);
    const retry = runtime.begin("prompt", CONTEXT, META(book.dir));
    expect(retry.execution.kind).toBe("reused");
    expect(calls.length).toBe(1);
    expect(retry.apply(book, "reflect").kind).toBe("committed");
    expect(storeOf(runtime).pending()).toHaveLength(0);
  });

  test("reconcile commits an accepted result whose commit failed, on a new prompt's turn, without a judge", () => {
    const cfg = config();
    const { send, calls } = scripted(cfg, [{ memory: "new" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    const book = ledger();
    const judgment = runtime.begin("prompt", CONTEXT, META(book.dir));
    judgment.accept("change");
    writeFileSync(book.path("memory.md"), "new\n");
    writeFileSync(join(book.dir, ".git", "index.lock"), "");
    expect(judgment.apply(book, "reflect").kind).toBe("failed");
    rmIndexLock(book);
    const [receipt] = runtime.reconcile(book);
    expect(receipt?.kind).toBe("committed");
    expect(calls.length).toBe(1);
    expect(storeOf(runtime).pending()).toHaveLength(0);
    expect(book.git(["log", "-1", "--format=%B"]).stdout).toContain(`Ak-Apply-Id: ${judgment.applyIdOf() ?? "none"}`);
    expect(runtime.reconcile(book)).toEqual([]);
  });

  test("a rollback before reconcile retires the unapplied result: it is never applied afterwards", () => {
    const cfg = config();
    const { send } = scripted(cfg, [{ memory: "new" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    const book = ledger();
    const judgment = runtime.begin("prompt", CONTEXT, META(book.dir));
    judgment.accept("change");
    writeFileSync(join(book.dir, ".git", "index.lock"), "");
    expect(judgment.apply(book, "reflect").kind).toBe("failed");
    rmIndexLock(book);
    runtime.revoke(book.dir);
    expect(runtime.reconcile(book)).toEqual([]);
    expect(storeOf(runtime).pending()).toHaveLength(0);
  });

  test("a crash after the commit and before the receipt reconciles from the trailer, with no second commit", () => {
    const cfg = config();
    const { send } = scripted(cfg, [{ memory: "new" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    const book = ledger();
    const judgment = runtime.begin("prompt", CONTEXT, META(book.dir));
    const resultId = judgment.accept("change");
    if (resultId === null) throw new Error("not accepted");
    writeFileSync(book.path("memory.md"), "new\n");
    // The commit lands, then the process dies before recording the receipt.
    const landed = book.commitReceipt("reflect", applyId(resultId, book.dir));
    expect(landed.kind).toBe("committed");
    const head = book.head();
    const again = judgment.apply(book, "reflect");
    expect(again).toMatchObject({ kind: "committed", sha: head });
    expect(book.head()).toBe(head);
  });
});

describe("failure policy", () => {
  test("an auth failure holds the binding for every prompt; another configured binding stays eligible", () => {
    const cfg = config({ AK_LEARN_JUDGE_FALLBACKS: '["fallback-judge"]' });
    const time = clock();
    const { send, calls } = scripted(cfg, ["auth", { memory: "ok" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(time));
    expect(runtime.begin("prompt one", CONTEXT, META("a")).execution.kind).toBe("failed");
    time.advance(60_000);
    const other = runtime.begin("prompt two", CONTEXT, META("a2"));
    expect(other.execution.kind).toBe("candidate");
    expect(item(calls, 1).eligible).toEqual([1]);
  });

  test("control: without a fallback the held binding defers a different prompt instead of dispatching", () => {
    const cfg = config();
    const time = clock();
    const { send, calls } = scripted(cfg, ["auth", { memory: "ok" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(time));
    runtime.begin("prompt one", CONTEXT, META("a"));
    time.advance(60_000);
    const other = runtime.begin("prompt two", CONTEXT, META("a2"));
    expect(other.execution).toMatchObject({ kind: "deferred", cause: "auth", scope: "binding" });
    expect(calls).toHaveLength(1);
  });

  test("a configuration change clears the auth hold at once", () => {
    const first = config();
    const time = clock();
    const { send } = scripted(first, ["auth"]);
    workRuntime(first, send, undefined, deps(time)).begin("prompt", CONTEXT, META("a"));
    const changed = {
      ...first,
      judgeBindings: [
        {
          binding_id: "seat",
          account_scope: null,
          declared_route: "subscription" as const,
          config_revision: "r2",
          capability_version: null,
        },
      ],
    };
    // A new declared revision on the same command keys a fresh binding scope or clears the old one.
    const recovered = scripted(changed, [{ memory: "ok" }]);
    time.advance(60_000);
    const judgment = workRuntime(changed, recovered.send, undefined, deps(time)).begin("prompt 2", CONTEXT, META("b"));
    expect(judgment.execution.kind).toBe("candidate");
  });

  test("only one owner takes the half-open probe when a hold comes due", () => {
    const cfg = config();
    const time = clock();
    const { send } = scripted(cfg, ["transient"]);
    workRuntime(cfg, send, undefined, deps(time)).begin("prompt", CONTEXT, META("a"));
    time.advance(2 * 3_600_000);
    const store = WorkStore.open(cfg.runtimeDir);
    const hold = item(store.holds());
    const a = store.takeProbe(hold.scope_key, "owner-a", time.now() + 600_000, time.now());
    const b = store.takeProbe(hold.scope_key, "owner-b", time.now() + 600_000, time.now());
    expect(a).not.toBeNull();
    expect(b).toBeNull();
  });

  test("repeated suppression keeps the original failure time and does not extend the retry time", () => {
    const cfg = config();
    const time = clock();
    const { send } = scripted(cfg, ["quota"]);
    const runtime = workRuntime(cfg, send, undefined, deps(time));
    runtime.begin("prompt", CONTEXT, META("a"));
    const before = item(storeOf(runtime).holds());
    for (let i = 0; i < 5; i += 1) {
      time.advance(60_000);
      runtime.begin(`prompt ${i}`, CONTEXT, META(`s${i}`));
    }
    const after = item(storeOf(runtime).holds());
    expect(after.failed_at).toBe(before.failed_at);
    expect(after.next_retry_at).toBe(before.next_retry_at);
    expect(after.suppressed).toBe(5);
  });

  test("a schema rejection never opens a binding (provider outage) hold", () => {
    const cfg = config();
    const { send } = scripted(cfg, [{ wrong: 1 }]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    runtime.begin("prompt", CONTEXT, META("a")).reject("schema", "invalid-output");
    expect(
      storeOf(runtime)
        .holds()
        .every((hold) => hold.scope === "request"),
    ).toBe(true);
  });

  test("enforce imports an open #330 breaker failure for the same role and prompt", () => {
    const cfg = config();
    const time = clock();
    recordBreaker(cfg, breakerKey("reflector", "prompt"), "reflector", "failed", "auth: expired", time.now() - 60_000);
    const { send, calls } = scripted(cfg, [{ memory: "ok" }]);
    const judgment = workRuntime(cfg, send, undefined, deps(time)).begin("prompt", CONTEXT, META("a"));
    expect(judgment.execution.kind).toBe("deferred");
    expect(calls).toHaveLength(0);
  });

  test("a store that cannot open defers in enforce and dispatches nothing", () => {
    const cfg = config();
    const blocked = { ...cfg, runtimeDir: join(scratch("ak-file-"), "not-a-dir") };
    writeFileSync(blocked.runtimeDir, "a file where the runtime directory should be");
    const { send, calls } = scripted(blocked, [{ memory: "ok" }]);
    const judgment = workRuntime(blocked, send, undefined, deps(clock())).begin("prompt", CONTEXT, META("a"));
    expect(judgment.execution.kind).toBe("deferred");
    expect(calls).toHaveLength(0);
  });
});

describe("coalescing and fencing", () => {
  const live: Owner = { id: "other-owner", pid: process.pid, pidStart: null, host: hostname() };

  test("a live claim by another owner coalesces the trigger without dispatching or waiting", () => {
    const cfg = config({ AK_LEARN_JUDGE_COALESCE: "1" });
    const time = clock();
    const { send, calls } = scripted(cfg, [{ memory: "ok" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(time));
    const store = storeOf(runtime);
    const first = runtime.begin("prompt", CONTEXT, META("a"));
    // Another owner holds the claim for this fingerprint (taken while the first had not finished).
    const fp = workFingerprint({
      ledgerScope: "a",
      role: "reflector",
      prompt: "prompt",
      gateVersion: "reflector@1",
      independence: "shared",
    });
    store.claim(fp, first.execution.logical_request_id, live, time.now() + 3_600_000, time.now() + 3_600_000 * 2);
    const follower = runtime.begin("prompt", CONTEXT, META("a"));
    expect(follower.execution).toMatchObject({ kind: "deferred", cause: "coalesced", scope: "claim" });
    expect(calls).toHaveLength(1);
  });

  test("a long synchronous execution keeps its claim: no takeover before the chain deadline", () => {
    const cfg = config({ AK_LEARN_JUDGE_COALESCE: "1" });
    const store = WorkStore.open(cfg.runtimeDir);
    const claimed = store.claim("fp", "req", live, T0 + 10 * 60_000, T0);
    expect(claimed.kind).toBe("owner");
    const intruder: Owner = { id: "intruder", pid: process.pid, pidStart: null, host: live.host };
    // Nine minutes in, past any short nominal lease, the claim still stands.
    expect(store.claim("fp", "req", intruder, T0 + 20 * 60_000, T0 + 9 * 60_000).kind).toBe("held");
  });

  test("a dead owner's claim is taken over with a new fence, and its late result cannot be accepted", () => {
    const cfg = config({ AK_LEARN_JUDGE_COALESCE: "1" });
    const store = WorkStore.open(cfg.runtimeDir);
    const dead: Owner = { id: "dead", pid: 2 ** 22 + 12_345, pidStart: null, host: live.host };
    const first = store.claim("fp", "req", dead, T0 + 3_600_000, T0);
    expect(first).toMatchObject({ kind: "owner", fence: 1 });
    store.markDispatched("fp", 1, "req", T0);
    const second = store.claim("fp", "req", live, T0 + 3_600_000, T0 + 1_000);
    expect(second).toMatchObject({ kind: "owner", fence: 2 });
    expect(second.kind === "owner" && second.recovered?.dispatched).toBe(1);
    const late = store.accept(
      {
        logical_request_id: "req",
        fingerprint: "fp",
        role: "reflector",
        ledger_scope: "a",
        gate_version: "g",
        independence: "shared",
        decision: "change",
        reply: "{}",
        fence: 1,
        call_ids: "[]",
      },
      T0 + 2_000,
    );
    expect(late).toBeNull();
    expect(store.fenceCurrent("fp", 2)).toBe(true);
  });

  test("fulfilling a result releases only its own fence, never a claim taken over since", () => {
    const cfg = config({ AK_LEARN_JUDGE_COALESCE: "1" });
    const store = WorkStore.open(cfg.runtimeDir);
    const dead: Owner = { id: "dead", pid: 2 ** 22 + 12_345, pidStart: null, host: live.host };
    const request = store.enqueue(
      { fingerprint: "fp", role: "reflector", project: "shop", ledgerScope: "a", lineage: "l" },
      T0,
    ).request.logical_request_id;
    store.claim("fp", request, dead, T0 + 3_600_000, T0);
    const accepted = store.accept(
      {
        logical_request_id: request,
        fingerprint: "fp",
        role: "reflector",
        ledger_scope: "a",
        gate_version: "g",
        independence: "shared",
        decision: "change",
        reply: "{}",
        fence: 1,
        call_ids: "[]",
      },
      T0 + 500,
    );
    expect(accepted).not.toBeNull();
    expect(store.claim("fp", request, live, T0 + 3_600_000, T0 + 1_000)).toMatchObject({ kind: "owner", fence: 2 });
    store.fulfill(request, accepted?.result_id ?? "", T0 + 2_000);
    expect(store.fenceCurrent("fp", 2)).toBe(true);
  });
});

function fulfilled(env: Record<string, string> = { AK_LEARN_JUDGE_REUSE: "reflector" }) {
  const cfg = config(env);
  const time = clock();
  const { send, calls } = scripted(cfg, [{ memory: "ok" }]);
  const runtime = workRuntime(cfg, send, undefined, deps(time));
  const book = ledger();
  const first = runtime.begin("prompt", CONTEXT, META(book.dir));
  first.accept("noop");
  first.apply(book, "noop");
  return { runtime, calls, book, time };
}

describe("accepted-result reuse", () => {
  test("exact eligible inputs reuse the accepted result without a process and without usage", () => {
    const { runtime, calls, book } = fulfilled();
    const again = runtime.begin("prompt", CONTEXT, META(book.dir));
    expect(again.execution.kind).toBe("reused");
    expect(calls).toHaveLength(1);
  });

  test("control: a role outside the allowlist is judged again", () => {
    const { runtime, calls, book } = fulfilled({});
    expect(runtime.begin("prompt", CONTEXT, META(book.dir)).execution.kind).toBe("candidate");
    expect(calls).toHaveLength(2);
  });

  test("changed evidence, gate version or ledger scope misses", () => {
    const { runtime, book } = fulfilled();
    expect(runtime.begin("prompt changed", CONTEXT, META(book.dir)).execution.kind).toBe("candidate");
    expect(runtime.begin("prompt", CONTEXT, { ledgerScope: book.dir, gateVersion: "reflector@2" }).execution.kind).toBe(
      "candidate",
    );
    expect(runtime.begin("prompt", CONTEXT, META("elsewhere")).execution.kind).toBe("candidate");
  });

  test("a rollback of the ledger revokes every cached result for it", () => {
    const { runtime, book } = fulfilled();
    runtime.revoke(book.dir);
    expect(runtime.begin("prompt", CONTEXT, META(book.dir)).execution.kind).toBe("candidate");
  });

  test("an independent seat is never served from a cache", () => {
    const cfg = config({ AK_LEARN_JUDGE_REUSE: "reflector" });
    const { send, calls } = scripted(cfg, [{ memory: "ok" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    const book = ledger();
    const meta = { ...META(book.dir), independence: "seat-b" };
    const first = runtime.begin("prompt", CONTEXT, meta);
    first.accept("noop");
    first.apply(book, "noop");
    expect(runtime.begin("prompt", CONTEXT, meta).execution.kind).toBe("candidate");
    expect(calls).toHaveLength(2);
  });

  test("a legacy (unmigrated) caller's reply never populates the cache", () => {
    const cfg = config({ AK_LEARN_JUDGE_REUSE: "reflector" });
    const { send, calls } = scripted(cfg, [{ memory: "ok" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    expect(runtime.judgeFn("prompt", CONTEXT)).toEqual({ memory: "ok" });
    expect(runtime.judgeFn("prompt", CONTEXT)).toEqual({ memory: "ok" });
    expect(calls).toHaveLength(2);
    expect(storeOf(runtime).pending()).toHaveLength(0);
  });
});

describe("compatibility and shadow", () => {
  test("legacy JudgeFn keeps object/null and the #330 breaker still suppresses", () => {
    const cfg = config({ AK_LEARN_JUDGE_POLICY: "legacy" });
    const { send, calls } = scripted(cfg, ["unknown"]);
    let suppressed = 0;
    const runtime = workRuntime(cfg, send, (prompt, context, link) => {
      if (calls.length > 0) {
        suppressed += 1;
        return { suppressed: "repeats" };
      }
      return { sent: send(prompt, context, { link }) };
    });
    expect(runtime.judgeFn("p", CONTEXT)).toBeNull();
    expect(runtime.judgeFn("p", CONTEXT)).toBeNull();
    expect(calls).toHaveLength(1);
    expect(suppressed).toBe(1);
  });

  test("shadow mode logs what enforce would do and makes no extra call", () => {
    const cfg = config({ AK_LEARN_JUDGE_POLICY: "shadow", AK_LEARN_JUDGE_BREAKER_HOURS: "0" });
    const time = clock();
    const { send, calls } = scripted(cfg, ["auth"]);
    const runtime = workRuntime(cfg, send, undefined, deps(time));
    runtime.begin("p", CONTEXT, META("a"));
    time.advance(60_000);
    runtime.begin("p2", CONTEXT, META("b"));
    expect(calls).toHaveLength(2);
    const shadow = events(cfg).filter((event) => event.event === "shadow");
    expect(shadow.at(-1)?.shadow).toEqual({ would: "deferred", cause: "binding:auth" });
  });
});

function rmIndexLock(book: Ledger): void {
  rmSync(join(book.dir, ".git", "index.lock"), { force: true });
}

describe("canary rollback (AK-EFF-10)", () => {
  test("enforce, legacy, enforce on one runtime: legacy ignores enforce holds and re-enabling resumes from the store", () => {
    const dir = join(scratch("ak-work-"), "config");
    const at = (policy: string) =>
      loadConfig({ CLAUDE_CONFIG_DIR: dir, AK_LEARN_JUDGE_POLICY: policy, AK_LEARN_JUDGE_BREAKER_HOURS: "0" });
    const time = clock();
    const enforce = at("enforce");
    const legacy = at("legacy");
    const failing = scripted(enforce, ["auth"]);
    workRuntime(enforce, failing.send, undefined, deps(time)).begin("p1", CONTEXT, META("a"));
    time.advance(60_000);
    // Re-enabling before any healthy call: the binding hold opened earlier is read back and still holds.
    const idle = scripted(enforce, [{ memory: "ok" }]);
    const held = workRuntime(enforce, idle.send, undefined, deps(time)).begin("p2", CONTEXT, META("b"));
    expect(held.execution).toMatchObject({ kind: "deferred", cause: "auth", scope: "binding" });
    expect(idle.calls).toHaveLength(0);
    // Rollback: the operator unsets the policy. Legacy dispatches although the enforce hold is open.
    const healthy = scripted(legacy, [{ memory: "ok" }]);
    const rolled = workRuntime(legacy, healthy.send, undefined, deps(time)).begin("p2", CONTEXT, META("b"));
    expect(rolled.execution.kind).toBe("candidate");
    expect(healthy.calls).toHaveLength(1);
    // Re-enabling after that healthy call on the same binding: the success it recorded closed the hold.
    const resumed = scripted(enforce, [{ memory: "ok" }]);
    const after = workRuntime(enforce, resumed.send, undefined, deps(time)).begin("p3", CONTEXT, META("c"));
    expect(after.execution.kind).toBe("candidate");
    expect(resumed.calls).toHaveLength(1);
  });
});
