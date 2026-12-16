/**
 * The judge executor's correctness cases (ADR-0019; mission brief section 9). Every judge here is a
 * scripted send, so no process runs and nothing is billed. Each case states the observation the
 * brief requires; the controls beside them show the same assertion failing when the guarded
 * behavior is absent.
 */
import { describe, expect, spyOn, test } from "bun:test";
import Ajv from "ajv";
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { EVENTS_FILE, Ledger } from "../../src/learn/core/ledger.ts";
import { nextRetryAt } from "../../src/learn/core/policy.ts";
import { SECRET_REDACTIONS_FILE } from "../../src/learn/core/store.ts";
import { WORK_STORE_FILE, WorkStore, type Owner } from "../../src/learn/core/work-store.ts";
import { type FailureCause, type JsonObject, type WorkEvent, workFingerprint } from "../../src/learn/core/work.ts";
import { assessHealth } from "../../src/learn/memory/health.ts";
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

/** A reuse-enabled config whose one binding declares capability `version`. */
function declared(version: string): LearnConfig {
  return config({
    AK_LEARN_JUDGE_REUSE: "reflector",
    AK_LEARN_JUDGE_BINDING: JSON.stringify({ binding_id: "fixture", capability_version: version }),
  });
}

const META = (scope: string) => ({ ledgerScope: scope, gateVersion: "reflector@1" });
/** Meta for a prompt built from the ledger as it stands: its HEAD keys reuse (`WorkStore.reusable`). */
const HEAD = (book: Ledger) => ({ ...META(book.dir), preHead: book.head() });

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

  test("a staging failure is never no-op: its effects are rolled back and the request stays open", () => {
    const cfg = config();
    const { send, calls } = scripted(cfg, [{ memory: "new" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    const book = ledger();
    const judgment = runtime.begin("prompt", CONTEXT, HEAD(book));
    judgment.accept("change");
    writeFileSync(book.path("memory.md"), "new\n");
    writeFileSync(join(book.dir, ".git", "index.lock"), "");
    expect(judgment.apply(book, "reflect")).toMatchObject({ kind: "failed", stage: "stage" });
    expect(readFileSync(book.path("memory.md"), "utf8")).toBe("start\n");
    expect(storeOf(runtime).pending()).toHaveLength(1);
    rmIndexLock(book);
    // Outside the reuse allowlist the failed result is not served again: the request is judged anew.
    expect(runtime.begin("prompt", CONTEXT, HEAD(book)).execution.kind).toBe("candidate");
    expect(calls).toHaveLength(2);
  });

  test("an allowlisted role applies its failed result again at the same HEAD without a new judgment", () => {
    const cfg = config({ AK_LEARN_JUDGE_REUSE: "reflector" });
    const { send, calls } = scripted(cfg, [{ memory: "new" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    const book = ledger();
    const judgment = runtime.begin("prompt", CONTEXT, HEAD(book));
    judgment.accept("change");
    writeFileSync(book.path("memory.md"), "new\n");
    writeFileSync(join(book.dir, ".git", "index.lock"), "");
    expect(judgment.apply(book, "reflect").kind).toBe("failed");
    rmIndexLock(book);
    const retry = runtime.begin("prompt", CONTEXT, HEAD(book));
    expect(retry.execution.kind).toBe("reused");
    expect(retry.accept("change")).not.toBeNull();
    writeFileSync(book.path("memory.md"), "new\n");
    expect(retry.apply(book, "reflect").kind).toBe("committed");
    expect(calls).toHaveLength(1);
    expect(storeOf(runtime).pending()).toHaveLength(0);
  });

  test("reconcile never commits or fulfils an application whose commit failed", () => {
    const cfg = config();
    const { send, calls } = scripted(cfg, [{ memory: "new" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    const book = ledger();
    const head = book.head();
    const judgment = runtime.begin("prompt", CONTEXT, META(book.dir));
    expect(judgment.accept("change")).not.toBeNull();
    writeFileSync(join(book.dir, ".git", "index.lock"), "");
    expect(judgment.apply(book, "reflect").kind).toBe("failed");
    rmIndexLock(book);
    expect(runtime.reconcile(book).map((receipt) => receipt.kind)).toEqual([]);
    expect(book.head()).toBe(head);
    expect(storeOf(runtime).pending()).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  test("an interrupted commit that did not land is rolled back by reconcile, never certified", () => {
    const cfg = config();
    const { send } = scripted(cfg, [{ memory: "new" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    const book = ledger();
    const head = book.head();
    const judgment = runtime.begin("prompt", CONTEXT, META(book.dir));
    judgment.accept("change");
    writeFileSync(book.path("memory.md"), "half written\n");
    writeFileSync(book.path("extra.md"), "partial\n");
    // The process dies after recording the attempt and before its commit.
    judgment.prepare();
    expect(runtime.reconcile(book)).toEqual([
      { kind: "failed", stage: "reconcile", reason: "interrupted before its commit; effects rolled back" },
    ]);
    expect(readFileSync(book.path("memory.md"), "utf8")).toBe("start\n");
    expect(existsSync(book.path("extra.md"))).toBe(false);
    expect(book.head()).toBe(head);
    expect(storeOf(runtime).pending()).toHaveLength(1);
  });

  test("an interrupted batch commit that landed is reconciled for every result from its trailers", () => {
    const cfg = config();
    const { send } = scripted(cfg, [{ memory: "a" }, { memory: "b" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    const book = ledger();
    const a = runtime.begin("p1", CONTEXT, { ...META(book.dir), lineage: "a" });
    const b = runtime.begin("p2", CONTEXT, { ...META(book.dir), lineage: "b" });
    a.accept("change");
    b.accept("change");
    writeFileSync(book.path("memory.md"), "both effects\n");
    a.prepare();
    b.prepare();
    // The batch commit lands with both trailers, then the process dies before recording it.
    expect(book.commitReceipt("both", a.applyIdOf(), [b.applyIdOf() ?? ""]).kind).toBe("committed");
    const head = book.head();
    expect(runtime.reconcile(book).map((receipt) => receipt.kind)).toEqual(["committed", "committed"]);
    expect(book.head()).toBe(head);
    expect(storeOf(runtime).pending()).toHaveLength(0);
  });

  test("a failed batch commit rolls back every result's effects; the retried commit trails each result", () => {
    const cfg = config();
    const { send } = scripted(cfg, [{ memory: "a" }, { memory: "b" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    const book = ledger();
    const a = runtime.begin("p1", CONTEXT, { ...META(book.dir), lineage: "a" });
    const b = runtime.begin("p2", CONTEXT, { ...META(book.dir), lineage: "b" });
    a.accept("change");
    b.accept("change");
    writeFileSync(book.path("memory.md"), "both effects\n");
    writeFileSync(join(book.dir, ".git", "index.lock"), "");
    expect(a.apply(book, "both", [a, b]).kind).toBe("failed");
    expect(readFileSync(book.path("memory.md"), "utf8")).toBe("start\n");
    rmIndexLock(book);
    expect(runtime.reconcile(book)).toEqual([]);
    writeFileSync(book.path("memory.md"), "both effects\n");
    expect(a.apply(book, "both", [a, b]).kind).toBe("committed");
    const body = book.git(["log", "-1", "--format=%B"]).stdout;
    expect(body).toContain(`Ak-Apply-Id: ${a.applyIdOf() ?? "none"}`);
    expect(body).toContain(`Ak-Apply-Id: ${b.applyIdOf() ?? "none"}`);
    expect(storeOf(runtime).pending()).toHaveLength(0);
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

/** The first quota retry's delay after T0 for a reply carrying `text`. */
const quotaDelay = (text: string) => nextRetryAt("quota", 1, T0, text, () => 0.5, 0) - T0;

describe("failure policy", () => {
  test("a quota retry hint is read in its stated unit, and an unknown unit is not read as seconds", () => {
    expect(quotaDelay("retry-after: 120")).toBe(120_000);
    expect(quotaDelay("retry after 30 s")).toBe(30_000);
    expect(quotaDelay("Please retry after 5 minutes")).toBe(5 * 60_000);
    expect(quotaDelay("retry-after: 2 hours")).toBe(2 * 3_600_000);
    // An unknown unit falls back to the quota backoff (15 minutes at the first failure).
    expect(quotaDelay("retry after 3 days")).toBe(15 * 60_000);
  });

  test("a request superseded between its enqueue and its dispatch is not dispatched again", () => {
    const store = WorkStore.open(config({ AK_LEARN_JUDGE_COALESCE: "1" }).runtimeDir);
    const at = T0;
    const first = store.enqueue(
      { fingerprint: "f1", role: "reflector", project: "shop", ledgerScope: "a", lineage: "l" },
      at,
    ).request.logical_request_id;
    store.enqueue({ fingerprint: "f2", role: "reflector", project: "shop", ledgerScope: "a", lineage: "l" }, at + 1);
    expect(store.request(first)?.state).toBe("superseded");
    const owner: Owner = { id: "owner", pid: process.pid, pidStart: null, host: hostname() };
    const claimed = store.claim("f1", first, owner, at + 3_600_000, at + 2);
    expect(claimed.kind).toBe("owner");
    expect(store.markDispatched("f1", claimed.kind === "owner" ? claimed.fence : -1, first, at + 2)).toBe(false);
    expect(store.request(first)?.state).toBe("superseded");
    expect(store.fenceCurrent("f1", claimed.kind === "owner" ? claimed.fence : -1)).toBe(false);
    expect(store.markDispatchedUnclaimed(first, at + 3)).toBe(false);
    expect(store.request(first)?.state).toBe("superseded");
  });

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
        .map((hold) => hold.scope),
    ).toEqual(["request"]);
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

/** Within or past the executor's own claim deadline, another owner begins the same work mid-call. */
function midCall(elapsed: (chainMs: number) => number) {
  const cfg = config({ AK_LEARN_JUDGE_COALESCE: "1" });
  const time = clock();
  const book = ledger();
  // One configured binding: the executor's deadline is two judge timeouts plus the claim margin.
  const chainMs = 2 * cfg.judgeTimeoutMs + 60_000;
  const intruder = scripted(cfg, [{ memory: "intruder" }]);
  const kinds: string[] = [];
  const reply = scripted(cfg, [{ memory: "slow" }]);
  const slow: SendFn = (prompt, context, options) => {
    time.advance(elapsed(chainMs));
    kinds.push(
      workRuntime(cfg, intruder.send, undefined, deps(time)).begin(prompt, CONTEXT, META(book.dir)).execution.kind,
    );
    return reply.send(prompt, context, options);
  };
  workRuntime(cfg, slow, undefined, deps(time)).begin("prompt", CONTEXT, META(book.dir));
  return { kinds, intruder };
}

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

  test("a long synchronous execution keeps its claim: no takeover before the executor's chain deadline", () => {
    const { kinds, intruder } = midCall((chainMs) => chainMs - 1_000);
    expect(kinds).toEqual(["deferred"]);
    expect(intruder.calls).toHaveLength(0);
  });

  test("control: past the executor's chain deadline the claim is taken over", () => {
    const { kinds, intruder } = midCall((chainMs) => chainMs + 1_000);
    expect(kinds).toEqual(["candidate"]);
    expect(intruder.calls).toHaveLength(1);
  });

  test("a dead owner's claim is taken over with a new fence, and its late result cannot be accepted", () => {
    const cfg = config({ AK_LEARN_JUDGE_COALESCE: "1" });
    const store = WorkStore.open(cfg.runtimeDir);
    const dead: Owner = { id: "dead", pid: 2 ** 22 + 12_345, pidStart: null, host: live.host };
    // An open request, so only the fence can refuse the late result.
    const req = store.enqueue(
      { fingerprint: "fp", role: "reflector", project: "shop", ledgerScope: "a", lineage: "l" },
      T0,
    ).request.logical_request_id;
    const first = store.claim("fp", req, dead, T0 + 3_600_000, T0);
    expect(first).toMatchObject({ kind: "owner", fence: 1 });
    store.markDispatched("fp", 1, req, T0);
    const second = store.claim("fp", req, live, T0 + 3_600_000, T0 + 1_000);
    expect(second).toMatchObject({ kind: "owner", fence: 2 });
    expect(second.kind === "owner" && second.recovered?.dispatched).toBe(1);
    const late = store.accept(
      {
        logical_request_id: req,
        fingerprint: "fp",
        role: "reflector",
        ledger_scope: "a",
        gate_version: "g",
        independence: "shared",
        decision: "change",
        reply: "{}",
        fence: 1,
        call_ids: "[]",
        pre_head: null,
        pre_tree: null,
        binding_revision: null,
      },
      live.id,
      T0 + 2_000,
    );
    expect(late).toBeNull();
    expect(store.fenceCurrent("fp", 2)).toBe(true);
  });

  test("retention never prunes a result an unsettled application of another request still applies", () => {
    const cfg = config();
    const store = WorkStore.open(cfg.runtimeDir);
    const DAY = 86_400_000;
    const enqueue = (lineage: string, at: number) =>
      store.enqueue({ fingerprint: "fp", role: "reflector", project: "shop", ledgerScope: "a", lineage }, at).request
        .logical_request_id;
    const source = enqueue("l", T0);
    const result = store.accept(
      {
        logical_request_id: source,
        fingerprint: "fp",
        role: "reflector",
        ledger_scope: "a",
        gate_version: "g",
        independence: "shared",
        decision: "change",
        reply: "{}",
        fence: null,
        call_ids: "[]",
        pre_head: null,
        pre_tree: null,
        binding_revision: null,
      },
      live.id,
      T0,
    );
    if (result === null) throw new Error("accept refused");
    store.fulfill(source, result.result_id, T0);
    const reusing = enqueue("l2", T0 + 31 * DAY);
    const application = {
      result_id: result.result_id,
      ledger_scope: "a",
      pre_head: null,
      sha: null,
      stage: null,
      reason: null,
      request_id: reusing,
    };
    store.recordApplication({ ...application, apply_id: "reuse", state: "prepared" }, T0 + 31 * DAY);
    store.prune(T0 + 32 * DAY);
    // Reconcile must still find the interrupted application of the reusing request.
    expect(store.unapplied("a").map((row) => row.apply_id)).toEqual(["reuse"]);
    store.recordApplication({ ...application, apply_id: "reuse", state: "rolled_back" }, T0 + 32 * DAY);
    store.prune(T0 + 32 * DAY);
    expect(store.result(result.result_id)).toBeNull();
    store.close();
  });

  test("the store never serves a result accepted at an independent seat", () => {
    const AT = { head: "head", tree: "tree", bindings: "bindings" };
    const cfg = config();
    const store = WorkStore.open(cfg.runtimeDir);
    const req = store.enqueue(
      { fingerprint: "fp-seat", role: "reflector", project: "shop", ledgerScope: "a", lineage: "seat" },
      T0,
    ).request.logical_request_id;
    const row = {
      logical_request_id: req,
      fingerprint: "fp-seat",
      role: "reflector",
      ledger_scope: "a",
      gate_version: "g",
      independence: "seat-b",
      decision: "noop" as const,
      reply: "{}",
      fence: null,
      call_ids: "[]",
      pre_head: "head",
      pre_tree: "tree",
      binding_revision: "bindings",
    };
    expect(store.accept(row, live.id, T0)).not.toBeNull();
    expect(store.reusable("fp-seat", "g", "a", "seat-b", AT)).toBeNull();
    // Control: the same row at a shared seat is served.
    const shared = store.enqueue(
      { fingerprint: "fp-shared", role: "reflector", project: "shop", ledgerScope: "a", lineage: "shared" },
      T0,
    ).request.logical_request_id;
    store.accept({ ...row, logical_request_id: shared, fingerprint: "fp-shared", independence: "shared" }, live.id, T0);
    expect(store.reusable("fp-shared", "g", "a", "shared", AT)).not.toBeNull();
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
        pre_head: null,
        pre_tree: null,
        binding_revision: null,
      },
      dead.id,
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
  const first = runtime.begin("prompt", CONTEXT, HEAD(book));
  first.accept("noop");
  first.apply(book, "noop");
  return { runtime, calls, book, time };
}

describe("accepted-result reuse", () => {
  test("exact eligible inputs reuse the accepted result without a process and without usage", () => {
    const { runtime, calls, book } = fulfilled();
    const again = runtime.begin("prompt", CONTEXT, HEAD(book));
    expect(again.execution.kind).toBe("reused");
    expect(calls).toHaveLength(1);
  });

  test("control: a role outside the allowlist is judged again", () => {
    const { runtime, calls, book } = fulfilled({});
    expect(runtime.begin("prompt", CONTEXT, HEAD(book)).execution.kind).toBe("candidate");
    expect(calls).toHaveLength(2);
  });

  test("changed evidence, gate version or ledger scope misses", () => {
    const { runtime, book } = fulfilled();
    expect(runtime.begin("prompt changed", CONTEXT, HEAD(book)).execution.kind).toBe("candidate");
    expect(runtime.begin("prompt", CONTEXT, { ...HEAD(book), gateVersion: "reflector@2" }).execution.kind).toBe(
      "candidate",
    );
    expect(runtime.begin("prompt", CONTEXT, META("elsewhere")).execution.kind).toBe("candidate");
  });

  test("a rollback of the ledger revokes every cached result for it", () => {
    const { runtime, book } = fulfilled();
    runtime.revoke(book.dir);
    expect(runtime.begin("prompt", CONTEXT, HEAD(book)).execution.kind).toBe("candidate");
  });

  test("an independent seat is never served from a cache", () => {
    const cfg = config({ AK_LEARN_JUDGE_REUSE: "reflector" });
    const { send, calls } = scripted(cfg, [{ memory: "ok" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    const book = ledger();
    const meta = { ...HEAD(book), independence: "seat-b" };
    const first = runtime.begin("prompt", CONTEXT, meta);
    first.accept("noop");
    first.apply(book, "noop");
    expect(runtime.begin("prompt", CONTEXT, meta).execution.kind).toBe("candidate");
    expect(calls).toHaveLength(2);
  });

  test("a legacy (unmigrated) caller's reply is returned, never left pending and never cached", () => {
    const cfg = config({ AK_LEARN_JUDGE_REUSE: "reflector" });
    const { send, calls } = scripted(cfg, [{ memory: "ok" }]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    expect(runtime.judgeFn("prompt", CONTEXT)).toEqual({ memory: "ok" });
    expect(runtime.judgeFn("prompt", CONTEXT)).toEqual({ memory: "ok" });
    expect(calls).toHaveLength(2);
    expect(storeOf(runtime).pending()).toHaveLength(0);
  });

  test("a fresh ledger HEAD misses the cache: a result is reused only at the HEAD it was accepted at", () => {
    const { runtime, calls, book } = fulfilled();
    expect(runtime.begin("prompt", CONTEXT, HEAD(book)).execution.kind).toBe("reused");
    writeFileSync(book.path("memory.md"), "state changed\n");
    book.commit("changed");
    expect(runtime.begin("prompt", CONTEXT, HEAD(book)).execution.kind).toBe("candidate");
    expect(calls).toHaveLength(2);
  });

  test("a reused result is not applied once the ledger has moved past its HEAD", () => {
    const { runtime, book } = fulfilled();
    const again = runtime.begin("prompt", CONTEXT, HEAD(book));
    expect(again.execution.kind).toBe("reused");
    writeFileSync(book.path("memory.md"), "moved\n");
    book.commit("moved");
    expect(again.accept("noop")).toBeNull();
  });
});

const DAY_AND_AN_HOUR = 25 * 3_600_000;

/** The pending-work alert reasons a health check at `at` reports. */
function pendingAlert(cfg: LearnConfig, at: number): string[] {
  return assessHealth(cfg, 2, at).alerts.filter((reason) => reason.startsWith("judge work pending"));
}

describe("unmigrated callers outside enforce close every request (G14)", () => {
  test("one failed legacy call does not raise a judge-work-pending alert a day later", () => {
    const cfg = config({ AK_LEARN_JUDGE_POLICY: "legacy" });
    const { send, calls } = scripted(cfg, ["timeout"]);
    const runtime = workRuntime(cfg, send, undefined, deps(clock()));
    expect(runtime.judgeFn("tidy prompt", CONTEXT)).toBeNull();
    expect(calls).toHaveLength(1);
    expect(pendingAlert(cfg, T0 + DAY_AND_AN_HOUR)).toEqual([]);
    expect(storeOf(runtime).pending()).toEqual([]);
  });

  test("a legacy breaker suppression leaves nothing pending", () => {
    const cfg = config({ AK_LEARN_JUDGE_POLICY: "legacy" });
    const { send, calls } = scripted(cfg, [{ memory: "unused" }]);
    const runtime = workRuntime(cfg, send, () => ({ suppressed: "repeats" }), deps(clock()));
    expect(runtime.judgeFn("suppressed", CONTEXT)).toBeNull();
    expect(calls).toHaveLength(0);
    expect(pendingAlert(cfg, T0 + DAY_AND_AN_HOUR)).toEqual([]);
    expect(storeOf(runtime).pending()).toEqual([]);
  });

  test("a role-declared unavailable in legacy leaves nothing pending", () => {
    const cfg = config({ AK_LEARN_JUDGE_POLICY: "legacy" });
    const runtime = workRuntime(cfg, scripted(cfg, ["role-unavailable"]).send, undefined, deps(clock()));
    expect(runtime.judgeFn("declared", CONTEXT)).toBeNull();
    expect(pendingAlert(cfg, T0 + DAY_AND_AN_HOUR)).toEqual([]);
    expect(storeOf(runtime).pending()).toEqual([]);
  });

  test("shadow dispatches through the same path and closes the same way", () => {
    const cfg = config({ AK_LEARN_JUDGE_POLICY: "shadow" });
    const runtime = workRuntime(cfg, scripted(cfg, ["transient"]).send, undefined, deps(clock()));
    expect(runtime.judgeFn("shadowed", CONTEXT)).toBeNull();
    expect(storeOf(runtime).pending()).toEqual([]);
  });

  test("control: under enforce an unmigrated failure stays deferred and alerts after the window", () => {
    const cfg = config();
    const runtime = workRuntime(cfg, scripted(cfg, ["timeout"]).send, undefined, deps(clock()));
    expect(runtime.judgeFn("tidy prompt", CONTEXT)).toBeNull();
    expect(
      storeOf(runtime)
        .pending()
        .map((row) => row.state),
    ).toEqual(["deferred"]);
    expect(pendingAlert(cfg, T0 + DAY_AND_AN_HOUR)).toHaveLength(1);
  });

  test("control: a migrated role's legacy failure stays deferred for its next run", () => {
    const cfg = config({ AK_LEARN_JUDGE_POLICY: "legacy" });
    const runtime = workRuntime(cfg, scripted(cfg, ["timeout"]).send, undefined, deps(clock()));
    expect(runtime.begin("reflect prompt", CONTEXT, META(ledger().dir)).execution.kind).toBe("failed");
    expect(
      storeOf(runtime)
        .pending()
        .map((row) => row.state),
    ).toEqual(["deferred"]);
  });
});

describe("compatibility and shadow", () => {
  test("legacy JudgeFn keeps object/null and returns null for a dispatch the breaker suppresses", () => {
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

describe("fencing after acceptance (review item 38)", () => {
  test("a judgment revoked after acceptance cannot commit, and its effects are rolled back", () => {
    const cfg = config();
    const runtime = workRuntime(cfg, scripted(cfg, [{ memory: "old" }]).send, undefined, deps(clock()));
    const book = ledger();
    const head = book.head();
    const judgment = runtime.begin("prompt", CONTEXT, META(book.dir));
    expect(judgment.accept("change")).not.toBeNull();
    runtime.revoke(book.dir);
    writeFileSync(book.path("memory.md"), "revoked\n");
    expect(judgment.apply(book, "revoked")).toMatchObject({ kind: "failed", stage: "fence" });
    expect(book.head()).toBe(head);
    expect(readFileSync(book.path("memory.md"), "utf8")).toBe("start\n");
  });

  test("a rollback keeps a raw event an unlocked hook appended after acceptance", () => {
    const cfg = config();
    const runtime = workRuntime(cfg, scripted(cfg, [{ memory: "old" }]).send, undefined, deps(clock()));
    const book = new Ledger(join(scratch("ak-work-ledger-"), "ledger")).ensure({
      "memory.md": "start\n",
      [EVENTS_FILE]: "",
    });
    const judgment = runtime.begin("prompt", CONTEXT, META(book.dir));
    expect(judgment.accept("change")).not.toBeNull();
    runtime.revoke(book.dir);
    writeFileSync(book.path("memory.md"), "revoked\n");
    appendFileSync(book.path(EVENTS_FILE), '{"id":"e"}\n');
    appendFileSync(book.path(SECRET_REDACTIONS_FILE), '{"file":"memory.md"}\n');
    const receipt = judgment.apply(book, "revoked");
    expect(receipt).toMatchObject({ kind: "failed", stage: "fence" });
    expect(receipt.kind === "failed" ? receipt.reason : "").toEndWith("effects rolled back");
    expect(readFileSync(book.path("memory.md"), "utf8")).toBe("start\n");
    expect(readFileSync(book.path(EVENTS_FILE), "utf8")).toBe('{"id":"e"}\n');
    expect(readFileSync(book.path(SECRET_REDACTIONS_FILE), "utf8")).toBe('{"file":"memory.md"}\n');
  });

  test("control: the same judgment without the revoke commits", () => {
    const cfg = config();
    const runtime = workRuntime(cfg, scripted(cfg, [{ memory: "old" }]).send, undefined, deps(clock()));
    const book = ledger();
    const judgment = runtime.begin("prompt", CONTEXT, META(book.dir));
    expect(judgment.accept("change")).not.toBeNull();
    writeFileSync(book.path("memory.md"), "kept\n");
    expect(judgment.apply(book, "kept").kind).toBe("committed");
  });

  test("a prompt superseded by changed evidence in its lineage cannot be accepted", () => {
    const cfg = config({ AK_LEARN_JUDGE_COALESCE: "1" });
    const runtime = workRuntime(
      cfg,
      scripted(cfg, [{ memory: "old" }, { memory: "new" }]).send,
      undefined,
      deps(clock()),
    );
    const book = ledger();
    const old = runtime.begin("old prompt", CONTEXT, META(book.dir));
    const next = runtime.begin("changed evidence", CONTEXT, META(book.dir));
    expect(next.accept("change")).not.toBeNull();
    expect(old.accept("change")).toBeNull();
  });

  test("a superseded result accepted before its successor arrived is refused at apply", () => {
    const cfg = config({ AK_LEARN_JUDGE_COALESCE: "1" });
    const runtime = workRuntime(
      cfg,
      scripted(cfg, [{ memory: "old" }, { memory: "new" }]).send,
      undefined,
      deps(clock()),
    );
    const book = ledger();
    const old = runtime.begin("old prompt", CONTEXT, META(book.dir));
    expect(old.accept("change")).not.toBeNull();
    runtime.begin("changed evidence", CONTEXT, META(book.dir));
    writeFileSync(book.path("memory.md"), "old\n");
    expect(old.apply(book, "old")).toMatchObject({ kind: "failed", stage: "fence" });
    expect(readFileSync(book.path("memory.md"), "utf8")).toBe("start\n");
  });

  test("a failed application of a superseded request is not reported as unsettled", () => {
    const cfg = config();
    const runtime = workRuntime(
      cfg,
      scripted(cfg, [{ memory: "old" }, { memory: "new" }]).send,
      undefined,
      deps(clock()),
    );
    const book = ledger();
    const old = runtime.begin("old prompt", CONTEXT, HEAD(book));
    expect(old.accept("change")).not.toBeNull();
    writeFileSync(book.path("other.md"), "someone else\n");
    book.commit("moved");
    writeFileSync(book.path("memory.md"), "old\n");
    expect(old.apply(book, "old")).toMatchObject({ kind: "failed", stage: "fence" });
    const store = storeOf(runtime);
    expect(store.unsettledApplications(Number.MAX_SAFE_INTEGER)).toBe(1);
    runtime.begin("changed evidence", CONTEXT, HEAD(book));
    expect(store.unsettledApplications(Number.MAX_SAFE_INTEGER)).toBe(0);
  });

  test("a ledger that moves between acceptance and apply refuses the apply", () => {
    const cfg = config();
    const runtime = workRuntime(cfg, scripted(cfg, [{ memory: "x" }]).send, undefined, deps(clock()));
    const book = ledger();
    const judgment = runtime.begin("prompt", CONTEXT, HEAD(book));
    expect(judgment.accept("change")).not.toBeNull();
    writeFileSync(book.path("other.md"), "someone else\n");
    book.commit("moved");
    const head = book.head();
    writeFileSync(book.path("memory.md"), "x\n");
    expect(judgment.apply(book, "x")).toMatchObject({
      kind: "failed",
      stage: "fence",
      reason: "ledger moved since acceptance; effects rolled back over the moved HEAD",
    });
    expect(book.head()).toBe(head);
    // The refused effect is taken back; the other writer's committed file is never reverted.
    expect(readFileSync(book.path("memory.md"), "utf8")).toBe("start\n");
    expect(readFileSync(book.path("other.md"), "utf8")).toBe("someone else\n");
    // So the next ordinary commit cannot stage the refused bytes (re-review round 2, finding 2).
    writeFileSync(book.path("next.md"), "unrelated\n");
    expect(book.commit("unrelated")).not.toBeNull();
    expect(book.git(["show", "HEAD:memory.md"]).stdout).toBe("start\n");
  });

  test("a judgment whose ledger moved after its prompt was built is stale at acceptance", () => {
    const cfg = config();
    const runtime = workRuntime(cfg, scripted(cfg, [{ memory: "x" }]).send, undefined, deps(clock()));
    const book = ledger();
    const judgment = runtime.begin("prompt", CONTEXT, HEAD(book));
    writeFileSync(book.path("memory.md"), "someone else\n");
    book.commit("moved");
    expect(judgment.accept("change")).toBeNull();
  });

  test("a judgment refused as stale at acceptance releases its claim, so the next owner is not coalesced", () => {
    const cfg = config({ AK_LEARN_JUDGE_COALESCE: "1" });
    const time = clock();
    const book = ledger();
    const first = workRuntime(cfg, scripted(cfg, [{ memory: "x" }]).send, undefined, deps(time));
    const judgment = first.begin("prompt", CONTEXT, HEAD(book));
    expect(judgment.execution.kind).toBe("candidate");
    writeFileSync(book.path("memory.md"), "someone else\n");
    book.commit("moved");
    expect(judgment.accept("change")).toBeNull();
    const next = workRuntime(cfg, scripted(cfg, [{ memory: "y" }]).send, undefined, deps(time));
    expect(next.begin("prompt", CONTEXT, HEAD(book)).execution.kind).toBe("candidate");
  });
});

describe("policy transitions (review item 38)", () => {
  test("legacy defers, without dispatching, while an enforce owner holds a live claim", () => {
    const cfg = config({ AK_LEARN_JUDGE_COALESCE: "1" });
    const time = clock();
    const book = ledger();
    const active = workRuntime(cfg, scripted(cfg, [{ memory: "one" }]).send, undefined, deps(time)).begin(
      "prompt",
      CONTEXT,
      META(book.dir),
    );
    expect(active.execution.kind).toBe("candidate");
    const legacyCfg = { ...cfg, judgePolicy: { ...cfg.judgePolicy, mode: "legacy" as const } };
    const legacyScript = scripted(legacyCfg, [{ memory: "two" }]);
    const legacy = workRuntime(legacyCfg, legacyScript.send, undefined, deps(time));
    expect(legacy.begin("prompt", CONTEXT, META(book.dir)).execution).toMatchObject({
      kind: "deferred",
      cause: "coalesced",
    });
    expect(legacyScript.calls).toHaveLength(0);
    // Control: once the enforce owner settles, legacy dispatches.
    expect(active.accept("change")).not.toBeNull();
    writeFileSync(book.path("memory.md"), "one\n");
    expect(active.apply(book, "one").kind).toBe("committed");
    expect(legacy.begin("prompt", CONTEXT, META(book.dir)).execution.kind).toBe("candidate");
    expect(legacyScript.calls).toHaveLength(1);
  });

  test("a legacy result cannot be accepted under a live enforce claim taken after it dispatched", () => {
    const cfg = config({ AK_LEARN_JUDGE_COALESCE: "1", AK_LEARN_JUDGE_POLICY: "legacy" });
    const time = clock();
    const book = ledger();
    const legacy = workRuntime(cfg, scripted(cfg, [{ memory: "late" }]).send, undefined, deps(time));
    const judgment = legacy.begin("prompt", CONTEXT, META(book.dir));
    expect(judgment.execution.kind).toBe("candidate");
    const enforceCfg = { ...cfg, judgePolicy: { ...cfg.judgePolicy, mode: "enforce" as const } };
    workRuntime(enforceCfg, scripted(enforceCfg, [{ memory: "owner" }]).send, undefined, deps(time)).begin(
      "prompt",
      CONTEXT,
      META(book.dir),
    );
    expect(judgment.accept("change")).toBeNull();
  });

  test("a binding hold's retry time and dependency are recorded on the deferred request", () => {
    const cfg = config({ AK_LEARN_JUDGE_BREAKER_HOURS: "0" });
    const time = clock();
    const runtime = workRuntime(cfg, scripted(cfg, ["auth"]).send, undefined, deps(time));
    const judgment = runtime.begin("prompt", CONTEXT, META("scope"));
    expect(judgment.execution.kind).toBe("failed");
    const [request] = storeOf(runtime).pending();
    const [hold] = storeOf(runtime).holds();
    expect(hold?.next_retry_at).not.toBeNull();
    expect(request).toMatchObject({ cause: "auth", next_retry_at: hold?.next_retry_at, dependency: "binding-hold" });
  });

  test("shadow predicts a reuse and a coalesced claim, as enforce would act", () => {
    const dir = join(scratch("ak-work-"), "config");
    const at = (policy: string) =>
      loadConfig({
        CLAUDE_CONFIG_DIR: dir,
        AK_LEARN_JUDGE_POLICY: policy,
        AK_LEARN_JUDGE_REUSE: "reflector",
        AK_LEARN_JUDGE_COALESCE: "1",
      });
    const time = clock();
    const book = ledger();
    const enforce = workRuntime(at("enforce"), scripted(at("enforce"), [{ memory: "ok" }]).send, undefined, deps(time));
    const first = enforce.begin("prompt", CONTEXT, HEAD(book));
    first.accept("noop");
    first.apply(book, "noop");
    const shadowCfg = at("shadow");
    const shadow = workRuntime(shadowCfg, scripted(shadowCfg, [{ memory: "ok" }]).send, undefined, deps(time));
    shadow.begin("prompt", CONTEXT, HEAD(book));
    enforce.begin("other", CONTEXT, HEAD(book));
    shadow.begin("other", CONTEXT, HEAD(book));
    const predicted = events(shadowCfg)
      .filter((event) => event.event === "shadow")
      .map((event) => event.shadow);
    expect(predicted).toEqual([{ would: "reused" }, { would: "deferred", cause: "coalesced" }]);
  });
});

describe("application and reuse boundaries (re-review round 2)", () => {
  test("effects written before prepare are rolled back by the next runtime, never staged by a later commit", () => {
    const cfg = config();
    const src = scripted(cfg, [{ memory: "new" }]);
    const runtime = workRuntime(cfg, src.send, undefined, deps(clock()));
    const book = ledger();
    const judgment = runtime.begin("prompt", CONTEXT, HEAD(book));
    expect(judgment.accept("change")).not.toBeNull();
    writeFileSync(book.path("memory.md"), "uncommitted effect\n");
    storeOf(runtime).close();
    const restart = workRuntime(cfg, src.send, undefined, deps(clock()));
    expect(restart.reconcile(book)).toEqual([
      { kind: "failed", stage: "reconcile", reason: "interrupted before its commit; effects rolled back" },
    ]);
    expect(readFileSync(book.path("memory.md"), "utf8")).toBe("start\n");
    writeFileSync(book.path("next.md"), "unrelated\n");
    expect(book.commit("unrelated")).not.toBeNull();
    expect(book.git(["show", "HEAD:memory.md"]).stdout).toBe("start\n");
    expect(storeOf(restart).request(judgment.execution.logical_request_id)?.dependency).toBe("application-retry");
  });

  test("a revoked result is refused even when an older commit carries its apply id", () => {
    const cfg = config();
    const runtime = workRuntime(cfg, scripted(cfg, [{ memory: "new" }]).send, undefined, deps(clock()));
    const book = ledger();
    // Control: a commit carrying the apply id directly on the accepted HEAD is found again, not redone.
    const landed = runtime.begin("landed prompt", CONTEXT, HEAD(book));
    expect(landed.accept("change")).not.toBeNull();
    writeFileSync(book.path("landed.md"), "landed\n");
    const sha = book.commitReceipt("landed", landed.applyIdOf());
    if (sha.kind !== "committed") throw new Error(`expected a commit, got ${sha.kind}`);
    expect(landed.apply(book, "retry")).toMatchObject({ kind: "committed", sha: sha.sha });
    expect(book.head()).toBe(sha.sha);
    const judgment = runtime.begin("prompt", CONTEXT, HEAD(book));
    expect(judgment.accept("change")).not.toBeNull();
    writeFileSync(book.path("memory.md"), "applied\n");
    const first = judgment.apply(book, "initial");
    if (first.kind !== "committed") throw new Error(`expected a commit, got ${first.kind}`);
    expect(book.revert(first.sha)).toBe(true);
    runtime.revoke(book.dir);
    writeFileSync(book.path("memory.md"), "resurrected\n");
    expect(judgment.apply(book, "revoked retry")).toMatchObject({ kind: "failed", stage: "fence" });
    expect(readFileSync(book.path("memory.md"), "utf8")).toBe("start\n");
    expect(storeOf(runtime).application(first.apply_id ?? "")?.state).toBe("committed");
  });

  test("an accepted fence-less result is refused while another owner claims its request", () => {
    const cfg = config({ AK_LEARN_JUDGE_COALESCE: "1" });
    const legacyCfg = { ...cfg, judgePolicy: { ...cfg.judgePolicy, mode: "legacy" as const } };
    const time = clock();
    const legacy = workRuntime(legacyCfg, scripted(legacyCfg, [{ memory: "old" }]).send, undefined, deps(time));
    const enforce = workRuntime(cfg, scripted(cfg, [{ memory: "new" }]).send, undefined, deps(time));
    const book = ledger();
    const old = legacy.begin("same", CONTEXT, HEAD(book));
    expect(old.accept("change")).not.toBeNull();
    const active = enforce.begin("same", CONTEXT, HEAD(book));
    expect(active.execution.kind).toBe("candidate");
    writeFileSync(book.path("memory.md"), "legacy wrote during enforce claim\n");
    expect(old.apply(book, "legacy during claim")).toMatchObject({
      kind: "failed",
      stage: "fence",
      reason: "another owner claims this request; effects rolled back",
    });
    // Control: once the enforce owner lets its claim go, the legacy result applies.
    active.reject("schema", "invalid-output");
    writeFileSync(book.path("memory.md"), "legacy after release\n");
    expect(old.apply(book, "legacy after release").kind).toBe("committed");
  });

  test("a result revoked between reuse selection and accept is refused", () => {
    const cfg = config({ AK_LEARN_JUDGE_REUSE: "reflector" });
    const runtime = workRuntime(cfg, scripted(cfg, [{ memory: "old" }]).send, undefined, deps(clock()));
    const book = ledger();
    const meta = HEAD(book);
    const first = runtime.begin("same", CONTEXT, meta);
    expect(first.accept("noop")).not.toBeNull();
    expect(first.apply(book, "noop").kind).toBe("no_change");
    // Control: an unrevoked reuse is accepted and applied.
    const control = runtime.begin("same", CONTEXT, meta);
    expect(control.execution.kind).toBe("reused");
    expect(control.accept("noop")).not.toBeNull();
    expect(control.apply(book, "noop").kind).toBe("no_change");
    const reused = runtime.begin("same", CONTEXT, meta);
    expect(reused.execution.kind).toBe("reused");
    runtime.revoke(book.dir);
    expect(reused.accept("noop")).toBeNull();
  });

  test("a moved HEAD misses reuse even when the working tree is unchanged", () => {
    const cfg = config({ AK_LEARN_JUDGE_REUSE: "reflector" });
    const runtime = workRuntime(cfg, scripted(cfg, [{ memory: "old" }]).send, undefined, deps(clock()));
    const book = ledger();
    const first = runtime.begin("same", CONTEXT, HEAD(book));
    expect(first.accept("noop")).not.toBeNull();
    expect(first.apply(book, "noop").kind).toBe("no_change");
    // Control: the same HEAD and tree is a cache hit.
    const selected = runtime.begin("same", CONTEXT, HEAD(book));
    expect(selected.execution.kind).toBe("reused");
    expect(book.git(["commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "empty"]).code).toBe(0);
    // Selected before HEAD moved, the reuse is refused at acceptance; selected after, it is a miss.
    expect(selected.accept("noop")).toBeNull();
    expect(runtime.begin("same", CONTEXT, HEAD(book)).execution.kind).toBe("candidate");
  });

  test("an uncommitted ledger change misses reuse at the same HEAD", () => {
    const cfg = config({ AK_LEARN_JUDGE_REUSE: "reflector" });
    const runtime = workRuntime(cfg, scripted(cfg, [{ memory: "old" }]).send, undefined, deps(clock()));
    const book = ledger();
    const meta = HEAD(book);
    const first = runtime.begin("same rendered prompt", CONTEXT, meta);
    expect(first.accept("noop")).not.toBeNull();
    expect(first.apply(book, "noop").kind).toBe("no_change");
    // Control: the unchanged ledger is a cache hit.
    expect(runtime.begin("same rendered prompt", CONTEXT, meta).execution.kind).toBe("reused");
    writeFileSync(book.path("memory.md"), "changed dependency\n");
    expect(runtime.begin("same rendered prompt", CONTEXT, meta).execution.kind).toBe("candidate");
  });

  test("a changed binding capability version misses reuse", () => {
    const cfg = declared("v1");
    const book = ledger();
    const meta = HEAD(book);
    const initial = workRuntime(cfg, scripted(cfg, [{ memory: "a" }]).send, undefined, deps(clock()));
    const first = initial.begin("same", CONTEXT, meta);
    expect(first.accept("noop")).not.toBeNull();
    expect(first.apply(book, "initial no-op").kind).toBe("no_change");
    const same = { ...declared("v1"), runtimeDir: cfg.runtimeDir };
    expect(
      workRuntime(same, scripted(same, [{}]).send, undefined, deps(clock())).begin("same", CONTEXT, meta).execution
        .kind,
    ).toBe("reused");
    const later = { ...declared("v2"), runtimeDir: cfg.runtimeDir };
    expect(
      workRuntime(later, scripted(later, [{}]).send, undefined, deps(clock())).begin("same", CONTEXT, meta).execution
        .kind,
    ).toBe("candidate");
  });

  test("a landed reused application is reconciled against the request that reused it", () => {
    const cfg = config({ AK_LEARN_JUDGE_REUSE: "reflector" });
    const src = scripted(cfg, [{ memory: "accepted" }]);
    const runtime = workRuntime(cfg, src.send, undefined, deps(clock()));
    const book = ledger();
    const meta = HEAD(book);
    const first = runtime.begin("same", CONTEXT, meta);
    expect(first.accept("noop")).not.toBeNull();
    expect(first.apply(book, "initial no-op").kind).toBe("no_change");
    const reused = runtime.begin("same", CONTEXT, meta);
    if (reused.execution.kind !== "reused") throw new Error(`expected reuse, got ${reused.execution.kind}`);
    const current = reused.execution.logical_request_id;
    expect(current).not.toBe(first.execution.logical_request_id);
    expect(reused.accept("noop")).not.toBeNull();
    writeFileSync(book.path("screened-id"), "new bookkeeping\n");
    reused.prepare();
    expect(book.commitReceipt("reuse", reused.applyIdOf()).kind).toBe("committed");
    storeOf(runtime).close();
    const restart = workRuntime(cfg, src.send, undefined, deps(clock()));
    expect(restart.reconcile(book).map((receipt) => receipt.kind)).toEqual(["committed"]);
    expect(storeOf(restart).request(current)?.state).toBe("fulfilled");
  });
});

describe("reuse records and dispatch guards (re-review round 3)", () => {
  test("a reuse by another request keeps the source request's application record intact", () => {
    const cfg = config({ AK_LEARN_JUDGE_REUSE: "reflector" });
    const runtime = workRuntime(cfg, scripted(cfg, [{ memory: "x" }]).send, undefined, deps(clock()));
    const book = ledger();
    const meta = HEAD(book);
    const first = runtime.begin("same", CONTEXT, meta);
    expect(first.accept("noop")).not.toBeNull();
    expect(first.apply(book, "noop").kind).toBe("no_change");
    const sourceApply = first.applyIdOf();
    if (sourceApply === null) throw new Error("no source apply id");
    const store = storeOf(runtime);
    const source = first.execution.logical_request_id;
    expect(store.application(sourceApply)).toMatchObject({ state: "no_effect_required", request_id: source });
    const reused = runtime.begin("same", CONTEXT, meta);
    expect(reused.execution.kind).toBe("reused");
    expect(reused.accept("noop")).not.toBeNull();
    // The reusing request's application is a row of its own, prepared under its own request.
    const own = reused.applyIdOf();
    expect(own).not.toBe(sourceApply);
    expect(store.application(own ?? "")).toMatchObject({
      state: "prepared",
      request_id: reused.execution.logical_request_id,
    });
    expect(store.application(sourceApply)).toMatchObject({ state: "no_effect_required", request_id: source });
    expect(reused.apply(book, "noop again").kind).toBe("no_change");
    expect(store.application(own ?? "")?.state).toBe("no_effect_required");
    expect(store.application(sourceApply)).toMatchObject({ state: "no_effect_required", request_id: source });
  });

  test("control: the request's own accepted result keeps one application record across its retries", () => {
    const cfg = config({ AK_LEARN_JUDGE_REUSE: "reflector" });
    const runtime = workRuntime(cfg, scripted(cfg, [{ memory: "x" }]).send, undefined, deps(clock()));
    const book = ledger();
    const first = runtime.begin("same", CONTEXT, HEAD(book));
    const resultId = first.accept("change");
    if (resultId === null) throw new Error("not accepted");
    writeFileSync(book.path("memory.md"), "x\n");
    writeFileSync(join(book.dir, ".git", "index.lock"), "");
    expect(first.apply(book, "reflect").kind).toBe("failed");
    rmIndexLock(book);
    const retry = runtime.begin("same", CONTEXT, HEAD(book));
    expect(retry.execution.kind).toBe("reused");
    expect(retry.accept("change")).toBe(resultId);
    writeFileSync(book.path("memory.md"), "x\n");
    expect(retry.apply(book, "reflect").kind).toBe("committed");
    const raw = new Database(join(cfg.runtimeDir, WORK_STORE_FILE));
    try {
      const rows = raw
        .query<{ state: string }, [string]>("SELECT state FROM applications WHERE result_id = ?1")
        .all(resultId);
      expect(rows.map((row) => row.state)).toEqual(["committed"]);
    } finally {
      raw.close();
    }
  });

  for (const coalesce of ["1", "0"])
    test(`a request superseded between its enqueue and its dispatch is reported unavailable, not coalesced (coalesce=${coalesce})`, () => {
      const cfg = config({ AK_LEARN_JUDGE_COALESCE: coalesce });
      const { send, calls } = scripted(cfg, [{ memory: "never sent" }]);
      const spy = WorkStore.open(cfg.runtimeDir);
      let superseded = "";
      // The clock is read once the request is enqueued and before it is dispatched: a newer prompt
      // for the same lineage lands there, as a concurrent trigger would.
      const now = (): number => {
        const open = spy.pending();
        if (superseded === "" && open.length === 1) {
          superseded = item(open).logical_request_id;
          spy.enqueue(
            { fingerprint: "newer", role: "reflector", project: "shop", ledgerScope: "a", lineage: "reflector\0a" },
            T0 + 1,
          );
        }
        return T0;
      };
      const runtime = workRuntime(cfg, send, undefined, { now, random: () => 0.5 });
      const judgment = runtime.begin("prompt", CONTEXT, META("a"));
      expect(superseded).toBe(judgment.execution.logical_request_id);
      expect(spy.request(superseded)?.state).toBe("superseded");
      expect(calls).toHaveLength(0);
      expect(judgment.execution).toMatchObject({ kind: "unavailable", source: "policy", call_ids: [] });
      expect(judgment.reply).toEqual({ unavailable: "request superseded before dispatch" });
      const kinds = events(cfg).map((event) => event.event);
      expect(kinds).not.toContain("coalesced");
      expect(kinds).not.toContain("dispatched");
      expect(kinds).toContain("unavailable");
    });
});

interface LegacyCrash {
  accepted: boolean;
  receipts: string[];
  head: string;
}

/** A legacy accept, then a stopped process, a restart's reconcile and an unrelated commit. */
function legacyCrash(failRecord: boolean, method: "recordApplication" | "accept" = "recordApplication"): LegacyCrash {
  const cfg = config({ AK_LEARN_JUDGE_POLICY: "legacy" });
  const src = scripted(cfg, [{ memory: "new" }]);
  const runtime = workRuntime(cfg, src.send, undefined, deps(clock()));
  const book = ledger();
  const spy = spyOn(WorkStore.prototype, method);
  if (failRecord)
    spy.mockImplementation(() => {
      throw new Error("SQLITE_BUSY: injected");
    });
  let accepted: string | null;
  try {
    accepted = runtime.begin("prompt", CONTEXT, HEAD(book)).accept("change");
  } finally {
    spy.mockRestore();
  }
  // A role writes its effects only after an accepted result.
  if (accepted !== null) writeFileSync(book.path("memory.md"), "uncommitted effect\n");
  storeOf(runtime).close();
  const restart = workRuntime(cfg, src.send, undefined, deps(clock()));
  const receipts = restart.reconcile(book).map((receipt) => receipt.kind);
  writeFileSync(book.path("next.md"), "unrelated\n");
  expect(book.commit("unrelated")).not.toBeNull();
  return { accepted: accepted !== null, receipts, head: book.git(["show", "HEAD:memory.md"]).stdout };
}

function ownerNamed(id: string): Owner {
  return { id, pid: process.pid, pidStart: null, host: hostname() };
}

describe("legacy acceptance and claim release (re-review round 4)", () => {
  test("a legacy accept whose prepared record cannot be written is refused, so no effect rides a later commit", () => {
    expect(legacyCrash(true)).toEqual({ accepted: false, receipts: [], head: "start\n" });
  });

  test("a legacy accept whose result row cannot be written is refused, so no effect rides a later commit", () => {
    expect(legacyCrash(true, "accept")).toEqual({ accepted: false, receipts: [], head: "start\n" });
  });

  test("control: with a working store the legacy accept proceeds and the stopped effect is rolled back", () => {
    expect(legacyCrash(false)).toEqual({ accepted: true, receipts: ["failed"], head: "start\n" });
  });

  test("an unmigrated reply under enforce and coalescing releases its claim for the next owner", () => {
    const cfg = config({ AK_LEARN_JUDGE_COALESCE: "1" });
    const src = scripted(cfg, [{ memory: "x" }]);
    const time = clock();
    expect(
      workRuntime(cfg, src.send, undefined, deps(time, ownerNamed("A"))).judgeFn("same prompt", CONTEXT),
    ).not.toBeNull();
    time.advance(1000);
    const reply = workRuntime(cfg, src.send, undefined, deps(time, ownerNamed("B"))).judgeFn("same prompt", CONTEXT);
    expect({ calls: src.calls.length, replied: reply !== null }).toEqual({ calls: 2, replied: true });
  });

  test("a role-unavailable judgment under enforce and coalescing releases its claim", () => {
    const cfg = config({ AK_LEARN_JUDGE_COALESCE: "1" });
    const time = clock();
    const runtime = workRuntime(cfg, scripted(cfg, ["role-unavailable"]).send, undefined, deps(time, ownerNamed("A")));
    expect(runtime.begin("same prompt", CONTEXT, META("scope-c")).execution.kind).toBe("unavailable");
    const store = storeOf(runtime);
    const request = item(store.pending());
    expect(store.claimHeld(request.fingerprint, "B", time.now())).toBeNull();
  });
});

/** A current store turned back into a version-1 store that lacks `results.binding_revision`. */
function olderStore(refuseVersionWrite: boolean): string {
  const dir = scratch("ak-work-migrate-");
  WorkStore.open(dir).close();
  const raw = new Database(join(dir, WORK_STORE_FILE));
  raw.exec("ALTER TABLE results DROP COLUMN binding_revision");
  raw.exec("UPDATE meta SET value = '1' WHERE key = 'version'");
  if (refuseVersionWrite)
    raw.exec(
      "CREATE TRIGGER refuse_version BEFORE INSERT ON meta BEGIN SELECT RAISE(ABORT, 'injected: version write refused'); END",
    );
  raw.close();
  return dir;
}

interface MigrationState {
  bindingRevision: boolean;
  version: string | null;
}

function migrationState(dir: string): MigrationState {
  const raw = new Database(join(dir, WORK_STORE_FILE));
  try {
    const columns = raw.query<{ name: string }, []>("PRAGMA table_info(results)").all();
    const version = raw.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'version'").get();
    return {
      bindingRevision: columns.some((info) => info.name === "binding_revision"),
      version: version?.value ?? null,
    };
  } finally {
    raw.close();
  }
}

describe("store migration (re-review round 5)", () => {
  test("a migration that fails part way leaves the older store as it was, so a retry starts clean", () => {
    const dir = olderStore(true);
    expect(() => WorkStore.open(dir)).toThrow("injected: version write refused");
    // The column added before the failure is rolled back with the version write.
    expect(migrationState(dir)).toEqual({ bindingRevision: false, version: "1" });
  });

  test("control: the same older store migrates whole when nothing fails", () => {
    const dir = olderStore(false);
    WorkStore.open(dir).close();
    expect(migrationState(dir)).toEqual({ bindingRevision: true, version: "2" });
  });
});
