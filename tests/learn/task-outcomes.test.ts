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
import { ASSIGNMENTS_FILE, assignUnit, taskArm } from "../../src/learn/memory/holdout.ts";
import { ensureMemoryLedger, memoryDir, SECTIONS } from "../../src/learn/memory/ledger.ts";
import { OUTCOMES_FILE } from "../../src/learn/memory/outcomes.ts";
import { RawStore } from "../../src/learn/memory/raw-store.ts";
import { registerRoot } from "../../src/learn/memory/registry.ts";
import {
  type OutcomeView,
  readTaskSource,
  TASK_OUTCOMES_FILE,
  WORK_INVENTORY_FILE,
} from "../../src/learn/sources/task-outcomes.ts";
import { taskLedger } from "../../src/learn/task-ledger.ts";
import { taskIdentity, withTask } from "../../src/util/task-identity.ts";
import { gitRepo, reportedTask, scratch, testContext, type TestContext } from "./helpers.ts";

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
  evidence?: Partial<ReturnType<typeof evidence>>;
  at?: string;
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

/** The outcome read in both orders of the installs, which must agree. */
async function eitherOrder(first: object[], second: object[], later: object[] = []) {
  const [a, b] = [install(), install()];
  await session(a, "s-1", { AK_LEARN_TASK_ID: TASK });
  append(a, TASK_OUTCOMES_FILE, ...first, ...later);
  append(b, TASK_OUTCOMES_FILE, ...second);
  const [ab, ba] = [
    [a, b],
    [b, a],
  ].map(([one, two]) => {
    if (one === undefined || two === undefined) throw new Error("two installs");
    return tasks(one, { others: [two.ctx.config] }).rows[0]?.outcome;
  });
  expect(ab).toEqual(ba);
  return ab;
}

type Line = ReturnType<typeof outcome>;

/** A complete check of `NEW`, later than every line before it. */
function laterCheck(extra: OutcomeMembers = {}): Line {
  return outcome("verified", { head_sha: NEW, evidence: evidence(NEW), ...extra });
}

const reversed = (lines: readonly object[]) =>
  lines.map((item) => Object.fromEntries(Object.entries(item).toReversed()));

/** Every one file that `files` could have been, had their lines been written one after another. */
function interleaved(files: ReadonlyArray<readonly Line[]>): Line[][] {
  const left = files.filter((lines) => lines.length > 0);
  if (left.length === 0) return [[]];
  return left.flatMap((lines, index) =>
    interleaved(left.with(index, lines.slice(1))).map((rest) => [...lines.slice(0, 1), ...rest]),
  );
}

/** Every order of `items`. */
function orders<Item>(items: readonly Item[]): Item[][] {
  if (items.length < 2) return [[...items]];
  return items.flatMap((item, index) => orders(items.toSpliced(index, 1)).map((rest) => [item, ...rest]));
}

/** A line's `members` in other orders: reversed, and with each one moved to the front and to the back. */
function keyOrders(members: ReadonlyArray<[string, unknown]>): object[] {
  const moved = members.flatMap((member, index) => {
    const rest = members.toSpliced(index, 1);
    return [
      [member, ...rest],
      [...rest, member],
    ];
  });
  return [members.toReversed(), ...moved].map((order) => Object.fromEntries(order));
}

/** What the reader makes of one file per install, read in the given order. */
function outcomeOf(hosts: readonly Install[], files: ReadonlyArray<readonly object[]>): OutcomeView | undefined {
  for (const [index, lines] of files.entries()) {
    const runtime = hosts[index]?.ctx.config.runtimeDir ?? "";
    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(runtime, TASK_OUTCOMES_FILE), lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  }
  const configs = hosts.slice(0, files.length).map((host) => host.ctx.config);
  return [...readTaskSource(configs).outcomes.byTask.values()][0];
}

/** The outcome of one file per install, the same for every order of the installs and of any line's members. */
function inAnyOrder(...files: object[][]) {
  const hosts = files.map(() => install());
  const expected = outcomeOf(hosts, files);
  for (const order of orders(files)) expect(outcomeOf(hosts, order)).toEqual(expected);
  for (const [file, lines] of files.entries())
    for (const [place, line] of lines.entries())
      for (const moved of keyOrders(Object.entries(line))) {
        const changed = files.map((own, index) => (index === file ? own.with(place, moved) : own));
        expect(outcomeOf(hosts, changed)).toEqual(expected);
        expect(outcomeOf(hosts, changed.toReversed())).toEqual(expected);
      }
  return expected;
}

/** Each arm's units, exposures and verified tasks, control first. */
function units(report: ReturnType<typeof cohortReport>): number[][] {
  return [report.arms.control, report.arms.treated].map((arm) => [arm.units, arm.exposures, arm.verified]);
}

describe("task identity", () => {
  test("AK_LEARN_TASK_ID is primary, FM_TASK_ID is read only without it, and neither is unlinked", () => {
    expect(taskIdentity({ AK_LEARN_TASK_ID: ` ${TASK} `, FM_TASK_ID: "fm-1" })).toEqual({ id: TASK, source: "stable" });
    expect(taskIdentity({ FM_TASK_ID: " fm-1 " })).toEqual({ id: "fm-1", source: "legacy" });
    expect(taskIdentity({ AK_LEARN_TASK_ID: undefined, FM_TASK_ID: "fm-1" })?.source).toBe("legacy");
    expect(taskIdentity({ FM_TASK_ID: "" })).toBeUndefined();
    for (const id of ["", " ", "AK-10", "linear:AK-10", "a::b", "a b:c:d", "a:b:c\nd"])
      expect(taskIdentity({ AK_LEARN_TASK_ID: id, FM_TASK_ID: "fm-1" })).toBeUndefined();
    expect(taskIdentity({ AK_LEARN_TASK_ID: "agent-os:github:o/r#12:3" })?.source).toBe("stable");
  });

  test("a child is given exactly the run's task, and none when the run has none", () => {
    const env = { PATH: "/bin", AK_LEARN_TASK_ID: "a:b:stale", FM_TASK_ID: "seat-scout" };
    expect(withTask(env, { id: TASK, source: "stable" })).toEqual({ PATH: "/bin", AK_LEARN_TASK_ID: TASK });
    expect(withTask(env, { id: "fm-1", source: "legacy" })).toEqual({ PATH: "/bin", FM_TASK_ID: "fm-1" });
    expect(withTask(env, undefined)).toEqual({ PATH: "/bin" });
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
    expect(cohort.excluded).toEqual({ unknown: 0, mixed: 0, superseded: 0, listed: {} });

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

describe("report identifiers", () => {
  test("two installs agree on the arm and the join, and name the task differently", async () => {
    const [a, b] = [install(), install()];
    await session(a, "s-a", { AK_LEARN_TASK_ID: TASK });
    await session(b, "s-b", { AK_LEARN_TASK_ID: TASK });
    append(b, TASK_OUTCOMES_FILE, outcome("verified", { head_sha: NEW, evidence: evidence(NEW) }));
    const [fromA, fromB] = [tasks(a, { others: [b.ctx.config] }), tasks(b, { others: [a.ctx.config] })];
    const rest = (report: typeof fromA) => report.rows.map(({ task: _task, shown: _shown, ...row }) => row);
    expect(rest(fromA)).toEqual(rest(fromB));
    expect(rest(fromA)).toMatchObject([{ sessions: 2, outcome: { state: "verified" } }]);
    expect(rest(fromA)[0]?.arm).toBe(taskArm(b.ctx.config, b.ctx.env, TASK).arm);
    const names = [fromA, fromB].map((report) => report.rows[0]?.task);
    expect(names).toEqual([reportedTask(a.ctx.config, TASK), reportedTask(b.ctx.config, TASK)]);
    expect(names[0]).not.toBe(names[1]);
    // The key the join runs on can be computed from the id, so neither report prints it.
    const key = taskKey(a.ctx.config, TASK) ?? "";
    for (const at of [a, b])
      for (const verb of ["tasks", "cohort"])
        for (const flags of [[], ["--json"]])
          expect((await learn(at, ["stats", verb, ...flags])).out).not.toContain(key);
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
    [
      "a claim that brings its own evidence for a new head",
      [
        outcome("verified", { head_sha: OLD, evidence: evidence(OLD) }),
        outcome("claimed", { head_sha: NEW, evidence: full }),
      ],
      "claimed",
      ["verification"],
    ],
    [
      "a claim that brings evidence for another revision and states no head",
      [outcome("verified", { head_sha: OLD, evidence: evidence(OLD) }), outcome("claimed", { evidence: full })],
      "claimed",
      ["verification", "tested-revision-current"],
    ],
    [
      "a bare verified line over a claim's own evidence",
      [outcome("claimed", { head_sha: NEW, evidence: full }), outcome("verified", { head_sha: NEW })],
      "claimed",
      ALL,
    ],
    [
      "new acceptance criteria for the whole task",
      [
        outcome("verified", { head_sha: NEW, acceptance_version: "1", evidence: full }),
        outcome("claimed", { acceptance_version: "2" }),
      ],
      "claimed",
      ["acceptance-version-current"],
    ],
    ...["", " \t"].map((blank): [string, object[], string, string[]] => [
      `${blank === "" ? "an empty" : "a blank"} acceptance version after new criteria`,
      [
        outcome("verified", { head_sha: NEW, acceptance_version: "1", evidence: full }),
        outcome("claimed", { acceptance_version: "2" }),
        outcome("claimed", { acceptance_version: blank }),
        outcome("claimed", { head_sha: NEW, acceptance_version: blank }),
      ],
      "claimed",
      ["acceptance-version-current"],
    ]),
    [
      "a blank head after a new one",
      [
        outcome("verified", { head_sha: OLD, evidence: evidence(OLD) }),
        outcome("claimed", { head_sha: NEW }),
        outcome("claimed", { head_sha: " " }),
      ],
      "claimed",
      ["tested-revision-current"],
    ],
    [
      "new acceptance criteria before the change is first seen",
      [
        outcome("pending", { acceptance_version: "2" }),
        outcome("verified", { change: "pr-1", head_sha: NEW, evidence: full }),
      ],
      "claimed",
      ["acceptance-version-current"],
    ],
    ...[{}, { head_sha: NEW }].flatMap((where): Array<[string, object[], string, string[]]> =>
      ["failed", "pending", "abandoned"].map((ended) => [
        `a claim after the checked work was ${ended}${"head_sha" in where ? " at its head" : ""}`,
        [
          outcome("verified", { head_sha: NEW, evidence: full }),
          outcome(ended, where),
          outcome("claimed", { head_sha: NEW }),
        ],
        "claimed",
        ["verification"],
      ]),
    ),
    [
      "a claim for the whole task after it failed",
      [
        outcome("verified", { change: "pr-1", head_sha: NEW, evidence: full }),
        outcome("failed", { change: "pr-1", head_sha: NEW }),
        outcome("claimed"),
      ],
      "claimed",
      ["verification"],
    ],
    [
      "a version 1 line that carries version 2 fields",
      [
        {
          v: 1,
          task_id: TASK,
          status: "completed",
          state: "verified",
          change: "pr-1",
          head_sha: NEW,
          evidence: full,
        },
      ],
      "claimed",
      ALL,
    ],
    [
      "a version 1 line whose extra evidence is malformed",
      [{ v: 1, task_id: TASK, status: "completed", head_sha: 7, evidence: { ...full, verifier: 7 } }],
      "claimed",
      ALL,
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
    // So does a claim for the whole task, and one that repeats the evidence of the check.
    append(at, TASK_OUTCOMES_FILE, outcome("claimed"), outcome("claimed", { head_sha: NEW, evidence: full }));
    expect(tasks(at).outcomes).toMatchObject({ verified: 1, claimed: 0 });
  });

  test("after a failure, fresh evidence verifies the task again", async () => {
    const at = install();
    await session(at, "s-1", { AK_LEARN_TASK_ID: TASK });
    const check = (change: string) => outcome("verified", { change, head_sha: NEW, evidence: full });
    append(at, TASK_OUTCOMES_FILE, check("pr-1"), check("pr-2"), outcome("failed"), check("pr-1"));
    // The failure was the whole task's, so the other pull request needs its check again too.
    expect(tasks(at).rows[0]?.outcome).toEqual({ state: "claimed", missing_checks: ["verification"] });
    append(at, TASK_OUTCOMES_FILE, check("pr-2"));
    expect(tasks(at).rows[0]?.outcome.state).toBe("verified");
  });

  test("a version 1 or 2 line with malformed evidence crashes neither report", async () => {
    const at = install();
    await session(at, "s-1", { AK_LEARN_TASK_ID: TASK });
    const malformed = { ...full, verifier: 7 };
    append(
      at,
      TASK_OUTCOMES_FILE,
      { v: 1, task_id: TASK, status: "completed", evidence: malformed },
      { ...outcome("verified", { head_sha: NEW }), evidence: malformed },
    );
    for (const verb of ["tasks", "cohort"]) expect((await learn(at, ["stats", verb, "--json"])).code).toBe(0);
    expect(tasks(at).source.outcomes).toMatchObject({ valid: 1, malformed: 1 });
  });

  describe("two installs at one instant", () => {
    const at = new Date().toISOString();
    const verifiedOld = outcome("verified", { head_sha: OLD, evidence: evidence(OLD), at });
    const claimedNew = outcome("claimed", { head_sha: NEW, at });
    const unresolved = { state: "claimed", missing_checks: ["verification", "head-revision"] };

    test("with different heads leave the revision unresolved until a later check", async () => {
      expect(await eitherOrder([verifiedOld], [claimedNew])).toMatchObject(unresolved);
      // A later claim names a head, but nobody checked it since.
      const claim = outcome("claimed", { head_sha: OLD });
      expect(await eitherOrder([verifiedOld], [claimedNew], [claim])).toMatchObject({
        state: "claimed",
        missing_checks: ["verification"],
      });
      const check = outcome("verified", { head_sha: NEW, evidence: full });
      expect(await eitherOrder([verifiedOld], [claimedNew], [check])).toMatchObject({ state: "verified" });
    });

    test("with two checks of different heads, or a failure of one, are unresolved too", async () => {
      const verifiedNew = outcome("verified", { head_sha: NEW, evidence: full, at });
      expect((await eitherOrder([verifiedOld], [verifiedNew]))?.state).toBe("claimed");
      const failedNew = outcome("failed", { head_sha: NEW, at });
      expect(await eitherOrder([verifiedOld], [failedNew])).toMatchObject(unresolved);
    });

    test("with one head agree, and the lesser word wins", async () => {
      const claimedOld = outcome("claimed", { head_sha: OLD, at });
      expect((await eitherOrder([verifiedOld], [claimedOld]))?.state).toBe("verified");
      expect((await eitherOrder([verifiedOld], [outcome("failed", { head_sha: OLD, at })]))?.state).toBe("failed");
      const stricter = outcome("claimed", { head_sha: OLD, acceptance_version: "2", at });
      const versioned = { ...verifiedOld, acceptance_version: "1" };
      expect((await eitherOrder([versioned], [stricter]))?.state).toBe("claimed");
    });

    test("one install's own lines keep their order in the file", async () => {
      const moved = { ...verifiedOld, head_sha: NEW, evidence: full };
      expect((await eitherOrder([claimedNew, moved], [claimedNew]))?.state).toBe("verified");
    });
  });

  describe("several installs at one instant, in any order of installs and members", () => {
    const at = new Date().toISOString();
    const line = (state: string, extra: OutcomeMembers = {}) => outcome(state, { ...extra, at });
    const check = (head: string, extra: OutcomeMembers = {}) =>
      line("verified", { head_sha: head, acceptance_version: "1", evidence: evidence(head), ...extra });
    const stating = (state: string) => (change: OutcomeMembers, head_sha: string) =>
      line(state, { ...change, head_sha });
    const contestedHead: OutcomeView = { state: "claimed", missing_checks: ["verification", "head-revision"] };
    const contestedCriteria: OutcomeView = {
      state: "claimed",
      missing_checks: ["verification", "acceptance-version-current"],
    };

    test("a stated head still competes when a later line of its install tests another", () => {
      const moved = [line("claimed", { head_sha: NEW }), line("verified", { evidence: evidence(OLD) })];
      expect(inAnyOrder(moved, [check(OLD)])).toEqual(contestedHead);
      // A check that names no head does not say which of the two is current.
      const headless = outcome("verified", { evidence: evidence(OLD) });
      expect(inAnyOrder([...moved, headless], [check(OLD)])?.state).toBe("claimed");
      expect(inAnyOrder([...moved, laterCheck()], [check(OLD)])).toEqual({ state: "verified", missing_checks: [] });
    });

    test("a failure stands whatever its install went on to say of another pull request", () => {
      const one = { change: "pr-1" };
      const two = check(OLD, { change: "pr-2" });
      const failed = line("failed", { ...one, head_sha: OLD });
      expect(inAnyOrder([failed, two], [check(OLD, one)])).toEqual({ state: "failed", missing_checks: [] });
      // Taking the failure back is not evidence, and the other install's check may have come before it.
      for (const retraction of [line("claimed", one), line("claimed"), line("verified", one)])
        expect(inAnyOrder([failed, two, retraction], [check(OLD, one)])?.state).toBe("claimed");
      expect(inAnyOrder([failed, two, check(OLD, one)], [check(OLD, one)])?.state).toBe("verified");
      const recovered = outcome("verified", { ...one, head_sha: OLD, evidence: evidence(OLD) });
      expect(inAnyOrder([failed, two, recovered], [check(OLD, one)])?.state).toBe("verified");
    });

    test("an end or a reopening that one install reports is not success", () => {
      const one = { change: "pr-1" };
      const two = check(OLD, { change: "pr-2" });
      for (const [state, expected] of [
        ["failed", "failed"],
        ["pending", "pending"],
        ["abandoned", "claimed"],
      ] as const) {
        expect(inAnyOrder([two, line(state, one)], [check(OLD, one)])?.state).toBe(expected);
        expect(inAnyOrder([line(state)], [check(OLD, one)])?.state).toBe(expected);
      }
      // An abandonment the others do not dispute still leaves the rest of the task to be judged.
      expect(inAnyOrder([line("abandoned", one)], [two], [line("claimed")])?.state).toBe("verified");
      expect(inAnyOrder([line("abandoned")], [line("abandoned", one)])?.state).toBe("abandoned");
    });

    test("different criteria for the whole task reach every pull request and wait for a later version and check", () => {
      const ago = new Date(Date.parse(at) - 1000).toISOString();
      const second = { ...full, acceptance_version: "2" };
      const before = ["pr-1", "pr-2"].map((change) =>
        outcome("verified", { change, head_sha: NEW, acceptance_version: "2", evidence: second, at: ago }),
      );
      const [first, other] = [
        line("claimed", { acceptance_version: "1" }),
        line("claimed", { acceptance_version: "2" }),
      ];
      expect(inAnyOrder([...before, first], [other])).toEqual(contestedCriteria);
      const settle = outcome("claimed", { acceptance_version: "2" });
      const checks = ["pr-1", "pr-2"].map((change) => laterCheck({ change, evidence: second }));
      // Neither a later version nor a later check is enough alone, and a blank version is neither.
      expect(inAnyOrder([...before, first, settle], [other])?.missing_checks).toEqual(["verification"]);
      const unsettled: OutcomeView = { state: "claimed", missing_checks: ["acceptance-version-current"] };
      expect(inAnyOrder([...before, first, ...checks], [other])).toEqual(unsettled);
      const blank = outcome("claimed", { acceptance_version: " " });
      expect(inAnyOrder([...before, first, blank, ...checks], [other])).toEqual(unsettled);
      expect(inAnyOrder([...before, first, settle, ...checks], [other])?.state).toBe("verified");
      // A pull request first seen afterwards is held to the unresolved criteria too.
      expect(inAnyOrder([first, laterCheck({ change: "pr-3", evidence: second })], [other])).toEqual(unsettled);
    });

    test("criteria one install sets for the task compete with those another sets for a pull request", () => {
      const own = check(NEW, { change: "pr-1" });
      expect(inAnyOrder([own], [line("claimed", { acceptance_version: "2" })])).toEqual(contestedCriteria);
      const silent = line("verified", { change: "pr-1", head_sha: NEW, evidence: full });
      expect(inAnyOrder([silent], [line("claimed", { acceptance_version: "2" })])).toEqual({
        state: "claimed",
        missing_checks: ["acceptance-version-current"],
      });
    });

    test("criteria on simultaneous checks reach a pull request no line of that instant is about", () => {
      const ago = new Date(Date.parse(at) - 3_600_000).toISOString();
      const one = { change: "pr-1", head_sha: OLD };
      const before = outcome("verified", { ...one, acceptance_version: "1", evidence: evidence(OLD), at: ago });
      const second = { ...evidence(OLD), acceptance_version: "2" };
      const newer = (extra: OutcomeMembers = {}) => check(OLD, { acceptance_version: "2", evidence: second, ...extra });
      const outdated: OutcomeView = { state: "claimed", missing_checks: ["acceptance-version-current"] };
      // The same check twice, a check of another pull request, and one that states no criteria.
      const others = [newer(), newer({ change: "pr-2" }), newer({ change: "pr-2", acceptance_version: undefined })];
      for (const other of others) {
        expect(inAnyOrder([before, newer()], [other])).toEqual(outdated);
        expect(inAnyOrder([before], [newer()], [other])).toEqual(outdated);
        const again = outcome("verified", { ...one, evidence: second });
        expect(inAnyOrder([before, newer(), again], [other])?.state).toBe("verified");
      }
      // Criteria for the other pull request alone do not bind this one.
      const apart = [newer({ change: "pr-2" }), newer({ change: "pr-3" })];
      expect(inAnyOrder([before, ...apart.slice(0, 1)], apart.slice(1))?.state).toBe("verified");
      // Different criteria leave it unverified until a later line states one and a later check meets it.
      // The checks that name no pull request are one of their own; abandoning that leaves the first.
      const dropped = outcome("abandoned", { head_sha: OLD });
      expect(inAnyOrder([before, newer(), dropped], [check(OLD)])).toEqual(contestedCriteria);
      const settle = outcome("claimed", { acceptance_version: "1" });
      const unchecked: OutcomeView = { state: "claimed", missing_checks: ["verification"] };
      expect(inAnyOrder([before, newer(), dropped, settle], [check(OLD)])).toEqual(unchecked);
      const again = outcome("verified", { ...one, evidence: evidence(OLD) });
      expect(inAnyOrder([before, newer(), dropped, settle, again], [check(OLD)])?.state).toBe("verified");
    });

    test("a claim does not make up for the incomplete check before it", () => {
      const one = { change: "pr-1" };
      const claim = line("claimed", { ...one, head_sha: OLD, evidence: evidence(OLD) });
      for (const [member, missing] of [
        ["verifier", "verifier"],
        ["tested_sha", "tested-revision"],
        ["acceptance_version", "acceptance-version"],
        ["receipt_ref", "receipt"],
      ] as const)
        for (const blank of [undefined, " "]) {
          const partial = check(OLD, { ...one, evidence: { ...evidence(OLD), [member]: blank } });
          expect(inAnyOrder([partial], [check(OLD, one)])).toEqual({ state: "claimed", missing_checks: [missing] });
          for (const claims of [[claim], [claim, claim], [line("claimed", one), claim]]) {
            const found = inAnyOrder([partial, ...claims], [check(OLD, one)]);
            expect(found?.state).toBe("claimed");
            expect(found?.missing_checks).toContain(missing);
          }
          // A claim afterwards does not either; a complete check does, then or later.
          const later = outcome("claimed", { ...one, head_sha: OLD, evidence: evidence(OLD) });
          expect(inAnyOrder([partial, claim, later], [check(OLD, one)])?.state).toBe("claimed");
          expect(inAnyOrder([partial, claim, check(OLD, one)], [check(OLD, one)])?.state).toBe("verified");
          const resolved = laterCheck({ ...one, head_sha: OLD, evidence: evidence(OLD) });
          expect(inAnyOrder([partial, claim, resolved], [check(OLD, one)])?.state).toBe("verified");
        }
      // Nor does it cover up a check of another revision.
      const elsewhere = check(OLD, { ...one, evidence: evidence(NEW) });
      expect(inAnyOrder([elsewhere, claim], [check(OLD, one)])?.missing_checks).toContain("verification");
    });

    test("a claim that names no revision neither disputes a new head nor hides a failure of it", () => {
      const ago = new Date(Date.parse(at) - 3_600_000).toISOString();
      const one = { change: "pr-1" };
      const before = { ...check(OLD, one), at: ago };
      const failed = line("failed", { ...one, head_sha: NEW });
      const failure: OutcomeView = { state: "failed", missing_checks: [] };
      const success: OutcomeView = { state: "verified", missing_checks: [] };
      const again = outcome("verified", { ...one, evidence: evidence(NEW) });
      for (const offered of [
        undefined,
        {},
        { receipt_ref: "https://ci.example/other" },
        { verifier: "someone" },
        { acceptance_version: "1" },
        { tested_sha: " " },
      ]) {
        const claim = line("claimed", { ...one, evidence: offered });
        for (const claims of [[claim], [claim, claim]]) {
          // Whichever install recorded the earlier check.
          for (const [x, y] of [
            [[before, ...claims], [failed]],
            [claims, [before, failed]],
          ] as const) {
            expect(inAnyOrder([...x], [...y])).toEqual(failure);
            expect(inAnyOrder([...x], [...y], [claim])).toEqual(failure);
          }
          // The head the failure stated stands, so a later check of it need not state it again.
          expect(inAnyOrder([before, ...claims, again], [failed])).toEqual(success);
        }
        // A blank revision is evidence about something else, as it would be one line after the check.
        const disputes = offered?.tested_sha !== undefined;
        expect(inAnyOrder([before, claim], [check(NEW, one)])).toEqual(
          disputes ? { state: "claimed", missing_checks: ["verification"] } : success,
        );
        // With no new check, the earlier one is still there to go stale.
        if (!disputes)
          expect(inAnyOrder([before, claim], [line("claimed", { ...one, head_sha: NEW })])).toEqual({
            state: "claimed",
            missing_checks: ["tested-revision-current"],
          });
      }
      // A claim whose evidence does name the older revision disputes the head, as a stated one does.
      const older = line("claimed", { ...one, evidence: evidence(OLD) });
      expect(inAnyOrder([before, older], [failed])).toEqual(contestedHead);
    });

    test("disputed criteria do not hide a failure", () => {
      const one = { change: "pr-1" };
      const failed = line("failed", { ...one, head_sha: NEW, acceptance_version: "1" });
      for (const other of [
        line("claimed", { ...one, acceptance_version: "2" }),
        line("claimed", { acceptance_version: "2" }),
      ]) {
        expect(inAnyOrder([failed], [other])).toEqual({ state: "failed", missing_checks: [] });
        // The criteria stay disputed until a later line states them.
        const again = outcome("verified", { ...one, evidence: full });
        expect(inAnyOrder([failed, again], [other])?.missing_checks).toEqual(["acceptance-version-current"]);
        expect(inAnyOrder([failed, { ...again, acceptance_version: "1" }], [other])?.state).toBe("verified");
      }
    });

    test("a failure every order of the lines preserves stands, though no one change is sure to have it", () => {
      const [one, two] = [{ change: "pr-1" }, { change: "pr-2" }];
      const failure: OutcomeView = { state: "failed", missing_checks: [] };
      const failed = stating("failed");
      for (const say of [
        stating("claimed"),
        stating("pending"),
        (change: OutcomeMembers, head: string) => check(head, change),
      ]) {
        const x = [say(one, OLD), failed(two, OLD)];
        const y = [say(two, NEW), failed(one, NEW)];
        for (const lines of interleaved([x, y])) expect(inAnyOrder(lines)).toEqual(failure);
        expect(inAnyOrder(x, y)).toEqual(failure);
        // Nor does a claim that names no revision take either back, from a third install or from one of these.
        for (const bare of [line("claimed", one), line("claimed", { ...two, evidence: {} }), line("claimed")])
          expect(inAnyOrder(x, y, [bare])).toEqual(failure);
        expect(inAnyOrder([...x, line("claimed", one)], y)).toEqual(failure);
        // Each pull request stays failed until something later is said of it.
        expect(inAnyOrder([...x, laterCheck(one)], y)).toEqual(failure);
        expect(inAnyOrder([...x, laterCheck(one), laterCheck(two)], y)).toEqual({
          state: "verified",
          missing_checks: [],
        });
        // With the failures first, both can be taken back in one order.
        expect(inAnyOrder(x.toReversed(), y.toReversed())?.state).not.toBe("failed");
      }
    });

    test("a claim that names no revision does not take back a failure at each head reported", () => {
      const one = { change: "pr-1" };
      const versioned = { ...one, acceptance_version: "1" };
      const [x, y] = [OLD, NEW].map((head) => line("failed", { ...versioned, head_sha: head }));
      if (x === undefined || y === undefined) throw new Error("two failures");
      const failure: OutcomeView = { state: "failed", missing_checks: [] };
      expect(inAnyOrder([x], [y])).toEqual(failure);
      for (const offered of [undefined, {}, { receipt_ref: "run/2" }, { tested_sha: " " }]) {
        const bare = line("claimed", { ...one, evidence: offered });
        expect(inAnyOrder([x], [y], [bare])).toEqual(failure);
        // Taking back one's own failure does not vouch for that revision against a failure of another.
        expect(inAnyOrder([x, bare], [y])).toEqual(failure);
        // Written later, in a known order, it does reopen the change.
        const later = outcome("claimed", { ...one, evidence: offered });
        expect(inAnyOrder([x, later], [y])?.state).toBe("claimed");
      }
      // A claim of one of the failed revisions does not either; one of a third revision does.
      const claimed = stating("claimed");
      expect(inAnyOrder([x], [y], [claimed(one, OLD)])).toEqual(failure);
      expect(inAnyOrder([x], [y], [claimed(one, "c".repeat(40))])?.state).toBe("claimed");
      // A failure that names no revision is of the current one, whichever that is.
      expect(inAnyOrder([line("failed", one)], [claimed(one, OLD)], [claimed(one, NEW)])).toEqual(failure);
      // The head is still unknown: a later check has to state it.
      const headless = outcome("verified", { ...one, evidence: full });
      expect(inAnyOrder([x, headless], [y])).toEqual({ state: "claimed", missing_checks: ["head-revision"] });
      expect(inAnyOrder([x, laterCheck(one)], [y])?.state).toBe("verified");
    });

    test("an incomplete check does not withdraw the revision its install tested before it", () => {
      const one = { change: "pr-1" };
      const versioned = { ...one, acceptance_version: "1" };
      const tested = line("verified", { ...versioned, evidence: evidence(OLD) });
      const claimed = line("claimed", { ...versioned, evidence: evidence(OLD) });
      const other = check(NEW, one);
      const headless = outcome("verified", { ...versioned, evidence: evidence(NEW) });
      const unstated: OutcomeView = { state: "claimed", missing_checks: ["head-revision"] };
      expect(inAnyOrder([tested, headless], [other])).toEqual(unstated);
      for (const offered of [{}, { receipt_ref: "run/2" }, { tested_sha: " " }, { verifier: "ci" }])
        for (const before of [tested, claimed]) {
          const x = [before, line("verified", { ...versioned, evidence: offered })];
          expect(inAnyOrder(x, [other])?.missing_checks).toContain("verification");
          expect(inAnyOrder(x, [other, headless])).toEqual(unstated);
          expect(inAnyOrder(x, [other], [headless])).toEqual(unstated);
          expect(inAnyOrder(x, [other, laterCheck(versioned)])?.state).toBe("verified");
        }
      // A complete check of the other revision does replace it: that install now speaks of the same one.
      const moved = line("verified", { ...versioned, evidence: evidence(NEW) });
      expect(inAnyOrder([tested, moved], [other])?.state).toBe("verified");
    });

    test("checks that each verify alone are unresolved when their revisions or criteria differ", () => {
      const second = check(OLD, { acceptance_version: "2", evidence: { ...evidence(OLD), acceptance_version: "2" } });
      for (const other of [check(NEW), second]) expect(inAnyOrder([check(OLD)], [other])?.state).toBe("claimed");
      // So is an abandonment beside a check, though the rest of the task is verified either way.
      const one = { change: "pr-1" };
      const two = check(OLD, { change: "pr-2" });
      expect(inAnyOrder([check(OLD, one), two], [line("abandoned", one)])?.missing_checks).toEqual(["verification"]);
    });

    test("a claim whose evidence has a blank member contests a check beside it, as it would after it", () => {
      const vague = line("claimed", { head_sha: OLD, evidence: { ...evidence(OLD), acceptance_version: " " } });
      expect(inAnyOrder([vague], [check(OLD)])).toEqual({ state: "claimed", missing_checks: ["verification"] });
    });

    test("an incomplete check beside a complete one, and different figures, read one way", () => {
      const partial = check(OLD, { evidence: { ...evidence(OLD), receipt_ref: undefined } });
      expect(inAnyOrder([partial], [check(OLD)])).toEqual({ state: "claimed", missing_checks: ["receipt"] });
      const figures = (review_rounds: number, rework: boolean) => ({ ...check(OLD), review_rounds, rework });
      expect(inAnyOrder([figures(3, false)], [figures(1, true)])).toMatchObject({ review_rounds: 3, rework: true });
    });

    test("no short history of two or three installs depends on order, is verified unless every sequence of its lines is, or hides a failure they all end in", () => {
      const one = { change: "pr-1" };
      const palette = [
        check(OLD, one),
        check(NEW, one),
        line("verified", { ...one, evidence: evidence(OLD) }),
        line("claimed", { ...one, head_sha: NEW }),
        line("failed", one),
        line("pending"),
        line("claimed", { acceptance_version: "2" }),
        check(OLD, { change: "pr-2" }),
        check(OLD, { ...one, evidence: { ...evidence(OLD), tested_sha: undefined } }),
        line("claimed", { ...one, head_sha: OLD, evidence: evidence(OLD) }),
        line("claimed", { ...one, evidence: {} }),
        line("failed", { ...one, head_sha: NEW }),
        check(OLD, { acceptance_version: "2", evidence: { ...evidence(OLD), acceptance_version: "2" } }),
      ];
      // Each history is read alone and after an earlier check of the first pull request.
      const ago = new Date(Date.parse(at) - 1000).toISOString();
      const before = { ...check(OLD, one), at: ago };
      const singles = palette.map((item) => [item]);
      const files = [...singles, ...palette.flatMap((first) => palette.map((second) => [first, second]))];
      const hosts = [install(), install(), install()];
      let verified = 0;
      let certain = 0;
      const hidden: Line[][][] = [];
      const agreeAfter = (past: Line[], ...instant: Line[][]) => {
        const group = instant.map((lines, index) => (index === 0 ? [...past, ...lines] : lines));
        const found = outcomeOf(hosts, group);
        expect(outcomeOf(hosts, group.toReversed())).toEqual(found);
        expect(outcomeOf(hosts, group.map(reversed))).toEqual(found);
        // Any of these could be what happened, so success must not depend on which one did.
        const serial = interleaved(instant).map((lines) => outcomeOf(hosts, [[...past, ...lines]])?.state);
        if (found?.state === "verified") {
          verified += 1;
          expect(new Set(serial)).toEqual(new Set(["verified"]));
        }
        // A failure that all of them end in did happen.
        if (!serial.every((state) => state === "failed")) return;
        certain += 1;
        if (found?.state !== "failed") hidden.push(group);
      };
      const agree = (...instant: Line[][]) => {
        agreeAfter([], ...instant);
        agreeAfter([before], ...instant);
      };
      for (const lines of files) for (const other of singles) agree(lines, other);
      for (const a of singles) for (const b of singles) for (const c of singles) agree(a, b, c);
      // Two lines each on two pull requests, where one order cannot take back both failures.
      const crossed = ["pr-1", "pr-2"].flatMap((change) =>
        [OLD, NEW].flatMap((head_sha) => ["claimed", "failed"].map((state) => line(state, { change, head_sha }))),
      );
      const pairs = crossed.flatMap((first) => crossed.map((second) => [first, second]));
      for (const [index, lines] of pairs.entries())
        for (const other of pairs.slice(index)) agreeAfter([], lines, other);
      expect(verified).toBeGreaterThan(0);
      expect(certain).toBeGreaterThan(0);
      expect(hidden).toEqual([]);
    });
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
    expect(JSON.parse(opted.out)).toMatchObject({ source: { kind: "legacy-fleet-ledger" }, tasks: 8 });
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
    const lapsed = day(-0.5);
    append(at, WORK_INVENTORY_FILE, listed("agent-os:linear:later", Date.parse(lapsed)));
    const past = tasks(at, {}, Date.now() + DAY_MS);
    expect(past).toMatchObject({ tasks: 2, completeness: { state: "unknown" }, completeness_pct: null });
    expect(past.completeness.reason).toContain("inventory coverage ends ");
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

  test("new work under a used id is in no arm until a session of it starts, even once verified", async () => {
    const at = install();
    await session(at, "s-1", { AK_LEARN_TASK_ID: TASK });
    await Bun.sleep(5);
    const reused = Date.now();
    inventory(at, listed(TASK), listed(TASK, reused));
    append(at, TASK_OUTCOMES_FILE, outcome("verified", { head_sha: NEW, evidence: evidence(NEW) }));
    const unseen = cohortReport(at.ctx.config, at.ctx.env);
    expect(units(unseen)).toEqual([
      [0, 0, 0],
      [0, 0, 0],
    ]);
    expect(unseen.excluded).toMatchObject({ superseded: 1, mixed: 0 });
    expect(unseen.completeness).toMatchObject({ state: "unknown", reason: "no assigned unit" });

    // Its first session reads the persistent arm back, writing no second assignment: now it counts.
    await session(at, "s-2", { AK_LEARN_TASK_ID: TASK });
    const seen = cohortReport(at.ctx.config, at.ctx.env);
    const { arm } = taskArm(at.ctx.config, at.ctx.env, TASK);
    expect(seen.arms[arm]).toMatchObject({ units: 1, exposures: 1, verified: 1 });
    expect(seen.arms[arm === "control" ? "treated" : "control"].units).toBe(0);
    expect(seen.excluded.superseded).toBe(0);
    expect(seen.completeness).toMatchObject({ state: "known", listed: 1, pct: 100 });
  });

  test("new work started on another install takes that install's arm, not the earlier work's", async () => {
    const [a, b] = [install({ AK_LEARN_HOLDOUT_PERCENT: "100" }), install({ AK_LEARN_HOLDOUT_PERCENT: "1" })];
    await session(a, "s-a", { AK_LEARN_TASK_ID: TASK });
    await Bun.sleep(5);
    inventory(a, listed(TASK), listed(TASK, Date.now()));
    await session(b, "s-b", { AK_LEARN_TASK_ID: TASK });
    const { arms, excluded } = cohortReport(a.ctx.config, a.ctx.env, [b.ctx.config]);
    expect([arms.control.units, arms.treated.units, excluded.mixed]).toEqual([0, 1, 0]);
  });

  test("a cohort has no completeness figure once work is known past the inventory's coverage", async () => {
    const at = install();
    const [settledTask, open] = ["agent-os:linear:dec-3", "agent-os:linear:dec-5"];
    const assignment = { v: 1, experiment: "holdout@1", unit_basis: "task", arm: "treated", percent: 50 };
    append(at, ASSIGNMENTS_FILE, {
      ...assignment,
      unit: taskKey(at.ctx.config, settledTask),
      assigned_at: "2026-12-03T10:00:00Z",
    });
    const coverage = { v: 1, record: "coverage", since: "2026-12-01T00:00:00Z", until: "2026-12-04T00:00:00Z" };
    append(at, WORK_INVENTORY_FILE, coverage, listed(settledTask, Date.parse("2026-12-03T09:00:00Z")));
    append(
      at,
      TASK_OUTCOMES_FILE,
      outcome("verified", { head_sha: NEW, evidence: evidence(NEW), at: "2026-12-03T12:00:00Z" }, settledTask),
    );
    const completeness = () => cohortReport(at.ctx.config, at.ctx.env).completeness;
    expect(completeness()).toEqual({
      state: "known",
      reason: null,
      since: "2026-12-03T10:00:00.000Z",
      through: "2026-12-04T00:00:00.000Z",
      listed: 1,
      earlier: 1,
      pct: 100,
    });
    const text = async () => (await learn(at, ["stats", "cohort"])).out;
    // The assigned task started at 09:00, before the window its assignment opens at 10:00. Work that
    // started before the window with no assignment is in neither the figure nor its label.
    append(at, WORK_INVENTORY_FILE, listed("agent-os:linear:unassigned", Date.parse("2026-12-03T09:30:00Z")));
    expect(await text()).toContain(
      "100% of 1 listed task(s), for work started 2026-12-03T10:00:00.000Z .. 2026-12-04T00:00:00.000Z, plus 1 assigned task(s) that started earlier",
    );

    append(at, WORK_INVENTORY_FILE, listed(open, Date.parse("2026-12-05T09:00:00Z")));
    const reason = "inventory coverage ends 2026-12-04T00:00:00.000Z, before the latest known task started";
    expect(completeness()).toEqual({
      state: "unknown",
      reason,
      since: null,
      through: null,
      listed: null,
      earlier: null,
      pct: null,
    });
    expect(await text()).toContain(`completeness: unknown (${reason})`);
    append(at, WORK_INVENTORY_FILE, { ...coverage, until: "2026-12-06T00:00:00Z" });
    expect(completeness()).toMatchObject({ state: "known", listed: 2, earlier: 1, pct: 50 });

    // A unit the inventory should have listed, and did not, disproves the coverage.
    append(at, ASSIGNMENTS_FILE, { ...assignment, unit: "stray", assigned_at: "2026-12-05T10:00:00Z" });
    expect(completeness().reason).toBe("1 assigned task(s) the work inventory does not list");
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
      report.rows
        .map(({ task, kind, sessions, arm }) => ({ task, kind, sessions, arm }))
        .toSorted((a, b) => a.task.localeCompare(b.task));
    expect(current.rows).toHaveLength(8);
    expect(attribution(current)).toEqual(attribution(legacy));
    // Only a retried task starts at different times: Firstmate's ledger keeps its latest dispatch.
    const started = (report: typeof current) => new Map(report.rows.map((row) => [row.task, row.started_at]));
    const moved = [...started(current)].filter(([task, at_]) => started(legacy).get(task) !== at_);
    expect(moved).toEqual([[reportedTask(at.ctx.config, "hist-retried"), "2026-09-21T14:14:30.000Z"]]);
    expect(current.completeness.state).toBe("known");

    const states = Object.fromEntries(
      ["proven", "unproven", "claimed", "failed", "silent", "unseen", "reused", "retried"].map((name) => {
        const key = reportedTask(at.ctx.config, `hist-${name}`);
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
      retried: ["attested", "verified"],
    });
    expect([legacy.outcomes.verified, current.outcomes.verified]).toEqual([0, 3]);
  });

  test("attempts reconcile by task; the fleet ledger names no revision to reconcile", () => {
    const at = history();
    const now = (1_790_000_000 + 3600) * 1000;
    const ledger = join(FIXTURES, "fleet-ledger.jsonl");
    const dispatches = new Map<string, number>();
    for (const row of readJsonl<{ event: string; task: string }>(ledger)) {
      if (row.event === "task.cleaned_up") dispatches.delete(row.task);
      if (row.event === "task.dispatched") dispatches.set(row.task, (dispatches.get(row.task) ?? 0) + 1);
    }
    const attempts = new Map(tasks(at, {}, now).rows.map((row) => [row.task, row.attempts]));
    expect(attempts).toEqual(new Map([...dispatches].map(([id, n]) => [reportedTask(at.ctx.config, id), n])));
    expect(dispatches.get("hist-retried")).toBe(2);
    expect(tasks(at, { legacyFleetLedger: ledger }, now).rows.every((row) => row.attempts === null)).toBe(true);
    for (const revision of ["head_sha", "tested_sha", "acceptance_version", "receipt_ref"])
      expect(readFileSync(ledger, "utf8")).not.toContain(revision);
  });

  test("a retried task is held to each revision in turn", () => {
    const at = history();
    const now = (1_790_000_000 + 3600) * 1000;
    const path = join(at.ctx.config.runtimeDir, TASK_OUTCOMES_FILE);
    const rows = readJsonl<{ task_id: string }>(path).filter((row) => row.task_id === "hist-retried");
    const stages = rows.map((_, index) => {
      const sofar = rows.slice(0, index + 1).map((row) => `${JSON.stringify(row)}\n`);
      writeFileSync(path, sofar.join(""));
      const key = reportedTask(at.ctx.config, "hist-retried");
      const found = tasks(at, {}, now).rows.find((row) => row.task === key)?.outcome;
      return [found?.state, found?.missing_checks.join(" ")];
    });
    expect(stages).toEqual([
      ["claimed", "verifier tested-revision acceptance-version receipt"],
      ["verified", ""],
      ["failed", ""],
      // The second attempt's head: the first one's check was voided, and covers another revision.
      ["claimed", "verification tested-revision-current"],
      ["verified", ""],
    ]);
  });
});
