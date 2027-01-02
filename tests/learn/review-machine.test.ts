import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import commonSchema from "../../schemas/common.schema.json" with { type: "json" };
import eventSchema from "../../schemas/review-event.schema.json" with { type: "json" };
import { type LearnArgs, type LearnContext, parseLearnArgs } from "../../src/learn/core/context.ts";
import { mainRepoRoot } from "../../src/learn/core/paths.ts";
import { sessionKey } from "../../src/learn/core/trace.ts";
import {
  appendEvents,
  isMachineCorrection,
  loadEvents,
  type MachineClass,
  makeEvent,
  type ReviewEvent,
} from "../../src/learn/review/events.ts";
import type { HookPayload } from "../../src/learn/hooks.ts";
import { payloadCwd, promptHook } from "../../src/learn/review/hooks.ts";
import { githubCommentEvent, ingest } from "../../src/learn/review/ingest.ts";
import { EVENTS_FILE, reviewLedger } from "../../src/learn/review/ledger.ts";
import {
  detectMachineCorrections,
  machineCorrectionEvent,
  repeatedFindings,
  textFingerprint,
} from "../../src/learn/review/machine.ts";
import { maintain } from "../../src/learn/review/maintain.ts";
import { GitHubReviewSource } from "../../src/learn/sources/github.ts";
import labeled from "./fixtures/machine-corrections/labeled.json" with { type: "json" };
import { gitRepo, scratch, testContext } from "./helpers.ts";

const CLASSES: readonly MachineClass[] = ["C2", "C3", "C4", "C6"];

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(commonSchema);
const validEvent = ajv.compile(eventSchema);

interface Score {
  tp: number;
  fp: number;
  fn: number;
}

const rate = (hit: number, of: number) => (of === 0 ? 1 : hit / of);
const precision = (score: Score) => rate(score.tp, score.tp + score.fp);
const recall = (score: Score) => rate(score.tp, score.tp + score.fn);

/** Compare the classes found in one case with its label, counting each event once. */
function tally(scores: Map<string, Score>, expected: readonly string[], found: readonly string[]): boolean {
  let exact = true;
  for (const name of CLASSES) {
    const want = expected.filter((label) => label === name).length;
    const got = found.filter((label) => label === name).length;
    const score = scores.get(name) ?? { tp: 0, fp: 0, fn: 0 };
    score.tp += Math.min(want, got);
    score.fp += Math.max(0, got - want);
    score.fn += Math.max(0, want - got);
    scores.set(name, score);
    exact &&= want === got;
  }
  return exact;
}

function labeledFinding(row: (typeof labeled.findings)[number], index: number): ReviewEvent {
  const event = makeEvent({
    source: "github",
    kind: "finding",
    project: "app",
    pr: row.pr,
    sha: "f00d",
    author: "review-bot[bot]",
    severity: null,
    path: row.path,
    line: null,
    text: row.text,
    url: `https://github.com/acme/app/pull/${row.pr}#${row.id}`,
    ts: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
  });
  return { ...event, round: row.round };
}

describe("the labeled set", () => {
  test("precision and recall, per class and overall, with every miss named", () => {
    const scores = new Map<string, Score>();
    const wrong: string[] = [];
    for (const row of labeled.prompts) {
      const found = detectMachineCorrections(row.text).map((detection) => detection.class);
      if (!tally(scores, row.expect, found)) wrong.push(row.id);
    }
    const findings = labeled.findings.map(labeledFinding);
    const repeats = repeatedFindings(findings).map((event) => event.url);
    for (const [index, row] of labeled.findings.entries()) {
      const found = repeats.includes(findings[index]?.url ?? "") ? ["C6"] : [];
      if (!tally(scores, row.repeated ? ["C6"] : [], found)) wrong.push(row.id);
    }
    const total: Score = { tp: 0, fp: 0, fn: 0 };
    for (const score of scores.values()) {
      total.tp += score.tp;
      total.fp += score.fp;
      total.fn += score.fn;
    }
    for (const [name, score] of [...scores, ["all", total] as const])
      console.log(
        `machine corrections ${name}: precision ${precision(score).toFixed(2)} recall ${recall(score).toFixed(2)} (tp ${score.tp} fp ${score.fp} fn ${score.fn})`,
      );
    expect(precision(total)).toBeGreaterThanOrEqual(0.9);
    expect(recall(total)).toBeGreaterThanOrEqual(0.8);
    // Four paraphrases no fixed pattern catches, and one relay that reports an old order and reads like a new one.
    // A new id here is a regression; one that leaves is an improvement to record.
    expect(wrong).toEqual([
      "nag-reworded",
      "nudge-reworded",
      "relay-reworded",
      "not-relay-reported-hold",
      "reworded-later",
    ]);
  });

  test("the task is the one item a message names", () => {
    for (const row of labeled.prompts) {
      if (row.task === undefined) continue;
      const tasks = detectMachineCorrections(row.text).map((detection) => detection.task_id);
      if (tasks.length > 0) expect([row.id, ...tasks]).toEqual([row.id, row.task]);
    }
  });
});

const NAG = "Item 30 is In progress but nothing is running. Resume it or set it to Waiting.";
const HOLD = "──── From: fleet-supervisor (status) ────\nHold. The base branch is moving.";

describe("prompt hook", () => {
  test("a nag is recorded by class, task, sender and fingerprint, and its text reaches no file", () => {
    const repo = gitRepo(join(scratch(), "app"));
    const ctx = testContext();
    capture(ctx, { cwd: repo, prompt: NAG, session_id: "host-session" }, parseLearnArgs([]));
    const ledger = reviewLedger(ctx.config, repo);
    const [event, ...rest] = loadEvents(ledger);
    expect(rest).toEqual([]);
    expect(event).toMatchObject({
      source: "orca",
      kind: "correction",
      class: "C2",
      patterns: "stall-nag",
      task_id: "item-30",
      project: "app",
      platform: "claude",
      text: "",
      fingerprint: textFingerprint(NAG),
    });
    expect(event?.session).toBe(sessionKey(ctx.config, "host-session") ?? "");
    expect(event?.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(validEvent(event)).toBe(true);
    const raw = readFileSync(ledger.path(EVENTS_FILE), "utf8");
    expect(raw).not.toContain("nothing is running");
    expect(raw).not.toContain("host-session");
    expect(ctx.out).toEqual([]);
  });

  test("one class field serves the detectors here and the task ledger, which counts C1-C7", () => {
    const repo = gitRepo(join(scratch(), "app"));
    const ctx = testContext();
    capture(ctx, { cwd: repo, prompt: NAG, session_id: "host-session" }, parseLearnArgs([]));
    const [event] = loadEvents(reviewLedger(ctx.config, repo));
    for (const kind of ["C1", "C2", "C3", "C4", "C5", "C6", "C7"])
      expect(validEvent({ ...event, class: kind })).toBe(true);
    expect(validEvent({ ...event, class: "C8" })).toBe(false);
  });

  test("the runner's task is used when the message names none, and codex is recorded as codex", () => {
    const repo = gitRepo(join(scratch(), "app"));
    const ctx = testContext({ env: { AK_LEARN_TASK_ID: " shop:linear:task-7 " } });
    capture(ctx, { cwd: repo, prompt: HOLD }, parseLearnArgs(["--source", "codex"]));
    expect(loadEvents(reviewLedger(ctx.config, repo))).toMatchObject([
      {
        source: "supervisor-relay",
        class: "C4",
        patterns: "hold",
        task_id: "shop:linear:task-7",
        platform: "codex",
        text: "",
      },
    ]);
  });

  test("under --machine-only a person's correction is not recorded, and a machine's still is", () => {
    const repo = gitRepo(join(scratch(), "app"));
    const ctx = testContext();
    const machineOnly = parseLearnArgs(["--machine-only"]);
    capture(ctx, { cwd: repo, prompt: "no, leave the config file alone" }, machineOnly);
    expect(loadEvents(reviewLedger(ctx.config, repo))).toEqual([]);
    capture(ctx, { cwd: repo, prompt: NAG }, machineOnly);
    expect(loadEvents(reviewLedger(ctx.config, repo))).toMatchObject([{ source: "orca", class: "C2", text: "" }]);
    expect(readFileSync(reviewLedger(ctx.config, repo).path(EVENTS_FILE), "utf8")).not.toContain("config file");
  });

  test("a dry run records nothing", () => {
    const repo = gitRepo(join(scratch(), "app"));
    const dry = testContext({ env: { AK_LEARN_DRY_RUN: "1" } });
    capture(dry, { cwd: repo, prompt: NAG }, parseLearnArgs([]));
    expect(loadEvents(reviewLedger(dry.config, repo))).toEqual([]);
  });
});

const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 11, 8, 0, minute, second)).toISOString();

describe("dedup key", () => {
  test("54 deliveries of one synthetic nag 25 minutes apart stay 54 events; the same delivery seen twice is one", () => {
    const seen = { text: NAG, project: "app", platform: "claude", session: "s" };
    const [nag] = detectMachineCorrections(NAG);
    if (nag === undefined) throw new Error("the nag was not detected");
    const events = Array.from({ length: 54 }, (_, index) =>
      machineCorrectionEvent(nag, { ...seen, ts: at(index * 25) }),
    );
    const ledger = reviewLedger(testContext().config, scratch());
    expect(appendEvents(ledger, events)).toBe(54);
    expect(appendEvents(ledger, [machineCorrectionEvent(nag, { ...seen, ts: at(0, 2) })])).toBe(0);
  });
});

describe("repeated findings", () => {
  const body = "The retry loop never backs off, so a failing host is hit continuously.";
  const comment = (id: number, commit: string, created: string) => ({
    id,
    in_reply_to_id: null,
    path: "src/upload/retry.ts",
    original_line: 40 + id,
    original_commit_id: commit,
    created_at: created,
    user: { login: "review-bot[bot]" },
    html_url: `https://github.com/acme/app/pull/12#discussion_r${id}`,
    body,
  });

  /** A source whose one pull request carries these inline comments and nothing else. */
  function source(comments: ReadonlyArray<ReturnType<typeof comment>>): GitHubReviewSource {
    return new GitHubReviewSource(scratch(), (args) => {
      const path = args.at(-1) ?? "";
      const stdout = path.endsWith("/pulls/12/comments")
        ? JSON.stringify(comments)
        : args[0] === "api"
          ? "[]"
          : JSON.stringify({ number: 12, headRefOid: "f00d", author: { login: "alice" } });
      return { code: 0, stdout, stderr: "", timedOut: false };
    });
  }

  test("a finding raised again on a later commit is found across two ingests, once, and no judge sees it", () => {
    const repo = gitRepo(join(scratch(), "app"));
    const ctx = testContext({ cwd: repo });
    const ledger = reviewLedger(ctx.config, repo);
    const first = comment(1, "a".repeat(40), "2026-12-01T10:00:00Z");
    const second = comment(2, "b".repeat(40), "2026-12-02T10:00:00Z");
    const options = { repo: "acme/app", prs: [12], skipMem: true };
    expect(ingest(ctx, ledger, repo, { ...options, github: source([first]) }).fresh).toBe(1);
    expect(ingest(ctx, ledger, repo, { ...options, github: source([first, second]) }).fresh).toBe(2);
    expect(ingest(ctx, ledger, repo, { ...options, github: source([first, second]) }).fresh).toBe(0);

    const events = loadEvents(ledger);
    const machine = events.filter(isMachineCorrection);
    expect(machine).toMatchObject([
      {
        source: "repeated-finding",
        kind: "correction",
        class: "C6",
        pr: 12,
        path: "src/upload/retry.ts",
        round: second.original_commit_id,
        text: "",
        ts: second.created_at,
        repeats: events[0]?.hash,
      },
    ]);
    for (const event of events) expect(validEvent(event)).toBe(true);

    maintain(ctx, ledger, "app");
    expect(ctx.prompts).toHaveLength(1);
    expect(ctx.prompts[0]).toContain("The retry loop never backs off");
    expect(ctx.prompts[0]).not.toContain("repeated-finding");
  });

  test("a finding stored before rounds were recorded counts once it is read again", () => {
    const old = githubCommentEvent(comment(1, "", "2026-12-01T10:00:00Z"), new Map(), 12, "f00d", "alice", "app");
    const again = githubCommentEvent(
      comment(1, "a".repeat(40), "2026-12-01T10:00:00Z"),
      new Map(),
      12,
      "f00d",
      "alice",
      "app",
    );
    const later = githubCommentEvent(
      comment(2, "b".repeat(40), "2026-12-02T10:00:00Z"),
      new Map(),
      12,
      "f00d",
      "alice",
      "app",
    );
    expect(repeatedFindings([old, later])).toEqual([]);
    expect(repeatedFindings([old, again, later]).map((event) => event.repeats)).toEqual([old.hash]);
  });
});

test("a ledger holding only machine corrections leaves the pattern maintainer nothing to do", () => {
  const repo = gitRepo(join(scratch(), "app"));
  const ctx = testContext();
  capture(ctx, { cwd: repo, prompt: NAG }, parseLearnArgs([]));
  expect(maintain(ctx, reviewLedger(ctx.config, repo), "app")).toBe("no new events");
  expect(ctx.prompts).toEqual([]);
});

/** The prompt hook body, handed the root the hook entry would resolve. */
function capture(ctx: LearnContext, payload: HookPayload, args: LearnArgs): void {
  promptHook(ctx, payload, args, () => mainRepoRoot(payloadCwd(payload, ctx.cwd)));
}
