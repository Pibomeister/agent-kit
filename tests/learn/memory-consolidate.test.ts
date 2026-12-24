/**
 * The nightly job: hypothesis / confirmed (two sessions) / superseded lessons,
 * review events parked until the memory commit lands, then forwarded into the review ledger, only episodes that fit the
 * prompt consolidated, 40/40/20 stratification with failure pairs, and a
 * knowledgebase draft for every newly confirmed lesson.
 */
import { describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { judgeFnSend, workOf, workRuntime } from "../../src/learn/core/executor.ts";
import { WorkStore } from "../../src/learn/core/work-store.ts";
import { appendJsonl, readJson, readJsonl, todayLocal } from "../../src/learn/core/store.ts";
import {
  applyConsolidation,
  buildReviewEvents,
  consolidate,
  consolidatePrompt,
  deliverReviewEvents,
  pairFailures,
  PENDING_REVIEW_FILE,
  rankObs,
  stratify,
} from "../../src/learn/memory/consolidate.ts";
import { rollbackWiki } from "../../src/learn/memory/cli.ts";
import {
  buildEpisodes,
  CONSOLIDATED_FILE,
  type Episode,
  loadEpisodes,
  unconsolidatedEpisodes,
  UNDONE_RUNS_FILE,
} from "../../src/learn/memory/episodes.ts";
import {
  appendRun,
  ensureMemoryLedger,
  loadLessons,
  proposeConfirmed,
  readState,
  saveState,
} from "../../src/learn/memory/ledger.ts";
import { backfill, unscreenedIds } from "../../src/learn/memory/reflect.ts";
import { lessonsBlock } from "../../src/learn/memory/session-context.ts";
import { decide } from "../../src/learn/memory/tick.ts";
import { EVENTS_FILE, reviewLedger } from "../../src/learn/review/ledger.ts";
import { makeEvent, type ReviewEvent } from "../../src/learn/review/events.ts";
import { ClaudeMemSource, type ObservationRow } from "../../src/learn/sources/claude-mem.ts";
import { WorkerSessionSource } from "../../src/learn/sources/worker-sessions.ts";
import {
  claimsTakenOver,
  gitRepo,
  ledgerBytes,
  MemFixture,
  NO_WORK,
  reflectorOrEmptyJudge,
  reflectorReply,
  scratch,
  testContext,
} from "./helpers.ts";

const REPLY = {
  lessons: [
    {
      statement: "Read pieces per shipment, not per order",
      scope: "repo",
      evidence: ["obs:1"],
      confidence: 0.6,
      supersedes: [],
      tags: [],
    },
    {
      statement: "Run api tests from the main worktree",
      scope: "technology",
      evidence: ["obs:2", "Ssb"],
      confidence: 0.9,
      supersedes: [],
      tags: ["blocker"],
    },
    {
      statement: "Read pieces and weights per shipment (R-number)",
      scope: "repo",
      evidence: ["obs:3"],
      confidence: 0.8,
      supersedes: ["ls-001"],
      tags: [],
    },
    {
      statement: "no evidence lesson",
      scope: "repo",
      evidence: ["obs:404"],
      confidence: 0.9,
      supersedes: [],
      tags: [],
    },
  ],
  review_events: [
    { text: "PR body claimed 15 files, the diff had 16", kind: "finding", evidence: ["obs:2"], files: ["docs/PR.md"] },
    { text: "unsupported", kind: "finding", evidence: ["obs:404"], files: [] },
  ],
  log: "one batch",
};
const OBS_SESSION = new Map([
  ["obs:1", "sa"],
  ["obs:2", "sa"],
  ["obs:3", "sc"],
]);
const VALID = new Set([...OBS_SESSION.keys(), "Ssa", "Ssb", "Ssc"]);

describe("consolidate apply", () => {
  test("lessons, supersession, the index and parked review events", () => {
    const ctx = testContext();
    const ledger = ensureMemoryLedger(join(scratch(), "memory"));
    const review = reviewLedger(ctx.config, gitRepo(join(scratch(), "repo")));
    const summary = applyConsolidation(ledger, REPLY, VALID, OBS_SESSION, {
      review: { project: "repo", sessions: OBS_SESSION },
      runId: "nightly-test",
    });
    expect(summary).toEqual({
      created: ["ls-001", "ls-002", "ls-003"],
      dropped: 1,
      superseded: ["ls-001"],
      confirmed: ["ls-002"],
      review_events_parked: 1,
      repeated: [],
      similar: [],
    });
    const lessons = loadLessons(ledger);
    const meta = (id: string) => lessons.get(id)!.meta;
    expect([meta("ls-001").status, meta("ls-001").valid_until, meta("ls-001").superseded_by]).toEqual([
      "superseded",
      todayLocal(),
      "ls-003",
    ]);
    expect([meta("ls-002").status, meta("ls-002").sessions, meta("ls-002").tags]).toEqual([
      "confirmed",
      2,
      ["blocker"],
    ]);
    expect([meta("ls-003").status, meta("ls-003").supersedes, meta("ls-003").confidence]).toEqual([
      "hypothesis",
      ["ls-001"],
      "0.80",
    ]);
    expect(readFileSync(ledger.path("lessons.md"), "utf8")).toContain("| ls-002 | confirmed | technology | 0.90 |");

    expect(readJsonl<ReviewEvent>(review.path(EVENTS_FILE))).toEqual([]);
    // A queue no memory commit carries is not delivered (re-review round 2, finding 3).
    expect(deliverReviewEvents(review, ledger, [], NO_WORK)).toEqual({ forwarded: 0, parked: 0 });
    expect(readJsonl<ReviewEvent>(review.path(EVENTS_FILE))).toEqual([]);
    expect(ledger.commit("consolidated")).not.toBeNull();
    expect(deliverReviewEvents(review, ledger, [], NO_WORK)).toEqual({ forwarded: 1, parked: 0 });
    const events = readJsonl<ReviewEvent>(review.path(EVENTS_FILE));
    expect(events.length).toBe(1);
    expect([events[0]!.source, events[0]!.kind, events[0]!.obs_id, events[0]!.path]).toEqual([
      "learn-memory",
      "finding",
      2,
      "docs/PR.md",
    ]);
    expect(events[0]!.text.startsWith("PR body claimed 15 files, the diff had 16")).toBe(true);
    expect([events[0]!.author, events[0]!.url]).toEqual(["learn-memory", "learn-memory:run/nightly-test"]);
    const event = events[0];
    expect(event).toBeDefined();
    expect(event?.session).toBe("sa");
    expect(review.git(["status", "--porcelain"]).stdout.trim()).toBe("");
    // The same text hashes the same, so a repeat forwards nothing.
    const again = buildReviewEvents("repo", REPLY.review_events, VALID, "again", OBS_SESSION);
    expect(deliverReviewEvents(review, ledger, again, NO_WORK)).toEqual({ forwarded: 0, parked: 0 });
  });

  test("the runtime sets status and counts; a judged status is ignored", () => {
    const ledger = ensureMemoryLedger(join(scratch(), "memory"));
    applyConsolidation(
      ledger,
      { lessons: [{ statement: "one session", evidence: ["obs:1"], status: "confirmed", sessions: 9, id: "ls-900" }] },
      VALID,
      OBS_SESSION,
    );
    const meta = loadLessons(ledger).get("ls-001")!.meta;
    expect([meta.status, meta.sessions, meta.confidence]).toEqual(["hypothesis", 1, "0.50"]);
  });

  test("only a confirmed lesson may supersede another confirmed lesson", () => {
    const ledger = ensureMemoryLedger(join(scratch(), "memory"));
    applyConsolidation(
      ledger,
      { lessons: [{ statement: "old", evidence: ["obs:1", "obs:3"], supersedes: [] }] },
      VALID,
      OBS_SESSION,
    );
    const summary = applyConsolidation(
      ledger,
      { lessons: [{ statement: "new", evidence: ["obs:1", "obs:3"], supersedes: ["ls-001"] }] },
      VALID,
      OBS_SESSION,
    );
    const lessons = loadLessons(ledger);
    expect(summary.superseded).toEqual(["ls-001"]);
    expect([lessons.get("ls-001")?.meta.status, lessons.get("ls-002")?.meta.status]).toEqual([
      "superseded",
      "confirmed",
    ]);
  });

  test("supersession is decided per target: a hypothesis target is superseded, a confirmed one only by a confirmed lesson", () => {
    const TWO = ["obs:1", "obs:3"];
    const seeded = () => {
      const ledger = ensureMemoryLedger(join(scratch(), "memory"));
      applyConsolidation(
        ledger,
        {
          lessons: [
            { statement: "one session", evidence: ["obs:1"] },
            { statement: "two sessions", evidence: TWO },
          ],
        },
        VALID,
        OBS_SESSION,
      );
      return ledger;
    };
    const apply = (evidence: string[], supersedes: string[]) => {
      const ledger = seeded();
      const summary = applyConsolidation(
        ledger,
        { lessons: [{ statement: "new", evidence, supersedes }] },
        VALID,
        OBS_SESSION,
      );
      const lessons = loadLessons(ledger);
      const status = ["ls-001", "ls-002", "ls-003"].map((id) => lessons.get(id)?.meta.status);
      return { ledger, summary, status, supersedes: lessons.get("ls-003")?.meta.supersedes };
    };

    const confirmedOverHypothesis = apply(TWO, ["ls-001"]);
    expect(confirmedOverHypothesis.status).toEqual(["superseded", "confirmed", "confirmed"]);
    expect(confirmedOverHypothesis.summary.confirmed).toEqual(["ls-003"]);

    const hypothesisOverConfirmed = apply(["obs:2"], ["ls-002"]);
    expect(hypothesisOverConfirmed.status).toEqual(["hypothesis", "conflict", "conflict"]);
    expect([hypothesisOverConfirmed.summary.superseded, hypothesisOverConfirmed.supersedes]).toEqual([[], []]);

    const hypothesisOverMixed = apply(["obs:2"], ["ls-001", "ls-002"]);
    expect(hypothesisOverMixed.status).toEqual(["superseded", "conflict", "conflict"]);
    expect([hypothesisOverMixed.summary.superseded, hypothesisOverMixed.supersedes]).toEqual([["ls-001"], ["ls-001"]]);

    const confirmedOverMixed = apply(TWO, ["ls-001", "ls-002"]);
    expect(confirmedOverMixed.status).toEqual(["superseded", "superseded", "confirmed"]);
    expect(confirmedOverMixed.summary.confirmed).toEqual(["ls-003"]);

    // A target that is already superseded or in conflict is left as it is.
    const again = applyConsolidation(
      hypothesisOverMixed.ledger,
      { lessons: [{ statement: "later", evidence: ["obs:2"], supersedes: ["ls-001", "ls-002"] }] },
      VALID,
      OBS_SESSION,
    );
    const later = loadLessons(hypothesisOverMixed.ledger);
    expect(again.superseded).toEqual([]);
    expect(["ls-001", "ls-002", "ls-004"].map((id) => later.get(id)?.meta.status)).toEqual([
      "superseded",
      "conflict",
      "hypothesis",
    ]);
    expect(later.get("ls-001")?.meta.superseded_by).toBe("ls-003");
  });

  test("a hostile tag cannot confirm a lesson, set its sessions or move its id", () => {
    const ledger = ensureMemoryLedger(join(scratch(), "memory"));
    const hostile = "x]\nstatus: confirmed\nsessions: 9\nid: ../../../../escape\ntags: [a";
    const summary = applyConsolidation(
      ledger,
      { lessons: [{ statement: "one session", evidence: ["obs:1"], tags: [hostile, "Blocker"], confidence: 0.7 }] },
      VALID,
      OBS_SESSION,
    );
    expect([summary.created, summary.confirmed]).toEqual([["ls-001"], []]);
    expect(readdirSync(ledger.path("lessons"))).toEqual(["ls-001.md"]);
    const text = readFileSync(ledger.path("lessons/ls-001.md"), "utf8");
    expect(text).not.toContain("escape");
    expect(text.split("\n").filter((line) => line.startsWith("status:"))).toEqual(["status: hypothesis"]);
    const lessons = loadLessons(ledger);
    expect([...lessons.keys()]).toEqual(["ls-001"]);
    const meta = lessons.get("ls-001")!.meta;
    expect([meta.id, meta.status, meta.sessions, meta.tags]).toEqual(["ls-001", "hypothesis", 1, ["blocker"]]);
    expect(lessonsBlock(ledger)).toEqual({ text: "", shown: [], confirmed: 0, total: 1 });
  });

  test("statements are one line, confidence is clamped, and a page's id comes from its file name", () => {
    const ctx = testContext();
    const ledger = ensureMemoryLedger(join(scratch(), "memory"));
    applyConsolidation(
      ledger,
      {
        lessons: [
          { statement: "two\nlines\u0000 here", evidence: ["obs:1", "obs:3"], confidence: 7 },
          { statement: "negative", evidence: ["obs:1"], confidence: -3 },
        ],
      },
      VALID,
      OBS_SESSION,
    );
    const lessons = loadLessons(ledger);
    expect([lessons.get("ls-001")!.meta.statement, lessons.get("ls-001")!.meta.confidence]).toEqual([
      "two lines here",
      "1.00",
    ]);
    expect(lessons.get("ls-002")!.meta.confidence).toBe("0.00");

    const page = lessons.get("ls-001")!;
    writeFileSync(page.path, readFileSync(page.path, "utf8").replace("id: ls-001", "id: ../../../../escape"));
    const reloaded = loadLessons(ledger).get("ls-001")!;
    expect(reloaded.meta.id).toBe("ls-001");
    const root = gitRepo(join(scratch(), "repo"));
    const result = proposeConfirmed(ctx, ledger, root, reloaded, {
      runId: "nightly-test",
      createdBy: "learn/consolidator",
      trigger: "failure",
      claude: null,
      workers: WorkerSessionSource.open(ledger),
    });
    expect(result.ref).toBe("ledger:proposals/learn-repo-ls-001.json");
    expect(readdirSync(ledger.path("proposals"))).toEqual(["learn-repo-ls-001.json"]);
  });
});

function episode(sid: string, fields: Partial<Episode>): Episode {
  return {
    sid,
    platform: "claude",
    started: 0,
    ended: 0,
    prompts: 0,
    obs: 0,
    tokens: 0,
    files_modified: [],
    request: null,
    completed: false,
    failure_signals: 0,
    corrections: 0,
    review_events: 0,
    priority: 0,
    ...fields,
  };
}

describe("prompt budget", () => {
  test("only episodes that fit the prompt are included, so only their ids can pass the gate", () => {
    const dbPath = join(scratch(), "mem.db");
    const mem = new MemFixture(dbPath);
    const eps = [0, 1, 2, 3].map((i) =>
      episode(`s${i}`, { started: i, ended: i, priority: 1 - i / 10, request: "x".repeat(200) }),
    );
    for (const ep of eps)
      mem.observation({
        sid: ep.sid,
        project: "app",
        type: "discovery",
        title: "t".repeat(200),
        subtitle: "s",
        facts: ["f".repeat(400)],
        at: 1,
      });
    mem.close();
    const source = ClaudeMemSource.open(dbPath)!;
    let obsBy: Map<string, ObservationRow[]>;
    try {
      obsBy = new Map(eps.map((ep) => [ep.sid, rankObs(source.sessionObservations(ep.sid))]));
    } finally {
      source.close();
    }
    const ledger = ensureMemoryLedger(join(scratch(), "memory"));
    const { prompt, included } = consolidatePrompt(testContext(), ledger, eps, [], obsBy, 2000);
    expect(included.map((ep) => ep.sid)).toEqual(["s0", "s1"]);
    expect(prompt).toContain("Ss0");
    expect(prompt).not.toContain("Ss3");
  });
});

describe("stratify", () => {
  test("failures, repeats, novelty, and a failure paired with its later success", () => {
    const eps = [
      episode("f", { started: 1, files_modified: ["a"], failure_signals: 2, priority: 0.5 }),
      episode("ok", { started: 2, completed: true, files_modified: ["a", "b"], priority: 0.3 }),
      episode("n", { started: 3, files_modified: ["z"], priority: 0.2 }),
    ];
    const { chosen, failures } = stratify(eps, 5);
    expect(chosen.map((ep) => ep.sid)).toEqual(["f", "ok", "n"]);
    expect(pairFailures(failures, eps).map(([f, s]) => [f.sid, s.sid])).toEqual([["f", "ok"]]);
  });

  test("the 40/40/20 quota fills from the rest by priority", () => {
    const eps = [
      ...[0, 1, 2, 3].map((i) => episode(`f${i}`, { started: i, failure_signals: 1, priority: 0.9 - i / 100 })),
      ...[0, 1, 2, 3].map((i) =>
        episode(`n${i}`, { started: 10 + i, files_modified: [`n${i}`], priority: 0.5 - i / 100 }),
      ),
    ];
    const { chosen, failures } = stratify(eps, 5);
    expect(failures.map((ep) => ep.sid)).toEqual(["f0", "f1"]);
    expect(chosen.map((ep) => ep.sid)).toEqual(["f0", "f1", "n0", "f2", "f3"]);
  });
});

type Reply = Record<string, unknown>;

/** Two completed sessions of project `shop`, one observation each, and a judge scripted with `replies`. */
function nightlyFixture(replies: (o1: number, o2: number) => Array<Reply | ((prompt: string) => Reply)>) {
  const dir = scratch();
  const root = gitRepo(join(dir, "shop"));
  const dbPath = join(dir, "mem.db");
  const mem = new MemFixture(dbPath);
  const now = Date.now();
  const day = 86_400_000;
  mem.session({ sid: "aaaa1111-0000", project: "shop", started: now - 2 * day, completed: now - 2 * day + 1000 });
  mem.session({ sid: "bbbb2222-0000", project: "shop", started: now - day, completed: now - day + 1000 });
  const o1 = mem.observation({
    sid: "aaaa1111-0000",
    project: "shop",
    type: "error",
    title: "tests failed from a worktree",
    at: now - 2 * day + 500,
  });
  const o2 = mem.observation({
    sid: "bbbb2222-0000",
    project: "shop",
    type: "discovery",
    title: "tests pass from the main tree",
    at: now - day + 500,
  });
  mem.close();
  const ctx = testContext({ cwd: root, env: { AK_LEARN_MEM_DB: dbPath }, replies: replies(o1, o2) });
  const ledger = ensureMemoryLedger(join(dir, "memory"));
  const review = reviewLedger(ctx.config, root);
  const source = ClaudeMemSource.open(dbPath)!;
  expect(buildEpisodes(source, ledger, "shop", []).length).toBe(2);
  saveState(ledger, { last_obs_id_reflected: o2 });
  appendRun(ledger, { job: "reflect", status: "ok", min_obs_id: o1, max_obs_id: o2 });
  return { ctx, root, ledger, review, source, o1, o2 };
}

function confirmedReply(o1: number, o2: number): Reply {
  return {
    lessons: [
      {
        statement: "Run the api tests from the main worktree",
        evidence: [`obs:${o1}`, `obs:${o2}`],
        confidence: 0.9,
        tags: ["preference"],
      },
    ],
    review_events: [{ text: "tests were run from a linked worktree", kind: "correction", evidence: [`obs:${o1}`] }],
    log: "one batch",
  };
}

/** Observation ids the emitted consolidator prompt lists under its episodes, in prompt order. */
function shownObs(prompt: string | undefined): number[] {
  return [...(prompt ?? "").matchAll(/^ {2}obs:(\d+) \[/gm)].map((match) => Number(match[1]));
}

const GROWING_SID = "cccc3333-0000";

/** One completed session of project `shop` with sixteen observations, which `grow` extends by three. */
function growingFixture() {
  const dir = scratch();
  const root = gitRepo(join(dir, "shop"));
  const dbPath = join(dir, "mem.db");
  const mem = new MemFixture(dbPath);
  const start = Date.now() - 86_400_000;
  mem.session({ sid: GROWING_SID, project: "shop", started: start, completed: start + 1000 });
  const add = (title: string) =>
    mem.observation({ sid: GROWING_SID, project: "shop", type: "discovery", title, at: start + 500 });
  const early = Array.from({ length: 16 }, (_, i) => add(`early ${i}`));
  const ctx = testContext({
    cwd: root,
    env: { AK_LEARN_MEM_DB: dbPath },
    replies: [reflectorOrEmptyJudge, reflectorOrEmptyJudge],
  });
  const ledger = ensureMemoryLedger(join(dir, "memory"));
  const review = reviewLedger(ctx.config, root);
  let screenedThrough = 0;
  const withSource = <T>(use: (source: ClaudeMemSource) => T): T => {
    const source = ClaudeMemSource.open(dbPath);
    if (!source) throw new Error(`no claude-mem database at ${dbPath}`);
    try {
      return use(source);
    } finally {
      source.close();
    }
  };
  /** Treat every observation so far as reflected. */
  const screen = (source: ClaudeMemSource) => {
    const observations = source.sessionObservations(GROWING_SID);
    const newest = observations.at(-1);
    if (!newest) throw new Error(`session ${GROWING_SID} has no observations`);
    saveState(ledger, { ...readState(ledger), last_obs_id_reflected: newest.id });
    const first = observations.find((row) => row.id > screenedThrough);
    if (first !== undefined) {
      appendRun(ledger, { job: "reflect", status: "ok", min_obs_id: first.id, max_obs_id: newest.id });
      screenedThrough = newest.id;
    }
  };
  /** Rebuild episodes and treat every observation so far as reflected. */
  const build = (source: ClaudeMemSource) => {
    buildEpisodes(source, ledger, "shop", []);
    screen(source);
  };
  return {
    ctx,
    ledger,
    early,
    build: () => withSource(build),
    grow: () => ["late a", "late b", "late c"].map(add),
    backfill: () => withSource((source) => backfill(ctx, source, ledger, "shop", [])),
    nightly: () =>
      withSource((source) => {
        build(source);
        return consolidate(ctx, source, ledger, root, review);
      }),
    /** A nightly whose episodes were recorded before the newest observations were written and reflected. */
    nightlyOnRecordedEpisodes: () =>
      withSource((source) => {
        screen(source);
        return consolidate(ctx, source, ledger, root, review);
      }),
  };
}

describe("nightly", () => {
  test("a result whose claim was taken over writes and commits nothing in either ledger", () => {
    const { ctx, root, ledger, review, source } = nightlyFixture((o1, o2) => [confirmedReply(o1, o2)]);
    const before = ledgerBytes(ledger, review);
    try {
      expect(consolidate(claimsTakenOver(ctx), source, ledger, root, review)).toBe(
        "nightly: stale result: a newer claim owns this request, nothing applied",
      );
    } finally {
      source.close();
    }
    expect(ledgerBytes(ledger, review)).toEqual(before);
  });

  test.each(["observation", "session"])("forwarded %s evidence retains full originating session ids", (kind) => {
    const { ctx, root, ledger, review, source } = nightlyFixture((o1, o2) => [
      {
        review_events: [o1, o2].map((id, index) => ({
          text: `review finding ${index}`,
          evidence: [kind === "observation" ? `obs:${id}` : ["Saaaa1111", "Sbbbb2222"][index]],
        })),
      },
    ]);
    try {
      consolidate(ctx, source, ledger, root, review);
      expect(readJsonl<ReviewEvent>(review.path(EVENTS_FILE)).map((event) => event.session)).toEqual([
        "aaaa1111-0000",
        "bbbb2222-0000",
      ]);
    } finally {
      source.close();
    }
  });

  test("parseable JSON with neither list is a schema rejection: no episode is consumed and the job backs off", () => {
    const { ctx, root, ledger, review, source } = nightlyFixture(() => [{ log: "nothing useful" }]);
    try {
      expect(consolidate(ctx, source, ledger, root, review)).toBe(
        "nightly: rejected: reply has no lessons or review_events list",
      );
    } finally {
      source.close();
    }
    expect(unconsolidatedEpisodes(ledger)).toHaveLength(2);
    expect(readState(ledger).nightly_failures).toBe(1);
    expect(readState(ledger).last_nightly).toBeUndefined();
  });

  test("control: a valid reply with empty lists consumes the episodes as a no-op night", () => {
    const { ctx, root, ledger, review, source } = nightlyFixture(() => [{ lessons: [], review_events: [] }]);
    try {
      expect(consolidate(ctx, source, ledger, root, review)).toBe(
        "nightly: 2/2 episodes -> +0 lessons, 0 review events",
      );
    } finally {
      source.close();
    }
    expect(unconsolidatedEpisodes(ledger)).toHaveLength(0);
    expect(ledger.git(["log", "-1", "--format=%B"]).stdout).toContain("Ak-Apply-Id: ");
  });

  test("quarantined observations never reach the consolidator prompt", () => {
    const { ctx, root, ledger, review, source, o1 } = nightlyFixture(() => [{ lessons: [], review_events: [] }]);
    appendRun(ledger, { job: "reflect", status: "ok", quarantined: [`obs:${o1}`] });
    try {
      consolidate(ctx, source, ledger, root, review);
    } finally {
      source.close();
    }
    expect(ctx.prompts[0]).not.toContain(`  obs:${o1} [`);
    expect(ctx.prompts[0]).not.toContain("tests failed from a worktree");
  });

  test("observations the reflector has not screened are held back, and their episode waits", () => {
    const { ctx, root, ledger, review, source, o1 } = nightlyFixture(() => [{ lessons: [], review_events: [] }]);
    try {
      saveState(ledger, {});
      writeFileSync(ledger.path("runs.jsonl"), "");
      expect(consolidate(ctx, source, ledger, root, review)).toBe("nightly: no reflected observations to consolidate");
      expect(ctx.prompts).toEqual([]);
      saveState(ledger, { last_obs_id_reflected: o1 });
      appendRun(ledger, { job: "reflect", status: "ok", min_obs_id: o1, max_obs_id: o1 });
      expect(consolidate(ctx, source, ledger, root, review)).toBe(
        "nightly: 1/1 episodes -> +0 lessons, 0 review events",
      );
    } finally {
      source.close();
    }
    expect(shownObs(ctx.prompts[0])).toEqual([o1]);
    expect(ctx.prompts[0]).not.toContain("tests pass from the main tree");
    expect(unconsolidatedEpisodes(ledger).map((pending) => pending.sid)).toEqual(["bbbb2222-0000"]);
  });

  test("a ledger whose accepted reflect run recorded no lower bound is screened again before nightly shows it", () => {
    const { ctx, root, ledger, review, source, o1, o2 } = nightlyFixture(() => [
      (prompt: string) => reflectorReply(prompt),
      { lessons: [], review_events: [] },
    ]);
    writeFileSync(ledger.path("runs.jsonl"), "");
    appendRun(ledger, { job: "reflect", status: "ok", max_obs_id: o2 });
    const memory = readFileSync(ledger.path("memory.md"), "utf8");
    try {
      expect(consolidate(ctx, source, ledger, root, review)).toBe("nightly: no reflected observations to consolidate");
      expect(ctx.prompts).toEqual([]);
      expect(readState(ledger).last_nightly).toBe(todayLocal());
      expect(unscreenedIds(source, ledger, [])).toEqual([o1, o2]);
      expect(backfill(ctx, source, ledger, "shop", [])).toBe("backfill: ok (2 obs, 0 left)");
      expect(readState(ledger).last_obs_id_reflected).toBe(o2);
      expect(readFileSync(ledger.path("memory.md"), "utf8")).toBe(memory);
      expect(backfill(ctx, source, ledger, "shop", [])).toBe("backfill: nothing unscreened");
      expect(consolidate(ctx, source, ledger, root, review)).toBe(
        "nightly: 2/2 episodes -> +0 lessons, 0 review events",
      );
    } finally {
      source.close();
    }
    expect(shownObs(ctx.prompts[1])).toEqual([o1, o2]);
    expect(unconsolidatedEpisodes(ledger)).toEqual([]);
  });

  test("a first reflect window exposes only the observations the reflector was shown", () => {
    const { ctx, root, ledger, review, source, o2 } = nightlyFixture(() => [{ lessons: [], review_events: [] }]);
    writeFileSync(ledger.path("runs.jsonl"), "");
    appendRun(ledger, { job: "reflect", status: "ok", min_obs_id: o2, max_obs_id: o2 });
    try {
      expect(consolidate(ctx, source, ledger, root, review)).toBe(
        "nightly: 1/1 episodes -> +0 lessons, 0 review events",
      );
    } finally {
      source.close();
    }
    expect(shownObs(ctx.prompts[0])).toEqual([o2]);
    expect(ctx.prompts[0]).not.toContain("tests failed from a worktree");
    expect(unconsolidatedEpisodes(ledger).map((pending) => pending.sid)).toEqual(["aaaa1111-0000"]);
  });

  test("a session the first screen reached only in part waits for the backfill, then is consumed whole", () => {
    const grown = growingFixture();
    grown.build();
    const newest = grown.early.at(-1);
    if (newest === undefined) throw new Error("fixture has no observations");
    writeFileSync(grown.ledger.path("runs.jsonl"), "");
    appendRun(grown.ledger, { job: "reflect", status: "ok", min_obs_id: newest, max_obs_id: newest });

    expect(grown.nightly()).toBe("nightly: no reflected observations to consolidate");
    expect(readJsonl(grown.ledger.path(CONSOLIDATED_FILE))).toEqual([]);
    expect(grown.backfill()).toBe("backfill: ok (15 obs, 0 left)");
    expect(grown.nightly()).toBe("nightly: 1/1 episodes -> +0 lessons, 0 review events");
    expect(shownObs(grown.ctx.prompts[1])).toEqual(grown.early.slice(0, 15));
    expect(
      readJsonl<{ obs: number; obs_id: number }>(grown.ledger.path(CONSOLIDATED_FILE)).map((mark) => [
        mark.obs,
        mark.obs_id,
      ]),
    ).toEqual([[grown.early.length, newest]]);
    expect(unconsolidatedEpisodes(grown.ledger)).toEqual([]);
  });

  test("an episode that grew after it was recorded stays consolidated once its new observations are consumed", () => {
    const grown = growingFixture();
    grown.build();
    const late = grown.grow();
    expect(grown.nightlyOnRecordedEpisodes()).toBe("nightly: 1/1 episodes -> +0 lessons, 0 review events");
    expect(
      readJsonl<{ obs: number; obs_id: number | undefined }>(grown.ledger.path(CONSOLIDATED_FILE)).map((mark) => [
        mark.obs,
        mark.obs_id,
      ]),
    ).toEqual([[grown.early.length + late.length, late[2]]]);
    grown.build();
    expect(unconsolidatedEpisodes(grown.ledger)).toEqual([]);
  });

  test("a re-queued session shows only the observations after the highest id its last run consumed", () => {
    const grown = growingFixture();
    grown.nightly();
    expect(shownObs(grown.ctx.prompts[0])).toEqual(grown.early.slice(0, 15));
    expect(unconsolidatedEpisodes(grown.ledger)).toEqual([]);
    const late = grown.grow();
    expect(grown.nightly()).toBe("nightly: 1/1 episodes -> +0 lessons, 0 review events");
    expect(shownObs(grown.ctx.prompts[1])).toEqual(late);
    expect(unconsolidatedEpisodes(grown.ledger)).toEqual([]);
    expect(
      readJsonl<{ obs: number; obs_id: number | undefined }>(grown.ledger.path(CONSOLIDATED_FILE)).map((mark) => [
        mark.obs,
        mark.obs_id,
      ]),
    ).toEqual([
      [16, grown.early[15]],
      [19, late[2]],
    ]);
  });

  test("a mark that records no observation id leaves its re-queued session shown from the start", () => {
    const grown = growingFixture();
    grown.build();
    appendJsonl(grown.ledger.path(CONSOLIDATED_FILE), [{ sid: GROWING_SID, run: "nightly-old", obs: 16 }]);
    expect(unconsolidatedEpisodes(grown.ledger)).toEqual([]);
    grown.grow();
    grown.nightly();
    expect(shownObs(grown.ctx.prompts[0])).toEqual(grown.early.slice(0, 15));
  });

  test("a failed judge call records a failed run under the run id the judge call carried", () => {
    const { ctx, root, ledger, review, source } = nightlyFixture(() => []);
    try {
      expect(consolidate(ctx, source, ledger, root, review)).toBe("nightly: judge call failed");
    } finally {
      source.close();
    }
    const runs = readJsonl<{ job: string; id: string; status: string }>(ledger.path("runs.jsonl")).filter(
      (row) => row.job === "nightly",
    );
    expect(runs.map((row) => row.status)).toEqual(["failed"]);
    expect(runs[0]?.id).toStartWith("nightly-");
    expect(ctx.judgeContexts.map((context) => context?.runId)).toEqual([runs[0]?.id]);
  });

  test("a lesson confirmed across two sessions is drafted for the knowledgebase and never published", () => {
    const { ctx, root, ledger, review, source, o1, o2 } = nightlyFixture((first, second) => [
      confirmedReply(first, second),
    ]);
    saveState(ledger, { ...readState(ledger), last_nightly_attempt: 1, nightly_failures: 3 });
    const episodesBefore = loadEpisodes(ledger);
    try {
      expect(consolidate(ctx, source, ledger, root, review)).toBe(
        "nightly: 2/2 episodes -> +1 lessons, 1 review events",
      );
    } finally {
      source.close();
    }
    expect(loadLessons(ledger).get("ls-001")!.meta.status).toBe("confirmed");
    const nightlyRun = readJsonl<{ job: string; id: string }>(ledger.path("runs.jsonl")).find(
      (row) => row.job === "nightly",
    );
    expect(ctx.judgeContexts.map((context) => context?.runId)).toEqual([nightlyRun?.id]);
    expect(nightlyRun?.id).toStartWith("nightly-");
    // Consolidation is appended beside the episodes; the episode rows themselves are not rewritten.
    expect(loadEpisodes(ledger)).toEqual(episodesBefore);
    const marks = readJsonl<{ sid: string; run: string }>(ledger.path(CONSOLIDATED_FILE));
    expect(marks.map((mark) => mark.sid).sort()).toEqual(["aaaa1111-0000", "bbbb2222-0000"]);
    expect(unconsolidatedEpisodes(ledger)).toEqual([]);
    expect(readState(ledger).last_nightly).toBe(todayLocal());
    expect(readState(ledger).nightly_failures).toBeUndefined();
    expect(readdirSync(ledger.path("proposals"))).toEqual(["learn-shop-ls-001.json"]);
    const { draft } = readJson<{ draft: Record<string, unknown> }>(ledger.path("proposals", "learn-shop-ls-001.json"), {
      draft: {},
    });
    expect(draft.created_by).toEqual({ role: "learn/consolidator" });
    expect(draft.status).toBe("candidate");
    expect((draft.trigger as { kind: string }).kind).toBe("correction");
    expect(draft.evidence).toEqual([
      { ref: `claude-mem:obs:${o1}`, kind: "transcript" },
      { ref: `claude-mem:obs:${o2}`, kind: "transcript" },
    ]);
    expect(readJsonl<ReviewEvent>(review.path(EVENTS_FILE)).map((event) => event.kind)).toEqual(["correction"]);
    expect(existsSync(join(root, ".claude"))).toBe(false);
    expect(ledger.git(["status", "--porcelain"]).stdout.trim()).toBe("");
  });

  test("a failed judge records backoff without committing the failure", () => {
    const { ctx, root, ledger, review, source } = nightlyFixture(() => []);
    const commits = ledger.git(["rev-list", "--count", "HEAD"]).stdout.trim();
    try {
      expect(consolidate(ctx, source, ledger, root, review)).toBe("nightly: judge call failed");
    } finally {
      source.close();
    }
    expect(readState(ledger).last_nightly_attempt).toBeGreaterThan(0);
    expect(readState(ledger).nightly_failures).toBe(1);
    expect(readJsonl<{ status: string }>(ledger.path("runs.jsonl")).at(-1)?.status).toBe("failed");
    expect(ledger.git(["rev-list", "--count", "HEAD"]).stdout.trim()).toBe(commits);
  });

  test("a locked review ledger parks the events, and the next run that gets the lock delivers them", () => {
    const { ctx, root, ledger, review, source } = nightlyFixture((o1, o2) => [confirmedReply(o1, o2)]);
    const release = review.tryLock()!;
    try {
      expect(consolidate(ctx, source, ledger, root, review)).toBe(
        "nightly: 2/2 episodes -> +1 lessons, 0 review events",
      );
    } finally {
      release();
    }
    expect(readJsonl<ReviewEvent>(review.path(EVENTS_FILE))).toEqual([]);
    const parked = readJsonl<ReviewEvent>(ledger.path(PENDING_REVIEW_FILE));
    expect(parked.map((event) => [event.kind, event.source])).toEqual([["correction", "learn-memory"]]);
    expect(parked[0]?.session).toBe("aaaa1111-0000");
    expect(readJsonl<{ review_events_parked: number }>(ledger.path("runs.jsonl")).at(-1)!.review_events_parked).toBe(1);

    try {
      expect(consolidate(ctx, source, ledger, root, review)).toBe("nightly: no unconsolidated episodes");
      expect(readJsonl<ReviewEvent>(review.path(EVENTS_FILE)).map((event) => event.text)).toEqual([parked[0]!.text]);
      expect(readJsonl<ReviewEvent>(review.path(EVENTS_FILE))[0]?.session).toBe("aaaa1111-0000");
      expect(existsSync(ledger.path(PENDING_REVIEW_FILE))).toBe(false);
      // Exactly once: a further run and a replay of the parked batch add nothing.
      consolidate(ctx, source, ledger, root, review);
      expect(deliverReviewEvents(review, ledger, parked, NO_WORK)).toEqual({ forwarded: 0, parked: 0 });
    } finally {
      source.close();
    }
    expect(readJsonl<ReviewEvent>(review.path(EVENTS_FILE))).toHaveLength(1);
  });

  test("a nightly whose memory commit fails forwards no review events, and the next run delivers them once", () => {
    const { ctx, root, ledger, review, source } = nightlyFixture((o1, o2) => [
      confirmedReply(o1, o2),
      confirmedReply(o1, o2),
    ]);
    const reviewHead = review.head();
    const lock = join(ledger.dir, ".git", "index.lock");
    writeFileSync(lock, "");
    try {
      expect(consolidate(ctx, source, ledger, root, review)).toBe("nightly: commit failed at stage");
      expect(readJsonl<ReviewEvent>(review.path(EVENTS_FILE))).toEqual([]);
      expect(review.head()).toBe(reviewHead);
      expect(existsSync(ledger.path(PENDING_REVIEW_FILE))).toBe(false);
      rmSync(lock);
      expect(consolidate(ctx, source, ledger, root, review)).toBe(
        "nightly: 2/2 episodes -> +1 lessons, 1 review events",
      );
      consolidate(ctx, source, ledger, root, review);
    } finally {
      rmSync(lock, { force: true });
      source.close();
    }
    expect(readJsonl<ReviewEvent>(review.path(EVENTS_FILE)).map((event) => event.kind)).toEqual(["correction"]);
  });

  test("a commit that keeps failing holds nightly back instead of judging again every tick (G8)", () => {
    const { ctx, root, ledger, review, source } = nightlyFixture((o1, o2) =>
      Array.from({ length: 11 }, () => confirmedReply(o1, o2)),
    );
    const lock = join(ledger.dir, ".git", "index.lock");
    writeFileSync(lock, "");
    const start = Date.now();
    const quarter = 15 * 60_000;
    const judged: number[] = [];
    let unsettled = -1;
    try {
      // A scheduler ticking every 15 minutes for 150 minutes while the ledger's commit keeps failing.
      for (let i = 0; i <= 10; i++) {
        setSystemTime(new Date(start + i * quarter));
        const jobs = decide(
          {
            now: new Date(),
            state: readState(ledger),
            idleS: 10_000,
            newTokens: 0,
            newObs: 0,
            unscreened: 0,
            unconsolidated: unconsolidatedEpisodes(ledger).length,
          },
          { idleS: 600, reflectTokens: 1, nightlyHour: 0 },
        );
        if (!jobs.includes("nightly")) continue;
        judged.push(i * 15);
        expect(consolidate(ctx, source, ledger, root, review)).toBe("nightly: commit failed at stage");
      }
      const store = WorkStore.open(ctx.config.runtimeDir);
      unsettled = store.unsettledApplications(Date.now() - 60 * 60_000);
      store.close();
    } finally {
      setSystemTime();
      rmSync(lock, { force: true });
      source.close();
    }
    // One judge call, then one more after the 1-hour backoff; the second failure holds it for 2 hours.
    expect(judged).toEqual([0, 60]);
    expect(ctx.prompts).toHaveLength(2);
    expect(readState(ledger)).toMatchObject({ nightly_failures: 2 });
    expect(readJsonl<{ status: string }>(ledger.path("runs.jsonl")).at(-1)?.status).toBe("failed");
    // The held application stays untouched for over an hour, so the unsettled-application alert can fire.
    expect(unsettled).toBe(1);
  });

  test("a rollback releases the episodes its undone run consolidated", () => {
    const { ctx, root, ledger, review, source } = nightlyFixture((o1, o2) => [
      confirmedReply(o1, o2),
      confirmedReply(o1, o2),
    ]);
    try {
      consolidate(ctx, source, ledger, root, review);
      expect(unconsolidatedEpisodes(ledger)).toEqual([]);
      const run = readJsonl<{ id: string }>(ledger.path("runs.jsonl")).at(-1)!.id;
      expect(rollbackWiki(ledger)).toStartWith("rolled back");
      expect(loadLessons(ledger).size).toBe(0);
      expect(readJsonl<{ run: string }>(ledger.path(UNDONE_RUNS_FILE)).map((row) => row.run)).toEqual([run]);
      expect(unconsolidatedEpisodes(ledger).map((pending) => pending.sid)).toEqual(["aaaa1111-0000", "bbbb2222-0000"]);
      expect(consolidate(ctx, source, ledger, root, review)).toBe(
        "nightly: 2/2 episodes -> +1 lessons, 0 review events",
      );
    } finally {
      source.close();
    }
    expect(unconsolidatedEpisodes(ledger)).toEqual([]);
    expect([...loadLessons(ledger).keys()]).toEqual(["ls-001"]);
  });

  test("a refused proposal is logged and skipped; the run still finishes and commits", () => {
    const { ctx, root, ledger, review, source } = nightlyFixture((o1, o2) => [confirmedReply(o1, o2)]);
    // A file where the proposals directory belongs makes proposeLesson throw.
    writeFileSync(ledger.path("proposals"), "not a directory\n");
    try {
      expect(consolidate(ctx, source, ledger, root, review)).toBe(
        "nightly: 2/2 episodes -> +1 lessons, 1 review events",
      );
    } finally {
      source.close();
    }
    const run = readJsonl<{ status: string; proposals: string[]; proposals_skipped?: string[] }>(
      ledger.path("runs.jsonl"),
    ).at(-1)!;
    expect([run.status, run.proposals]).toEqual(["ok", []]);
    expect(run.proposals_skipped?.[0]).toStartWith("ls-001: ");
    expect(readFileSync(ledger.path("log.md"), "utf8")).toContain("proposal skipped ls-001: ");
    expect(readState(ledger).last_nightly).toBe(todayLocal());
    expect(unconsolidatedEpisodes(ledger)).toEqual([]);
    expect(ledger.git(["status", "--porcelain"]).stdout.trim()).toBe("");
  });
});

describe("review delivery after the memory commit (re-review round 2)", () => {
  test("a nightly that dies before apply delivers nothing; the restart rolls it back and delivers after its commit", () => {
    const { ctx, root, ledger, review, source } = nightlyFixture((o1, o2) => [
      confirmedReply(o1, o2),
      confirmedReply(o1, o2),
    ]);
    const original = workOf(ctx);
    const before = ledger.head();
    let crashed = false;
    ctx.work = {
      ...original,
      begin(prompt, context, meta) {
        const judgment = original.begin(prompt, context, meta);
        return {
          ...judgment,
          apply() {
            crashed = true;
            throw new Error("crash before prepare");
          },
        };
      },
    };
    try {
      expect(() => consolidate(ctx, source, ledger, root, review)).toThrow("crash before prepare");
      expect(crashed).toBe(true);
      expect(ledger.head()).toBe(before);
      expect(existsSync(ledger.path(PENDING_REVIEW_FILE))).toBe(true);
      expect(readJsonl<ReviewEvent>(review.path(EVENTS_FILE))).toEqual([]);
      ctx.work = original;
      expect(consolidate(ctx, source, ledger, root, review)).toMatch(
        /^nightly: 2\/2 episodes -> \+1 lessons.*, 1 review events/,
      );
      // The events went out only once a memory commit carried the run, and the queue is gone with it.
      expect(ledger.head()).not.toBe(before);
      expect(ledger.git(["log", "--format=%s", `${before}..HEAD`]).stdout).toMatch(
        /^learn memory: \+1 review events delivered\nnightly /,
      );
      expect(readJsonl<ReviewEvent>(review.path(EVENTS_FILE))).toHaveLength(1);
      expect(existsSync(ledger.path(PENDING_REVIEW_FILE))).toBe(false);
      expect(unconsolidatedEpisodes(ledger)).toEqual([]);
    } finally {
      source.close();
    }
  });

  test("a review commit that fails keeps the memory queue and reports nothing forwarded", () => {
    const { ledger, review, source } = nightlyFixture(() => []);
    source.close();
    const event = makeEvent(
      {
        source: "memory",
        kind: "finding",
        project: "shop",
        pr: null,
        sha: null,
        author: "memory",
        severity: null,
        path: null,
        line: null,
        text: "outbox event",
        url: null,
        ts: new Date().toISOString(),
      },
      "event-1",
    );
    appendJsonl(ledger.path(PENDING_REVIEW_FILE), [event]);
    expect(ledger.commit("durable pending")).not.toBeNull();
    const lock = join(review.dir, ".git", "index.lock");
    writeFileSync(lock, "");
    const head = review.head();
    expect(deliverReviewEvents(review, ledger, [], NO_WORK)).toEqual({ forwarded: 0, parked: 1 });
    expect(review.head()).toBe(head);
    expect(readJsonl<ReviewEvent>(ledger.path(PENDING_REVIEW_FILE))).toHaveLength(1);
    // Control: with the review ledger free the retry lands, counts the event once and empties the queue.
    rmSync(lock);
    expect(deliverReviewEvents(review, ledger, [], NO_WORK)).toEqual({ forwarded: 1, parked: 0 });
    expect(review.head()).not.toBe(head);
    expect(review.git(["show", `HEAD:${EVENTS_FILE}`]).stdout).toContain("outbox event");
    expect(existsSync(ledger.path(PENDING_REVIEW_FILE))).toBe(false);
  });

  test("delivery settles a review application left prepared before its commit stages the tree", () => {
    const { ctx, ledger, review, source } = nightlyFixture(() => []);
    source.close();
    const work = workOf(ctx);
    const crashed = workRuntime(
      ctx.config,
      judgeFnSend(() => ({ crashed: true })),
    ).begin(
      "crashed batch",
      { loop: "review", role: "pattern-maintainer", project: "shop", runId: null },
      { ledgerScope: review.dir, gateVersion: "pattern-maintainer@1", preHead: review.head() },
    );
    expect(crashed.accept("change")).not.toBeNull();
    writeFileSync(review.path("crashed.md"), "effect of a run that died\n");
    const event = makeEvent(
      {
        source: "memory",
        kind: "finding",
        project: "shop",
        pr: null,
        sha: null,
        author: "memory",
        severity: null,
        path: null,
        line: null,
        text: "delivered event",
        url: null,
        ts: new Date().toISOString(),
      },
      "event-2",
    );
    expect(deliverReviewEvents(review, ledger, [event], work)).toEqual({ forwarded: 1, parked: 0 });
    expect(review.git(["show", `HEAD:${EVENTS_FILE}`]).stdout).toContain("delivered event");
    expect(review.git(["ls-tree", "-r", "--name-only", "HEAD"]).stdout).not.toContain("crashed.md");
    expect(existsSync(review.path("crashed.md"))).toBe(false);
  });
});
