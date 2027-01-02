/**
 * The reconciliation rules (ADR-0024, "Reconciliation") over every order of the records they are about. Each
 * sequence is one task of a single install, so thousands are read in one report. What a report should say of
 * a sequence is worked out here from the rules as written, on whole steps and without the reader's code.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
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
    | { is: "outcome"; state: State }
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
  let failures: Array<{ change?: string; of: Sent | undefined; returned: boolean }> = [];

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
  const fail = (subject: Subject, exact?: Sent) => {
    const of = exact ?? submitted.findLast(({ step }) => same(step, subject)) ?? waiting.get(subject.change);
    failures.push({ change: subject.change, of, returned: false });
  };
  const needed = () => {
    const required = [...spoken].flatMap(([name, state]) => (name && state !== "abandoned" ? [name] : []));
    return required.length > 0 ? required : [...waiting.keys()].filter((name) => name && !spoken.has(name));
  };

  for (const step of steps) {
    if (step.is === "submission") {
      moveOn(step.attempt);
      const before = waiting.get(step.change);
      if (before) before.over = true;
      failures = failures.filter(({ change, of, returned }) => {
        if (change !== step.change && !(of && step.attempt > of.step.attempt)) return true;
        if (!returned && !of?.returned) found.add("return-not-recorded");
        return false;
      });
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
      const of = submitted.find((one) => same(one.step, step) && one.step.attempt === step.attempt);
      if (of) {
        of.verdicts.add(step.verdict);
        if (step.verdict === "failed") Object.assign(of, { unanswered: true, passedTo: Infinity });
      } else found.add("evaluation-not-submitted");
      moveOn(step.attempt);
      if (step.verdict === "failed") fail(step, of);
    } else if (step.is === "return") {
      moveOn();
      for (const one of submitted) one.returned = true;
      for (const one of failures) one.returned = true;
    } else if (step.is === "outcome") {
      spoken.set(step.change, step.state);
      if (step.state !== "abandoned") names.add(step.change);
      if (step.revision) heads.add(headOf(step));
      if (step.state !== "verified" && step.state !== "failed") continue;
      const [word, wanted] = step.state === "verified" ? ["accepted", "passed"] : ["failed", "failed"];
      const own = submitted.filter((one) => same(one.step, step));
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
  if (loose.size > 0) found.add("integration-not-matched");
  if (submitted.some(({ over, verdicts }) => over && verdicts.size === 0)) found.add("submission-not-evaluated");
  return { kinds: [...found].toSorted(), loose };
}

/** Whether `step` rests on `of`, so that at one instant `of` comes first: what an instant holds is known at it. */
function restsOn(step: Step, of: Step): boolean {
  if (step.is === "evaluation") return of.is === "submission" && same(step, of);
  if (step.is === "outcome") return (of.is === "submission" || of.is === "evaluation") && same(step, of);
  return step.is === "merge" && (of.is === "submission" || of.is === "outcome");
}

/** Every order the instants of `sequence` may have had, each step with the instant it came from. */
function courses(sequence: Sequence) {
  return sequence.reduce<Array<Array<{ step: Step; at: number }>>>(
    (before, instant, at) => {
      const ways = orders(instant)
        .map((order) => order.flat())
        .filter((order) => order.every((step, n) => !order.slice(n + 1).some((of) => restsOn(step, of))));
      return before.flatMap((one) => ways.map((way) => [...one, ...way.map((step) => ({ step, at }))]));
    },
    [[]],
  );
}

const replays = (sequence: Sequence) => courses(sequence).map((course) => replay(course.map(({ step }) => step)));

/** `sequence` without the merges that match nothing. */
function matchedOnly(sequence: Sequence): Sequence {
  const loose = new Set(replays(sequence).flatMap((one) => [...one.loose]));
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
  /** Gives ids, and places in the file, in the opposite order. */
  reversed?: boolean;
}

const sha = (revision: string) => revision.repeat(20);
const task = (n: number) => `agent-os:linear:S-${n}`;

/** One install with a task for each sequence. */
function installed(sequences: readonly Sequence[], { apart, reversed = false }: Spacing): TestContext {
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
        const event = { v: 1, task_id, at, event_id: `e-${String(reversed ? 1e6 - id : id).padStart(7, "0")}` };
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
  if (reversed) {
    events.reverse();
    outcomes.reverse();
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
      return (
        one && { state: one.state, at: one.at === null ? null : slotOf(one.at), possible: one.possible.map(slotOf) }
      );
    }),
    integration: keys.map((key) => {
      const one = byKey.get(key);
      return one?.merge && { state: one.merge.state, at: slotOf(one.merge.at), possible: one.unresolved.map(slotOf) };
    }),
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
    [...retries, ...siblings, ...ties, ...doubles, ...crossed, ...openings, ...answered].map((one) => [told(one), one]),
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
    const each = all.map((sequence) => replays(sequence).map(({ kinds }) => kinds));
    const brokenIn = (some: "every" | "some") =>
      each.map((ways) => RULES.filter((rule) => ways[some]((kinds) => kinds.includes(rule))).toSorted());
    const [required, allowed] = [brokenIn("every"), brokenIn("some")];
    // What every order breaks is named, and what none breaks is not. Where there is one order, that is everything.
    const [lacks, adds] = [required, allowed].map((rules, upper) =>
      found.map((kinds, n) => kinds.filter((kind) => (rules[n]?.includes(kind) ?? false) || upper === 1)),
    );
    expect(unlike(lacks ?? [], required)).toEqual(none);
    expect(
      unlike(
        (adds ?? []).map((kinds, n) => kinds.filter((kind) => !allowed[n]?.includes(kind))),
        all.map(() => []),
      ),
    ).toEqual(none);
    const open = all.filter((_, n) => required[n]?.length !== allowed[n]?.length);
    expect(open.every((sequence) => sequence.some((instant) => instant.length > 1))).toBe(true);
    // Every rule is both broken and kept somewhere, so none of them is tested by silence.
    for (const rule of RULES) expect(new Set(found.map((kinds) => kinds.includes(rule))).size).toBe(2);
  });

  test("records a microsecond apart are ordered as records minutes apart", () => {
    const found = every(MINUTES).named;
    expect(unlike(every(MICROSECONDS).named, found)).toEqual(none);
  });

  test("neither event ids nor places in the file decide anything", () => {
    const found = every(MINUTES).named;
    expect(unlike(read(all, { ...MINUTES, reversed: true }).named, found)).toEqual(none);
    expect(read(contested, { ...MINUTES, reversed: true })).toEqual(read(contested, MINUTES));
  });

  test("acceptance and integration are certain only when every order of the outcomes gives them", () => {
    const unsure = [...contested, ...doubles, ...renamed];
    const given = read(unsure, MINUTES);
    const cases = unsure.flatMap((sequence, n) => courses(sequence).map((course) => ({ n, course })));
    const each = read(
      cases.map(({ course }) => course.map(({ step }) => [step])),
      MINUTES,
    );
    const instantOf = (course: (typeof cases)[number]["course"], slot: number | null | undefined) =>
      slot === null || slot === undefined ? null : course[slot]?.at;
    const wrong = cases.filter(({ n, course }, i) => {
      const [acceptance, one] = [given.acceptance[n], each.acceptance[i]];
      const [merge, other] = [given.integration[n], each.integration[i]];
      const sameDay = (slot: number | null | undefined, was: number | null | undefined) =>
        (slot ?? null) === instantOf(course, was);
      const first =
        acceptance?.state === "uncertain"
          ? one?.at === null || acceptance.possible.includes(instantOf(course, one?.at) ?? -1)
          : acceptance?.state === one?.state && sameDay(acceptance?.at, one?.at);
      const whole =
        merge?.state === "uncertain"
          ? !other || merge.possible.includes(instantOf(course, other.at) ?? -1)
          : merge?.state === other?.state && sameDay(merge?.at, other?.at);
      return !first || !whole;
    });
    expect(
      wrong.map(({ n, course }) => `${told(unsure[n] ?? [])} | ${told(course.map(({ step }) => [step]))}`),
    ).toEqual([]);
    // Named work that leaves the unnamed head unmerged is never integrated for certain.
    const left = renamed.filter((sequence) =>
      sequence.flat().some((step) => step.is === "merge" && step.change === "pr/1" && step.revision === "b1"),
    );
    expect(new Set(read(left, MINUTES).merges)).not.toContain("established");
    for (const states of [given.acceptance, given.integration])
      expect(new Set(states.map((one) => one?.state)).has("uncertain")).toBe(true);
  });

  test("a first verdict is given only when every order of an instant gives it", () => {
    const tied = openings.filter(
      // A verdict before any submission leaves the first submission missing, and then there is no first pass to give.
      (sequence) =>
        sequence.some((instant) => instant.length > 1) && sequence[0]?.some(({ is }) => is === "submission"),
    );
    const given = read(tied, MINUTES).first;
    const cases = tied.flatMap((sequence, n) =>
      courses(sequence).map((course) => ({ n, one: course.map(({ step }) => [step]) })),
    );
    const each = read(
      cases.map(({ one }) => one),
      MINUTES,
    ).first;
    const wrong = cases.filter(({ n }, index) => given[n] !== null && given[n] !== each[index]);
    expect(wrong.map(({ n, one }) => `${told(tied[n] ?? [])}: ${given[n]}, but ${told(one)}`)).toEqual([]);
    expect(new Set(given)).toEqual(new Set(["passed", "failed", null]));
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
      if (at < 0 || over || names.size === 0 || submitted.size !== names.size) return [];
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
