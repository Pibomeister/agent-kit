import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runLearn } from "../../src/learn/cli.ts";
import { reportKey } from "../../src/learn/core/task.ts";
import { SPAN_FILE, type SpanRow, sessionKey, spanRows } from "../../src/learn/core/trace.ts";
import { ensureMemoryLedger, memoryDir, SECTIONS, writeLesson } from "../../src/learn/memory/ledger.ts";
import { ledgerId, OUTCOMES_FILE } from "../../src/learn/memory/outcomes.ts";
import { RawStore } from "../../src/learn/memory/raw-store.ts";
import { registerRoot } from "../../src/learn/memory/registry.ts";
import { EVENTS_FILE, reviewLedger } from "../../src/learn/review/ledger.ts";
import { readFleetLedger } from "../../src/learn/sources/fleet-ledger.ts";
import type { TokenSplit } from "../../src/learn/sources/worker-sessions.ts";
import { taskLedger } from "../../src/learn/task-ledger.ts";
import { gitRepo, reportedTask, scratch, testContext, type TestContext } from "./helpers.ts";

const DAY_MS = 86_400_000;
const SPLIT = { input_uncached: 10, cache_read: 90, cache_write: 5, output: 7 };

interface Shop {
  ctx: TestContext;
  root: string;
  /** The memory ledger and its id. */
  dir: string;
  id: string;
  fleetPath: string;
}

function shop(env: Record<string, string> = {}): Shop {
  const root = gitRepo(join(scratch(), "shop"));
  const fleetPath = join(scratch(), "fleet-memory.jsonl");
  const ctx = testContext({ cwd: root, env });
  registerRoot(ctx.config, root);
  const memory = ensureMemoryLedger(memoryDir(ctx.config, root));
  writeFileSync(memory.path("memory.md"), `${SECTIONS.join("\n")}\n`);
  writeLesson(
    memory.path("lessons", "ls-001.md"),
    { id: "ls-001", statement: "run bun test before pushing", status: "confirmed", confidence: "0.9" },
    "\n",
  );
  writeFileSync(reviewLedger(ctx.config, root).path("guardrails.md"), "# Guardrails\n\n- [rp-001] read the diff\n");
  writeFileSync(fleetPath, "");
  return { ctx, root, dir: memory.dir, id: ledgerId(memory.dir), fleetPath };
}

async function hook(
  at: Shop,
  verb: string | readonly string[],
  session: string,
  env: Record<string, string>,
  prompt?: string,
) {
  const code = await runLearn(["hook", ...[verb].flat()], {
    cwd: at.root,
    io: { out: () => undefined, err: (line) => at.ctx.err.push(line) },
    env: { ...at.ctx.env, ...env },
    judge: at.ctx.judge,
    stdin: JSON.stringify({ cwd: at.root, session_id: session, prompt }),
  });
  expect(code).toBe(0);
}

/** One worker session on `task`: its start hook, then one prompt hook per prompt, with `flags`. */
async function work(
  at: Shop,
  name: string,
  task: string,
  prompts: readonly string[] = ["add the cart page"],
  flags: readonly string[] = [],
) {
  await hook(at, "session-start", name, { FM_TASK_ID: task });
  for (const prompt of prompts) await hook(at, ["prompt", ...flags], name, { FM_TASK_ID: task }, prompt);
}

/** The prompt hook's span rows, read as the task ledger reads them: a row the schema refuses is gone. */
function promptSpans(at: Shop): SpanRow[] {
  return spanRows(at.ctx.config).filter((row) => row.name === "hook.prompt");
}

function rewritePromptSpans(at: Shop, update: (row: SpanRow, index: number) => SpanRow): void {
  let index = 0;
  const rows = spanRows(at.ctx.config).map((row) => (row.name === "hook.prompt" ? update(row, index++) : row));
  writeFileSync(join(at.ctx.config.runtimeDir, SPAN_FILE), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

const NAG = "Item 30 is In progress but nothing is running. Resume it or set it to Waiting.";
const NUDGE =
  "Orca checked back: if you asked your owner a question and they have not answered, set the item to Needs you so they see it.";
const HOLD = "──── From: fleet-supervisor (status) ────\nHold. The base branch is moving.";

interface FleetLine {
  event: string;
  task: string;
  ts?: number;
  event_id?: string;
  [member: string]: string | number | null | undefined;
}

function fleet(at: Shop, ...lines: FleetLine[]): void {
  const ts = Math.floor(Date.now() / 1000);
  appendFileSync(at.fleetPath, lines.map((entry) => `${JSON.stringify({ v: 1, ts, ...entry })}\n`).join(""));
}

const dispatched = (task: string, kind = "ship") => ({ event: "task.dispatched", task, kind, project: "client-x" });
const merged = (task: string) => ({
  event: "task.verified_outcome",
  task,
  outcome: "merged",
  checker: "fm-merge-outcome",
});

/** The session record a capture would store, with the cache split its host reported. */
function captured(at: Shop, name: string, token_split: TokenSplit | null = SPLIT): void {
  const row = { memory_session_id: `mem-${name}`, native_id: name, ...(token_split !== null && { token_split }) };
  RawStore.of(at.dir).addWorkers([], [row], at.dir);
}

/** One episode row in a memory ledger, with the session key and shown ids `taskLedger` joins on. */
function putEpisode(dir: string, sid: string, session: string | null, shown?: string[]): void {
  if (session === null) throw new Error("the fixture has a salt");
  const episode = { sid, obs: 1, session, ...(shown !== undefined && { shown }) };
  RawStore.of(dir).putEpisodes([episode], dir);
}

/** The report over the history the fleet ledger holds; `task-outcomes.test.ts` covers the default source. */
function report(at: Shop, days = 7, now = Date.now()) {
  const found = taskLedger(at.ctx.config, now, days, { legacyFleetLedger: at.fleetPath });
  if (found === null) throw new Error("the fixture has a salt");
  return found;
}

describe("ak learn stats tasks --legacy-fleet-ledger", () => {
  test("a task's row joins arm, shown ids, corrections, tokens and the attested outcome", async () => {
    const at = shop();
    await work(at, "s-1", "fix-login", ["add the cart page", "no, use the shared button component"]);
    await work(at, "s-2", "fix-login");
    captured(at, "s-1");
    captured(at, "s-2");
    fleet(
      at,
      dispatched("fix-login"),
      { event: "task.finished", task: "fix-login", outcome: "done" },
      merged("fix-login"),
    );
    const found = report(at);
    expect(found).toMatchObject({ tasks: 1, complete: 1, completeness_pct: 100, open: 0 });
    // Firstmate checked it, but its ledger holds no revision, acceptance version or receipt.
    expect(found.outcomes).toMatchObject({ verified: 0, attested: 1 });
    expect(found.rows).toEqual([
      {
        task: reportedTask(at.ctx.config, "fix-login"),
        kind: "ship",
        started_at: found.rows[0]?.started_at ?? "",
        open: false,
        attempts: null,
        sessions: 2,
        arm: "treated",
        shown: [`${at.id}:ls-001`, `${at.id}:rp-001`],
        corrections: { C1: 1 },
        tokens: { input_uncached: 20, cache_read: 180, cache_write: 10, output: 14 },
        tokens_ieq: 120.5,
        outcome: { state: "attested", missing_checks: ["tested-revision", "acceptance-version", "receipt"] },
        missing: [],
      },
    ]);
    // Nothing that names the task, its project or what was typed leaves the report.
    expect(JSON.stringify(found)).not.toMatch(/fix-login|client-x|shared button|s-1/);
  });

  test("a fleet ledger that cannot be read leaves outcomes missing and completeness unknown", async () => {
    const at = shop();
    rmSync(at.fleetPath);
    await work(at, "s-1", "fix-login");
    captured(at, "s-1");
    const found = report(at);
    expect(found.source).toMatchObject({ kind: "legacy-fleet-ledger", outcomes: { state: "unreadable" } });
    expect(found.rows[0]).toMatchObject({ outcome: { state: "missing" }, missing: ["outcome"], open: false });
    expect(found).toMatchObject({ tasks: 1, complete: 0, completeness_pct: null, completeness: { state: "unknown" } });
  });

  test("a worker's done is a claim until it is verified; its failed needs no check", async () => {
    const at = shop();
    for (const task of ["claimed", "failed"]) {
      await work(at, `s-${task}`, task);
      captured(at, `s-${task}`);
      fleet(at, dispatched(task));
    }
    fleet(at, { event: "task.finished", task: "claimed", outcome: "done" });
    fleet(at, { event: "task.finished", task: "failed", outcome: "failed" });
    const rows = new Map(report(at).rows.map((row) => [row.task, row]));
    expect(rows.get(reportedTask(at.ctx.config, "claimed"))).toMatchObject({
      outcome: { state: "claimed" },
      missing: ["outcome"],
      open: true,
    });
    expect(rows.get(reportedTask(at.ctx.config, "failed"))).toMatchObject({ missing: [], open: false });
  });

  test("a dispatched task no session ever joined counts against completeness", async () => {
    const at = shop();
    await work(at, "s-1", "seen");
    captured(at, "s-1");
    fleet(
      at,
      dispatched("seen"),
      merged("seen"),
      dispatched("unseen"),
      merged("unseen"),
      dispatched("mate", "secondmate"),
    );
    const found = report(at);
    expect(found).toMatchObject({ tasks: 2, complete: 1, completeness_pct: 50 });
    expect(found.excluded.secondmates).toBe(1);
    expect(found.rows.find((row) => row.sessions === 0)?.missing).toEqual(["arm", "shown", "corrections", "tokens"]);
  });

  test("one unobserved session leaves the task's counts missing, not low", async () => {
    const at = shop();
    await work(at, "s-1", "half");
    // The second session ran where no prompt hook is wired, on a host that reports no cache counters.
    await work(at, "s-2", "half", []);
    captured(at, "s-1");
    captured(at, "s-2", null);
    fleet(at, dispatched("half"), merged("half"));
    expect(report(at).rows[0]).toMatchObject({
      sessions: 2,
      corrections: null,
      tokens: null,
      missing: ["corrections", "tokens"],
    });
  });

  test("Episode.shown names the guardrails once the start spans have rotated away", async () => {
    const at = shop();
    await work(at, "s-1", "fix-login");
    const spans = join(at.ctx.config.runtimeDir, SPAN_FILE);
    const kept = readFileSync(spans, "utf8")
      .split("\n")
      .filter((text) => !text.includes("hook.session-start"));
    writeFileSync(spans, kept.join("\n"));
    // The start's row counts one guardrail no source names, so the ids are incomplete.
    expect(report(at).rows[0]?.shown).toBeNull();
    putEpisode(at.dir, "mem-s-1", sessionKey(at.ctx.config, "s-1"), ["rp-001", "ls-001"]);
    expect(report(at).rows[0]?.shown).toEqual([`${at.id}:ls-001`, `${at.id}:rp-001`]);
  });

  test("Episode.shown unions across registered roots after start spans rotate", async () => {
    const at = shop();
    const otherRoot = gitRepo(join(scratch(), "other-shop"));
    registerRoot(at.ctx.config, otherRoot);
    const otherMemory = ensureMemoryLedger(memoryDir(at.ctx.config, otherRoot));
    const otherId = ledgerId(otherMemory.dir);
    await work(at, "s-1", "fix-login");
    const spans = join(at.ctx.config.runtimeDir, SPAN_FILE);
    const kept = readFileSync(spans, "utf8")
      .split("\n")
      .filter((text) => !text.includes("hook.session-start"));
    writeFileSync(spans, kept.join("\n"));
    const key = sessionKey(at.ctx.config, "s-1");
    putEpisode(at.dir, "mem-a", key, ["rp-001", "ls-001"]);
    putEpisode(otherMemory.dir, "mem-b", key, ["rp-002", "ls-002"]);
    expect(report(at).rows[0]?.shown).toEqual(
      [`${at.id}:ls-001`, `${at.id}:rp-001`, `${otherId}:ls-002`, `${otherId}:rp-002`].toSorted(),
    );
  });

  test("a correction another detector recorded is counted under its class, and one with no class is not", async () => {
    const at = shop();
    await work(at, "s-1", "fix-login");
    captured(at, "s-1");
    const path = reviewLedger(at.ctx.config, at.root).path(EVENTS_FILE);
    const event = { kind: "correction", class: "C2", source: "stall-nag", session: sessionKey(at.ctx.config, "s-1") };
    const rows = [
      event,
      { ...event, session: "mem-s-1" },
      { ...event, session: "elsewhere" },
      { ...event, kind: "finding" },
      { kind: "correction", source: "stall-nag", session: event.session },
      { ...event, class: "C8" },
      { ...event, class: "C1", source: "correction" },
    ];
    appendFileSync(path, `${rows.map((row) => JSON.stringify(row)).join("\n")}\nnot json\n`);
    expect(report(at).rows[0]?.corrections).toEqual({ C1: 0, C2: 2 });
  });

  test("machine corrections through the prompt hook keep their spans and count once, by class, never as C1", async () => {
    const at = shop();
    await work(at, "s-1", "fix-login", [NAG, NUDGE, HOLD, "add the cart page"]);
    captured(at, "s-1");
    fleet(at, dispatched("fix-login"), merged("fix-login"));
    const spans = promptSpans(at);
    expect(spans.map((row) => row.attrs.machine)).toEqual([["C2"], ["C3"], ["C4"], undefined]);
    expect(spans.map((row) => row.attrs.captured)).toEqual([false, false, false, false]);
    expect(report(at).rows[0]).toMatchObject({ corrections: { C1: 0, C2: 1, C3: 1, C4: 1 }, missing: [] });
  });

  test("Claude's --machine-only hook measures no C1, so corrections stay missing rather than C1 0", async () => {
    const at = shop();
    const prompts = [NAG, "no, use the shared button component", "add the cart page"];
    await work(at, "s-1", "fix-login", prompts, ["--machine-only"]);
    captured(at, "s-1");
    fleet(at, dispatched("fix-login"), merged("fix-login"));
    const spans = promptSpans(at);
    expect(spans).toHaveLength(3);
    expect(spans.map((row) => row.attrs.human_detector)).toEqual([false, false, false]);
    expect(spans[0]?.attrs.machine).toEqual(["C2"]);
    expect(report(at).rows[0]).toMatchObject({ corrections: null, missing: ["corrections"] });
  });

  test("a session whose prompt spans mix human_detector true and false counts C1 only from the true spans", async () => {
    const at = shop();
    const correction = "no, use the shared button component";
    await hook(at, "session-start", "s-1", { FM_TASK_ID: "fix-login" });
    await hook(at, ["prompt", "--machine-only"], "s-1", { FM_TASK_ID: "fix-login" }, NAG);
    await hook(at, "prompt", "s-1", { FM_TASK_ID: "fix-login" }, correction);
    await hook(at, ["prompt", "--machine-only"], "s-1", { FM_TASK_ID: "fix-login" }, correction);
    captured(at, "s-1");
    fleet(at, dispatched("fix-login"), merged("fix-login"));
    const spans = promptSpans(at);
    expect(spans.map((row) => row.attrs.human_detector)).toEqual([false, true, false]);
    expect(spans.map((row) => row.attrs.captured)).toEqual([false, true, false]);
    expect(spans[0]?.attrs.machine).toEqual(["C2"]);
    expect(report(at).rows[0]).toMatchObject({ corrections: { C1: 1, C2: 1 }, missing: [] });
    rewritePromptSpans(at, (row, index) => (index === 2 ? { ...row, attrs: { ...row.attrs, captured: true } } : row));
    expect(promptSpans(at).map((row) => row.attrs.human_detector)).toEqual([false, true, false]);
    expect(promptSpans(at).map((row) => row.attrs.captured)).toEqual([false, true, true]);
    expect(report(at).rows[0]).toMatchObject({ corrections: { C1: 1, C2: 1 }, missing: [] });
  });

  test("legacy prompt spans that omit human_detector still count C1", async () => {
    const at = shop();
    await work(at, "s-1", "fix-login", ["add the cart page", "no, use the shared button component"]);
    captured(at, "s-1");
    fleet(at, dispatched("fix-login"), merged("fix-login"));
    rewritePromptSpans(at, (row) => ({
      ...row,
      attrs: Object.fromEntries(Object.entries(row.attrs).filter(([key]) => key !== "human_detector")),
    }));
    expect(promptSpans(at).map((row) => row.attrs.human_detector)).toEqual([undefined, undefined]);
    expect(promptSpans(at).map((row) => row.attrs.captured)).toEqual([false, true]);
    expect(report(at).rows[0]).toMatchObject({ corrections: { C1: 1 }, missing: [] });
  });

  test("a Codex prompt carrying a relay and a person's correction keeps its C1 span beside the C4", async () => {
    const at = shop();
    await work(at, "s-1", "fix-login", [`${HOLD}\nremember: use the shared button component`], ["--source", "codex"]);
    captured(at, "s-1");
    fleet(at, dispatched("fix-login"), merged("fix-login"));
    const [span, ...rest] = promptSpans(at);
    expect(rest).toEqual([]);
    expect(span?.attrs).toMatchObject({ machine: ["C4"], captured: true, human_detector: true });
    expect(span?.attrs.detection).toBe("explicit");
    expect(report(at).rows[0]).toMatchObject({ corrections: { C1: 1, C4: 1 }, missing: [] });
  });

  test("claude-mem episode sid resolves non-prompt-hook corrections without a worker session row", async () => {
    const at = shop();
    await work(at, "claude-s-1", "fix-claude");
    putEpisode(at.dir, "cmem-sid-1", sessionKey(at.ctx.config, "claude-s-1"));
    const path = reviewLedger(at.ctx.config, at.root).path(EVENTS_FILE);
    appendFileSync(
      path,
      `${JSON.stringify({ kind: "correction", class: "C3", source: "claude-mem", session: "cmem-sid-1" })}\n`,
    );
    expect(report(at).rows[0]?.corrections).toEqual({ C1: 0, C3: 1 });
  });

  test("ieq weighs the token split and is null without a cache-write counter", async () => {
    const at = shop();
    await work(at, "s-1", "priced");
    captured(at, "s-1", { input_uncached: 1000, cache_read: 2000, cache_write: 400, output: 100 });
    await work(at, "s-2", "codex");
    captured(at, "s-2", { input_uncached: 1000, cache_read: 2000, cache_write: null, output: 100 });
    await work(at, "s-3", "unseen");
    const rows = new Map(report(at).rows.map((row) => [row.task, row]));
    const ieq = (task: string) => rows.get(reportedTask(at.ctx.config, task))?.tokens_ieq;
    // 1000 + 0.1 x 2000 + 1.25 x 400 + 5 x 100, the eval plan's weights.
    expect(ieq("priced")).toBe(2200);
    expect(ieq("codex")).toBeNull();
    expect(ieq("unseen")).toBeNull();
    expect(rows.get(reportedTask(at.ctx.config, "codex"))?.missing).not.toContain("tokens");
  });

  test("a session whose start span rotated away reads its corrections as missing, not as a low count", async () => {
    const at = shop();
    await work(at, "s-1", "long", ["no, use the shared button component", "add the cart page"]);
    captured(at, "s-1");
    expect(report(at).rows[0]?.corrections).toEqual({ C1: 1 });
    const spans = join(at.ctx.config.runtimeDir, SPAN_FILE);
    const lines = readFileSync(spans, "utf8").split("\n");
    const firstPrompt = lines.findIndex((text) => text.includes("hook.prompt"));
    const kept = lines.filter((text, index) => !text.includes("hook.session-start") && index !== firstPrompt);
    writeFileSync(spans, kept.join("\n"));
    expect(report(at).rows[0]?.corrections).toBeNull();
    expect(report(at).rows[0]?.missing).toContain("corrections");
  });

  test("legacy task units join the dispatch while session units remain unnamed", () => {
    const at = shop();
    fleet(at, dispatched("legacy"));
    const unit = sessionKey(at.ctx.config, "task:legacy");
    const start = { ts: new Date().toISOString(), arm: "control" };
    const starts = [
      { ...start, sid: "s-1", unit_basis: "task", unit },
      { ...start, sid: "s-2", unit_basis: "session", unit: "s-2" },
    ];
    const path = join(at.dir, OUTCOMES_FILE);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, starts.map((row) => JSON.stringify(row)).join("\n"));
    const found = report(at);
    expect(found.rows).toHaveLength(1);
    expect(found.rows[0]).toMatchObject({
      task: reportKey(at.ctx.config, unit ?? ""),
      sessions: 1,
      arm: "control",
    });
    expect(found.excluded.sessions_without_task).toBe(1);
  });

  test("sessions of one task in different arms leave the arm mixed and the row incomplete", async () => {
    const at = shop();
    await work(at, "s-1", "split");
    const path = join(at.dir, OUTCOMES_FILE);
    const [first = ""] = readFileSync(path, "utf8").split("\n");
    appendFileSync(path, `${first.replace('"arm":"treated"', '"arm":"control"')}\n`);
    expect(report(at).rows[0]).toMatchObject({ arm: "mixed", sessions: 1 });
    expect(report(at).rows[0]?.missing).toContain("arm");
  });

  test("the runner's own task id wins over Firstmate's, and a session naming none is counted apart", async () => {
    const at = shop();
    await hook(at, "session-start", "s-1", { FM_TASK_ID: "fleet", AK_LEARN_TASK_ID: " shop:linear:AK-1 " });
    await hook(at, "session-start", "s-2", {});
    const found = report(at);
    expect(found.rows.map((row) => row.task)).toEqual([reportedTask(at.ctx.config, "shop:linear:AK-1")]);
    expect(found.excluded.sessions_without_task).toBe(1);
  });

  test("a task belongs to the window it started in", async () => {
    const at = shop();
    const now = Date.now();
    const old = Math.floor((now - 8 * DAY_MS) / 1000);
    fleet(at, { ...dispatched("old"), ts: old }, merged("old"), dispatched("new"));
    expect(report(at, 7, now + 1000).rows.map((row) => row.task)).toEqual([reportedTask(at.ctx.config, "new")]);
    expect(report(at, 9, now + 1000).tasks).toBe(2);
  });

  test("a reused task id keeps the earlier dispatch's sessions out of the later one", async () => {
    const at = shop();
    await work(at, "s-1", "again");
    const later = Math.floor(Date.now() / 1000) + 60;
    fleet(at, dispatched("again"), merged("again"), { event: "task.cleaned_up", task: "again", ts: later });
    fleet(at, { ...dispatched("again"), ts: later + 60 });
    const found = report(at, 7, (later + 120) * 1000);
    expect(found.rows).toHaveLength(1);
    expect(found.rows[0]).toMatchObject({ sessions: 0, outcome: { state: "missing" }, open: true });
  });

  test("the verb prints rows and refuses a bad window", async () => {
    const at = shop();
    await work(at, "s-1", "fix-login");
    fleet(at, dispatched("fix-login"));
    const run = async (...argv: string[]) => {
      const out: string[] = [];
      const io = { out: (text: string) => out.push(text), err: (text: string) => out.push(text) };
      const code = await runLearn(["stats", "tasks", "--legacy-fleet-ledger", at.fleetPath, ...argv], {
        cwd: at.root,
        io,
        env: at.ctx.env,
        judge: at.ctx.judge,
      });
      return { code, text: out.join("\n") };
    };
    const shown = await run();
    expect(shown.code).toBe(0);
    expect(shown.text).toContain("complete rows: 0 of 1 (0% through ");
    expect(shown.text).toContain(
      "shown 2; corrections C1:0; tokens -; outcome missing; missing tokens, outcome (open)",
    );
    expect(JSON.parse((await run("--json")).text)).toMatchObject({ tasks: 1, target_pct: 80 });
    expect((await run("--days", "0")).code).toBe(2);
    expect((await run("--repo", "x")).code).toBe(2);
  });

  test("an unreadable install salt is an error, not an empty week", () => {
    const at = shop();
    mkdirSync(at.ctx.config.runtimeDir, { recursive: true });
    writeFileSync(join(at.ctx.config.runtimeDir, ".salt"), "short");
    expect(taskLedger(at.ctx.config, Date.now(), 7)).toBeNull();
  });
});

function fleetFile(text: string): string {
  const path = join(scratch(), "fleet-ledger.jsonl");
  writeFileSync(path, text);
  return path;
}

function record(row: Record<string, string | number>): string {
  return `${JSON.stringify({ v: 1, ts: 100, task: "t", ...row })}\n`;
}

describe("the fleet ledger reader", () => {
  test("an absent file is unreadable and an unset path is not configured", () => {
    expect(readFleetLedger(join(scratch(), "none.jsonl"))).toEqual({ state: "unreadable" });
    expect(readFleetLedger(null)).toEqual({ state: "not-configured" });
  });

  test("the latest claim and the latest verified outcome stand, apart", () => {
    const path = fleetFile(
      record({ event: "task.dispatched", kind: "ship", event_id: "a:1" }) +
        record({ event: "task.finished", outcome: "failed", event_id: "a:2" }) +
        record({ event: "task.finished", outcome: "done", event_id: "a:3" }) +
        record({ event: "task.finished", outcome: "failed", event_id: "a:2" }) +
        record({ event: "task.verified_outcome", outcome: "pr_ready", checker: "fm-pr-check" }) +
        record({ event: "task.verified_outcome", outcome: "merged", checker: "fm-merge-outcome" }),
    );
    expect(readFleetLedger(path)).toEqual({
      state: "read",
      malformed: 0,
      tasks: [
        {
          id: "t",
          kind: "ship",
          started: 100_000,
          after: 0,
          cleanedUp: null,
          claimed: "done",
          verified: { outcome: "merged", checker: "fm-merge-outcome" },
        },
      ],
    });
  });

  test("unknown events are ignored, bad records counted without creating tasks, and a half-written last line is neither", () => {
    const path = fleetFile(
      record({ task: "valid", event: "task.dispatched", kind: "ship" }) +
        record({ task: "valid", event: "task.invented", extra: 1 }) +
        record({ task: "valid", event: "task.finished", outcome: "shipped the thing, see notes" }) +
        record({ task: "valid", event: "task.verified_outcome", outcome: "a whole sentence", checker: "x" }) +
        record({ task: "ghost-dispatched", event: "task.dispatched", kind: "invalid kind" }) +
        record({ task: "ghost-finished", event: "task.finished", outcome: "bad" }) +
        record({ task: "ghost-verified", event: "task.verified_outcome", outcome: "ok", checker: "bad checker" }) +
        record({ task: "ghost-unknown", event: "task.invented", extra: 1 }) +
        record({ v: 2, event: "task.finished", outcome: "done" }) +
        'not json\n{"v":1,"ts":100,"event":"task.fin',
    );
    expect(readFleetLedger(path)).toEqual({
      state: "read",
      malformed: 7,
      tasks: [
        {
          id: "valid",
          kind: "ship",
          started: 100_000,
          after: 0,
          cleanedUp: null,
          claimed: null,
          verified: null,
        },
      ],
    });
  });

  test("malformed fleet-ledger records for unseen tasks do not create phantom open tasks in taskLedger", async () => {
    const at = shop();
    await work(at, "s-1", "real-task");
    captured(at, "s-1");
    fleet(
      at,
      dispatched("real-task"),
      merged("real-task"),
      { event: "task.dispatched", task: "bad-dispatch", kind: "not a word" },
      { event: "task.finished", task: "bad-finish", outcome: "invalid" },
      { event: "task.verified_outcome", task: "bad-verify", outcome: "merged", checker: "invalid checker" },
      { event: "task.invented", task: "unknown-only" },
    );
    const found = report(at);
    expect(found).toMatchObject({
      tasks: 1,
      complete: 1,
      completeness_pct: 100,
      open: 0,
      source: { outcomes: { state: "read", malformed: 3 } },
    });
    expect(found.rows.map((row) => row.task)).toEqual([reportedTask(at.ctx.config, "real-task")]);
  });
});
