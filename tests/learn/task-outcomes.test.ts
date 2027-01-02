/**
 * The supervisor-free outcome path (AK-10): stable task ids, one arm across installs, and the reader
 * both `stats tasks` and `stats cohort` use. No test here has a Firstmate home, ledger or variable,
 * save the parity test, which opts in to a frozen ledger.
 */
import { describe, expect, test } from "bun:test";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runLearn } from "../../src/learn/cli.ts";
import { cohortReport } from "../../src/learn/cohort.ts";
import { readJsonl } from "../../src/learn/core/store.ts";
import { taskKey } from "../../src/learn/core/task.ts";
import { sessionKey } from "../../src/learn/core/trace.ts";
import { assignUnit, taskArm } from "../../src/learn/memory/holdout.ts";
import { ensureMemoryLedger, memoryDir, SECTIONS } from "../../src/learn/memory/ledger.ts";
import { OUTCOMES_FILE } from "../../src/learn/memory/outcomes.ts";
import { RawStore } from "../../src/learn/memory/raw-store.ts";
import { registerRoot } from "../../src/learn/memory/registry.ts";
import { TASK_OUTCOMES_FILE, WORK_INVENTORY_FILE } from "../../src/learn/sources/task-outcomes.ts";
import { taskLedger } from "../../src/learn/task-ledger.ts";
import { taskIdentity, withTask } from "../../src/util/task-identity.ts";
import { gitRepo, scratch, testContext, type TestContext } from "./helpers.ts";

const TASK = "agent-os:linear:AK-10";
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const DAY_MS = 86_400_000;
const FIXTURES = join(import.meta.dir, "fixtures", "task-history");

interface Install {
  ctx: TestContext;
  root: string;
  dir: string;
}

/** One host: its own config directory, salt, registry and checkout. */
function install(env: Record<string, string> = { AK_LEARN_HOLDOUT_PERCENT: "50" }): Install {
  const root = gitRepo(join(scratch(), "agent-os"));
  const ctx = testContext({ cwd: root, env });
  registerRoot(ctx.config, root);
  const memory = ensureMemoryLedger(memoryDir(ctx.config, root));
  writeFileSync(memory.path("memory.md"), `${SECTIONS.join("\n")}\n`);
  return { ctx, root, dir: memory.dir };
}

async function learn(at: Install, argv: readonly string[], env: Record<string, string> = {}, stdin?: string) {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
  const code = await runLearn(argv, {
    cwd: at.root,
    io,
    env: { ...at.ctx.env, ...env },
    judge: at.ctx.judge,
    stdin,
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** One whole session: its start, one prompt, and the token record its capture would store. */
async function session(at: Install, name: string, env: Record<string, string>): Promise<void> {
  const payload = JSON.stringify({ cwd: at.root, session_id: name, prompt: "add the cart page" });
  expect((await learn(at, ["hook", "session-start"], env, payload)).code).toBe(0);
  expect((await learn(at, ["hook", "prompt"], env, payload)).code).toBe(0);
  const token_split = { input_uncached: 1, cache_read: 1, cache_write: 1, output: 1 };
  const row = { memory_session_id: `mem-${name}`, native_id: name, token_split };
  RawStore.of(at.dir).addWorkers([], [row], at.dir);
}

function append(at: Install, file: string, ...rows: object[]): void {
  mkdirSync(at.ctx.config.runtimeDir, { recursive: true });
  appendFileSync(join(at.ctx.config.runtimeDir, file), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
}

function evidence(tested_sha: string) {
  return { verifier: "ci:check", tested_sha, acceptance_version: "1", receipt_ref: "run/1" };
}

let clock = 0;
interface OutcomeMembers {
  change?: string;
  head_sha?: string;
  acceptance_version?: string;
  evidence?: ReturnType<typeof evidence>;
}

/** An outcome line, each a millisecond after the one before it. */
function outcome(state: string, extra: OutcomeMembers = {}, task_id = TASK) {
  clock += 1;
  return { v: 2, task_id, state, at: new Date(Date.now() + clock).toISOString(), ...extra };
}

const day = (ago: number) => new Date(Date.now() - ago * DAY_MS).toISOString();

function inventory(at: Install, ...rows: object[]): void {
  const now = Date.now();
  const [since, until] = [now - 30 * DAY_MS, now + DAY_MS].map((at_) => new Date(at_).toISOString());
  append(at, WORK_INVENTORY_FILE, { v: 1, record: "coverage", since, until }, ...rows);
}

const listed = (task_id: string, started = Date.now() - 1000) => ({
  v: 1,
  record: "task",
  task_id,
  started_at: new Date(started).toISOString(),
});

function tasks(at: Install, options: Parameters<typeof taskLedger>[3] = {}, now = Date.now() + 1000) {
  const found = taskLedger(at.ctx.config, now, 7, options);
  if (found === null) throw new Error("the fixture has a salt");
  return found;
}

describe("task identity", () => {
  test("AK_LEARN_TASK_ID is primary, FM_TASK_ID is read only without it, and neither is unlinked", () => {
    expect(taskIdentity({ AK_LEARN_TASK_ID: ` ${TASK} `, FM_TASK_ID: "fm-1" })).toEqual({ id: TASK, source: "stable" });
    expect(taskIdentity({ AK_LEARN_TASK_ID: " ", FM_TASK_ID: " fm-1 " })).toEqual({ id: "fm-1", source: "legacy" });
    expect(taskIdentity({ FM_TASK_ID: "" })).toBeUndefined();
    for (const id of ["AK-10", "linear:AK-10", "a::b", "a b:c:d", "a:b:c\nd"])
      expect(taskIdentity({ AK_LEARN_TASK_ID: id, FM_TASK_ID: "fm-1" })).toBeUndefined();
    expect(taskIdentity({ AK_LEARN_TASK_ID: "agent-os:github:o/r#12:3" })?.source).toBe("stable");
  });

  test("a child is given exactly the run's task", () => {
    const env = { PATH: "/bin", AK_LEARN_TASK_ID: "a:b:stale", FM_TASK_ID: "seat-scout" };
    expect(withTask(env, { id: TASK, source: "stable" })).toEqual({ PATH: "/bin", AK_LEARN_TASK_ID: TASK });
    expect(withTask(env, { id: "fm-1", source: "legacy" })).toEqual({ PATH: "/bin", FM_TASK_ID: "fm-1" });
    expect(withTask(env, undefined)).toEqual(env);
  });

  test("a stable task draws one arm on every install; a legacy id keeps its install's salted draw", () => {
    const [a, b] = [testContext(), testContext()];
    const env = { AK_LEARN_HOLDOUT_PERCENT: "50" };
    const arms = (ctx: TestContext, prefix: string) =>
      Array.from({ length: 64 }, (_, i) => taskArm(ctx.config, env, `${prefix}${i}`).arm);
    expect(arms(a, "agent-os:linear:AK-")).toEqual(arms(b, "agent-os:linear:AK-"));
    expect(new Set(arms(a, "agent-os:linear:AK-")).size).toBe(2);
    expect(arms(a, "fm-")).not.toEqual(arms(b, "fm-"));
    expect(taskKey(a.config, TASK)).toBe(taskKey(b.config, TASK));
    expect(taskKey(a.config, "fm-1")).toBe(sessionKey(a.config, "task:fm-1"));
    expect(assignUnit(a.config, env, "s", "f", TASK).unit).toBe(assignUnit(b.config, env, "t", "f", TASK).unit);
  });

  test("a malformed id is reported and the session is unknown, not guessed from FM_TASK_ID", async () => {
    const at = install();
    const payload = JSON.stringify({ cwd: at.root, session_id: "s" });
    const env = { AK_LEARN_TASK_ID: "AK-10", FM_TASK_ID: "fm-1" };
    const ran = await learn(at, ["hook", "session-start"], env, payload);
    expect(ran.code).toBe(0);
    expect(ran.err).toContain("AK_LEARN_TASK_ID is not <workspace>:<source>:<native task id>");
    expect(readJsonl<object>(join(at.dir, OUTCOMES_FILE))).toMatchObject([{ task: null, task_basis: "unknown" }]);
  });
});

describe("T09: one task, three sessions, two pull requests, two installs, no Firstmate", () => {
  test("is one arm, one verified task and complete attribution", async () => {
    const [a, b] = [install(), install()];
    const env = { AK_LEARN_TASK_ID: TASK };
    await session(a, "a-author", env);
    await session(a, "a-retry", env);
    await session(b, "b-reviewer", env);
    inventory(
      a,
      listed(TASK),
      { ...listed(TASK), record: "attempt", attempt: 1 },
      { ...listed(TASK), record: "attempt", attempt: 2 },
    );
    append(a, TASK_OUTCOMES_FILE, outcome("verified", { change: "pr-1", head_sha: OLD, evidence: evidence(OLD) }));
    append(b, TASK_OUTCOMES_FILE, outcome("claimed", { change: "pr-2", head_sha: NEW }));
    const others = [b.ctx.config];

    // Until the second pull request is checked at its own head, the task is a claim.
    expect(tasks(a, { others }).outcomes).toMatchObject({ verified: 0, claimed: 1 });
    append(b, TASK_OUTCOMES_FILE, outcome("verified", { change: "pr-2", head_sha: NEW, evidence: evidence(NEW) }));

    const report = tasks(a, { others });
    expect(report).toMatchObject({
      installs: 2,
      tasks: 1,
      complete: 1,
      completeness: { state: "known" },
      completeness_pct: 100,
      outcomes: { verified: 1, claimed: 0, missing: 0 },
      excluded: { sessions_without_task: 0 },
    });
    const [row] = report.rows;
    expect(row).toMatchObject({ sessions: 3, attempts: 2, missing: [], outcome: { state: "verified" } });
    const arm = taskArm(a.ctx.config, a.ctx.env, TASK).arm;
    expect(row?.arm).toBe(arm);
    const cohort = cohortReport(a.ctx.config, a.ctx.env, others);
    expect(cohort.arms[arm]).toMatchObject({ units: 1, exposures: 3, verified: 1 });
    expect(cohort.arms[arm === "control" ? "treated" : "control"].units).toBe(0);
    expect(cohort.excluded).toEqual({ unknown: 0, mixed: 0, listed: {} });

    // The same through the command, naming the other install by its config directory.
    const argv = ["--installs", b.ctx.config.configDir, "--json"];
    expect(JSON.parse((await learn(a, ["stats", "tasks", ...argv])).out)).toMatchObject({ installs: 2, complete: 1 });
    expect(JSON.parse((await learn(a, ["stats", "cohort", ...argv])).out)).toMatchObject({ installs: 2 });
    // No id leaves either report or reaches a session row.
    expect(JSON.stringify([report, cohort])).not.toContain("AK-10");
    expect(readFileSync(join(b.dir, OUTCOMES_FILE), "utf8")).not.toContain("AK-10");
  });

  test("installs that disagree on the share leave the task in neither arm", async () => {
    const [a, b] = [install({ AK_LEARN_HOLDOUT_PERCENT: "100" }), install({ AK_LEARN_HOLDOUT_PERCENT: "0" })];
    await session(a, "s-a", { AK_LEARN_TASK_ID: TASK });
    await session(b, "s-b", { AK_LEARN_TASK_ID: TASK });
    const cohort = cohortReport(a.ctx.config, a.ctx.env, [b.ctx.config]);
    expect(cohort.excluded.mixed).toBe(1);
    expect(cohort.arms.control.units + cohort.arms.treated.units).toBe(0);
    expect(tasks(a, { others: [b.ctx.config] }).rows[0]?.arm).toBe("mixed");
  });

  test("another install without a learning runtime is refused, and gains no salt", async () => {
    const at = install();
    const empty = scratch();
    for (const verb of ["tasks", "cohort"])
      expect((await learn(at, ["stats", verb, "--installs", empty])).code).toBe(2);
    expect(existsSync(join(empty, "agent-kit"))).toBe(false);
  });
});

describe("T08: a claim is not a verified task", () => {
  const ALL = ["verifier", "tested-revision", "acceptance-version", "receipt"];
  const full = evidence(NEW);
  const cases: Array<[string, object[], string, string[]]> = [
    ["a claim with no evidence", [outcome("claimed")], "claimed", ALL],
    ["the word verified with no evidence", [outcome("verified")], "claimed", ALL],
    ["a version 1 completion", [{ v: 1, task_id: TASK, status: "completed" }], "claimed", ALL],
    [
      "evidence for an older head",
      [outcome("verified", { head_sha: NEW, evidence: evidence(OLD) })],
      "claimed",
      ["tested-revision-current"],
    ],
    [
      "a head pushed after the check",
      [outcome("verified", { head_sha: OLD, evidence: evidence(OLD) }), outcome("claimed", { head_sha: NEW })],
      "claimed",
      ["tested-revision-current"],
    ],
    ["no known head", [outcome("verified", { evidence: full })], "claimed", ["head-revision"]],
    [
      "an abbreviated revision",
      [outcome("verified", { head_sha: NEW, evidence: { ...full, tested_sha: NEW.slice(0, 7) } })],
      "claimed",
      ["tested-revision"],
    ],
    [
      "no verifier",
      [outcome("verified", { head_sha: NEW, evidence: { ...full, verifier: " " } })],
      "claimed",
      ["verifier"],
    ],
    [
      "no receipt",
      [outcome("verified", { head_sha: NEW, evidence: { ...full, receipt_ref: "" } })],
      "claimed",
      ["receipt"],
    ],
    [
      "another acceptance version",
      [outcome("verified", { head_sha: NEW, acceptance_version: "2", evidence: full })],
      "claimed",
      ["acceptance-version-current"],
    ],
    [
      "evidence nobody vouched for",
      [outcome("claimed", { head_sha: NEW, evidence: full })],
      "claimed",
      ["verification"],
    ],
    [
      "a task reopened after the check",
      [outcome("verified", { head_sha: NEW, evidence: full }), outcome("pending", { head_sha: NEW })],
      "pending",
      ["verification"],
    ],
    [
      "a failure after the check",
      [outcome("verified", { head_sha: NEW, evidence: full }), outcome("failed")],
      "failed",
      [],
    ],
  ];
  for (const [name, rows, state, missing] of cases)
    test(`${name} is ${state} and names what is missing`, async () => {
      const at = install();
      await session(at, "s-1", { AK_LEARN_TASK_ID: TASK });
      append(at, TASK_OUTCOMES_FILE, ...rows);
      const report = tasks(at);
      expect(report.outcomes.verified).toBe(0);
      const outcomes = report.rows.map((row) => row.outcome);
      expect(JSON.stringify(outcomes)).toBe(JSON.stringify([{ state, missing_checks: missing }]));
      const { control, treated } = cohortReport(at.ctx.config, at.ctx.env).arms;
      expect(control.verified + treated.verified).toBe(0);
      expect((await learn(at, ["stats", "tasks"])).out).toContain(
        missing.length === 0 ? state : `${state} (lacks ${missing.join(", ")})`,
      );
    });

  test("control: the same claim with current evidence is verified, and repeating the claim keeps it", async () => {
    const at = install();
    await session(at, "s-1", { AK_LEARN_TASK_ID: TASK });
    append(at, TASK_OUTCOMES_FILE, outcome("verified", { head_sha: NEW, evidence: full }));
    append(at, TASK_OUTCOMES_FILE, outcome("claimed", { head_sha: NEW }));
    expect(tasks(at).outcomes).toMatchObject({ verified: 1, claimed: 0 });
  });

  test("an abandoned pull request needs no check; the one that replaced it does", async () => {
    const at = install();
    await session(at, "s-1", { AK_LEARN_TASK_ID: TASK });
    append(at, TASK_OUTCOMES_FILE, outcome("abandoned", { change: "pr-1", head_sha: OLD }));
    expect(tasks(at).rows[0]?.outcome.state).toBe("abandoned");
    append(at, TASK_OUTCOMES_FILE, outcome("verified", { change: "pr-2", head_sha: NEW, evidence: full }));
    expect(tasks(at).rows[0]?.outcome.state).toBe("verified");
  });
});

describe("with no Firstmate ledger or variable", () => {
  test("both reports succeed, with outcomes missing and completeness unknown", async () => {
    const at = install();
    await session(at, "s-1", { AK_LEARN_TASK_ID: TASK });
    await session(at, "s-2", {});
    const found = await learn(at, ["stats", "tasks", "--json"]);
    expect(found.code).toBe(0);
    expect(JSON.parse(found.out)).toMatchObject({
      source: { kind: "task-outcomes", outcomes: { state: "absent" }, inventory: { state: "absent" } },
      tasks: 1,
      completeness: { state: "unknown", reason: "work inventory absent" },
      completeness_pct: null,
      outcomes: { missing: 1, verified: 0 },
      excluded: { sessions_without_task: 1 },
    });
    expect((await learn(at, ["stats", "tasks"])).out).toContain("completeness unknown: work inventory absent");
    const cohort = await learn(at, ["stats", "cohort", "--json"]);
    expect(cohort.code).toBe(0);
    expect(JSON.parse(cohort.out)).toMatchObject({
      excluded: { unknown: 1 },
      completeness: { state: "unknown", pct: null },
    });
  });

  test("a named fleet ledger is ignored without the flag, and the flag needs a ledger", async () => {
    const at = install();
    const env = { AK_LEARN_FLEET_LEDGER: join(FIXTURES, "fleet-ledger.jsonl") };
    const plain = await learn(at, ["stats", "tasks", "--days", "36500", "--json"], env);
    expect(JSON.parse(plain.out)).toMatchObject({ source: { kind: "task-outcomes" }, tasks: 0 });
    const opted = await learn(at, ["stats", "tasks", "--days", "36500", "--json", "--legacy-fleet-ledger"], env);
    expect(JSON.parse(opted.out)).toMatchObject({ source: { kind: "legacy-fleet-ledger" }, tasks: 7 });
    expect((await learn(at, ["stats", "tasks", "--legacy-fleet-ledger"])).code).toBe(2);
  });
});

describe("the work inventory", () => {
  test("lists work no session joined, leaves exclusions out, and never lists from outcomes", async () => {
    const at = install();
    await session(at, "s-1", { AK_LEARN_TASK_ID: TASK });
    const [unseen, excluded, stray] = ["unseen", "excluded", "stray"].map((id) => `agent-os:linear:${id}`);
    if (unseen === undefined || excluded === undefined || stray === undefined) throw new Error("three ids");
    await session(at, "s-2", { AK_LEARN_TASK_ID: excluded });
    inventory(at, listed(TASK), listed(unseen), { v: 1, record: "exclusion", task_id: excluded, reason: "sandbox" });
    for (const id of [TASK, unseen, stray])
      append(at, TASK_OUTCOMES_FILE, outcome("verified", { head_sha: NEW, evidence: evidence(NEW) }, id));
    const report = tasks(at);
    expect(report).toMatchObject({ tasks: 2, complete: 1, completeness_pct: 50, excluded: { listed: { sandbox: 1 } } });
    expect(report.source.outcomes.unmatched).toBe(1);
    expect(report.rows.find((row) => row.sessions === 0)?.missing).toEqual(["arm", "shown", "corrections", "tokens"]);
    expect(cohortReport(at.ctx.config, at.ctx.env).excluded.listed).toEqual({ sandbox: 1 });
  });

  test("completeness is unknown with a malformed line or without coverage of the whole window", async () => {
    const at = install();
    await session(at, "s-1", { AK_LEARN_TASK_ID: TASK });
    append(at, WORK_INVENTORY_FILE, listed(TASK));
    const reason = () => tasks(at).completeness.reason;
    expect(reason()).toBe("no inventory coverage of the whole window");
    append(at, WORK_INVENTORY_FILE, { v: 1, record: "coverage", since: day(3), until: day(0) });
    expect(reason()).toBe("no inventory coverage of the whole window");
    append(at, WORK_INVENTORY_FILE, { v: 1, record: "coverage", since: day(8), until: day(0) });
    expect(reason()).toBeNull();
    append(at, WORK_INVENTORY_FILE, { v: 1, record: "task", task_id: "lost" });
    expect(reason()).toBe("1 malformed work inventory record(s)");
  });

  test("a reused id starts over: earlier sessions and evidence stay with the earlier work", async () => {
    const at = install();
    await session(at, "s-1", { AK_LEARN_TASK_ID: TASK });
    const later = Date.now() + 60_000;
    append(at, TASK_OUTCOMES_FILE, outcome("verified", { head_sha: NEW, evidence: evidence(NEW) }));
    inventory(at, listed(TASK), listed(TASK, later));
    const report = tasks(at, {}, later + 1000);
    expect(report.rows).toMatchObject([{ sessions: 0, outcome: { state: "missing" } }]);
    const { control, treated } = cohortReport(at.ctx.config, at.ctx.env).arms;
    expect([control.verified + treated.verified, control.exposures + treated.exposures]).toEqual([0, 0]);
  });
});

/** The fixture's sessions as this install's session starts. */
function history(): Install {
  const at = install();
  interface Row {
    session: string;
    task: string;
    arm: string;
    ts: string;
  }
  const starts = readJsonl<Row>(join(FIXTURES, "sessions.jsonl")).map(({ session: name, task, arm, ts }) => ({
    sid: sessionKey(at.ctx.config, name),
    task: taskKey(at.ctx.config, task),
    arm,
    ts,
  }));
  const path = join(at.dir, OUTCOMES_FILE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, starts.map((row) => `${JSON.stringify(row)}\n`).join(""));
  for (const file of [TASK_OUTCOMES_FILE, WORK_INVENTORY_FILE])
    copyFileSync(join(FIXTURES, file), join(at.ctx.config.runtimeDir, file));
  return at;
}

describe("parity on a frozen history", () => {
  test("the two sources agree on tasks, sessions and arms, and differ only where evidence is the question", () => {
    const at = history();
    // The fixture's first dispatch is at epoch second 1790000000.
    const now = (1_790_000_000 + 3600) * 1000;
    const legacy = tasks(at, { legacyFleetLedger: join(FIXTURES, "fleet-ledger.jsonl") }, now);
    const current = tasks(at, {}, now);
    const attribution = (report: typeof current) =>
      report.rows.map(({ task, kind, started_at, sessions, arm }) => ({ task, kind, started_at, sessions, arm }));
    expect(current.rows).toHaveLength(7);
    expect(attribution(current)).toEqual(attribution(legacy));
    expect(current.completeness.state).toBe("known");

    const states = Object.fromEntries(
      ["proven", "unproven", "claimed", "failed", "silent", "unseen", "reused"].map((name) => {
        const key = taskKey(at.ctx.config, `hist-${name}`);
        const state = (report: typeof current) => report.rows.find((row) => row.task === key)?.outcome.state;
        return [name, [state(legacy), state(current)]];
      }),
    );
    expect(states).toEqual({
      proven: ["attested", "verified"],
      // Firstmate saw the merge, but nothing ties it to a revision: history, not a verified task.
      unproven: ["attested", "claimed"],
      claimed: ["claimed", "claimed"],
      failed: ["failed", "failed"],
      silent: ["missing", "missing"],
      unseen: ["attested", "verified"],
      reused: ["missing", "missing"],
    });
    expect([legacy.outcomes.verified, current.outcomes.verified]).toEqual([0, 2]);
  });
});
