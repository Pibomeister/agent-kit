/**
 * The reconciliation rules (ADR-0024, "Reconciliation") over every order of the records they are about. Each
 * sequence is one task of a single install, so thousands are read in one report. What a report should say of
 * a sequence is worked out here from the rules as written, on whole steps and without the reader's code.
 */
import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reportKey, taskKey } from "../../src/learn/core/task.ts";
import { sessionKey } from "../../src/learn/core/trace.ts";
import { compareReports, parseReport } from "../../src/learn/quality/compare.ts";
import { QUALITY_EVENTS_FILE } from "../../src/learn/quality/events.ts";
import { firstVerdict } from "../../src/learn/quality/measures.ts";
import { baselineSnapshot, qualityReport, type QualityReport } from "../../src/learn/quality/report.ts";
import { reconcile } from "../../src/learn/quality/reconcile.ts";
import { readWorkspace } from "../../src/learn/quality/tasks.ts";
import { TASK_OUTCOMES_FILE, WORK_INVENTORY_FILE } from "../../src/learn/sources/task-outcomes.ts";
import { testContext, type TestContext } from "./helpers.ts";

const AS_OF = Date.parse("2026-12-20T00:00:00Z");
const DAYS = { from: "2026-11-02", to: "2026-11-30" };
const WINDOW = { from: Date.parse("2026-11-02T06:00:00Z"), to: Date.parse("2026-11-30T06:00:00Z") };
const BASE = Date.parse("2026-11-10T15:00:00Z");

interface Subject {
  change?: string;
  revision?: string;
}
type State = "pending" | "claimed" | "verified" | "failed" | "abandoned";
type Step = Subject &
  (
    | { is: "submission"; attempt: number }
    | { is: "evaluation"; attempt: number; verdict: "passed" | "failed" }
    | { is: "return" }
    | { is: "merge" }
    | { is: "outcome"; state: State; rework?: true }
  );
/** The steps of each instant, in order of time. */
type Sequence = Step[][];

const sent = (attempt: number, revision: string, change?: string): Step => ({
  is: "submission",
  attempt,
  revision,
  change,
});
const judged = (attempt: number, revision: string, verdict: "passed" | "failed", change?: string): Step => ({
  is: "evaluation",
  attempt,
  revision,
  verdict,
  change,
});
const merged = (revision?: string, change?: string): Step => ({ is: "merge", revision, change });
const ended = (state: State, revision?: string, change?: string): Step => ({
  is: "outcome",
  state,
  revision,
  change,
});
const redone = (state: State, revision?: string, change?: string): Step => ({
  is: "outcome",
  state,
  revision,
  change,
  rework: true,
});
const sentBack: Step = { is: "return" };

/** Every order of `steps`, one to an instant. */
function orders(steps: readonly Step[]): Sequence[] {
  if (steps.length === 0) return [[]];
  return steps.flatMap((step, index) => orders(steps.toSpliced(index, 1)).map((rest) => [[step], ...rest]));
}

/** As `orders`, with every way some of the steps can share an instant. */
function tiedOrders(steps: readonly Step[]): Sequence[] {
  const [first, ...rest] = steps;
  if (first === undefined) return [[]];
  return tiedOrders(rest).flatMap((sequence) => [
    ...Array.from({ length: sequence.length + 1 }, (_, index) => sequence.toSpliced(index, 0, [first])),
    ...sequence.map((instant, index) => sequence.with(index, [first, ...instant])),
  ]);
}

const told = (sequence: Sequence) =>
  sequence
    .map((instant) =>
      instant
        .map((step) =>
          Object.values(step)
            .filter((value) => value !== undefined)
            .join(" "),
        )
        .join(" + "),
    )
    .join(" > ");

const same = (a: Subject, b: Subject) => a.change === b.change && a.revision === b.revision;

interface Sent {
  step: Step & { is: "submission" };
  verdicts: Set<string>;
  over: boolean;
  returned: boolean;
  /** Its failure has not been answered by a return yet, or by a later attempt than this. */
  unanswered: boolean;
  passedTo: number;
}

const headOf = ({ change, revision }: Subject) => JSON.stringify([change, revision]);

/**
 * What the report must name once `steps` happened in this order. It is a replay: each step changes what is
 * waiting, and a rule is broken at the step that breaks it. Only an evaluation may arrive late.
 */
function replay(steps: readonly Step[]) {
  const found = new Set<string>();
  const loose = new Set<Step>();
  const submitted: Sent[] = [];
  const waiting = new Map<string | undefined, Sent>();
  const spoken = new Map<string | undefined, State>();
  const names = new Set<string | undefined>();
  const heads = new Set<string>();
  /** The head the outcomes last gave each change. */
  const stated = new Map<string | undefined, string | undefined>();
  let failures: Array<{ change?: string; attempt: number; of: Sent | undefined; returned: boolean }> = [];

  /** The submissions that answered a failure, in order, and whether anything explains each. */
  const again: Array<{ explained: boolean }> = [];
  let [foretold, flagged, anyReturn] = [false, false, false];
  let latest = 1;
  /** The work was sent back, or went on to attempt `to`, and neither names a change. */
  const moveOn = (to?: number) => {
    if (to !== undefined && to <= latest) return;
    const open = [...waiting.values()];
    const cause = open.filter(
      (one) =>
        one.verdicts.has("failed") &&
        (to === undefined ? one.unanswered : one.step.attempt < to && one.passedTo === Infinity),
    );
    if (cause.length === 0) for (const one of open) if (to === undefined || one.step.attempt < to) one.over = true;
    for (const one of submitted)
      if (one.verdicts.has("failed")) {
        if (to === undefined) one.unanswered = false;
        else if (one.step.attempt < to) one.passedTo = to;
      }
    latest = to ?? latest;
  };
  const fail = (subject: Subject, exact?: Sent, attempt?: number) => {
    // A failure of an attempt is of no submission of another one.
    const fits = (one: Sent | undefined) =>
      one && (attempt ?? one.step.attempt) === one.step.attempt ? one : undefined;
    const of =
      exact ??
      submitted.findLast((one) => same(one.step, subject) && fits(one)) ??
      // Only a failure that names no revision can be of whatever was waiting.
      (subject.revision === undefined ? fits(waiting.get(subject.change)) : undefined);
    failures.push({ change: subject.change, attempt: of?.step.attempt ?? attempt ?? latest, of, returned: false });
  };
  const needed = () => {
    const required = [...spoken].flatMap(([name, state]) => (name && state !== "abandoned" ? [name] : []));
    const needs = required.length > 0 ? required : [...waiting.keys()].filter((name) => name && !spoken.has(name));
    // Work under no name is beside them until one of them has its head.
    const own = stated.get(undefined);
    const [live, kept] =
      required.length > 0
        ? [spoken.has(undefined) && spoken.get(undefined) !== "abandoned", required.map((name) => stated.get(name))]
        : [
            spoken.get(undefined) === "verified",
            submitted.flatMap(({ step }) => (needs.includes(step.change) ? [step.revision] : [])),
          ];
    return needs.length > 0 && live && !kept.includes(own) ? [...needs, undefined] : needs;
  };

  for (const step of steps) {
    if (step.is === "submission") {
      moveOn(step.attempt);
      const before = waiting.get(step.change);
      if (before) before.over = true;
      let answers: { explained: boolean } | undefined;
      failures = failures.filter(({ change, attempt, of, returned }) => {
        if (change !== step.change && step.attempt <= attempt) return true;
        answers ??= { explained: true };
        if (!returned && !of?.returned) answers.explained = false;
        return false;
      });
      if (answers) {
        // A line that said so before there was any is of this one.
        if (again.length === 0 && foretold) answers.explained = true;
        again.push(answers);
      }
      const one = {
        step,
        verdicts: new Set<string>(),
        over: false,
        returned: false,
        unanswered: false,
        passedTo: Infinity,
      };
      submitted.push(one);
      waiting.set(step.change, one);
      heads.add(headOf(step));
    } else if (step.is === "evaluation") {
      const meant = submitted.filter(
        // One that gives no name could be meant as well.
        ({ step: one }) =>
          one.revision === step.revision &&
          one.attempt === step.attempt &&
          (one.change === step.change || !one.change || !step.change),
      );
      const of = meant.every((one) => same(one.step, step)) ? meant[0] : undefined;
      if (of) {
        of.verdicts.add(step.verdict);
        if (step.verdict === "failed") Object.assign(of, { unanswered: true, passedTo: Infinity });
      } else found.add("evaluation-not-submitted");
      moveOn(step.attempt);
      if (step.verdict === "failed") fail(step, of, step.attempt);
    } else if (step.is === "return") {
      moveOn();
      anyReturn = true;
      for (const one of submitted) one.returned = true;
      for (const one of failures) one.returned = true;
    } else if (step.is === "outcome") {
      spoken.set(step.change, step.state);
      if (step.state !== "abandoned") names.add(step.change);
      if (step.rework) {
        const redo = again.at(-1);
        if (redo) redo.explained = true;
        else foretold = true;
        // The first such line is a return like any other, unless one or a resubmission was seen before it.
        if (!flagged && !anyReturn && waiting.size === submitted.length) moveOn();
        flagged = true;
      }
      if (step.revision) {
        heads.add(headOf(step));
        stated.set(step.change, step.revision);
      }
      if (step.state !== "verified" && step.state !== "failed") continue;
      const [word, wanted] = step.state === "verified" ? ["accepted", "passed"] : ["failed", "failed"];
      // A failure that names no revision is held to the latest submission of its change.
      const last = step.revision === undefined ? waiting.get(step.change) : undefined;
      const own = last ? [last] : submitted.filter((one) => same(one.step, step));
      if (own.length === 0) found.add(`${word}-revision-not-submitted`);
      if (!own.some(({ verdicts }) => verdicts.has(wanted))) found.add(`${word}-revision-not-evaluated`);
      for (const one of own.length > 0 ? own : submitted.filter((other) => other.step.change === step.change))
        one.over = true;
      if (step.state === "failed") fail(step);
    } else {
      const whole = step.change === undefined ? needed() : [];
      const covered = whole.length > 0 ? whole : [step.change];
      const named = step.change === undefined || names.has(step.change);
      if (!step.revision || !named || !covered.every((change) => heads.has(headOf({ ...step, change }))))
        loose.add(step);
      for (const one of submitted)
        // A name only one of them gives contradicts nothing.
        if (
          one.step.revision === step.revision &&
          covered.some((change) => !change || !one.step.change || change === one.step.change)
        )
          one.over = true;
    }
  }
  if (again.some(({ explained }) => !explained)) found.add("return-not-recorded");
  if (loose.size > 0) found.add("integration-not-matched");
  if (submitted.some(({ over, verdicts }) => over && verdicts.size === 0)) found.add("submission-not-evaluated");
  return { kinds: [...found].toSorted(), loose };
}

/** Where the rule puts a step within its instant: the work, then how it ended, then its merge. */
const sourceOf = ({ is }: Step) => ["outcome", "merge"].indexOf(is);

/** The steps of `sequence` in the one order the rule gives them, each with the instant it came from. */
function course(sequence: Sequence): Array<{ step: Step; at: number }> {
  return sequence.flatMap((instant, at) =>
    [-1, 0, 1].flatMap((source) => instant.filter((step) => sourceOf(step) === source).map((step) => ({ step, at }))),
  );
}

const replayed = (sequence: Sequence) => replay(course(sequence).map(({ step }) => step));

/** `sequence` without the merges that match nothing. */
function matchedOnly(sequence: Sequence): Sequence {
  const { loose } = replayed(sequence);
  return sequence.map((instant) => instant.filter((step) => !loose.has(step)));
}

/** What no later record can take back: each was so at its own time. */
const LASTING = [
  "integration-not-matched",
  "evaluation-not-submitted",
  "accepted-revision-not-submitted",
  "accepted-revision-not-evaluated",
  "failed-revision-not-submitted",
  "failed-revision-not-evaluated",
];
/** What a merge without a head is named for when the integration rests on it. */
const NO_HEAD = "integrated-revision-not-recorded";
const RULES: string[] = [...LASTING, "submission-not-evaluated", "return-not-recorded"];

interface Spacing {
  /** Microseconds from one instant to the next. */
  apart: number;
  /** Gives event ids in the opposite order. */
  reversed?: boolean;
}

const sha = (revision: string) => revision.repeat(20);
const task = (n: number) => `agent-os:linear:S-${n}`;

/** One install with a task for each sequence. */
function installed(sequences: readonly Sequence[], { apart, reversed = false }: Spacing, ids = "e"): TestContext {
  const ctx = testContext();
  mkdirSync(ctx.config.runtimeDir, { recursive: true });
  if (sessionKey(ctx.config, "probe") === null) throw new Error("the install has a salt");
  const span = { since: "2026-10-30T06:00:00Z", until: "2026-12-20T00:00:00Z" };
  const inventory: object[] = [{ v: 1, record: "coverage", ...span }];
  const outcomes: object[] = [];
  const events: object[] = [];
  let id = 0;
  for (const [n, sequence] of sequences.entries()) {
    const task_id = task(n);
    const started_at = "2026-11-10T14:00:00Z";
    inventory.push({
      v: 1,
      record: "task",
      task_id,
      kind: "ship",
      started_at,
      assigned_at: started_at,
      repository: "example/app",
      work_class: "feature",
      risk: "low",
    });
    for (const [slot, instant] of sequence.entries()) {
      const micros = (slot + 1) * apart;
      const at = new Date(BASE + Math.floor(micros / 1000))
        .toISOString()
        .replace("Z", `${String(micros % 1000).padStart(3, "0")}Z`);
      for (const { is, change, revision, ...rest } of instant) {
        const head = revision === undefined ? undefined : sha(revision);
        const event = { v: 1, task_id, at, event_id: `${ids}-${String(reversed ? 1e6 - id : id).padStart(7, "0")}` };
        id += 1;
        if (is === "outcome") {
          const evidence = { verifier: "ci", tested_sha: head, acceptance_version: "1", receipt_ref: "run/x" };
          const verified = "state" in rest && rest.state === "verified" ? { evidence } : {};
          outcomes.push({ v: 2, task_id, at, change, head_sha: head, ...rest, ...verified });
        } else if (is === "merge") events.push({ ...event, record: "integration", change, head_sha: head });
        else if (is === "return") events.push({ ...event, record: "return", reason: "corrective" });
        else {
          const evaluator = is === "evaluation" ? { evaluator: "seat-1" } : {};
          events.push({ ...event, record: is, change, revision: head, ...rest, ...evaluator });
        }
      }
    }
  }
  for (const of of ["outcomes", "integrations", "defects", "returns"])
    events.push({ v: 1, record: "coverage", workspace: "agent-os", of, ...span });
  for (const [file, rows] of [
    [WORK_INVENTORY_FILE, inventory],
    [TASK_OUTCOMES_FILE, outcomes],
    [QUALITY_EVENTS_FILE, events],
  ] as const)
    writeFileSync(join(ctx.config.runtimeDir, file), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  return ctx;
}

const from = (ctx: TestContext) => ({ config: ctx.config, others: [] });

function reportOf(ctx: TestContext): QualityReport {
  const report = qualityReport(from(ctx), { workspace: "agent-os", asOf: AS_OF, by: ["work_class"], ...DAYS });
  if (report === null) throw new Error("the days asked for are over");
  expect(report.sources.quality_events).toEqual({ state: "read", malformed: 0, conflicting: 0 });
  return report;
}

/** The rules each sequence breaks, as the report names them, and what volume makes of its merge. */
function read(sequences: readonly Sequence[], spacing: Spacing) {
  const ctx = installed(sequences, spacing);
  const workspace = readWorkspace(ctx.config, [], "agent-os", AS_OF);
  const { malformed, conflicting } = workspace.events;
  expect({ malformed, conflicting, tasks: workspace.tasks.length }).toEqual({
    malformed: 0,
    conflicting: 0,
    tasks: sequences.length,
  });
  const byTask = Map.groupBy(reconcile(ctx.config, workspace, WINDOW).differences, (row) => row.task);
  const merges = new Map(workspace.tasks.map(({ key, merge }) => [key, merge?.state]));
  const byKey = new Map(workspace.tasks.map((one) => [one.key, one]));
  const slotOf = (at: number) => Math.round(((at - BASE) * 1000) / spacing.apart) - 1;
  const firsts = new Map(workspace.tasks.map((one) => [one.key, firstVerdict(one)]));
  const keys = sequences.map((_, n) => taskKey(ctx.config, task(n)) ?? "");
  return {
    named: keys.map((key): string[] => {
      const rows = byTask.get(reportKey(ctx.config, key) ?? "") ?? [];
      const kinds = rows.map(({ kind }) => (kind === NO_HEAD ? "integration-not-matched" : kind));
      return [...new Set(kinds)].filter((kind) => RULES.includes(kind)).toSorted();
    }),
    merges: keys.map((key) => merges.get(key)),
    first: keys.map((key) => firsts.get(key)),
    acceptance: keys.map((key) => {
      const one = byKey.get(key)?.acceptance;
      return one && { state: one.state, at: one.at === null ? null : slotOf(one.at) };
    }),
    integration: keys.map((key) => {
      const one = byKey.get(key);
      return one?.merge && { state: one.merge.state, at: slotOf(one.merge.at), unresolved: one.unresolved.map(slotOf) };
    }),
    status: keys.map((key) => byKey.get(key)?.outcome.state),
  };
}

const failedFirst: Sequence = [[sent(1, "a1")], [judged(1, "a1", "failed")], [ended("failed", "a1")]];
const failedNamed: Sequence = [
  [sent(1, "a1", "pr/1")],
  [judged(1, "a1", "failed", "pr/1")],
  [ended("failed", "a1", "pr/1")],
];
const acceptedNamed: Sequence = [
  [sent(1, "a1", "pr/1")],
  [judged(1, "a1", "passed", "pr/1")],
  [ended("verified", "a1", "pr/1")],
];
const after = (start: Sequence, sequences: Sequence[]) => sequences.map((sequence) => [...start, ...sequence]);

/** A retry, its evaluation, the return, the outcome and the merge, each present, lost or wrong. */
const retries = [
  { start: failedFirst, change: undefined, merges: [merged("a2"), merged("a9"), merged(), merged("a2", "pr/1")] },
  {
    start: failedNamed,
    change: "pr/1",
    merges: [merged("a2", "pr/1"), merged("a2"), merged("a2", "pr/2")],
  },
].flatMap(({ start, change, merges }) =>
  [[judged(2, "a2", "passed", change)], [judged(2, "a2", "failed", change)], []].flatMap((evaluation) =>
    [ended("verified", "a2", change), ended("failed", "a2", change), ended("claimed", "a2", change)].flatMap(
      (outcome) =>
        merges.flatMap((merge) =>
          after(start, orders([sent(2, "a2", change), ...evaluation, sentBack, outcome, merge])),
        ),
    ),
  ),
);

/** A second change, which the records come to name in every order, and a merge of one, both or neither. */
const siblings = [
  merged("a1"),
  merged("b1"),
  merged("a1", "pr/1"),
  merged("b1", "pr/2"),
  merged("a1", "pr/2"),
  merged("b1", "pr/1"),
  merged(undefined, "pr/2"),
].flatMap((merge) =>
  [
    [sent(1, "b1", "pr/2"), judged(1, "b1", "passed", "pr/2"), ended("verified", "b1", "pr/2")],
    [sent(1, "b1", "pr/2"), ended("claimed", "b1", "pr/2"), sentBack],
    [sent(1, "b1", "pr/2"), ended("abandoned", undefined, "pr/2")],
    [sent(1, "a1", "pr/2"), ended("claimed", "a1", "pr/2")],
  ].flatMap((rest) => after(acceptedNamed, tiedOrders([...rest, merge]))),
);

/** Returns that share an instant with what they could be of. */
const ties = [[judged(2, "a2", "failed")], [judged(2, "a2", "passed")], []].flatMap((evaluation) =>
  [merged("a2"), ended("claimed", "a2"), ended("failed", "a2")].flatMap((last) =>
    [failedFirst, [[sent(1, "a1")]]].flatMap((start) =>
      after(start, tiedOrders([sent(2, "a2"), ...evaluation, sentBack, last])),
    ),
  ),
);

/** Two merges of a task of two changes, one of which may be abandoned, in every order. */
const bothAccepted: Sequence = [
  ...acceptedNamed,
  [sent(1, "b1", "pr/2")],
  [judged(1, "b1", "passed", "pr/2")],
  [ended("verified", "b1", "pr/2")],
];
const someMerges = [
  merged("a1", "pr/1"),
  merged("b1", "pr/2"),
  merged("a1"),
  merged("b1"),
  merged("a1", "pr/2"),
  merged(undefined, "pr/1"),
  merged(),
];
const doubles = someMerges.flatMap((one, n) =>
  someMerges
    .slice(n + 1)
    .flatMap((other) => [
      ...after(bothAccepted, tiedOrders([one, other])),
      ...after(bothAccepted, tiedOrders([one, other, ended("abandoned", undefined, "pr/2")])),
    ]),
);

/** A sibling that fails late, is first submitted late or is sent on with a later attempt, around the return. */
const crossed = [1, 2].flatMap((attempt) =>
  after(
    [[sent(1, "a1", "pr/1")]],
    tiedOrders([sentBack, sent(attempt, "b1", "pr/2"), judged(1, "a1", "failed", "pr/1"), sent(2, "a2", "pr/1")]),
  ),
);

/** Outcomes that say different things, some at one instant, around merges and a later check. */
const accepted: Sequence = [[sent(1, "a1")], [judged(1, "a1", "passed")]];
const contested = [
  ...[
    ended("pending", "a1"),
    ended("failed", "a1"),
    ended("claimed", "a9"),
    ended("verified", "a9"),
    ended("abandoned"),
  ].flatMap((other) =>
    [[], [ended("verified", "a1")]].flatMap((again) =>
      after(accepted, tiedOrders([ended("verified", "a1"), other, merged("a1"), ...again])),
    ),
  ),
  ...[ended("pending", "b1", "pr/2"), ended("verified", "b1", "pr/2")].flatMap((other) =>
    after(acceptedNamed, tiedOrders([other, ended("abandoned", undefined, "pr/2"), merged("a1", "pr/1")])),
  ),
];

/** A failure that one return or attempt already answered, and what comes after it. */
const answered = [[], [judged(2, "b1", "failed", "pr/2")]].flatMap((evaluation) =>
  after(
    [[sent(1, "a1", "pr/1")], [judged(1, "a1", "failed", "pr/1")], [sentBack]],
    tiedOrders([sent(2, "b1", "pr/2"), ...evaluation, { is: "return" }, sent(3, "a2", "pr/1")]),
  ),
);

/** Work verified under no name, and a change that is named later. */
const renamed = ["a1", "b1"].flatMap((head) =>
  [merged(head, "pr/1"), merged("a1"), merged(head)].flatMap((merge) =>
    after(
      [[sent(1, "a1")], [judged(1, "a1", "passed")], [ended("verified", "a1")]],
      orders([sent(1, head, "pr/1"), judged(1, head, "passed", "pr/1"), ended("verified", head, "pr/1"), merge]),
    ),
  ),
);

/** Work accepted under no name, beside a change that is submitted and that no outcome may ever name. */
const unspoken = [merged("a1"), merged("b1"), merged("b1", "pr/2")].flatMap((merge) =>
  [[], [ended("claimed", "b1", "pr/2")]].flatMap((outcome) =>
    after(
      [[sent(1, "a1")], [judged(1, "a1", "passed")]],
      tiedOrders([ended("verified", "a1"), sent(1, "b1", "pr/2"), ...outcome, merge]),
    ),
  ),
);

/** A failed evaluation whose own submission is lost, and another change that goes on to the next attempt. */
const unsent = [
  ...[[], [sentBack], [ended("failed", "b1", "pr/2")]].flatMap((rest) =>
    after([[sent(1, "a1", "pr/1")]], tiedOrders([judged(1, "b1", "failed", "pr/2"), ...rest, sent(2, "a2", "pr/1")])),
  ),
  ...[[], [sentBack]].flatMap((rest) =>
    after(
      [[sent(1, "b1", "pr/2")], [judged(1, "b1", "failed", "pr/2")], [sentBack]],
      tiedOrders([judged(2, "b2", "failed", "pr/2"), ...rest, sent(3, "a2", "pr/1")]),
    ),
  ),
];

/** Work that fails and is sent in again, twice, where a line says once or more that it was redone. */
const flaggedOnce = [
  [redone("claimed", "a2")],
  [redone("claimed", "a2"), sentBack],
  [redone("claimed", "a2"), redone("claimed", "a3")],
].flatMap((rest) =>
  after(
    [[sent(1, "a1")], [judged(1, "a1", "failed")]],
    [
      ...orders([sent(2, "a2"), judged(2, "a2", "failed"), sent(3, "a3"), ...rest]),
      ...tiedOrders([sent(2, "a2"), judged(2, "a2", "failed"), sent(3, "a3"), ...rest.slice(0, 1)]),
    ],
  ),
);

/** A failure of a head nobody submitted, around the return of an older one. */
const borrowed = [
  judged(1, "a2", "failed", "pr/1"),
  ended("failed", "a2", "pr/1"),
  ended("failed", undefined, "pr/1"),
].flatMap((failure) => after([[sent(1, "a1", "pr/1")]], tiedOrders([sentBack, failure, sent(1, "a3", "pr/1")])));

/** A change first submitted about when the first one is judged or sent back. */
const openings = (["passed", "failed"] as const).flatMap((verdict) => [
  ...tiedOrders([
    sent(1, "a1", "pr/1"),
    judged(1, "a1", "passed", "pr/1"),
    sent(1, "b1", "pr/2"),
    judged(1, "b1", verdict, "pr/2"),
  ]),
  ...[sentBack, sent(2, "a2", "pr/1"), ended("claimed", "b1", "pr/2")].flatMap((last) =>
    after(
      [[sent(1, "a1", "pr/1")]],
      tiedOrders([judged(1, "a1", "passed", "pr/1"), sent(1, "b1", "pr/2"), judged(1, "b1", verdict, "pr/2"), last]),
    ),
  ),
]);

const all = [
  ...new Map(
    [
      ...retries,
      ...siblings,
      ...ties,
      ...doubles,
      ...crossed,
      ...openings,
      ...answered,
      ...renamed,
      ...unspoken,
      ...unsent,
      ...flaggedOnce,
      ...borrowed,
    ].map((one) => [told(one), one]),
  ).values(),
];
const MINUTES = { apart: 600_000_000 };
const MICROSECONDS = { apart: 1 };

/** The sequences where `found` is not `wanted`: how many by rule, and the first few in words. */
function unlike(found: readonly string[][], wanted: readonly string[][], of: readonly Sequence[] = all) {
  const wrong = of.flatMap((sequence, n) => {
    const [is, should] = [found[n] ?? [], wanted[n] ?? []];
    const rules = [
      ...should.filter((kind) => !is.includes(kind)).map((kind) => `${kind} not named`),
      ...is.filter((kind) => !should.includes(kind)).map((kind) => `${kind} named wrongly`),
    ];
    return rules.length === 0 ? [] : [{ rules, sequence }];
  });
  const count: Record<string, number> = {};
  for (const rule of wrong.flatMap(({ rules }) => rules)) count[rule] = (count[rule] ?? 0) + 1;
  return {
    count,
    first: wrong.slice(0, 5).map(({ rules, sequence }) => `${told(sequence)}: ${rules.join()}`),
  };
}
const lasting = (kinds: readonly string[] = []) => kinds.filter((kind) => LASTING.includes(kind));
const none = { count: {}, first: [] };

/** Each read of every sequence is made once, and only by a test that needs it. */
const reads = new Map<Spacing, ReturnType<typeof read>>();
function every(spacing: Spacing) {
  const made = reads.get(spacing) ?? read(all, spacing);
  reads.set(spacing, made);
  return made;
}

describe("the reconciliation rules, over every order of the records", () => {
  test("each sequence is named for exactly what it lacks", () => {
    const found = every(MINUTES).named;
    expect(all.length).toBeGreaterThan(5000);
    expect(
      unlike(
        found,
        all.map((sequence) => replayed(sequence).kinds),
      ),
    ).toEqual(none);
    // Every rule is both broken and kept somewhere, so none of them is tested by silence.
    for (const rule of RULES) expect(new Set(found.map((kinds) => kinds.includes(rule))).size).toBe(2);
  });

  test("records a microsecond apart are ordered as records minutes apart", () => {
    const found = every(MINUTES).named;
    expect(unlike(every(MICROSECONDS).named, found)).toEqual(none);
  });

  test("event ids decide nothing", () => {
    expect(read(all, { ...MINUTES, reversed: true })).toEqual(every(MINUTES));
    expect(read(contested, { ...MINUTES, reversed: true })).toEqual(read(contested, MINUTES));
  });

  test("records of one instant read as the same records one at a time, in the order the rule gives", () => {
    const tied = [...all, ...contested].filter((one) => one.some((instant) => instant.length > 1));
    expect(tied.length).toBeGreaterThan(2000);
    const courses = tied.map(course);
    const given = read(tied, MINUTES);
    const apart = read(
      courses.map((one) => one.map(({ step }) => [step])),
      MINUTES,
    );
    expect(unlike(given.named, apart.named, tied)).toEqual(none);
    const wrong = tied.filter((_, n) => {
      const instantOf = (slot: number | null) => (slot === null ? null : courses[n]?.[slot]?.at);
      const [first, whole] = [apart.acceptance[n], apart.integration[n]];
      const wanted = {
        first: apart.first[n],
        status: apart.status[n],
        acceptance: first && { state: first.state, at: instantOf(first.at) },
        integration: whole && {
          state: whole.state,
          at: instantOf(whole.at),
          unresolved: [...new Set(whole.unresolved.map(instantOf))],
        },
      };
      const is = {
        first: given.first[n],
        status: given.status[n],
        acceptance: given.acceptance[n],
        integration: given.integration[n],
      };
      return !Bun.deepEquals(is, wanted);
    });
    expect(wrong.map(told)).toEqual([]);
    // The ties reach each answer, so none of them is compared by silence.
    expect(new Set(given.first)).toEqual(new Set(["passed", "failed", null]));
    expect(new Set(given.merges)).toEqual(new Set(["established", "uncertain", "unaccepted", undefined]));
    expect(new Set(given.acceptance.map((one) => one?.state))).toEqual(new Set(["established", "none"]));
  });

  test("no later record takes back what was unmatched at its own time", () => {
    const found = every(MINUTES).named;
    const before = new Map(all.map((sequence) => [told(sequence.slice(0, -1)), sequence.slice(0, -1)]));
    const earlier = [...before.values()];
    const then = new Map(read(earlier, MINUTES).named.map((kinds, n) => [told(earlier[n] ?? []), kinds]));
    const forgotten = all.filter((sequence, n) =>
      lasting(then.get(told(sequence.slice(0, -1)))).some((kind) => !found[n]?.includes(kind)),
    );
    expect(forgotten.map(told)).toEqual([]);
  });

  test("a merge that names no change is as good as the same merge of each change it is of", () => {
    const found = every(MINUTES).named;
    const pairs = all.flatMap((sequence, n) => {
      const at = sequence.findIndex((instant) => instant.some(({ is, change }) => is === "merge" && !change));
      const names = new Set(
        sequence
          .slice(0, at + 1)
          .flatMap((instant) => instant.flatMap((step) => (step.is === "outcome" ? [step] : [])))
          .flatMap(({ change }) => change ?? []),
      );
      const submitted = new Set(
        sequence.slice(0, at + 1).flatMap((instant) => instant.flatMap(({ change }) => change ?? [])),
      );
      const over = sequence.some((instant) =>
        instant.some((step) => step.is === "outcome" && step.state === "abandoned"),
      );
      const unnamed = sequence.some((instant) => instant.some((step) => step.is === "outcome" && !step.change));
      if (at < 0 || over || unnamed || names.size === 0 || submitted.size !== names.size) return [];
      const each = sequence.map((instant) =>
        instant.flatMap((step): Step[] =>
          step.is === "merge" ? [...names].map((change) => ({ ...step, change })) : [step],
        ),
      );
      return [{ each, n }];
    });
    expect(pairs.length).toBeGreaterThan(200);
    const each = pairs.map((pair) => pair.each);
    expect(
      unlike(
        read(each, MINUTES).named,
        pairs.map(({ n }) => found[n] ?? []),
        each,
      ),
    ).toEqual(none);
  });

  test("no volume rests on a merge the reconciliation does not match", () => {
    const resting = read(all.map(matchedOnly), MINUTES).merges;
    for (const { merges } of [every(MINUTES), every(MICROSECONDS)]) {
      const wrong = all.filter((_, n) => merges[n] === "established" && resting[n] !== "established");
      expect(wrong.map(told)).toEqual([]);
      expect(merges.filter((state) => state === "established").length).toBeGreaterThan(100);
    }
    expect(every(MICROSECONDS).merges).toEqual(every(MINUTES).merges);
  });

  test("the baseline gaps and the comparison block on exactly the sequences that are named", () => {
    const found = every(MINUTES).named;
    const shown = new Map(all.map((sequence, n) => [found[n]?.join() ?? "", sequence]));
    expect(shown.size).toBeGreaterThan(10);
    for (const [kinds, sequence] of shown) {
      const ctx = installed([sequence], MINUTES);
      const report = parseReport(JSON.stringify(reportOf(ctx)));
      const snapshot = baselineSnapshot(from(ctx), { workspace: "agent-os", asOf: AS_OF });
      if (report === null || "error" in snapshot) throw new Error("the report reads back");
      const { blocks } = compareReports(report, report);
      const blocked = blocks.find(({ reason }) => reason === "evidence-not-reconciled")?.detail ?? "";
      const gap = snapshot.gaps.find((one) => one.startsWith("evidence lost or unmatched")) ?? "";
      const headless = report.reconciliation.differences.some(({ kind }) => kind === NO_HEAD);
      const wanted = kinds
        .split(",")
        .filter((kind) => kind !== "" && !(headless && kind === "integration-not-matched"));
      if (headless) expect([blocked, gap].filter((text) => text.includes(NO_HEAD))).toHaveLength(2);
      for (const kind of wanted) {
        expect(blocked).toContain(kind);
        expect(gap).toContain(kind);
      }
      for (const rule of RULES.filter((one) => !kinds.split(",").includes(one))) {
        expect(blocked).not.toContain(rule);
        expect(gap).not.toContain(rule);
      }
    }
  });
});

/** What is written of one task at one instant, line by line. `start` comes before it, and `later` after. */
interface Tie {
  title: string;
  start?: Sequence;
  lines: Step[];
  later?: Sequence;
  /** What holds when the lines are written as given, and when they are written the other way round. */
  given: Partial<Seen>;
  reversed: Partial<Seen>;
}
interface Seen {
  first: "passed" | "failed" | null;
  accepted: boolean;
  status: State | "missing";
  merge: string | undefined;
  named: string[];
}

const REPLACED = "submission-not-evaluated";
const waitingOne: Sequence = [[sent(1, "a1")]];
const both: Sequence = [[sent(1, "a1", "pr/1")], [sent(1, "b1", "pr/2")]];
const oneFailed: Sequence = [...both, [judged(1, "a1", "failed", "pr/1")]];
const passedOnce: Sequence = [[sent(1, "a1")], [judged(1, "a1", "passed")]];
const acceptedOnce: Sequence = [...passedOnce, [ended("verified", "a1")]];
const bothPassed: Sequence = [
  ...both,
  [judged(1, "a1", "passed", "pr/1")],
  [judged(1, "b1", "passed", "pr/2")],
  [ended("pending", "b1", "pr/2")],
  [ended("verified", "a1", "pr/1")],
];
const always = (result: Partial<Seen>) => ({ given: result, reversed: result });

/** Worked out by hand from the rule in ADR-0024, "Order". */
const TIES: Tie[] = [
  {
    title: "two evaluations: the first written is the first verdict",
    start: waitingOne,
    lines: [judged(1, "a1", "passed"), judged(1, "a1", "failed")],
    given: { first: "passed" },
    reversed: { first: "failed" },
  },
  {
    title: "a submission and its evaluation: one written before the submission is of nothing",
    lines: [sent(1, "a1"), judged(1, "a1", "passed")],
    given: { first: "passed", named: [] },
    reversed: { first: null, named: ["evaluation-not-submitted"] },
  },
  {
    title: "two submissions: the last written is the one that waits, and it replaced the other",
    lines: [sent(1, "a1"), sent(1, "a2")],
    later: [[judged(1, "a2", "passed")], [ended("verified", "a2")]],
    given: { accepted: true, named: [REPLACED] },
    // The head accepted is the one replaced, after its evaluation, and the other still waits for its own.
    reversed: { accepted: true, named: [] },
  },
  {
    title: "a return and the retry: only a return written before the retry explains it",
    start: failedFirst,
    lines: [sentBack, sent(2, "a2")],
    given: { named: [] },
    reversed: { named: ["return-not-recorded", REPLACED] },
  },
  {
    title: "a failure and the return it led to: only a failure written before the return accounts for it",
    start: both,
    lines: [judged(1, "a1", "failed", "pr/1"), sentBack],
    given: { named: [] },
    reversed: { named: [REPLACED] },
  },
  {
    title: "two returns: one failure accounts for the first of them",
    start: oneFailed,
    lines: [sentBack, sentBack],
    ...always({ named: [REPLACED] }),
  },
  {
    title: "a retry and the evaluation it follows: the other change waits only when the failure came first",
    start: both,
    lines: [judged(1, "a1", "failed", "pr/1"), sentBack, sent(2, "a2", "pr/1")],
    given: { named: [] },
    reversed: { named: [REPLACED] },
  },
  {
    title: "two outcomes: accepted either way, and the last written is how the task stands",
    start: passedOnce,
    lines: [ended("verified", "a1"), ended("pending", "a1")],
    given: { accepted: true, status: "pending" },
    reversed: { accepted: true, status: "verified" },
  },
  {
    title: "two changes that cross: accepted only if both were verified between the lines",
    start: bothPassed,
    lines: [ended("verified", "b1", "pr/2"), ended("pending", "a1", "pr/1")],
    given: { accepted: true, status: "pending" },
    reversed: { accepted: false, status: "pending" },
  },
  {
    title: "two merges: the first written is the merge",
    start: acceptedOnce,
    lines: [merged("a1"), merged("a9")],
    given: { merge: "established", named: ["integration-not-matched"] },
    reversed: { merge: "unaccepted", named: ["integration-not-matched"] },
  },
  {
    title: "across the files: an outcome follows the submission and evaluation of its instant",
    lines: [sent(1, "a1"), judged(1, "a1", "passed"), ended("verified", "a1")],
    later: [[merged("a1")]],
    given: { accepted: true, merge: "established", named: [] },
    reversed: {
      accepted: true,
      merge: "established",
      named: ["accepted-revision-not-evaluated", "evaluation-not-submitted", REPLACED],
    },
  },
  {
    title: "across the files: a merge follows the outcome of its instant",
    start: passedOnce,
    lines: [merged("a1"), ended("verified", "a1")],
    ...always({ accepted: true, merge: "established", named: [] }),
  },
  {
    title: "across the files: a merge at the instant its work is reopened is not of accepted work",
    start: acceptedOnce,
    lines: [merged("a1"), ended("pending", "a1")],
    ...always({ status: "pending", merge: "unaccepted", named: [] }),
  },
  {
    title: "across the files: a merge follows a submission written after it",
    start: acceptedOnce,
    lines: [merged("a2"), sent(1, "a2")],
    ...always({ merge: "unaccepted", named: [REPLACED] }),
  },
  {
    title: "across the files: an abandoned change is not waited for by the merge of its instant",
    start: [...acceptedNamed, [ended("pending", "b1", "pr/2")]],
    lines: [merged("a1", "pr/1"), ended("abandoned", undefined, "pr/2")],
    ...always({ accepted: true, merge: "established", named: [] }),
  },
];

function seen(install: TestContext, others: readonly TestContext[] = []): Seen {
  const configs = others.map(({ config }) => config);
  const workspace = readWorkspace(install.config, configs, "agent-os", AS_OF);
  const [one] = workspace.tasks;
  if (one === undefined) throw new Error("the task is listed");
  const { differences } = reconcile(install.config, workspace, WINDOW);
  return {
    first: firstVerdict(one),
    accepted: one.acceptance.state === "established",
    status: one.outcome.state === "attested" ? "missing" : one.outcome.state,
    merge: one.merge?.state,
    named: [...new Set(differences.map(({ kind }) => kind))].filter((kind) => RULES.includes(kind)).toSorted(),
  };
}

const written = ({ start = [], later = [] }: Tie, lines: Step[]): Sequence => [...start, lines, ...later];

/** The place of an install, worked out from its salt as the ADR says. */
const drawOf = (salt: Buffer) => createHmac("sha256", salt).update("install:order").digest().readUInt32BE(0);

/** What is named of `sequence` when the inventory lists a second attempt at the instant `slot`. */
const listed = (sequence: Sequence, slot: number) => {
  const ctx = installed([sequence], MINUTES);
  const started_at = new Date(BASE + (slot + 1) * (MINUTES.apart / 1000)).toISOString();
  const row = { v: 1, record: "attempt", task_id: task(0), attempt: 2, started_at };
  appendFileSync(join(ctx.config.runtimeDir, WORK_INVENTORY_FILE), `${JSON.stringify(row)}\n`);
  return seen(ctx).named;
};

describe("the one order of the records of an instant", () => {
  for (const tie of TIES)
    test(tie.title, () => {
      expect(seen(installed([written(tie, tie.lines)], MINUTES))).toMatchObject(tie.given);
      expect(seen(installed([written(tie, tie.lines.toReversed())], MINUTES))).toMatchObject(tie.reversed);
    });

  const [low = Buffer.alloc(32), high = Buffer.alloc(32)] = [1, 2]
    .map((byte) => Buffer.alloc(32, byte))
    .toSorted((a, b) => drawOf(a) - drawOf(b));

  test("between installs the salt decides, whichever of them runs the report or is named first", () => {
    const pairs = TIES.filter(({ lines }) => lines.length === 2);
    expect(pairs.length).toBeGreaterThan(10);
    for (const tie of pairs)
      for (const [salts, wanted] of [
        [[low, high], tie.given],
        [[high, low], tie.reversed],
      ] as const) {
        const [one, two] = tie.lines;
        if (one === undefined || two === undefined) throw new Error("a pair");
        // Each install wrote one line of the tie; the first also wrote everything before and after it.
        const halves = [written(tie, [one]), [...(tie.start ?? []).map(() => []), [two]]];
        const [a, b] = halves.map((half, n) => {
          const ctx = installed([half], MINUTES, `${n}`);
          writeFileSync(join(ctx.config.runtimeDir, ".salt"), salts[n] ?? "");
          return ctx;
        });
        if (a === undefined || b === undefined) throw new Error("two installs");
        expect(seen(a, [b])).toMatchObject(wanted);
        expect(seen(b, [a])).toEqual(seen(a, [b]));
      }
  });

  test("installs that share a salt are ordered by their real directories, however they are spelled", () => {
    const made = ["passed", "failed"].map((verdict, n) => {
      const start: Sequence = n === 0 ? waitingOne : [[]];
      const ctx = installed(
        [[...start, [judged(1, "a1", verdict === "passed" ? "passed" : "failed")]]],
        MINUTES,
        `${n}`,
      );
      writeFileSync(join(ctx.config.runtimeDir, ".salt"), low);
      return ctx;
    });
    const [a, b] = made.toSorted((x, y) => (x.config.runtimeDir < y.config.runtimeDir ? -1 : 1));
    if (a === undefined || b === undefined) throw new Error("two installs");
    // The directory that sorts first, under a name that sorts last.
    const link = `${b.config.runtimeDir}-z`;
    symlinkSync(a.config.runtimeDir, link);
    const spelled = { ...a, config: { ...a.config, runtimeDir: link } };
    const wanted = seen(a, [b]);
    expect(wanted.first).toBe(a === made[0] ? "passed" : "failed");
    expect(seen(spelled, [b])).toEqual(wanted);
    expect(seen(b, [spelled])).toEqual(wanted);
  });

  test("R156: an install without a readable salt is refused, whichever it is, and nothing is written", () => {
    const [a, b] = ["a", "b"].map((ids) => installed([acceptedOnce], MINUTES, ids));
    if (a === undefined || b === undefined) throw new Error("two installs");
    const files = () => readdirSync(a.config.runtimeDir).toSorted();
    for (const spoil of [
      () => rmSync(join(a.config.runtimeDir, ".salt")),
      () => writeFileSync(join(a.config.runtimeDir, ".salt"), "short"),
    ]) {
      spoil();
      const before = files();
      for (const [own, other] of [
        [a, b],
        [b, a],
      ] as const)
        expect(() => readWorkspace(own.config, [other.config], "agent-os", AS_OF)).toThrow("salt is missing");
      expect(files()).toEqual(before);
    }
  });

  test("an attempt the inventory lists begins after everything else of its instant", () => {
    // The failure of its instant explains the retry, so the other change still waits. One instant earlier it does not.
    expect(listed(oneFailed, 2)).toEqual([]);
    expect(listed(oneFailed, 1)).toEqual([REPLACED]);
  });

  test("what the order cannot settle stays unknown", () => {
    const [ctx, other] = [0, 1].map((n) => installed([[...acceptedOnce, [merged("a1")]].slice(0, 4)], MINUTES, `${n}`));
    if (ctx === undefined || other === undefined) throw new Error("two installs");
    const before = seen(ctx);
    expect(before).toMatchObject({ accepted: true, merge: "established", named: [] });
    // Two contents under one event id: neither is right, and no silence can be read any more.
    const path = join(ctx.config.runtimeDir, QUALITY_EVENTS_FILE);
    const rows = readFileSync(path, "utf8");
    const merge = rows.split("\n").find((line) => line.includes('"integration"')) ?? "";
    appendFileSync(path, `${merge.replaceAll(sha("a1"), sha("a9"))}\n`);
    expect(seen(ctx)).toMatchObject({ accepted: false, merge: undefined, status: "missing" });
    // A later submission of the same head leaves it open which of them was evaluated.
    const twice = installed([[[sent(1, "a1")], [sent(1, "a1")], [judged(1, "a1", "passed")]]], MINUTES);
    expect(seen(twice)).toMatchObject({ first: null, named: ["evaluation-not-submitted", REPLACED] });
  });
});
