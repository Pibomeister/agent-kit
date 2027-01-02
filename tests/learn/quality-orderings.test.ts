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
type At = Step & { at: number };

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

/** What the report must name for `sequence`, by the rules as the ADR states them. */
function judge(sequence: Sequence) {
  const steps: At[] = sequence.flatMap((instant, at) => instant.map((step) => ({ ...step, at })));
  const submissions = steps.flatMap((step) => (step.is === "submission" ? [step] : []));
  const evaluations = steps.flatMap((step) => (step.is === "evaluation" ? [step] : []));
  const outcomes = steps.flatMap((step) => (step.is === "outcome" ? [step] : []));
  const merges = steps.filter(({ is }) => is === "merge");
  const returns = steps.filter(({ is }) => is === "return");
  const found = new Set<string>();
  const ofIt = (evaluation: (typeof evaluations)[number], submission: (typeof submissions)[number]) =>
    same(evaluation, submission) && evaluation.attempt === submission.attempt && evaluation.at >= submission.at;

  /** Changes a merge at `at` that names none is of: those the outcomes require, or else those only submitted. */
  const scope = (at: number) => {
    const spoken = [...new Set(outcomes.flatMap((step) => (step.at <= at ? (step.change ?? []) : [])))];
    const required = spoken.filter(
      (name) => outcomes.findLast((step) => step.at <= at && step.change === name)?.state !== "abandoned",
    );
    const submitted = submissions.flatMap((step) => (step.at <= at ? (step.change ?? []) : []));
    return required.length > 0 ? required : [...new Set(submitted)].filter((name) => !spoken.includes(name));
  };
  const headKnown = (merge: At, change?: string) =>
    [...submissions, ...outcomes].some(
      (step) => step.at <= merge.at && step.change === change && step.revision === merge.revision,
    );
  const unmatched = (merge: At) => {
    const whole = scope(merge.at);
    const covered = merge.change === undefined && whole.length > 0 ? whole : [merge.change];
    const named =
      merge.change === undefined ||
      outcomes.some((step) => step.at <= merge.at && step.change === merge.change && step.state !== "abandoned");
    return merge.revision === undefined || !named || !covered.every((change) => headKnown(merge, change));
  };
  const loose = merges.filter(unmatched);
  if (loose.length > 0) found.add("integration-not-matched");

  for (const evaluation of evaluations)
    if (!submissions.some((submission) => ofIt(evaluation, submission))) found.add("evaluation-not-submitted");

  for (const verdict of outcomes) {
    if (verdict.state !== "verified" && verdict.state !== "failed") continue;
    const word = verdict.state === "verified" ? "accepted" : "failed";
    const wanted = verdict.state === "verified" ? "passed" : "failed";
    const own = submissions.filter((step) => step.at <= verdict.at && same(step, verdict));
    if (own.length === 0) found.add(`${word}-revision-not-submitted`);
    if (
      !own.some((step) => evaluations.some((one) => one.at <= verdict.at && one.verdict === wanted && ofIt(one, step)))
    )
      found.add(`${word}-revision-not-evaluated`);
  }

  /** What could be awaiting its verdict at `at`. At one instant nothing says what came first. */
  const outstanding = (at: number) =>
    submissions.filter(
      (step) =>
        step.at <= at && !submissions.some((one) => one.change === step.change && one.at > step.at && one.at < at),
    );
  const explained = (at: number) =>
    outstanding(at).some((step) =>
      evaluations.some((one) => one.at <= at && one.verdict === "failed" && ofIt(one, step)),
    );
  for (const submission of submissions) {
    if (evaluations.some((evaluation) => ofIt(evaluation, submission))) continue;
    const later = steps.filter((step) => step.at >= submission.at);
    const over = later.some((step) => {
      if (step.is === "submission" && step.at > submission.at && step.change === submission.change) return true;
      if (step.is === "outcome" && (step.state === "verified" || step.state === "failed"))
        return (
          step.change === submission.change &&
          (step.revision === submission.revision || !submissions.some((one) => one.at <= step.at && same(one, step)))
        );
      if (step.is === "merge")
        return (
          step.revision === submission.revision &&
          // A name only one of them gives contradicts nothing.
          (step.change === undefined
            ? submission.change === undefined || scope(step.at).includes(submission.change)
            : submission.change === undefined || step.change === submission.change)
        );
      const passedOver =
        step.is === "return" ||
        ((step.is === "submission" || step.is === "evaluation") && step.attempt > submission.attempt);
      return passedOver && outstanding(step.at).includes(submission) && !explained(step.at);
    });
    if (over) found.add("submission-not-evaluated");
  }

  for (const failure of steps) {
    const evaluation = failure.is === "evaluation" && failure.verdict === "failed" ? failure : undefined;
    if (!evaluation && !(failure.is === "outcome" && failure.state === "failed")) continue;
    const ofChange = submissions.filter((step) => step.change === failure.change && step.at <= failure.at);
    const failed =
      (evaluation && ofChange.find((step) => ofIt(evaluation, step))) ??
      ofChange.findLast((step) => step.revision === failure.revision) ??
      ofChange.at(-1);
    const again = submissions.find(
      (step) =>
        step.at > failure.at &&
        (step.change === failure.change || (failed !== undefined && step.attempt > failed.attempt)),
    );
    const between = (step: At) => again !== undefined && step.at >= (failed ?? failure).at && step.at <= again.at;
    if (again && !returns.some(between)) found.add("return-not-recorded");
  }
  return { kinds: [...found].toSorted(), loose };
}

const expected = (sequence: Sequence) => judge(sequence).kinds;
/** `sequence` without the merges that match nothing. */
function matchedOnly(sequence: Sequence): Sequence {
  const { loose } = judge(sequence);
  return sequence.map((instant, at) =>
    instant.filter((step) => !(step.is === "merge" && loose.some((merge) => merge.at === at && same(merge, step)))),
  );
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

/** Outcomes that say different things of one change, some at one instant. What they add up to is not worked out here. */
const contested = [
  ended("pending", "a1"),
  ended("failed", "a1"),
  ended("claimed", "a9"),
  ended("verified", "a9"),
  ended("abandoned"),
].flatMap((other) =>
  after([[sent(1, "a1")], [judged(1, "a1", "passed")]], tiedOrders([ended("verified", "a1"), other, merged("a1")])),
);

/** A change first submitted about when the first one is judged or sent back. */
const openings = (["passed", "failed"] as const).flatMap((verdict) =>
  [sentBack, sent(2, "a2", "pr/1"), ended("claimed", "b1", "pr/2")].flatMap((last) =>
    after(
      [[sent(1, "a1", "pr/1")]],
      tiedOrders([judged(1, "a1", "passed", "pr/1"), sent(1, "b1", "pr/2"), judged(1, "b1", verdict, "pr/2"), last]),
    ),
  ),
);

/** Every order the instants of `sequence` may have had, with each evaluation and outcome after what it is of. */
function untied(sequence: Sequence): Sequence[] {
  const [first, ...rest] = sequence;
  if (first === undefined) return [[]];
  const ordered = orders(first).filter((one) =>
    one.every(
      ([step], n) =>
        (step?.is !== "evaluation" && step?.is !== "outcome") ||
        !one.slice(n).some(([of]) => of?.is === "submission" && same(of, step)),
    ),
  );
  return ordered.flatMap((one) => untied(rest).map((others) => [...one, ...others]));
}

const all = [
  ...new Map(
    [...retries, ...siblings, ...ties, ...doubles, ...crossed, ...openings].map((one) => [told(one), one]),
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
  return { count, first: wrong.slice(0, 5).map(({ rules, sequence }) => `${told(sequence)}: ${rules.join()}`) };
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
    expect(unlike(found, all.map(expected))).toEqual(none);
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

  test("a first verdict is given only when every order of an instant gives it", () => {
    const tied = openings.filter((sequence) => sequence.some((instant) => instant.length > 1));
    const given = read(tied, MINUTES).first;
    const cases = tied.flatMap((sequence, n) => untied(sequence).map((one) => ({ n, one })));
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
