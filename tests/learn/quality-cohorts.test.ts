/**
 * Quality cohorts (AK-11): every measure recomputed from frozen records with known outcomes, the
 * denominators held against the work inventory, the baseline snapshot and the promotion block.
 * `fixtures/quality-cohorts/README.md` derives each expected figure by hand.
 */
import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cohortReport } from "../../src/learn/cohort.ts";
import { assignUnit } from "../../src/learn/memory/holdout.ts";
import { taskLedger } from "../../src/learn/task-ledger.ts";
import { runLearn } from "../../src/learn/cli.ts";
import { readJsonl } from "../../src/learn/core/store.ts";
import { reportKey, taskKey } from "../../src/learn/core/task.ts";
import { sessionKey } from "../../src/learn/core/trace.ts";
import type { JsonValue } from "../../src/learn/core/work.ts";
import { ensureMemoryLedger, memoryDir } from "../../src/learn/memory/ledger.ts";
import { OUTCOMES_FILE } from "../../src/learn/memory/outcomes.ts";
import { registerRoot } from "../../src/learn/memory/registry.ts";
import { compareReports, parseReport } from "../../src/learn/quality/compare.ts";
import { addDays, dayOf, DEFINITION, DEFINITION_REF, startOfDay } from "../../src/learn/quality/definition.ts";
import { covers, QUALITY_EVENTS_FILE, readQualityEvents } from "../../src/learn/quality/events.ts";
import type { Figure } from "../../src/learn/quality/measures.ts";
import { renderComparison } from "../../src/learn/quality/render.ts";
import { baselineSnapshot, qualityReport, type QualityReport } from "../../src/learn/quality/report.ts";
import type { Dimension } from "../../src/learn/quality/tasks.ts";
import {
  readTaskSource,
  TASK_OUTCOMES_FILE,
  timestamp,
  utc,
  WORK_INVENTORY_FILE,
} from "../../src/learn/sources/task-outcomes.ts";
import { gitRepo, scratch, testContext, type TestContext } from "./helpers.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "quality-cohorts");
const FILES = [WORK_INVENTORY_FILE, TASK_OUTCOMES_FILE, QUALITY_EVENTS_FILE];
/** `baseline-v1.json` as frozen. A change of definition is a new file and a new version, never a new digest here. */
const FROZEN = "e6469187cc0f4316c5faebd7df718071399ab5f10a826b8352a8e556a75a2533";
const AS_OF = Date.parse("2026-12-20T00:00:00Z");
const DAYS = { from: "2026-11-02", to: "2026-11-30" };
const Q = (n: number | string) => `agent-os:linear:Q-${n}`;

type Line = Record<string, JsonValue | undefined>;
type Edit = (row: Line, file: string) => Line[];

/** An install that has run the runtime and holds no record yet. */
function install(): TestContext {
  const ctx = testContext();
  mkdirSync(ctx.config.runtimeDir, { recursive: true });
  if (sessionKey(ctx.config, "probe") === null) throw new Error("the install has a salt");
  return ctx;
}

/** The records of `fixture` in place of any the install had, each line passed through `edit`. */
function load(ctx: TestContext, fixture: string, edit: Edit = (row) => [row]): TestContext {
  for (const file of FILES) {
    const rows = readJsonl<Line>(join(FIXTURES, fixture, file)).flatMap((row) => edit(row, file));
    writeFileSync(join(ctx.config.runtimeDir, file), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  }
  return ctx;
}

const loaded = (edit?: Edit) => load(install(), "control", edit);

function coverageOfRecordedMerges(row: Line): Line[] {
  return [
    { ...row, since: "2026-11-02T15:00:00Z", until: "2026-11-02T22:00:00Z" },
    { ...row, since: "2026-11-03T14:00:00Z", until: "2026-11-04T21:00:00Z" },
    { ...row, since: "2026-11-11T14:00:00Z", until: "2026-11-11T17:00:00Z" },
  ];
}

function append(ctx: TestContext, file: string, ...rows: Line[]): void {
  appendFileSync(join(ctx.config.runtimeDir, file), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
}

interface Asked {
  asOf?: number;
  by?: Dimension[];
  others?: TestContext[];
  from?: string;
  to?: string;
}

function quality(ctx: TestContext, { asOf = AS_OF, by = ["work_class"], others = [], ...days }: Asked = {}) {
  const installs = { config: ctx.config, others: others.map(({ config }) => config) };
  const report = qualityReport(installs, { workspace: "agent-os", asOf, by, ...DAYS, ...days });
  if (report === null) throw new Error("the days asked for are over");
  return report;
}

const parts = ({ numerator, denominator, value, lower_bound, sample_size, missing }: Figure) => ({
  numerator,
  denominator,
  value,
  lower_bound,
  sample_size,
  missing,
});
/** A figure nothing is missing from. */
const whole = (numerator: number, denominator: number, value: number, sample_size = denominator) => ({
  numerator,
  denominator,
  value,
  lower_bound: null,
  sample_size,
  missing: 0,
});

const without =
  (...ids: string[]): Edit =>
  (row, file) =>
    file !== WORK_INVENTORY_FILE && ids.some((id) => id === row.task_id) ? [] : [row];
const strata = (first: number) =>
  [first, 9999 - first].map((listed, i) => ({
    repository: "app",
    work_class: "feature",
    risk: String(i),
    listed,
    verified: listed,
    integrated: listed,
    no_outcome: 0,
  }));

const kinds = (report: QualityReport) => report.reconciliation.differences.map(({ kind }) => kind);
const parsed = (report: QualityReport) => {
  const found = parseReport(JSON.stringify(report));
  if (found === null) throw new Error("a report reads back");
  return found;
};

/** The name a report of this install gives fixture task `n`. */
function reported(ctx: TestContext, n: number): string {
  const name = reportKey(ctx.config, taskKey(ctx.config, Q(n)) ?? "");
  if (name === null) throw new Error("the install has a salt");
  return name;
}

const check = (sha: string) => ({
  verifier: "ci:check",
  tested_sha: sha,
  acceptance_version: "1",
  receipt_ref: "run/x",
});

const incidence = (from: QualityReport) => from.cohorts.map(({ measures }) => measures.defect_incidence.numerator);

const reasons = (comparison: ReturnType<typeof compareReports>) =>
  comparison.blocks.map(({ reason, arm }) => `${arm}:${reason}`);

const snapshot = (ctx: TestContext, at: string, start?: string) => {
  const installs = { config: ctx.config, others: [] };
  const found = baselineSnapshot(installs, { workspace: "agent-os", asOf: Date.parse(at), start });
  if ("error" in found) throw new Error(found.error);
  return found;
};

/** Every second line, from the first or from the second. */
const half = (rest: number): Edit => {
  let n = 0;
  return (row) => (n++ % 2 === rest ? [row] : []);
};

describe("every measure, recomputed from the frozen records", () => {
  const report = quality(loaded());
  const { total } = report;

  test("volume counts each task once, on the local day it was first accepted", () => {
    expect(parts(total.verified_volume)).toEqual(whole(5, 28, 0.1786));
    expect(parts(total.integrated_volume)).toEqual(whole(4, 28, 0.1429));
    expect(total.verified_volume.corrective).toBe(1);
    expect(total.days).toHaveLength(28);
    const busy = total.days.filter(({ verified, integrated }) => verified !== 0 || integrated !== 0);
    expect(busy).toEqual([
      { day: "2026-11-02", verified: 1, integrated: 1 },
      { day: "2026-11-03", verified: 1, integrated: 0 },
      { day: "2026-11-04", verified: 0, integrated: 1 },
      { day: "2026-11-06", verified: 1, integrated: 1 },
      // One of the two was verified at 04:30 UTC the next day.
      { day: "2026-11-11", verified: 2, integrated: 1 },
    ]);
    expect(total.backlog).toEqual({ tasks: 1, median_hours: 907.5, p95_hours: 907.5, max_hours: 907.5, unknown: 0 });
  });

  test("defects, first-pass acceptance, rework and evidence coverage", () => {
    expect(parts(total.defect_incidence)).toEqual(whole(1, 4, 0.25));
    expect(total.defect_incidence.incidents).toEqual({
      total: 1,
      by_severity: { P0: 0, P1: 1, P2: 0, P3: 0, unrated: 0 },
      production: 0,
    });
    expect(total.defect_incidence.affected_by_severity?.P1).toBe(1);
    expect(parts(total.first_pass)).toEqual({ ...whole(4, 6, 0.6667), missing: 1 });
    expect(parts(total.rework)).toEqual(whole(1, 7, 0.1429));
    expect(total.rework.scope_changes).toBe(1);
    expect(parts(total.evidence_coverage)).toEqual(whole(7, 7, 1));
  });

  test("attention, efficiency and latency", () => {
    expect(parts(total.attention)).toEqual(whole(70, 5, 14, 7));
    // Only Q-1's record states either, so neither sum is of all seven tasks.
    expect(total.attention.decisions).toEqual({ value: null, lower_bound: 1, sample_size: 1, missing: 6 });
    expect(total.attention.wait_minutes).toEqual({ value: null, lower_bound: 5, sample_size: 1, missing: 6 });
    expect(parts(total.efficiency.tokens)).toEqual(whole(13_300, 5, 2660, 7));
    expect(parts(total.efficiency.judge_calls)).toEqual(whole(13, 5, 2.6, 7));
    expect(parts(total.efficiency.cost_usd)).toEqual(whole(5.7, 5, 1.14, 7));
    expect(parts(total.latency)).toEqual(whole(5, 5, 4));
    expect(total.latency.p95).toBe(28);
    expect(total.latency.outstanding).toEqual({
      tasks: 1,
      median_hours: 720,
      p95_hours: 720,
      max_hours: 720,
      aged_from_start: 0,
    });
  });

  test("every figure carries its window and its sources", () => {
    const window = { from: "2026-11-02T06:00:00.000Z", to: "2026-11-30T06:00:00.000Z" };
    const { efficiency } = total;
    for (const figure of [
      total.verified_volume,
      total.integrated_volume,
      total.defect_incidence,
      total.first_pass,
      total.rework,
      total.evidence_coverage,
      total.attention,
      efficiency.tokens,
      efficiency.judge_calls,
      efficiency.cost_usd,
      total.latency,
    ]) {
      expect(figure.window).toEqual(window);
      expect(figure.source.length).toBeGreaterThan(0);
      expect(figure.unit).not.toBe("");
    }
  });

  test("the denominators reconcile by task, attempt and revision", () => {
    expect(report.reconciliation).toEqual({
      completeness: { state: "known", reason: null, through: "2026-12-15T06:00:00.000Z" },
      tasks: {
        listed: 7,
        observed: 7,
        with_outcome: 7,
        with_every_field: 7,
        not_listed: 0,
        not_listed_verified: 0,
      },
      attempts: { listed: 8, observed: 8, matched: 8, tasks_without_listed: 0 },
      revisions: { accepted: 6, submitted: 9, evaluated: 8, tasks_without_submitted: 0 },
      differences: [],
    });
    expect(report.not_counted.excluded).toEqual({ duplicate: 1 });
  });

  test("cohorts split the same tasks, and never count one twice", () => {
    const byClass = report.cohorts.map(({ labels, measures }) => [
      labels.work_class,
      measures.tasks,
      measures.verified_volume.numerator,
      measures.defect_incidence.numerator,
    ]);
    expect(byClass).toEqual([
      ["bugfix", 3, 3, 1],
      ["feature", 4, 2, 0],
    ]);
    const all = quality(loaded(), { by: ["repository", "work_class", "risk", "agentkit_version", "runtime", "model"] });
    expect(all.cohorts.reduce((sum, { measures }) => sum + (measures.tasks ?? 0), 0)).toBe(7);
    expect(all.cohorts[0]?.labels).toMatchObject({ agentkit_version: "0.1.215", runtime: "orca", model: "model-a" });
  });

  test("the Agent OS view has the members and the meaning of its quality/cohorts route", () => {
    expect(report.agent_os).toEqual({
      from: "2026-11-02T06:00:00.000Z",
      to: "2026-11-30T06:00:00.000Z",
      completeness: "complete",
      unlinkedSessions: 0,
      cohorts: [
        { workClass: "bugfix", tasks: 3, verified: 3, merged: 2 },
        { workClass: "feature", tasks: 4, verified: 2, merged: 2 },
      ],
    });
  });

  test("two installs holding the same records, or halves of them, give the same figures", () => {
    const again = quality(loaded(), { others: [loaded()] });
    expect(again.total).toEqual(total);
    const split = quality(loaded(half(0)), { others: [loaded(half(1))] });
    expect(split.total).toEqual(total);
  });
});

describe("unknown stays unknown", () => {
  test("no record at all gives no figure, and no zero", () => {
    const { total, reconciliation } = quality(install());
    expect(reconciliation.completeness).toMatchObject({ state: "unknown", reason: "work inventory absent" });
    const { efficiency } = total;
    for (const figure of [
      total.verified_volume,
      total.integrated_volume,
      total.defect_incidence,
      total.first_pass,
      total.rework,
      total.evidence_coverage,
      total.attention,
      efficiency.tokens,
      efficiency.cost_usd,
      total.latency,
    ])
      expect(figure.value).toBeNull();
    expect([total.verified_volume.numerator, total.integrated_volume.numerator]).toEqual([null, null]);
    expect(total.days.every(({ verified, integrated }) => verified === null && integrated === null)).toBe(true);
    const counts = [
      total.tasks,
      total.backlog.tasks,
      total.latency.outstanding.tasks,
      total.defect_incidence.incidents.total,
      total.integrated_volume.unaccepted,
      total.rework.scope_changes,
      total.attention.decisions.value,
    ];
    expect(counts).toEqual(counts.map(() => null));
  });

  test("without the list of work, a day nothing was verified on is unknown however well it was watched", () => {
    const { total } = quality(loaded((row, file) => (file === WORK_INVENTORY_FILE ? [] : [row])));
    expect(total.verified_volume).toMatchObject({ numerator: null, value: null, missing: 28 });
    expect(total.days[0]).toEqual({ day: "2026-11-02", verified: null, integrated: null });
  });

  test("with nobody vouching that every event was written, silence bounds a figure and decides none", () => {
    const { total } = quality(loaded((row) => (row.record === "coverage" && row.of !== undefined ? [] : [row])));
    expect(parts(total.verified_volume)).toEqual({
      numerator: null,
      denominator: 28,
      value: null,
      lower_bound: null,
      sample_size: 0,
      missing: 28,
    });
    expect(total.days[1]).toEqual({ day: "2026-11-03", verified: null, integrated: null });
    expect(parts(total.defect_incidence)).toMatchObject({
      numerator: null,
      denominator: 0,
      value: null,
      lower_bound: null,
      missing: 4,
    });
    expect(parts(total.rework)).toMatchObject({ numerator: 1, value: null, missing: 6 });
    expect(total.backlog).toMatchObject({ tasks: null, unknown: 5 });
  });

  test("a stretch of days nobody vouches for is unknown by itself", () => {
    const { total } = quality(
      loaded((row) => (row.of === "outcomes" ? [{ ...row, until: "2026-11-28T06:00:00Z" }] : [row])),
    );
    expect(total.days.slice(-3).map(({ verified }) => verified)).toEqual([0, null, null]);
    expect(total.verified_volume).toMatchObject({ value: null, missing: 2, sample_size: 26 });
  });

  test("time and spend nobody measured are missing, not free", () => {
    const { total } = quality(
      loaded((row) => {
        if (row.task_id !== Q(1)) return [row];
        if (row.record === "attention") return [];
        const { cost_usd: _, ...rest } = row;
        return [rest];
      }),
    );
    expect(parts(total.attention)).toMatchObject({ numerator: 60, value: null, lower_bound: 12, missing: 1 });
    expect(parts(total.efficiency.cost_usd)).toMatchObject({ numerator: 5.2, value: null, missing: 1 });
    expect(total.efficiency.tokens.value).toBe(2660);
  });

  test("a line that cannot be read may be the event silence denies, so nothing vouches for silence", () => {
    for (const [file, missing] of [
      [QUALITY_EVENTS_FILE, [28, 4]],
      [TASK_OUTCOMES_FILE, [28, 4]],
    ] as const) {
      const ctx = loaded();
      append(ctx, file, { v: 1, record: "torn" });
      const { verified_volume, defect_incidence } = quality(ctx).total;
      expect([verified_volume.missing, defect_incidence.missing]).toEqual([...missing]);
      expect(verified_volume.value).toBeNull();
    }
  });

  test("a share of a quota is no spend: the line is refused", () => {
    const ctx = loaded();
    const line = { v: 1, record: "usage", event_id: "u", task_id: Q(1), at: "2026-11-02T19:00:00Z" };
    append(ctx, QUALITY_EVENTS_FILE, { ...line, quota_percent: 12 }, { ...line, cost_usd: "12%" });
    const report = quality(ctx);
    expect(report.sources.quality_events.malformed).toBe(2);
    expect(report.total.efficiency.cost_usd).toMatchObject({
      numerator: 5.7,
      value: null,
      lower_bound: null,
      missing: 7,
    });
  });

  test("labels and risk classes nobody recorded group as unknown, and sessions that differ as mixed", () => {
    const ctx = loaded((row, file) => {
      if (row.task_id === Q(1) && row.record === "run") return [];
      if (row.task_id === Q(4) && file === WORK_INVENTORY_FILE && row.record === "task")
        return [{ ...row, risk: "spicy" }];
      if (row.task_id === Q(3) && row.record === "run" && row.attempt === 2) return [{ ...row, runtime: "hermes" }];
      return [row];
    });
    const report = quality(ctx, { by: ["runtime"] });
    expect(report.cohorts.map(({ labels, measures }) => [labels.runtime, measures.tasks])).toEqual([
      ["mixed", 1],
      ["orca", 5],
      ["unknown", 1],
    ]);
    expect(report.total.evidence_coverage).toMatchObject({ numerator: 5, value: 0.7143 });
    expect(report.total.evidence_coverage.missing_fields).toMatchObject({ runtime: 1, risk: 1, outcome: 0 });
  });
});

describe("what counts as accepted and integrated", () => {
  test("a claim, or evidence for an older head, adds no verified task (T08)", () => {
    const ctx = loaded();
    const [old, head] = ["1".repeat(40), "2".repeat(40)];
    const at = "2026-11-21T00:00:00Z";
    append(ctx, TASK_OUTCOMES_FILE, {
      v: 2,
      task_id: Q(7),
      state: "verified",
      at,
      head_sha: head,
      evidence: check(old),
    });
    expect(quality(ctx).total.verified_volume.numerator).toBe(5);
  });

  test("a later reopening leaves the day of first acceptance, and a second acceptance adds none", () => {
    const ctx = loaded();
    const sha = "a1".repeat(20);
    const line = { v: 2, task_id: Q(1), head_sha: sha };
    append(ctx, TASK_OUTCOMES_FILE, { ...line, state: "pending", at: "2026-11-15T12:00:00Z" });
    expect(quality(ctx).total.verified_volume.numerator).toBe(5);
    expect(quality(ctx).total.outcomes).toMatchObject({ verified: 4, pending: 1 });
    append(ctx, TASK_OUTCOMES_FILE, { ...line, state: "verified", at: "2026-11-16T12:00:00Z", evidence: check(sha) });
    expect(quality(ctx).total.days).toEqual(quality(loaded()).total.days);
  });

  test("a merge of another head is not of the accepted work", () => {
    const report = quality(
      loaded((row) =>
        row.record === "integration" && row.task_id === Q(1) ? [{ ...row, head_sha: "3".repeat(40) }] : [row],
      ),
    );
    expect(report.total.integrated_volume).toMatchObject({ numerator: 3, unaccepted: 1 });
    expect(report.total.defect_incidence.denominator).toBe(3);
    expect(kinds(report)).toEqual(["integrated-revision-not-accepted", "integration-not-matched"]);
  });

  test("a task is integrated when its last pull request is", () => {
    const report = quality(
      loaded((row) => (row.record === "integration" && row.task_id === Q(2) && row.change === "pr/2" ? [] : [row])),
    );
    expect(report.total.integrated_volume.numerator).toBe(3);
    expect(kinds(report)).toEqual(["partly-integrated"]);
  });
});

describe("reconciliation reports every difference", () => {
  test("lost telemetry, unlisted work and attempts nobody listed", () => {
    const ctx = loaded((row, file) => {
      if (row.record === "attempt" && row.task_id === Q(3) && row.attempt === 2) return [];
      if (row.record === "task" && row.task_id === Q(6)) return [];
      if (file !== WORK_INVENTORY_FILE && row.task_id === Q(4)) return [];
      if (row.record === "submission" && row.task_id === Q(1)) return [{ ...row, revision: "4".repeat(40) }];
      return [row];
    });
    const report = quality(ctx);
    const named = (n: number) => reported(ctx, n);
    expect(report.reconciliation.differences.map(({ kind, task, attempt }) => [kind, task, attempt])).toEqual([
      ["first-verdict-unknown", named(1), undefined],
      ["accepted-revision-not-submitted", named(1), undefined],
      ["accepted-revision-not-evaluated", named(1), undefined],
      ["evaluation-not-submitted", named(1), 1],
      ["submission-not-evaluated", named(1), 1],
      ["attempt-not-listed", named(3), 2],
      ["task-not-observed", named(4), undefined],
      ["attempt-not-observed", named(4), 1],
      ["task-not-listed", named(6), undefined],
    ]);
    expect(report.reconciliation.completeness).toMatchObject({
      state: "unknown",
      reason: "1 task(s) reported on that the work inventory does not list",
    });
    expect(report.total.evidence_coverage.value).toBeNull();
    expect(report.reconciliation.tasks).toMatchObject({ not_listed: 1, not_listed_verified: 1 });
  });

  test("an inventory that stops before the window does leaves completeness unknown", () => {
    const report = quality(
      loaded((row, file) =>
        row.record === "coverage" && file === WORK_INVENTORY_FILE ? [{ ...row, until: "2026-11-29T06:00:00Z" }] : [row],
      ),
    );
    expect(report.reconciliation.completeness).toMatchObject({ state: "unknown", through: null });
    expect(report.agent_os.completeness).toBe("unknown");
    expect(report.total.evidence_coverage).toMatchObject({ value: null, numerator: 7, denominator: 7 });
  });

  test("an exclusion the definition does not admit hides nothing", () => {
    const ctx = loaded();
    append(ctx, WORK_INVENTORY_FILE, { v: 1, record: "exclusion", task_id: Q(4), reason: "too-hard" });
    const report = quality(ctx);
    expect(report.total.tasks).toBe(7);
    expect(kinds(report)).toEqual(["exclusion-not-admitted"]);
  });
});

describe("T14: a defect on day 12 after integration", () => {
  const late = readJsonl<Line>(join(FIXTURES, "defect-day-12.jsonl"));
  const before = quality(loaded());

  function after(...rows: Line[]) {
    const ctx = loaded();
    append(ctx, QUALITY_EVENTS_FILE, ...rows);
    return { ctx, report: quality(ctx) };
  }

  test("updates the original cohort once and flags the unlisted repair", () => {
    const { ctx, report } = after(...late);
    expect(parts(report.total.defect_incidence)).toMatchObject({ numerator: 2, denominator: 4, value: null });
    expect(report.reconciliation.completeness.state).toBe("unknown");
    expect(kinds(report)).toEqual(["task-not-listed"]);
    expect(report.total.defect_incidence.incidents).toEqual({
      total: 2,
      by_severity: { P0: 1, P1: 1, P2: 0, P3: 0, unrated: 0 },
      production: 1,
    });
    const named = (n: number) => reported(ctx, n);
    expect(report.defects.find(({ severity }) => severity === "P0")).toMatchObject({
      task: named(2),
      severity: "P0",
      days_after_merge: 12,
      corrective_tasks: [],
    });
    expect([incidence(before), incidence(report)]).toEqual([
      [1, 0],
      [1, 1],
    ]);
    append(ctx, WORK_INVENTORY_FILE, { v: 1, record: "task", task_id: Q(9), started_at: "2026-11-18T11:00:00Z" });
    const listed = quality(ctx);
    expect(listed.defects.find(({ severity }) => severity === "P0")?.corrective_tasks).toEqual([named(9)]);
    expect(parts(listed.total.defect_incidence)).toEqual(whole(2, 4, 0.5));
    expect(listed.total.days).toEqual(before.total.days);
    expect(listed.total.verified_volume).toEqual(before.total.verified_volume);
  });

  test("is idempotent: delivered again, in any order or by a second install, it changes nothing", () => {
    const { ctx, report } = after(...late);
    append(ctx, QUALITY_EVENTS_FILE, ...late);
    expect(quality(ctx)).toEqual(report);
    expect(after(...late.toReversed()).report.total).toEqual(report.total);
    const second = install();
    append(second, QUALITY_EVENTS_FILE, ...late);
    expect(quality(ctx, { others: [second] }).total).toEqual(report.total);
  });

  test("counts from day 0 up to, and not including, day 14", () => {
    const ends = ["2026-11-18T19:59:59Z", "2026-11-18T20:00:00Z"].map((found_at) => {
      const { defect_incidence: defects } = after(...late.map((row) => ({ ...row, found_at, at: found_at }))).report
        .total;
      return [defects.numerator, defects.left_out?.after_horizon];
    });
    expect(ends).toEqual([
      [2, 0],
      [1, 1],
    ]);
  });

  test("is not in the rate while unconfirmed, dismissed or unattributed", () => {
    for (const [change, where, missing] of [
      [{ status: "reported" }, "unconfirmed", 1],
      [{ attributable: undefined }, "unattributed", 1],
      [{ status: "dismissed" }, "dismissed", 0],
      [{ attributable: false }, "unattributed", 0],
    ] as const) {
      const { defect_incidence: defects } = after(
        ...late.map((row) => ({ ...row, ...change, corrective_task_ids: undefined })),
      ).report.total;
      // One still to be decided leaves the rate open; one decided against the task's fault does not.
      expect(defects).toMatchObject({ numerator: 1, missing, value: missing === 0 ? 0.25 : null });
      expect(defects.left_out?.[where]).toBe(1);
    }
  });

  test("before the task is mature it shows as immature, and in no rate", () => {
    const ctx = loaded();
    append(ctx, QUALITY_EVENTS_FILE, ...late);
    const report = quality(ctx, { asOf: Date.parse("2026-11-17T12:00:00Z") });
    expect(report.defects).toEqual([]);
    const { defect_incidence: defects } = report.total;
    expect(defects).toMatchObject({ numerator: 0, denominator: 1, immature: { tasks: 3, affected: 2 } });
  });

  test("two contents under one event id count as neither", () => {
    const [first] = late;
    const { report } = after({ ...first }, { ...first, severity: "P3" });
    expect(report.sources.quality_events.conflicting).toBe(1);
    expect(report.total.defect_incidence).toMatchObject({ numerator: null, missing: 4, value: null });
  });
});

describe("T11: a candidate that looks better for what it leaves out", () => {
  const ctx = loaded();
  const control = parsed(quality(ctx));
  const candidate = (fixture: string, edit?: Edit) =>
    compareReports(control, parsed(quality(load(ctx, fixture, edit))));

  test("the same work, fully reported, is evaluable and not thereby approved", () => {
    expect(candidate("control")).toMatchObject({ promotion: "evaluable", blocks: [] });
  });

  test("only easier tasks: the imbalance is exposed and promotion is blocked", () => {
    const asOf = Date.parse("2026-12-19T06:00:00Z");
    const comparison = compareReports(
      parsed(quality(load(ctx, "control"), { asOf })),
      parsed(quality(load(ctx, "candidate-easier"), { asOf })),
    );
    expect(comparison.promotion).toBe("blocked");
    expect(comparison.mix_distance).toEqual({ listed: 0.5714, verified: 0.6, integrated: 0.5, max: 0.1 });
    expect(reasons(comparison)).toEqual([
      "both:task-mix-differs",
      "both:delivered-mix-differs",
      "both:integrated-mix-differs",
    ]);
    expect(comparison.strata).toHaveLength(4);
  });

  test("the same tasks with only the easier ones finished", () => {
    const comparison = candidate("control", (row) => {
      if (row.task_id !== Q(3) && row.task_id !== Q(5)) return [row];
      return row.state === "verified" ? [{ ...row, state: "failed", evidence: undefined }] : [row];
    });
    expect(comparison.mix_distance).toMatchObject({ listed: 0, verified: 0.4 });
    expect(reasons(comparison)).toContain("both:delivered-mix-differs");
  });

  test("a failed task whose telemetry is lost is missed by the inventory's count, and blocks", () => {
    const report = quality(load(ctx, "control", without(Q(4))));
    const comparison = compareReports(control, parsed(report));
    const { total } = report;
    expect(total.outcomes).toMatchObject({ missing: 1, failed: 0 });
    expect(total.first_pass).toMatchObject({ numerator: 4, denominator: 5, missing: 2, submission_unrecorded: 1 });
    expect(total.rework).toMatchObject({
      numerator: 1,
      denominator: 6,
      value: null,
      lower_bound: null,
      missing: 1,
      scope_changes: 1,
    });
    expect(total.evidence_coverage).toMatchObject({ numerator: 6, denominator: 7, missing: 1 });
    expect(total.latency.outstanding.tasks).toBeNull();
    for (const figure of [total.attention, ...Object.values(total.efficiency)])
      expect(figure).toMatchObject({ sample_size: 6, missing: 1, value: null, lower_bound: null });
    expect(comparison.promotion).toBe("blocked");
    expect(reasons(comparison)).toEqual(["candidate:incomplete-evidence", "candidate:outcomes-missing"]);
    const lost = comparison.strata.find(({ risk }) => risk === "high");
    expect(lost).toMatchObject({ control: { no_outcome: 0 }, candidate: { listed: 1, no_outcome: 1 } });
  });

  test("a failed task dropped from the inventory too is missed once anything mentions it", () => {
    const comparison = candidate("control", (row) => (row.record === "task" && row.task_id === Q(4) ? [] : [row]));
    expect(reasons(comparison)).toContain("candidate:incomplete-inventory");
  });

  test("the command prints the reasons and exits 1", async () => {
    const dir = scratch();
    const [a, b] = [join(dir, "control.json"), join(dir, "candidate.json")];
    writeFileSync(a, JSON.stringify(quality(load(ctx, "control"))));
    writeFileSync(b, JSON.stringify(quality(load(ctx, "candidate-easier"))));
    const argv = ["stats", "quality-compare", "--control", a, "--candidate"];
    const blocked = await learn(ctx, [...argv, b]);
    expect(blocked.code).toBe(1);
    expect(blocked.out).toContain("promotion: blocked");
    expect((await learn(ctx, [...argv, a])).code).toBe(0);
    writeFileSync(b, "{}");
    expect((await learn(ctx, [...argv, b])).code).toBe(2);
  });
});

async function learn(ctx: TestContext, argv: readonly string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
  const code = await runLearn(argv, { cwd: ctx.cwd, io, env: ctx.env, judge: ctx.judge });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("the baseline", () => {
  test("the frozen definition does not change under its version", () => {
    expect(DEFINITION_REF).toEqual({ id: "ak-quality-baseline", version: 1, sha256: FROZEN });
    expect(DEFINITION).toMatchObject({ window_days: 28, timezone: "America/Mexico_City", event_storage: "UTC" });
  });

  test("starts with the first task collected, and never without one", () => {
    expect(snapshot(install(), "2026-12-20T00:00:00Z")).toMatchObject({
      started_at: null,
      period: "not-started",
      report: null,
    });
    const listedOnly = loaded((row, file) => (file === WORK_INVENTORY_FILE || row.of !== undefined ? [row] : []));
    expect(snapshot(listedOnly, "2026-12-20T00:00:00Z").started_at).toBeNull();
    expect(snapshot(loaded(), "2026-12-20T00:00:00Z")).toMatchObject({
      started_at: "2026-11-02T15:10:00.000Z",
      first_day: "2026-11-02",
      end_day: "2026-11-30",
      matures_at: "2026-12-14T06:00:00.000Z",
      period: "ended",
      days_counted: 28,
      agentkit_versions: ["0.1.215"],
      gaps: [],
    });
  });

  test("counts whole days only, then waits for the merged work to mature", () => {
    const ctx = loaded();
    expect(snapshot(ctx, "2026-11-02T20:00:00Z")).toMatchObject({ period: "collecting", days_counted: 0 });
    expect(snapshot(ctx, "2026-11-05T05:59:00Z").days_counted).toBe(2);
    expect(snapshot(ctx, "2026-11-05T06:00:00Z").days_counted).toBe(3);
    expect(snapshot(ctx, "2026-12-01T00:00:00Z")).toMatchObject({ period: "maturing", days_counted: 28 });
  });

  test("cannot be dated before the records, and says when the policy changed", () => {
    const ctx = loaded((row) =>
      row.record === "run" && row.task_id === Q(7) ? [{ ...row, agentkit_version: "0.1.216" }] : [row],
    );
    const installs = { config: ctx.config, others: [] };
    expect(baselineSnapshot(installs, { workspace: "agent-os", asOf: AS_OF, start: "2026-11-01" })).toEqual({
      error: "nothing was collected on 2026-11-01; the records start 2026-11-02",
    });
    expect(snapshot(ctx, "2026-12-20T00:00:00Z").gaps).toEqual([
      "the policy changed: AgentKit versions 0.1.215, 0.1.216",
    ]);
  });

  test("calendar days follow the clock in Mexico City, across its old clock changes too", () => {
    expect(dayOf(Date.parse("2026-11-12T05:59:59Z"))).toBe("2026-11-11");
    expect(startOfDay("2026-11-12")).toBe(Date.parse("2026-11-12T06:00:00Z"));
    expect(startOfDay("2022-04-04")).toBe(Date.parse("2022-04-04T05:00:00Z"));
    expect(startOfDay("2026-02-30")).toBeNull();
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });
});

describe("isolation and the commands", () => {
  const SECRETS = [
    "agent-os",
    "linear",
    "Q-1",
    "D-1",
    "example/app",
    "example/private",
    "other",
    "pr/1",
    "seat-1",
    "a1a1a1",
  ];

  test("another workspace adds nothing, and no id, repository, revision or evaluator is printed", async () => {
    const ctx = loaded();
    const alone = loaded((row) => (row.task_id === "other:linear:Q-1" ? [] : [row]));
    expect(quality(ctx).total).toEqual(quality(alone).total);
    for (const json of [[], ["--json"]]) {
      const argv = ["--workspace", "agent-os", "--as-of", "2026-12-20T00:00:00Z", ...json];
      const reports = [
        await learn(ctx, ["stats", "quality", ...argv, "--from", DAYS.from, "--to", DAYS.to]),
        await learn(ctx, ["stats", "baseline", ...argv]),
      ];
      for (const { code, out, err } of reports) {
        expect([code, err]).toEqual([0, ""]);
        for (const secret of SECRETS) expect(out).not.toContain(secret);
        expect(out).not.toContain(ctx.config.runtimeDir);
      }
    }
  });

  test("a label shaped like a credential is refused with its line", () => {
    const ctx = loaded();
    const model = `ghp_${"a1B2".repeat(9)}`;
    append(ctx, QUALITY_EVENTS_FILE, {
      v: 1,
      record: "run",
      event_id: "leak",
      task_id: Q(1),
      at: "2026-11-02T15:20:00Z",
      model,
    });
    const report = quality(ctx, { by: ["model"] });
    expect(report.sources.quality_events.malformed).toBe(1);
    expect(JSON.stringify(report)).not.toContain(model);
  });

  test("the commands write nothing", async () => {
    const ctx = loaded();
    const state = () => readdirSync(ctx.config.configDir, { recursive: true }).map(String).toSorted();
    const before = state();
    await learn(ctx, ["stats", "quality", "--workspace", "agent-os"]);
    await learn(ctx, ["stats", "baseline", "--workspace", "agent-os"]);
    expect(state()).toEqual(before);
  });

  test("sessions without a task are counted apart", () => {
    const ctx = loaded();
    const root = gitRepo(join(scratch(), "app"));
    registerRoot(ctx.config, root);
    const ledger = ensureMemoryLedger(memoryDir(ctx.config, root));
    mkdirSync(join(ledger.dir, "raw"), { recursive: true });
    const start = { sid: "s-1", task: null, ts: "2026-11-10T12:00:00Z" };
    const named = { sid: "s-2", task: "feedfeedfeedfeed", ts: "2026-11-10T12:00:00Z" };
    writeFileSync(
      join(memoryDir(ctx.config, root), OUTCOMES_FILE),
      [start, start, named].map((row) => `${JSON.stringify(row)}\n`).join(""),
    );
    const report = quality(ctx);
    expect(report.not_counted).toMatchObject({ unlinked_sessions: 1, unplaced_tasks: 1 });
    expect(report.agent_os.unlinkedSessions).toBe(1);
  });

  test("bad arguments are refused with the usage", async () => {
    const ctx = loaded();
    for (const argv of [
      ["quality"],
      ["quality", "--workspace", "a:b"],
      ["quality", "--workspace", "agent-os", "--by", "mood"],
      ["quality", "--workspace", "agent-os", "--from", "yesterday"],
      ["quality", "--workspace", "agent-os", "--as-of", "2999-01-01T00:00:00Z"],
      ["baseline", "--workspace"],
      ["quality-compare", "--control", "x"],
    ]) {
      const { code, err } = await learn(ctx, ["stats", ...argv]);
      expect(code).toBe(2);
      expect(err).toContain("usage: ak learn stats");
    }
  });
});

describe("quality evidence boundaries", () => {
  test("a reopened head without a check is absent from integrated volume and defect exposure", () => {
    const head_sha = "b".repeat(40);
    const ctx = loaded((row) => (row.event_id === "e-4" ? [{ ...row, head_sha }] : [row]));
    append(ctx, TASK_OUTCOMES_FILE, { v: 2, task_id: Q(1), state: "pending", at: "2026-11-02T20:00:00Z", head_sha });
    const report = quality(ctx);
    expect(report.total.integrated_volume).toMatchObject({ numerator: 3, unaccepted: 1 });
    expect(report.total.defect_incidence.denominator).toBe(3);
    expect(report.reconciliation.revisions.accepted).toBe(6);
    expect(kinds(report)).toEqual(["integrated-revision-not-accepted"]);
  });

  test("missing merge coverage blocks both baseline and comparison even with three mature merges", () => {
    const ctx = loaded((row) => {
      if (row.of === "integrations") return coverageOfRecordedMerges(row);
      return row.event_id === "e-23" ? [] : [row];
    });
    const report = quality(ctx);
    expect(report.total.defect_incidence).toMatchObject({ denominator: 3, value: null, lower_bound: null });
    expect(snapshot(ctx, new Date(AS_OF).toISOString()).gaps).toContain(
      "28 day(s) without complete integration coverage",
    );
    const saved = parsed(report);
    expect(reasons(compareReports(saved, saved))).toContain("candidate:integrations-not-vouched-for");
  });

  test("future retries and task id reuse leave a historical report unchanged", () => {
    const ctx = loaded();
    const before = quality(ctx);
    const future = { v: 1, started_at: "2026-12-21T12:00:00Z" };
    append(
      ctx,
      WORK_INVENTORY_FILE,
      { ...future, task_id: Q(2), record: "attempt", attempt: 2 },
      { ...future, task_id: Q(1), record: "task" },
    );
    expect(quality(ctx)).toEqual(before);
  });

  test("a retry cannot supply a missing first verdict and a sibling change cannot pass another head", () => {
    const retry = quality(loaded((row) => (row.event_id === "e-19" ? [] : [row])));
    expect(retry.total.first_pass).toMatchObject({ numerator: 4, denominator: 5, missing: 2 });
    const report = quality(
      loaded((row) => {
        if (row.event_id === "e-19") return [];
        return row.event_id === "e-11" ? [{ ...row, change: "pr/1" }] : [row];
      }),
    );
    expect(report.total.first_pass).toMatchObject({ numerator: 3, denominator: 4, missing: 3 });
    expect(kinds(report)).toEqual([
      // Q-2: the verdict on pr/2 is filed under pr/1.
      "first-verdict-unknown",
      "accepted-revision-not-evaluated",
      "evaluation-not-submitted",
      "submission-not-evaluated",
      // Q-3: the failed evaluation is gone.
      "first-verdict-unknown",
      "submission-not-evaluated",
      "failed-revision-not-evaluated",
    ]);
  });

  test("a foreign repair supplies no link and unknown production status gives no count", () => {
    const report = quality(
      loaded((row) =>
        row.event_id === "e-25"
          ? [{ ...row, corrective_task_ids: ["other:linear:Q-1"], production: undefined }]
          : [row],
      ),
    );
    expect(report.defects[0]?.corrective_tasks).toEqual([]);
    expect(report.total.verified_volume.corrective).toBe(0);
    expect(report.total.defect_incidence.incidents.production).toBeNull();
    expect(report.reconciliation.completeness.state).toBe("known");
  });

  test("usage alone starts collection, an earlier silent listing and an empty requested day cannot", () => {
    const ctx = loaded((row, file) =>
      row.task_id === Q(1) && file !== WORK_INVENTORY_FILE && row.record !== "usage" ? [] : [row],
    );
    append(ctx, WORK_INVENTORY_FILE, { v: 1, record: "task", task_id: Q(9), started_at: "2026-11-02T12:00:00Z" });
    expect(snapshot(ctx, new Date(AS_OF).toISOString()).started_at).toBe("2026-11-02T15:10:00.000Z");
    expect(
      baselineSnapshot({ config: ctx.config, others: [] }, { workspace: "agent-os", asOf: AS_OF, start: "2026-11-04" }),
    ).toHaveProperty("error");
  });

  test("coverage ending in November cannot establish December backlog or returns", () => {
    const { total } = quality(
      loaded((row) =>
        row.of === "integrations" || row.of === "returns" ? [{ ...row, until: "2026-11-30T06:00:00Z" }] : [row],
      ),
    );
    expect(total.backlog).toMatchObject({ tasks: null, unknown: 1 });
    expect(total.rework).toMatchObject({ value: null, missing: 6 });
  });

  test("a missing submission can dilute rework, so the observed ratio is no lower bound", () => {
    const report = quality(loaded((row) => (row.event_id === "e-2" ? [] : [row])));
    expect(report.total.rework).toMatchObject({ numerator: 1, denominator: 6, value: null, lower_bound: null });
  });

  test("a run missing labels leaves the baseline ineligible after serialization", () => {
    const ctx = loaded((row) =>
      row.event_id === "e-17"
        ? [{ ...row, agentkit_version: undefined, runtime: undefined, harness: undefined, model: undefined }]
        : [row],
    );
    const baseline = snapshot(ctx, new Date(AS_OF).toISOString());
    expect(baseline.report?.total.evidence_coverage.missing_fields).toMatchObject({
      agentkit_version: 1,
      runtime: 1,
      harness: 1,
      model: 1,
    });
    expect(baseline.agentkit_versions).toContain("unknown");
    expect(parseReport(JSON.stringify({ ...baseline, schema: "other" }))).toBeNull();
    const saved = parseReport(JSON.stringify(baseline));
    if (saved === null) throw new Error("expected a saved baseline");
    expect(reasons(compareReports(saved, saved))).toContain("control:baseline-ineligible");
  });

  test("an unfinished baseline cannot be evaluated even with mature recorded integrations", () => {
    const baseline = snapshot(loaded(), "2026-12-01T00:00:00Z");
    const saved = parseReport(JSON.stringify(baseline));
    if (saved === null) throw new Error("expected a saved baseline");
    expect(reasons(compareReports(saved, saved))).toEqual([
      "control:baseline-ineligible",
      "candidate:baseline-ineligible",
    ]);
  });

  test("display rounding cannot admit coverage below 98% or a mix shift above 10%", () => {
    const control = parsed(quality(loaded()));
    const candidate = structuredClone(control);
    candidate.total.evidence_coverage = { numerator: 489, denominator: 499, value: 0.98 };
    control.strata = strata(5000);
    candidate.strata = strata(4000);
    expect(reasons(compareReports(control, candidate))).toEqual([
      "both:task-mix-differs",
      "both:delivered-mix-differs",
      "both:integrated-mix-differs",
      "candidate:incomplete-evidence",
    ]);
  });
});

describe("evidence at the time of the work", () => {
  test("a check must stand when the head merges, even if the same head passes later", () => {
    const ctx = loaded();
    const head_sha = "a1".repeat(20);
    const task = { v: 2, task_id: Q(1), head_sha };
    append(
      ctx,
      TASK_OUTCOMES_FILE,
      { ...task, state: "pending", at: "2026-11-02T20:00:00Z" },
      { ...task, state: "verified", at: "2026-11-02T22:00:00Z", evidence: check(head_sha) },
    );
    const report = quality(ctx);
    expect(report.total.verified_volume.numerator).toBe(5);
    expect(report.total.integrated_volume).toMatchObject({ numerator: 3, unaccepted: 1 });
    expect(kinds(report)).toEqual(["integrated-revision-not-accepted"]);
    const late = quality(loaded((row) => (row.event_id === "e-4" ? [{ ...row, at: "2026-11-02T18:59:00Z" }] : [row])));
    expect(late.total.defect_incidence.denominator).toBe(3);
  });

  test("an unidentified merged head leaves the defect denominator unresolved", () => {
    const ctx = loaded((row) => (row.event_id === "e-23" ? [{ ...row, head_sha: undefined }] : [row]));
    const report = quality(ctx);
    expect(report.total.defect_incidence).toMatchObject({ value: null, lower_bound: null });
    expect(report.total.integrated_volume.missing).toBe(1);
    expect(kinds(report)).toEqual(["integrated-revision-not-recorded"]);
    expect(snapshot(ctx, new Date(AS_OF).toISOString()).gaps).toContain(
      "1 day(s) without complete integration coverage",
    );
    const saved = parsed(report);
    expect(compareReports(saved, saved).promotion).toBe("blocked");
  });

  test("a backlog integration changes the integrated mix without changing starts", () => {
    const ctx = loaded();
    const control = parsed(quality(ctx));
    const task_id = Q(9);
    const head_sha = "9".repeat(40);
    append(ctx, WORK_INVENTORY_FILE, {
      v: 1,
      record: "task",
      task_id,
      started_at: "2026-10-31T10:00:00Z",
      repository: "example/app",
      work_class: "feature",
      risk: "medium",
    });
    append(ctx, TASK_OUTCOMES_FILE, {
      v: 2,
      task_id,
      state: "verified",
      head_sha,
      evidence: check(head_sha),
      at: "2026-10-31T13:00:00Z",
    });
    const event = { v: 1, task_id, attempt: 1, revision: head_sha };
    append(
      ctx,
      QUALITY_EVENTS_FILE,
      { ...event, record: "submission", event_id: "sent", at: "2026-10-31T12:00:00Z" },
      {
        ...event,
        record: "evaluation",
        event_id: "passed",
        at: "2026-10-31T13:00:00Z",
        evaluator: "seat-1",
        verdict: "passed",
      },
      { v: 1, record: "integration", event_id: "backlog", task_id, head_sha, at: "2026-11-03T12:00:00Z" },
    );
    const comparison = compareReports(control, parsed(quality(ctx)));
    expect(comparison.mix_distance).toMatchObject({ listed: 0, verified: 0, integrated: 0.2 });
    expect(reasons(comparison)).toEqual(["both:integrated-mix-differs"]);
  });

  test("a replacement repair list can clear both an unlisted reference and an earlier credit", () => {
    const ctx = loaded();
    const defect = {
      v: 1,
      record: "defect",
      task_id: Q(3),
      defect_id: "D-1",
      found_at: "2026-11-10T12:00:00Z",
      status: "confirmed",
    };
    append(
      ctx,
      QUALITY_EVENTS_FILE,
      { ...defect, event_id: "wrong", at: "2026-11-13T12:00:00Z", corrective_task_ids: [Q(9)] },
      { ...defect, event_id: "clear", at: "2026-11-14T12:00:00Z", corrective_task_ids: [] },
    );
    const report = quality(ctx);
    expect(report.reconciliation.completeness.state).toBe("known");
    expect(report.defects[0]?.corrective_tasks).toEqual([]);
    expect(report.total.verified_volume.corrective).toBe(0);
  });

  test("foreign and future malformed records do not invalidate local coverage", () => {
    const ctx = loaded();
    const future = "2026-12-22T12:00:00Z";
    const foreign = { task_id: "other:linear:Q-1" };
    append(
      ctx,
      QUALITY_EVENTS_FILE,
      { ...foreign, record: "run" },
      { v: 1, record: "run", task_id: Q(1), event_id: "future", at: future, model: `ghp_${"a1B2".repeat(9)}` },
    );
    append(ctx, TASK_OUTCOMES_FILE, foreign, { v: 2, task_id: Q(1), at: future });
    append(ctx, WORK_INVENTORY_FILE, foreign, { record: "attempt", task_id: Q(1), started_at: future });
    const report = quality(ctx);
    expect(report.reconciliation.completeness.state).toBe("known");
    expect(report.total.verified_volume.missing).toBe(0);
    expect(report.total.integrated_volume.missing).toBe(0);
  });

  test("a missing outcome can lower every per-verification rate", () => {
    const { attention, efficiency } = quality(
      loaded((row, file) =>
        row.task_id === Q(1) && (file === TASK_OUTCOMES_FILE || row.record === "attention") ? [] : [row],
      ),
    ).total;
    expect(attention).toMatchObject({ numerator: 60, denominator: 4 });
    for (const figure of [attention, ...Object.values(efficiency)])
      expect(figure).toMatchObject({ value: null, lower_bound: null, missing: 1 });
  });

  test("one missing retry leaves tokens, calls and cost partial", () => {
    const { efficiency } = quality(loaded((row) => (row.event_id === "e-28" ? [] : [row]))).total;
    expect(efficiency.tokens.numerator).toBe(10800);
    expect(efficiency.judge_calls.numerator).toBe(12);
    expect(efficiency.cost_usd.numerator).toBe(4.9);
    for (const figure of Object.values(efficiency)) expect(figure).toMatchObject({ missing: 1, value: null });
  });

  test("withdrawal cannot remove a failed attempt", () => {
    const ctx = loaded();
    append(ctx, WORK_INVENTORY_FILE, { v: 1, record: "exclusion", task_id: Q(4), reason: "withdrawn" });
    const report = quality(ctx);
    expect(report.total.outcomes?.failed).toBe(1);
    expect(report.reconciliation.attempts.listed).toBe(8);
    expect(reasons(compareReports(parsed(report), parsed(report)))).toContain("candidate:exclusion-not-admitted");
  });

  test("unlisted work is counted only on days with activity and verification", () => {
    const ctx = loaded();
    const task_id = Q(9);
    const head_sha = "9".repeat(40);
    append(
      ctx,
      TASK_OUTCOMES_FILE,
      { v: 2, task_id, at: "2026-10-31T12:00:00Z", state: "pending" },
      { v: 2, task_id, at: "2026-12-02T12:00:00Z", state: "verified", head_sha, evidence: check(head_sha) },
    );
    expect(quality(ctx).reconciliation.tasks.not_listed).toBe(0);
    append(ctx, QUALITY_EVENTS_FILE, { v: 1, record: "run", task_id, event_id: "middle", at: "2026-11-05T12:00:00Z" });
    expect(quality(ctx).reconciliation.tasks).toMatchObject({ not_listed: 1, not_listed_verified: 0 });
  });

  test("contiguous inventory spans cover the first task and the whole baseline", () => {
    const split = "2026-11-02T12:00:00Z";
    const ctx = loaded((row, file) =>
      file === WORK_INVENTORY_FILE && row.record === "coverage"
        ? [
            { ...row, since: split },
            { ...row, until: split },
          ]
        : [row],
    );
    const baseline = snapshot(ctx, new Date(AS_OF).toISOString());
    expect(baseline.first_day).toBe("2026-11-02");
    expect(baseline.report?.reconciliation.completeness.state).toBe("known");
  });
});

describe("quality populations and incomplete evidence", () => {
  test("verified mix follows acceptance dates across both window boundaries", () => {
    const ctx = loaded();
    const control = parsed(quality(ctx));
    const task_id = Q(9);
    const head_sha = "9".repeat(40);
    append(ctx, WORK_INVENTORY_FILE, {
      v: 1,
      record: "task",
      task_id,
      started_at: "2026-10-31T10:00:00Z",
      repository: "example/app",
      work_class: "feature",
      risk: "critical",
    });
    append(
      ctx,
      TASK_OUTCOMES_FILE,
      { v: 2, task_id, state: "verified", at: "2026-11-03T10:00:00Z", head_sha, evidence: check(head_sha) },
      { v: 2, task_id: Q(7), state: "verified", at: "2026-12-03T10:00:00Z", head_sha, evidence: check(head_sha) },
    );
    const report = quality(ctx);
    expect(report.strata.find((row) => row.risk === "critical")).toMatchObject({ listed: 0, verified: 1 });
    expect(report.strata.find((row) => row.work_class === "feature" && row.risk === "low")?.verified).toBe(2);
    expect(compareReports(control, parsed(report)).mix_distance).toMatchObject({
      listed: 0,
      verified: 0.1667,
      integrated: 0,
    });
  });

  test("a retry after an unrecorded submission cannot erase the corrective return or provide a first pass", () => {
    const { total } = quality(loaded((row) => (row.event_id === "e-18" ? [] : [row])));
    expect(total.first_pass).toMatchObject({ numerator: 4, denominator: 5, missing: 2, submission_unrecorded: 1 });
    expect(total.rework).toMatchObject({ numerator: 1, missing: 1, value: null, lower_bound: null });
  });

  test("an inventory attempt alone identifies unlisted work in its own workspace and window", () => {
    const ctx = loaded((row) => (row.task_id === Q(4) && row.record !== "attempt" ? [] : [row]));
    const attempt = { v: 1, record: "attempt", attempt: 1 };
    append(
      ctx,
      WORK_INVENTORY_FILE,
      { ...attempt, task_id: "other:linear:Q-10", started_at: "2026-11-05T10:00:00Z" },
      { ...attempt, task_id: Q(11), started_at: "2026-10-05T10:00:00Z" },
    );
    const report = quality(ctx);
    expect(report.reconciliation.differences).toEqual([
      { dimension: "task", kind: "task-not-listed", task: reported(ctx, 4) },
    ]);
    expect(report.reconciliation.completeness.state).toBe("unknown");
    expect(report.reconciliation.tasks.not_listed).toBe(1);
  });

  test("a missing retry run leaves its labels and baseline policy unknown", () => {
    const ctx = loaded((row) => (row.event_id === "e-17" ? [] : [row]));
    const baseline = snapshot(ctx, new Date(AS_OF).toISOString());
    expect(baseline.report?.total.evidence_coverage).toMatchObject({
      numerator: 6,
      denominator: 7,
      missing_fields: { agentkit_version: 1, runtime: 1, harness: 1, model: 1 },
    });
    expect(baseline.agentkit_versions).toContain("unknown");
    expect(baseline.gaps).toContain("AgentKit version missing from a run");
  });

  test("without outcome coverage the last recorded failure cannot disprove acceptance at merge", () => {
    const ctx = loaded((row) =>
      row.of === "outcomes" || (row.task_id === Q(3) && row.state === "verified") ? [] : [row],
    );
    const report = quality(ctx);
    expect(report.total.integrated_volume).toMatchObject({
      numerator: null,
      value: null,
      unaccepted: null,
      unresolved: 4,
    });
    expect(report.total.defect_incidence).toMatchObject({ value: null, lower_bound: null });
    expect(kinds(report)).not.toContain("integrated-revision-not-accepted");
    expect(reasons(compareReports(parsed(report), parsed(report)))).toContain("control:integrations-not-vouched-for");
  });

  test("unlisted work can dilute rework or add a scope change", () => {
    const { total } = quality(
      loaded((row) => ((row.record === "task" && row.task_id === Q(1)) || row.event_id === "e-36" ? [] : [row])),
    );
    expect(total.rework).toMatchObject({
      numerator: 1,
      denominator: 6,
      value: null,
      lower_bound: null,
      scope_changes: null,
    });
  });

  test("fractions smaller than the display precision add up across tasks", () => {
    const { total } = quality(
      loaded((row) => {
        if (row.record === "usage") return [{ ...row, cost_usd: 0.00004 }];
        if (row.record === "attention") return [{ ...row, minutes: 0.00004, wait_minutes: 0.00004 }];
        return [row];
      }),
    );
    expect(total.efficiency.cost_usd).toMatchObject({ numerator: 0.0003, value: 0.0001 });
    expect(total.attention).toMatchObject({
      numerator: 0.0003,
      value: 0.0001,
      wait_minutes: { value: 0.0003, missing: 0 },
    });
  });

  test("both reporting commands reject a malformed existing salt before emitting a report", async () => {
    const ctx = loaded();
    writeFileSync(join(ctx.config.runtimeDir, ".salt"), "short");
    for (const command of ["quality", "baseline"]) {
      const result = await learn(ctx, ["stats", command, "--workspace", "agent-os", "--json"]);
      expect(result.code).toBe(2);
      expect(result.out).toBe("");
      expect(result.err).toContain("salt");
    }
  });
});

describe("historical integration and incomplete evidence", () => {
  test("the November 4 completion survives adding or abandoning a change later", () => {
    for (const [change, state] of [
      ["pr/3", "pending"],
      ["pr/2", "abandoned"],
    ]) {
      const ctx = loaded();
      append(ctx, TASK_OUTCOMES_FILE, { v: 2, task_id: Q(2), at: "2026-11-15T12:00:00Z", change, state });
      const report = quality(ctx);
      expect(report.total.days.slice(1, 3).map((day) => day.integrated)).toEqual([0, 1]);
      expect(report.total.defect_incidence.denominator).toBe(4);
      expect(kinds(report)).not.toContain("partly-integrated");
    }
  });

  test("a gap after an October check leaves a November merge unresolved", () => {
    const ctx = loaded((row, file) => {
      if (row.of === "outcomes") return [{ ...row, since: "2026-11-02T06:00:00Z" }];
      if (row.task_id !== Q(1)) return [row];
      if (file === WORK_INVENTORY_FILE) return [{ ...row, started_at: "2026-10-31T10:00:00Z", assigned_at: undefined }];
      if (file === TASK_OUTCOMES_FILE) return [{ ...row, at: "2026-10-31T19:00:00Z" }];
      return [row];
    });
    const report = quality(ctx);
    expect(report.total.integrated_volume).toMatchObject({
      missing: 1,
      value: null,
      unresolved: 1,
      lower_bound: 0.1071,
    });
    expect(report.total.days[0]?.integrated).toBeNull();
    expect(report.total.defect_incidence).toMatchObject({ value: null, lower_bound: null, unresolved_integrations: 1 });
    expect(report.strata.reduce((sum, row) => sum + row.integrated, 0)).toBe(3);
    expect(kinds(report)).toContain("integrated-acceptance-unknown");
    expect(reasons(compareReports(parsed(report), parsed(report)))).toContain("control:integrations-not-vouched-for");
  });

  test("a return proves rework or a scope change even without a recorded retry in the window", () => {
    const ctx = loaded((row) =>
      row.event_id === "e-18" || row.event_id === "e-21" || row.event_id === "e-35" ? [] : [row],
    );
    expect(quality(ctx).total.rework).toMatchObject({
      numerator: 1,
      scope_changes: 1,
      missing: 2,
      value: null,
      lower_bound: null,
    });
    const retry = loaded((row) => (row.event_id === "e-18" ? [] : [row]));
    expect(quality(retry, { to: "2026-11-06" }).total.rework).toMatchObject({ numerator: 1, missing: 1, value: null });
    const explicit = loaded((row, file) => {
      if (row.task_id !== Q(3)) return [row];
      if (row.record === "submission" || row.record === "return") return [];
      return file === TASK_OUTCOMES_FILE ? [{ ...row, rework: true }] : [row];
    });
    expect(quality(explicit).total.rework).toMatchObject({ numerator: 1, missing: 1, value: null });
  });

  test("a November session identifies unlisted work with an October outcome", () => {
    const ctx = loaded();
    append(ctx, TASK_OUTCOMES_FILE, { v: 2, task_id: Q(9), state: "failed", at: "2026-10-31T12:00:00Z" });
    const root = gitRepo(join(scratch(), "app"));
    registerRoot(ctx.config, root);
    const ledger = ensureMemoryLedger(memoryDir(ctx.config, root));
    mkdirSync(join(ledger.dir, "raw"), { recursive: true });
    writeFileSync(
      join(memoryDir(ctx.config, root), OUTCOMES_FILE),
      JSON.stringify({ sid: "s-9", task: taskKey(ctx.config, Q(9)), ts: "2026-11-10T12:00:00Z" }) + "\n",
    );
    const report = quality(ctx);
    expect(report.reconciliation.differences).toContainEqual({
      dimension: "task",
      kind: "task-not-listed",
      task: reported(ctx, 9),
    });
    expect(report.reconciliation.completeness.state).toBe("unknown");
    expect(report.not_counted.unplaced_tasks).toBe(0);
  });

  test("missing submissions and evaluations each identify the accepted revision", () => {
    for (const omit of [true, false]) {
      const ctx = loaded((row) =>
        row.event_id === "e-2" || row.event_id === "e-3" ? (omit ? [] : [{ ...row, revision: undefined }]) : [row],
      );
      const revision = reportKey(ctx.config, "revision:" + "a1".repeat(20));
      if (revision === null) throw new Error("the install has a salt");
      expect(quality(ctx).reconciliation.differences).toEqual([
        {
          dimension: "task",
          kind: omit ? "first-submission-unknown" : "first-verdict-unknown",
          task: reported(ctx, 1),
        },
        { dimension: "revision", kind: "accepted-revision-not-submitted", task: reported(ctx, 1), revision },
        { dimension: "revision", kind: "accepted-revision-not-evaluated", task: reported(ctx, 1), revision },
        // Two records that both leave the revision out do not vouch for each other.
        ...(omit ? [] : (["evaluation-not-submitted", "submission-not-evaluated"] as const)).map((kind) => ({
          dimension: "revision" as const,
          kind,
          task: reported(ctx, 1),
          attempt: 1,
        })),
      ]);
    }
  });

  test("one usage row cannot cover two runs even on the same attempt", () => {
    for (const attempt of [1, undefined]) {
      const ctx = loaded((row) => (row.event_id === "e-1" ? [row, { ...row, event_id: "extra-run", attempt }] : [row]));
      for (const figure of Object.values(quality(ctx).total.efficiency))
        expect(figure).toMatchObject({ value: null, missing: 1 });
    }
  });

  test("an older run behind a backlog merge changes the baseline policy", () => {
    const ctx = loaded((row) => {
      if (row.task_id !== Q(2)) return [row];
      if (row.record === "task" || row.record === "attempt")
        return [{ ...row, started_at: "2026-10-31T10:00:00Z", assigned_at: undefined }];
      if (row.record === "run") return [{ ...row, at: "2026-10-31T11:00:00Z", agentkit_version: "0.1.214" }];
      return [row];
    });
    const baseline = snapshot(ctx, new Date(AS_OF).toISOString(), DAYS.from);
    expect(baseline.agentkit_versions).toEqual(["0.1.214", "0.1.215"]);
    expect(baseline.gaps).toContain("the policy changed: AgentKit versions 0.1.214, 0.1.215");
    const saved = parseReport(JSON.stringify(baseline));
    if (saved === null) throw new Error("expected a saved baseline");
    expect(reasons(compareReports(saved, saved))).toContain("control:baseline-ineligible");
  });
});

describe("established quality evidence", () => {
  test("abandoning the last unmerged change completes the task on that day", () => {
    const ctx = loaded((row) => (row.event_id === "e-13" ? [] : [row]));
    append(ctx, TASK_OUTCOMES_FILE, {
      v: 2,
      task_id: Q(2),
      state: "abandoned",
      change: "pr/2",
      at: "2026-11-07T12:00:00Z",
    });
    const report = quality(ctx);
    expect(report.total.days[5]?.integrated).toBe(1);
    expect(report.total.integrated_volume.numerator).toBe(4);
    expect(report.total.backlog.tasks).toBe(1);
    expect(report.total.defect_incidence.denominator).toBe(4);
    expect(kinds(report)).not.toContain("partly-integrated");
    expect(report.agent_os.cohorts.find((row) => row.workClass === "feature")?.merged).toBe(2);
  });

  test("a gap before Q-3 merges removes both its P1 and its repair credit from established counts", () => {
    const ctx = loaded((row) =>
      row.of === "outcomes"
        ? [
            { ...row, until: "2026-11-06T16:30:00Z" },
            { ...row, since: "2026-11-06T17:30:00Z" },
          ]
        : [row],
    );
    const report = quality(ctx);
    expect(report.total.integrated_volume).toMatchObject({
      numerator: 3,
      unresolved: 1,
      value: null,
      lower_bound: 0.1071,
    });
    expect(report.total.defect_incidence).toMatchObject({
      numerator: 0,
      denominator: 3,
      sample_size: 3,
      missing: 1,
      value: null,
      affected_by_severity: null,
      incidents: { total: null, by_severity: null, production: null },
    });
    expect(report.defects).toEqual([]);
    expect(report.total.verified_volume.corrective).toBeNull();
    expect(report.agent_os.cohorts.find((row) => row.workClass === "bugfix")?.merged).toBe(1);
    expect(report.strata.reduce((sum, row) => sum + row.integrated, 0)).toBe(3);
  });

  test("an uncovered October start cannot establish first acceptance in November", () => {
    const ctx = loaded((row, file) => {
      if (row.of === "outcomes") return [{ ...row, since: "2026-11-02T06:00:00Z" }];
      if (file === WORK_INVENTORY_FILE && row.task_id === Q(1))
        return [
          {
            ...row,
            started_at: "2026-10-31T15:10:00Z",
            assigned_at: row.record === "task" ? "2026-10-31T15:00:00Z" : undefined,
          },
        ];
      return [row];
    });
    const report = quality(ctx);
    expect(report.total.verified_volume).toMatchObject({ numerator: 4, missing: 1, value: null, lower_bound: 0.1428 });
    expect(report.total.days[0]?.verified).toBeNull();
    expect(report.total.latency).toMatchObject({ sample_size: 4, missing: 1, value: null });
    expect(report.strata.reduce((sum, row) => sum + row.verified, 0)).toBe(4);
    expect(kinds(report)).toContain("first-acceptance-unknown");
    expect(reasons(compareReports(parsed(report), parsed(report)))).toContain("control:outcomes-not-vouched-for");
  });

  test("later unobserved verification of failed or open work can lower every resource rate", () => {
    const { attention, efficiency } = quality(
      loaded((row) => (row.of === "outcomes" ? [{ ...row, until: "2026-12-01T00:00:00Z" }] : [row])),
    ).total;
    for (const figure of [attention, ...Object.values(efficiency)])
      expect(figure).toMatchObject({ denominator: 5, missing: 2, value: null, lower_bound: null });
  });

  test("two registered sessions require two runs and two usage records", () => {
    const ctx = loaded();
    const root = gitRepo(join(scratch(), "app"));
    registerRoot(ctx.config, root);
    const ledger = ensureMemoryLedger(memoryDir(ctx.config, root));
    mkdirSync(join(ledger.dir, "raw"), { recursive: true });
    writeFileSync(
      join(memoryDir(ctx.config, root), OUTCOMES_FILE),
      ["s1", "s2"]
        .map((sid) => JSON.stringify({ sid, task: taskKey(ctx.config, Q(1)), ts: "2026-11-02T16:00:00Z" }))
        .join("\n") + "\n",
    );
    const report = quality(ctx);
    expect(report.total.evidence_coverage).toMatchObject({
      numerator: 6,
      missing_fields: { runtime: 1, harness: 1, model: 1, agentkit_version: 1 },
    });
    for (const figure of Object.values(report.total.efficiency))
      expect(figure).toMatchObject({ value: null, missing: 1 });
    expect(snapshot(ctx, new Date(AS_OF).toISOString()).agentkit_versions).toContain("unknown");
  });

  test("simultaneous inventory conflicts are unknown in either install order after local corrections", () => {
    const a = loaded(),
      b = loaded();
    const task_id = Q(1);
    const task = { v: 1, record: "task", task_id, started_at: "2026-11-02T15:10:00Z" };
    append(
      a,
      WORK_INVENTORY_FILE,
      { ...task, risk: "high" },
      { ...task, risk: "low" },
      { v: 1, record: "exclusion", task_id, reason: "duplicate" },
    );
    append(
      b,
      WORK_INVENTORY_FILE,
      {
        ...task,
        risk: "high",
        work_class: "bugfix",
        repository: "other/app",
        kind: "secondmate",
        assigned_at: "2026-11-02T14:00:00Z",
      },
      { v: 1, record: "exclusion", task_id, reason: "withdrawn" },
    );
    for (const report of [quality(a, { others: [b] }), quality(b, { others: [a] })]) {
      expect(report.reconciliation.completeness.state).toBe("unknown");
      expect(
        report.reconciliation.differences
          .filter((row) => row.kind === "inventory-conflict")
          .map((row) => row.field)
          .toSorted((left, right) => (left ?? "").localeCompare(right ?? "")),
      ).toEqual(["assigned_at", "kind", "reason", "repository", "risk", "work_class"]);
      expect(report.strata.find((row) => row.risk === "unknown")).toMatchObject({
        repository: "unknown",
        work_class: "unknown",
        listed: 1,
      });
      expect(report.total.latency.missing).toBe(1);
      expect(report.total.tasks).toBe(7);
      expect(reasons(compareReports(parsed(report), parsed(report)))).toContain("control:incomplete-inventory");
    }
  });

  test("AK-10 still reads its existing date-only rows while quality requires explicit offsets", () => {
    const ctx = loaded((row, file) => {
      if (row.task_id !== Q(1)) return [row];
      if (file === WORK_INVENTORY_FILE) return [{ ...row, started_at: "2026-11-02" }];
      if (file === TASK_OUTCOMES_FILE) return [{ ...row, at: "2026-11-02" }];
      return [row];
    });
    const legacy = readTaskSource([ctx.config]);
    expect(legacy.inventory.malformed).toBe(0);
    expect(legacy.outcomes.malformed).toBe(0);
    expect(quality(ctx).sources).toMatchObject({ work_inventory: { malformed: 2 }, task_outcomes: { malformed: 1 } });
  });

  test("quality timestamps require a real date and offset and coverage runs forward", async () => {
    const invalid = "2026-02-30T12:00:00Z",
      local = "2026-11-02T02:00:00";
    const ctx = loaded((row) => {
      if (row.event_id === "e-1") return [{ ...row, at: local }];
      if (row.event_id === "e-25") return [{ ...row, found_at: invalid }];
      if (row.of === "returns") return [{ ...row, until: row.since }];
      if (row.of === "outcomes") return [{ ...row, since: invalid }];
      if (row.of === "defects") return [{ ...row, until: local }];
      if (row.record === "task" && row.task_id === Q(2)) return [{ ...row, assigned_at: invalid }];
      return [row];
    });
    expect(quality(ctx).sources).toMatchObject({ quality_events: { malformed: 5 }, work_inventory: { malformed: 1 } });
    for (const command of ["quality", "baseline"]) {
      for (const time of [invalid, local])
        expect((await learn(ctx, ["stats", command, "--workspace", "agent-os", "--as-of", time])).code).toBe(2);
      expect(
        (await learn(ctx, ["stats", command, "--workspace", "agent-os", "--as-of", "2026-12-19T18:00:00-06:00"])).code,
      ).toBe(0);
    }
  });
});

describe("quality evidence at the reporting cutoff", () => {
  test("a late head or matching criteria cannot move a standing check past a coverage gap", () => {
    for (const edit of [{ head_sha: undefined }, { acceptance_version: "2" }]) {
      const ctx = loaded((row, file) => {
        if (row.of === "outcomes")
          return [
            { ...row, until: "2026-11-02T19:15:00Z" },
            { ...row, since: "2026-11-02T19:45:00Z" },
          ];
        if (file === TASK_OUTCOMES_FILE && row.task_id === Q(1)) return [{ ...row, ...edit }];
        return [row];
      });
      append(ctx, TASK_OUTCOMES_FILE, {
        v: 2,
        task_id: Q(1),
        state: "claimed",
        at: "2026-11-02T20:00:00Z",
        head_sha: "a1".repeat(20),
        acceptance_version: "1",
      });
      const report = quality(ctx);
      expect(report.total.integrated_volume).toMatchObject({ numerator: 3, unresolved: 1 });
      expect(report.total.defect_incidence).toMatchObject({ denominator: 3, missing: 1 });
      expect(kinds(report)).toContain("integrated-acceptance-unknown");
    }
  });

  test("absent and partial merges need coverage through the cutoff in Agent OS and backlog", () => {
    for (const removed of ["e-23", "e-13"]) {
      const report = quality(
        loaded((row) => {
          if (row.event_id === removed) return [];
          if (row.of === "integrations")
            return removed === "e-23" ? coverageOfRecordedMerges(row) : [{ ...row, until: "2026-11-30T06:00:00Z" }];
          return [row];
        }),
      );
      expect(report.agent_os.completeness).toBe("unknown");
      expect(report.agent_os.cohorts.reduce((sum, group) => sum + group.merged, 0)).toBe(3);
      expect(report.total.backlog).toMatchObject({ tasks: null, unknown: 2 });
    }
  });

  test("November coverage preserves historical delivery but cannot establish December status", () => {
    const report = quality(
      loaded((row) => (row.of === "outcomes" ? [{ ...row, until: "2026-11-30T06:00:00Z" }] : [row])),
    );
    expect(report.total.verified_volume.numerator).toBe(5);
    expect(report.total.integrated_volume.numerator).toBe(4);
    expect(report.total.backlog).toMatchObject({ tasks: null, unknown: 1, median_hours: null });
    expect(report.total.latency.outstanding).toMatchObject({ tasks: null, median_hours: null });
    expect(report.total.outcomes).toMatchObject({ verified: 0, failed: 0, missing: 7 });
    expect(report.strata.reduce((sum, row) => sum + (row.failed ?? 0), 0)).toBe(0);
    expect(report.agent_os.completeness).toBe("unknown");
    expect(report.agent_os.cohorts.every((group) => group.verified === 0)).toBe(true);
  });

  test("a risk conflict cannot admit secondmate or duplicate work under the frozen exclusions", () => {
    for (const kind of ["secondmate", "ship"]) {
      const copy = (risk: string) => {
        const ctx = loaded((row) => (row.record === "task" && row.task_id === Q(1) ? [{ ...row, risk, kind }] : [row]));
        if (kind === "ship")
          append(ctx, WORK_INVENTORY_FILE, { v: 1, record: "exclusion", task_id: Q(1), reason: "duplicate" });
        return ctx;
      };
      const a = copy("high"),
        b = copy("low");
      for (const report of [quality(a, { others: [b] }), quality(b, { others: [a] })]) {
        expect(report.total.tasks).toBe(6);
        expect(report.total.verified_volume.numerator).toBe(4);
        expect(report.total.efficiency.cost_usd.numerator).toBe(5.2);
        expect(report.reconciliation.completeness.state).toBe("unknown");
        expect(kinds(report)).toContain("inventory-conflict");
      }
    }
  });

  test("D-1 cannot credit the new owner of a reused repair id", () => {
    const ctx = loaded();
    const task_id = Q(6),
      head_sha = "6".repeat(40);
    append(ctx, WORK_INVENTORY_FILE, { v: 1, record: "task", task_id, started_at: "2026-11-15T12:00:00Z" });
    append(ctx, TASK_OUTCOMES_FILE, {
      v: 2,
      task_id,
      state: "verified",
      at: "2026-11-15T15:00:00Z",
      head_sha,
      evidence: check(head_sha),
    });
    const report = quality(ctx);
    expect(report.defects[0]?.corrective_tasks).toEqual([]);
    expect(report.total.verified_volume).toMatchObject({ numerator: 5, corrective: 0 });
  });

  test("a November 7 confirmation cannot report a November 10 discovery", () => {
    const ctx = loaded((row) => (row.event_id === "e-25" ? [{ ...row, at: "2026-11-07T12:00:00Z" }] : [row]));
    const report = quality(ctx, { asOf: Date.parse("2026-11-08T12:00:00Z") });
    expect(report.sources.quality_events.malformed).toBe(1);
    // The refused line voids every coverage statement, so the count is unknown rather than zero.
    expect(report.total.defect_incidence.immature.affected).toBeNull();
  });

  test("an assignment after start cannot give negative age or complete evidence, and AK-10 still reads it", () => {
    const ctx = loaded((row) =>
      row.record === "task" && row.task_id === Q(7) ? [{ ...row, assigned_at: "2026-12-21T00:00:00Z" }] : [row],
    );
    expect(readTaskSource([ctx.config]).inventory.malformed).toBe(0);
    const report = quality(ctx);
    expect(report.sources.work_inventory.malformed).toBe(1);
    expect(report.reconciliation.tasks.with_every_field).toBe(6);
    expect(report.total.evidence_coverage.missing_fields.assigned_at).toBe(1);
    expect(report.total.latency.outstanding).toMatchObject({ aged_from_start: 1, median_hours: null });
    expect(report.reconciliation.completeness.state).toBe("unknown");
    expect(snapshot(ctx, new Date(AS_OF).toISOString()).gaps).toContain(
      "completeness unknown: 1 malformed work inventory record(s)",
    );
  });

  test("an omitted assignment allows outstanding age from a valid start", () => {
    const report = quality(
      loaded((row) => (row.record === "task" && row.task_id === Q(7) ? [{ ...row, assigned_at: undefined }] : [row])),
    );
    expect(report.total.latency.outstanding).toMatchObject({ aged_from_start: 1, median_hours: 719 });
  });
});

describe("quality source completeness and task lifetimes", () => {
  test("AK-10 ledger, tasks and cohort keep the last exclusion and latest listing kind across installs", async () => {
    const a = install(),
      b = install();
    const started_at = new Date(Date.now() - 3600000).toISOString();
    const task = { v: 1, record: "task", started_at };
    for (const ctx of [a, b]) {
      append(
        ctx,
        WORK_INVENTORY_FILE,
        { ...task, task_id: Q(1), kind: ctx === a ? "ship" : "secondmate" },
        { ...task, task_id: Q(2) },
        { v: 1, record: "exclusion", task_id: Q(2), reason: ctx === a ? "duplicate" : "fixture" },
      );
    }
    const env = { ...a.env, AK_LEARN_HOLDOUT_PERCENT: "20" };
    assignUnit(a.config, env, "session", "fallback", Q(2));
    const others = [b.config];
    const expected = { tasks: 0, excluded: { secondmates: 1, listed: { fixture: 1 } } };
    expect(taskLedger(a.config, Date.now(), 7, { others })).toMatchObject(expected);
    expect(cohortReport(a.config, env, others).excluded.listed).toEqual({ fixture: 1 });
    const result = await learn(a, ["stats", "tasks", "--installs", b.config.configDir, "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject(expected);
  });

  test("return coverage alone cannot rule out December rework in the outcome log", () => {
    const ctx = loaded((row) => (row.of === "outcomes" ? [{ ...row, until: "2026-11-30T06:00:00Z" }] : [row]));
    expect(quality(ctx).total.rework).toMatchObject({
      numerator: 1,
      denominator: 7,
      missing: 6,
      value: null,
      lower_bound: 0.1428,
    });
  });

  test("an empty inventory with seven observed tasks establishes no zero counts or ages", () => {
    const report = quality(loaded((row, file) => (file === WORK_INVENTORY_FILE ? [] : [row])));
    expect(report.reconciliation.tasks.not_listed).toBe(7);
    expect(report.total.tasks).toBeNull();
    expect(report.total.backlog.tasks).toBeNull();
    expect(report.total.latency.outstanding.tasks).toBeNull();
  });

  test("a secondmate dispute cannot guarantee Q-1's verification or integration", () => {
    const other = install();
    append(other, WORK_INVENTORY_FILE, {
      v: 1,
      record: "task",
      task_id: Q(1),
      started_at: "2026-11-02T15:10:00Z",
      kind: "secondmate",
    });
    const report = quality(loaded(), { others: [other] });
    expect(kinds(report)).toContain("inventory-conflict");
    for (const measures of [report.total, ...report.cohorts.map((group) => group.measures)]) {
      expect(measures.verified_volume.lower_bound).toBeNull();
      expect(measures.integrated_volume.lower_bound).toBeNull();
    }
  });

  test("Q-1's November 2 records cannot deliver work first started November 3", () => {
    const ctx = loaded((row) =>
      row.record === "task" && row.task_id === Q(1)
        ? [{ ...row, started_at: "2026-11-03T15:10:00Z", assigned_at: "2026-11-03T15:00:00Z" }]
        : [row],
    );
    const report = quality(ctx);
    expect(kinds(report)).toContain("evidence-before-start");
    expect(
      covers(
        { state: "read", malformed: 0, conflicting: 0, byTask: new Map(), coverage: [] },
        "outcomes",
        AS_OF,
        AS_OF - 1,
      ),
    ).toBe(false);
    expect(report.total.days[0]).toEqual({ day: "2026-11-02", verified: 0, integrated: 0 });
    expect(report.total.verified_volume.numerator).toBe(4);
    expect(report.total.integrated_volume.numerator).toBe(3);
    expect(report.reconciliation.attempts.listed).toBe(7);
    expect(report.total.attention.numerator).toBe(60);
    expect(report.total.efficiency.tokens.numerator).toBe(12300);
    expect(report.total.first_pass.numerator).toBe(3);
  });

  test("unlisted repairs remain visible when their origin is excluded or itself unlisted", () => {
    for (const excluded of [true, false]) {
      const ctx = loaded((row, file) => {
        if (row.event_id === "e-25") return [{ ...row, corrective_task_ids: [Q(9)] }];
        if (!excluded && file === WORK_INVENTORY_FILE && row.task_id === Q(3)) return [];
        return [row];
      });
      if (excluded) append(ctx, WORK_INVENTORY_FILE, { v: 1, record: "exclusion", task_id: Q(3), reason: "fixture" });
      const report = quality(ctx);
      expect(report.reconciliation.tasks.not_listed).toBe(excluded ? 1 : 2);
      expect(report.reconciliation.differences).toContainEqual({
        dimension: "task",
        kind: "task-not-listed",
        task: reported(ctx, 9),
      });
    }
  });

  test("one confirmed defect settles Q-3 incidence but cannot settle missing or undecided incidents", () => {
    for (const gap of [true, false]) {
      const ctx = loaded((row) => (gap && row.of === "defects" ? [] : [row]));
      if (!gap)
        append(ctx, QUALITY_EVENTS_FILE, {
          v: 1,
          record: "defect",
          event_id: "extra",
          task_id: Q(3),
          defect_id: "D-extra",
          at: "2026-11-12T12:00:00Z",
          found_at: "2026-11-12T12:00:00Z",
          status: "reported",
        });
      const defects = quality(ctx, { from: "2026-11-06", to: "2026-11-07" }).total.defect_incidence;
      expect(defects).toMatchObject({ numerator: 1, denominator: 1, value: 1, missing: 0 });
      expect(defects.incidents).toEqual({ total: null, by_severity: null, production: null });
    }
  });

  test("a retry pass with indistinguishable submissions cannot establish a first verdict", () => {
    for (const revision of [undefined, "c2".repeat(20)]) {
      const ctx = loaded((row) => {
        if (row.event_id === "e-19") return [];
        if (row.task_id === Q(3) && (row.record === "submission" || row.record === "evaluation"))
          return [{ ...row, attempt: undefined, revision }];
        return [row];
      });
      const report = quality(ctx);
      expect(report.total.first_pass).toMatchObject({ numerator: 4, denominator: 5, missing: 2 });
      expect(kinds(report)).toContain("accepted-revision-not-evaluated");
    }
  });

  test("a covered listing without an outcome file cannot establish an empty backlog", () => {
    const ctx = install();
    append(
      ctx,
      WORK_INVENTORY_FILE,
      { v: 1, record: "coverage", since: "2026-10-30T06:00:00Z", until: "2026-12-15T06:00:00Z" },
      { v: 1, record: "task", task_id: Q(1), started_at: "2026-10-31T10:00:00Z", kind: "ship" },
    );
    append(
      ctx,
      QUALITY_EVENTS_FILE,
      ...["outcomes", "integrations"].map((of) => ({
        v: 1,
        record: "coverage",
        workspace: "agent-os",
        of,
        since: "2026-10-30T06:00:00Z",
        until: "2026-12-20T00:00:00Z",
      })),
    );
    const report = quality(ctx);
    expect(report.reconciliation.completeness.state).toBe("known");
    expect(report.cohorts).toHaveLength(1);
    for (const measures of [report.total, ...report.cohorts.map((group) => group.measures)])
      expect(measures.backlog).toMatchObject({ tasks: null, median_hours: null, p95_hours: null, max_hours: null });
  });

  test("a possible October merge cannot guarantee November delivery or defect membership", () => {
    const ctx = loaded((row, file) => {
      if (row.of === "integrations") return [{ ...row, since: "2026-11-02T06:00:00Z" }];
      if (row.task_id !== Q(3)) return [row];
      if (row.record === "task") return [{ ...row, started_at: "2026-10-31T10:00:00Z", assigned_at: undefined }];
      if (file === TASK_OUTCOMES_FILE) return row.state === "verified" ? [{ ...row, at: "2026-10-31T19:00:00Z" }] : [];
      return [row];
    });
    const report = quality(ctx);
    expect(report.total.integrated_volume).toMatchObject({
      numerator: 3,
      unresolved: 1,
      missing: 1,
      lower_bound: 0.1071,
      value: null,
    });
    expect(report.total.defect_incidence).toMatchObject({ denominator: 3, missing: 1 });
    expect(report.defects).toEqual([]);
    expect(report.total.verified_volume.corrective).toBeNull();
    expect(report.strata.reduce((sum, group) => sum + group.integrated, 0)).toBe(3);
  });

  test("without any integration history the three recorded merges have no established first date", () => {
    const report = quality(loaded((row) => (row.of === "integrations" || row.event_id === "e-23" ? [] : [row])));
    expect(report.total.integrated_volume).toMatchObject({ numerator: null, unresolved: 3, lower_bound: null });
    expect(report.total.defect_incidence).toMatchObject({ denominator: 0, missing: 3 });
    expect(report.agent_os.cohorts.reduce((sum, group) => sum + group.merged, 0)).toBe(0);
  });

  test("an outcome flag can be corrected after coverage ends while a corrective return stands", () => {
    const ctx = loaded((row, file) => {
      if (row.of === "outcomes") return [{ ...row, until: "2026-11-30T06:00:00Z" }];
      return file === TASK_OUTCOMES_FILE && row.task_id === Q(1) ? [{ ...row, rework: true }] : [row];
    });
    expect(quality(ctx).total.rework).toMatchObject({ numerator: 1, missing: 6, value: null, lower_bound: 0.1428 });
    append(ctx, QUALITY_EVENTS_FILE, {
      v: 1,
      record: "coverage",
      workspace: "agent-os",
      of: "outcomes",
      since: "2026-11-30T06:00:00Z",
      until: "2026-12-20T00:00:00Z",
    });
    expect(quality(ctx).total.rework.numerator).toBe(2);
    append(ctx, TASK_OUTCOMES_FILE, {
      v: 2,
      task_id: Q(1),
      state: "pending",
      at: "2026-12-01T12:00:00Z",
      rework: false,
    });
    expect(quality(ctx).total.rework.numerator).toBe(1);
  });

  test("Q-2 needs both first verdicts to pass, even when they finish hours apart", () => {
    for (const failed of [true, false]) {
      const ctx = loaded((row) => {
        if (row.event_id !== "e-11") return [row];
        return failed ? [{ ...row, verdict: "failed" }] : [];
      });
      const report = quality(ctx);
      expect(report.total.first_pass).toMatchObject({
        numerator: 3,
        denominator: failed ? 6 : 5,
        missing: failed ? 1 : 2,
      });
      expect(kinds(report)).toContain("accepted-revision-not-evaluated");
    }
  });

  test("only the unscoped AK-10 reader inherits a foreign time for an undated v1 outcome", () => {
    const ctx = install();
    const at = "2026-11-03T10:00:00Z";
    append(
      ctx,
      TASK_OUTCOMES_FILE,
      { v: 2, task_id: Q(1), state: "pending", at },
      { v: 2, task_id: "other:linear:Q-1", state: "pending", at: "2026-12-21T10:00:00Z" },
      { v: 1, task_id: Q(2), status: "completed" },
    );
    const key = taskKey(ctx.config, Q(2)) ?? "";
    expect(readTaskSource([ctx.config], AS_OF, "agent-os").outcomes.history.get(key)?.timeline[0]).toMatchObject({
      time: Date.parse(at),
      state: "claimed",
    });
    // Unscoped, the line takes the time of the other workspace's line before it, which is after the cutoff.
    expect(readTaskSource([ctx.config], AS_OF).outcomes.byTask.has(key)).toBe(false);
    const inherited = Date.parse("2026-12-21T10:00:00Z");
    expect(readTaskSource([ctx.config], inherited).outcomes.byTask.get(key)?.state).toBe("claimed");
  });

  test("correcting discovery cannot carry pre-start defect fields into Q-3", () => {
    const ctx = loaded((row) => {
      if (row.event_id === "e-24")
        return [
          {
            ...row,
            found_at: "2026-11-01T12:00:00Z",
            attributable: true,
            severity: "P0",
            production: true,
            corrective_task_ids: [Q(6)],
          },
        ];
      if (row.event_id === "e-25")
        return [
          {
            ...row,
            attributable: undefined,
            severity: undefined,
            production: undefined,
            corrective_task_ids: undefined,
          },
        ];
      return [row];
    });
    const report = quality(ctx);
    expect(kinds(report)).toContain("evidence-before-start");
    expect(report.total.defect_incidence).toMatchObject({
      numerator: 0,
      missing: 1,
      incidents: { production: null },
      left_out: { unattributed: 1 },
    });
    expect(report.defects).toEqual([]);
    expect(report.total.verified_volume.corrective).toBe(0);
  });
});

describe("quality evidence across attempts and reporting intervals", () => {
  test("each change submitted before the first verdict counts even a second apart", () => {
    for (const attempt of [1, undefined]) {
      for (const verdict of ["failed", "passed", undefined]) {
        const report = quality(
          loaded((row) => {
            if (row.task_id !== Q(2) || (row.record !== "submission" && row.record !== "evaluation")) return [row];
            if (row.event_id === "e-9") return [{ ...row, attempt, at: "2026-11-03T15:00:01Z" }];
            if (row.event_id === "e-11") return verdict ? [{ ...row, attempt, verdict }] : [];
            return [{ ...row, attempt }];
          }),
        );
        expect(report.total.first_pass).toMatchObject({
          numerator: verdict === "passed" ? 4 : 3,
          denominator: verdict ? 6 : 5,
          missing: verdict ? 1 : 2,
        });
      }
    }
  });

  test("a later attempt or a change submitted after feedback cannot alter the first verdict", () => {
    for (const [at, attempt] of [
      ["2026-11-03T15:00:01Z", 2],
      ["2026-11-03T16:00:01Z", 1],
      ["2026-11-03T16:00:01Z", undefined],
    ]) {
      const report = quality(
        loaded((row) => {
          if (row.change === "pr/2" && row.state === "claimed") return [{ ...row, at }];
          if (row.event_id === "e-9") return [{ ...row, at, attempt }];
          if (row.event_id === "e-11") return [{ ...row, attempt, verdict: "failed" }];
          return [row];
        }),
      );
      expect(report.total.first_pass).toMatchObject({ numerator: 4, denominator: 6, missing: 1 });
    }
  });

  test("a return closes the initial submission even before a verdict arrives", () => {
    const ctx = loaded((row) => {
      if (row.event_id === "e-9" || (row.change === "pr/2" && row.state === "claimed"))
        return [{ ...row, at: "2026-11-03T15:30:00Z" }];
      if (row.event_id === "e-11") return [{ ...row, verdict: "failed" }];
      return [row];
    });
    append(ctx, QUALITY_EVENTS_FILE, {
      v: 1,
      record: "return",
      task_id: Q(2),
      event_id: "early-return",
      at: "2026-11-03T15:15:00Z",
      reason: "scope-change",
    });
    expect(quality(ctx).total.first_pass).toMatchObject({ numerator: 4, denominator: 6, missing: 1 });
  });

  test("a covered check and merge cannot rule out another open change before outcome coverage", () => {
    const ctx = loaded((row, file) => {
      if (row.of === "outcomes") return [{ ...row, since: "2026-11-02T06:00:00Z" }];
      if (row.task_id !== Q(1)) return [row];
      if (file === WORK_INVENTORY_FILE) return [{ ...row, started_at: "2026-10-31T12:00:00Z", assigned_at: undefined }];
      if (file === TASK_OUTCOMES_FILE || row.record === "integration") return [{ ...row, change: "pr/1" }];
      return [row];
    });
    const report = quality(ctx);
    expect(report.total.integrated_volume).toMatchObject({
      numerator: 3,
      unresolved: 1,
      value: null,
      lower_bound: 0.1071,
    });
    expect(report.total.defect_incidence).toMatchObject({ denominator: 3, missing: 1 });
    expect(report.strata.reduce((sum, row) => sum + row.integrated, 0)).toBe(3);
    expect(kinds(report)).toContain("integrated-acceptance-unknown");
  });

  test("one invalid assignment blocks both arms even with 99 complete tasks out of 100", () => {
    let event = 0;
    const ctx = loaded((row) => {
      if (row.record === "task" && row.task_id === Q(7)) return [{ ...row, assigned_at: "2026-11-21T00:00:00Z" }];
      if (row.task_id !== Q(1)) return [row];
      return [
        row,
        ...Array.from({ length: 93 }, (_, i) => ({
          ...row,
          task_id: Q(100 + i),
          event_id: row.event_id ? `copy-${event++}` : undefined,
        })),
      ];
    });
    const report = quality(ctx);
    expect(report.total.evidence_coverage).toMatchObject({ numerator: 99, denominator: 100, value: null });
    expect(report.sources.work_inventory.malformed).toBe(1);
    const saved = parsed(report);
    expect(reasons(compareReports(saved, saved))).toEqual(
      expect.arrayContaining(["control:incomplete-inventory", "candidate:incomplete-inventory"]),
    );
  });

  test("the duplicate exclusion for old Q-8 cannot remove new work under that id", () => {
    const ctx = loaded();
    const task_id = Q(8),
      started_at = "2026-11-15T12:00:00Z",
      head_sha = "8".repeat(40);
    append(
      ctx,
      WORK_INVENTORY_FILE,
      { v: 1, record: "task", kind: "ship", task_id, started_at },
      { v: 1, record: "attempt", task_id, attempt: 1, started_at },
    );
    append(ctx, TASK_OUTCOMES_FILE, {
      v: 2,
      task_id,
      state: "verified",
      at: "2026-11-15T15:00:00Z",
      head_sha,
      evidence: check(head_sha),
    });
    const report = quality(ctx);
    expect(report.total.tasks).toBe(8);
    expect(report.reconciliation.attempts.listed).toBe(9);
    expect(report.total.verified_volume).toMatchObject({ numerator: 6, lower_bound: null, value: null });
    expect(kinds(report)).toContain("task-id-reused");
    expect(report.reconciliation.differences).toContainEqual({
      dimension: "task",
      task: reported(ctx, 8),
      kind: "inventory-conflict",
      field: "reason",
    });
    expect(readTaskSource([ctx.config], AS_OF).inventory.excluded.get(taskKey(ctx.config, task_id) ?? "")).toBe(
      "duplicate",
    );
  });

  test("day 14 ends discovery, but a day 16 report can still add a day 12 defect", () => {
    const ctx = loaded((row) => (row.of === "defects" ? [{ ...row, until: "2026-11-18T20:00:00Z" }] : [row]));
    const days = { from: "2026-11-04", to: "2026-11-05", asOf: Date.parse("2026-11-24T20:00:00Z") };
    const before = quality(ctx, days);
    expect(before.total.defect_incidence).toMatchObject({
      denominator: 1,
      numerator: null,
      missing: 1,
      value: null,
      incidents_complete: false,
    });
    expect(before.total.defect_incidence.incidents).toEqual({ total: null, by_severity: null, production: null });
    append(
      ctx,
      QUALITY_EVENTS_FILE,
      {
        v: 1,
        record: "defect",
        task_id: Q(2),
        event_id: "late",
        defect_id: "D-late",
        found_at: "2026-11-16T20:00:00Z",
        at: "2026-11-20T20:00:00Z",
        status: "confirmed",
        attributable: true,
        production: true,
        severity: "P0",
      },
      {
        v: 1,
        record: "coverage",
        workspace: "agent-os",
        of: "defects",
        since: "2026-11-18T20:00:00Z",
        until: "2026-11-24T20:00:00Z",
      },
    );
    const after = quality(ctx, days);
    expect(after.total.defect_incidence).toMatchObject({
      value: 1,
      missing: 0,
      incidents: { total: 1, production: 1 },
    });
    expect(after.defects[0]?.days_after_merge).toBe(12);
  });

  test("an uncovered update blocks incident comparison and repair credit even for a known affected task", () => {
    const ctx = loaded((row) => {
      if (row.of === "defects") return [{ ...row, until: "2026-11-26T00:00:00Z" }];
      if (row.record === "integration" && row.task_id !== Q(3)) return [];
      return [row];
    });
    const report = quality(ctx);
    expect(report.total.defect_incidence).toMatchObject({ value: 1, missing: 0, incidents_complete: false });
    expect(report.defects).toEqual([]);
    expect(report.total.verified_volume.corrective).toBeNull();
    expect(report.total.defect_incidence.affected_by_severity).toBeNull();
    expect(snapshot(ctx, new Date(AS_OF).toISOString()).gaps).toContain(
      "defect incidents incomplete at the reporting cutoff",
    );
    const saved = parsed(report);
    expect(reasons(compareReports(saved, saved))).toEqual(
      expect.arrayContaining(["control:defects-not-observed", "candidate:defects-not-observed"]),
    );
  });
});

describe("quality evidence across listing and change boundaries", () => {
  test("a future listing makes an undated exclusion ambiguous even in the historical report", () => {
    const ctx = loaded();
    const task_id = Q(1);
    append(
      ctx,
      WORK_INVENTORY_FILE,
      { v: 1, record: "task", task_id, started_at: "2026-12-21T12:00:00Z", kind: "ship" },
      { v: 1, record: "exclusion", task_id, reason: "duplicate" },
    );
    const report = quality(ctx);
    expect(report.total.verified_volume).toMatchObject({ numerator: 5, lower_bound: null, value: null });
    expect(report.not_counted.excluded).toEqual({ duplicate: 1 });
    expect(report.reconciliation.differences).toContainEqual({
      dimension: "task",
      task: reported(ctx, 1),
      kind: "inventory-conflict",
      field: "reason",
    });
    expect(readTaskSource([ctx.config], AS_OF).inventory.excluded.get(taskKey(ctx.config, task_id) ?? "")).toBe(
      "duplicate",
    );
  });

  test("an unseen October merge could complete Q-2 on November 4 by merge or abandonment", () => {
    for (const abandon of [false, true]) {
      const ctx = loaded((row, file) => {
        if (row.of === "integrations") return [{ ...row, since: "2026-11-02T06:00:00Z" }];
        if (row.task_id !== Q(2)) return [row];
        if (file === WORK_INVENTORY_FILE)
          return [{ ...row, started_at: "2026-10-31T10:00:00Z", assigned_at: undefined }];
        if (file === TASK_OUTCOMES_FILE) return [{ ...row, at: "2026-10-31T18:00:00Z" }];
        if (row.event_id === "e-12" || (abandon && row.event_id === "e-13")) return [];
        return [row];
      });
      if (abandon)
        append(ctx, TASK_OUTCOMES_FILE, {
          v: 2,
          task_id: Q(2),
          state: "abandoned",
          change: "pr/2",
          at: "2026-11-04T20:00:00Z",
        });
      const report = quality(ctx);
      expect(report.total.days[2]).toMatchObject({ day: "2026-11-04", integrated: null });
      expect(report.total.integrated_volume).toMatchObject({ numerator: 3, unresolved: 1, missing: 1, value: null });
      expect(report.total.defect_incidence).toMatchObject({ denominator: 3, missing: 1, value: null });
      expect(kinds(report)).toContain("integrated-acceptance-unknown");
      const saved = parsed(report);
      expect(reasons(compareReports(saved, saved))).toContain("control:integrations-not-vouched-for");
    }
  });

  test("a first-attempt evaluation or claim for an unsubmitted sibling prevents a pass", () => {
    for (const verdict of ["failed", "passed", undefined]) {
      const ctx = loaded((row, file) => {
        if (row.event_id === "e-9") return [];
        if (row.event_id === "e-11") return verdict ? [{ ...row, verdict }] : [];
        if (verdict === "passed" && file === TASK_OUTCOMES_FILE && row.task_id === Q(2) && row.change === "pr/2")
          return [];
        return [row];
      });
      expect(quality(ctx).total.first_pass).toMatchObject({
        numerator: 3,
        denominator: verdict === "failed" ? 6 : 5,
        missing: verdict === "failed" ? 1 : 2,
      });
    }
  });

  test("correcting D-1 to before Q-3 started removes its confirmation and Q-6 repair", () => {
    const ctx = loaded();
    append(ctx, QUALITY_EVENTS_FILE, {
      v: 1,
      record: "defect",
      task_id: Q(3),
      event_id: "correct-discovery",
      defect_id: "D-1",
      found_at: "2026-11-01T12:00:00Z",
      at: "2026-11-12T12:00:00Z",
      status: "confirmed",
    });
    const report = quality(ctx);
    expect(kinds(report)).toContain("evidence-before-start");
    expect(report.total.defect_incidence).toMatchObject({ numerator: 0, incidents: { total: 0 } });
    expect(report.defects).toEqual([]);
    expect(report.total.verified_volume.corrective).toBe(0);
  });

  test("kind and duplicate exclusions count only on the day their listings start", () => {
    const ctx = loaded();
    append(ctx, WORK_INVENTORY_FILE, {
      v: 1,
      record: "task",
      task_id: Q(9),
      kind: "secondmate",
      started_at: "2026-11-12T06:00:00Z",
    });
    expect(quality(ctx, { to: "2026-11-03" }).not_counted.excluded).toEqual({});
    expect(quality(ctx, { from: "2026-11-12", to: "2026-11-13" }).not_counted.excluded).toEqual({
      duplicate: 1,
      kind: 1,
    });
  });
});

describe("incomplete histories and first attempts", () => {
  test("an October outcome gap can hide abandonment and leave every possible November completion unknown", () => {
    for (const later of [false, true]) {
      const ctx = loaded((row, file) => {
        if (row.of === "outcomes") return [{ ...row, since: "2026-11-02T06:00:00Z" }];
        if (row.task_id !== Q(2)) return [row];
        if (file === WORK_INVENTORY_FILE)
          return [{ ...row, started_at: "2026-10-31T10:00:00Z", assigned_at: undefined }];
        if (file === TASK_OUTCOMES_FILE) return [{ ...row, at: "2026-10-31T18:00:00Z" }];
        if (row.event_id === "e-12") return [];
        return [row];
      });
      if (later)
        append(ctx, QUALITY_EVENTS_FILE, {
          v: 1,
          record: "integration",
          task_id: Q(2),
          event_id: "later-change",
          change: "pr/3",
          head_sha: "c".repeat(40),
          at: "2026-11-05T20:00:00Z",
        });
      const report = quality(ctx);
      expect(report.total.days[2]?.integrated).toBeNull();
      expect(report.total.days[3]?.integrated).toBe(later ? null : 0);
      expect(report.total.integrated_volume).toMatchObject({ unresolved: 1, missing: later ? 2 : 1, value: null });
      expect(report.total.defect_incidence).toMatchObject({ missing: 1, value: null, lower_bound: null });
      expect(kinds(report)).toContain("integrated-acceptance-unknown");
      expect(reasons(compareReports(parsed(report), parsed(report)))).toContain("control:integrations-not-vouched-for");
    }
  });

  test("a possible earlier completion cannot erase a later merge in a different window", () => {
    const ctx = loaded((row) => (row.of === "outcomes" ? [{ ...row, since: "2026-11-02T18:00:00Z" }] : [row]));
    append(ctx, QUALITY_EVENTS_FILE, {
      v: 1,
      record: "integration",
      task_id: Q(1),
      event_id: "second-change",
      change: "pr/other",
      head_sha: "d".repeat(40),
      at: "2026-11-05T20:00:00Z",
    });
    const report = quality(ctx, { from: "2026-11-05", to: "2026-11-06" });
    expect(report.total.days[0]?.integrated).toBeNull();
    expect(report.total.integrated_volume.unresolved).toBe(1);
    expect(report.total.defect_incidence.unresolved_integrations).toBe(1);
  });

  test("only a verdict matched to the initial submission can cross a return or retry", () => {
    for (const boundary of ["return", "run", "attempt"]) {
      const ctx = loaded((row) => (row.event_id === "e-36" && boundary !== "return" ? [] : [row]));
      const at = "2026-11-11T23:00:00Z";
      if (boundary === "run")
        append(ctx, QUALITY_EVENTS_FILE, { v: 1, record: "run", event_id: "retry", task_id: Q(5), at, attempt: 2 });
      if (boundary === "attempt")
        append(ctx, WORK_INVENTORY_FILE, { v: 1, record: "attempt", task_id: Q(5), started_at: at, attempt: 2 });
      append(ctx, QUALITY_EVENTS_FILE, {
        v: 1,
        record: "evaluation",
        task_id: Q(5),
        event_id: "retry-failure",
        at: "2026-11-12T05:00:00Z",
        change: "other",
        evaluator: "seat",
        verdict: "failed",
      });
      expect(quality(ctx).total.first_pass).toMatchObject({ numerator: 4, denominator: 6, missing: 1 });
    }
  });

  test("a retry submission cannot fill an earlier claim for the missing second change", () => {
    const ctx = loaded((row) =>
      row.event_id === "e-9"
        ? [{ ...row, attempt: 2, at: "2026-11-03T15:30:00Z" }]
        : row.event_id === "e-11"
          ? [{ ...row, attempt: 2 }]
          : [row],
    );
    append(ctx, QUALITY_EVENTS_FILE, {
      v: 1,
      record: "return",
      task_id: Q(2),
      event_id: "retry-return",
      at: "2026-11-03T15:15:00Z",
      reason: "corrective",
    });
    expect(quality(ctx).total.first_pass).toMatchObject({ numerator: 3, denominator: 5, missing: 2 });
  });

  test("an observed run alone leaves submission unknown until covered outcomes establish no submission", () => {
    const ctx = loaded((row) => {
      if (row.event_id === "e-36") return [];
      if (row.task_id === Q(4) && row.record !== "task" && row.record !== "run") return [];
      return [row];
    });
    const { total } = quality(ctx);
    expect(total.first_pass.submission_unrecorded).toBe(1);
    expect(total.rework).toMatchObject({
      denominator: 6,
      missing: 1,
      value: null,
      lower_bound: null,
      scope_changes: null,
    });
    append(ctx, TASK_OUTCOMES_FILE, { v: 2, task_id: Q(4), state: "abandoned", at: "2026-11-10T15:00:00Z" });
    expect(quality(ctx).total.rework).toMatchObject({ denominator: 6, missing: 0, scope_changes: 0 });
  });
});

describe("quality evidence boundaries", () => {
  test("a passing retry cannot establish whether the listed or observed first attempt submitted", () => {
    for (const listed of [true, false]) {
      const ctx = loaded((row) => {
        if (row.event_id === "e-36") return [];
        if (row.task_id !== Q(3)) return [row];
        if (row.state === "failed" || row.record === "return") return [];
        if (row.attempt === 1 && row.record !== (listed ? "attempt" : "run")) return [];
        return [row];
      });
      const { total } = quality(ctx);
      expect(total.first_pass).toMatchObject({ numerator: 4, denominator: 5, missing: 2, submission_unrecorded: 1 });
      expect(total.rework).toMatchObject({
        denominator: 6,
        missing: 1,
        value: null,
        lower_bound: null,
        scope_changes: null,
      });
      expect(quality(ctx, { from: "2026-11-05", to: "2026-11-06" }).total.rework.missing).toBe(1);
    }
  });

  test("a later pass cannot resolve an earlier verdict missing a submission identifier", () => {
    for (const field of ["attempt", "revision", "change"]) {
      const ctx = loaded((row) => {
        if (row.event_id !== "e-3" && row.event_id !== "e-10") return [row];
        if (field === "change" && row.event_id === "e-3") return [row];
        const at = row.event_id === "e-3" ? "2026-11-02T18:30:00Z" : "2026-11-03T15:30:00Z";
        return [row, { ...row, at, event_id: `early-${row.event_id}`, verdict: "failed", [field]: undefined }];
      });
      expect(quality(ctx).total.first_pass).toMatchObject(
        field === "change"
          ? { numerator: 3, denominator: 5, missing: 2 }
          : { numerator: 2, denominator: 4, missing: 3 },
      );
    }
  });

  test("pre-start copies with conflicting IDs invalidate all eight kinds of task evidence", () => {
    const ctx = loaded((row) => {
      if (row.task_id !== Q(1) && row.event_id !== "e-20" && row.event_id !== "e-25") return [row];
      if (row.event_id === undefined) return [row];
      const at = "2026-11-01T12:00:00Z";
      return [row, { ...row, at, found_at: row.record === "defect" ? at : undefined }];
    });
    const report = quality(ctx);
    expect(report.sources.quality_events.conflicting).toBe(8);
    expect(report.total.integrated_volume.value).toBeNull();
    const inventory = readTaskSource([ctx.config], AS_OF, "agent-os").inventory;
    const events = readQualityEvents([ctx.config], "agent-os", AS_OF, inventory);
    expect(events.byTask.has(taskKey(ctx.config, Q(1)) ?? "")).toBe(false);
  });

  test("simultaneous defect disagreements clear only disputed fields in either install and ID order", () => {
    const a = loaded();
    for (const event_id of ["a-first", "z-last"]) {
      for (const override of [
        { status: "dismissed" },
        { attributable: false, severity: "P2", production: true, corrective_task_ids: [] },
        { task_id: Q(2) },
        { found_at: "2026-11-09T12:00:00Z" },
      ]) {
        const b = install();
        append(b, QUALITY_EVENTS_FILE, {
          v: 1,
          record: "defect",
          task_id: Q(3),
          event_id,
          defect_id: "D-1",
          at: "2026-11-11T12:00:00Z",
          found_at: "2026-11-10T12:00:00Z",
          status: "confirmed",
          ...override,
        });
        for (const configs of [
          [a.config, b.config],
          [b.config, a.config],
        ]) {
          const inventory = readTaskSource(configs, AS_OF, "agent-os").inventory;
          const events = readQualityEvents(configs, "agent-os", AS_OF, inventory);
          expect(events.conflicting).toBe(1);
          expect(events.coverage).toEqual([]);
          const defects = [...events.byTask.values()].flatMap((rows) => rows.defects);
          if (override.status) expect(defects[0]).toMatchObject({ status: null, severity: "P1", attributable: true });
          else if (override.severity)
            expect(defects[0]).toMatchObject({
              status: "confirmed",
              severity: null,
              production: null,
              attributable: null,
              corrective: [],
            });
          else expect(defects).toEqual([]);
        }
        const report = quality(a, { others: [b] });
        expect(report.total.defect_incidence).toMatchObject({ numerator: null, missing: 4, value: null });
        expect(report.defects).toEqual([]);
      }
    }
  });

  test("unscoped task reads retain final outcomes without quality snapshots", () => {
    const ctx = loaded();
    const legacy = readTaskSource([ctx.config], AS_OF).outcomes;
    const scoped = readTaskSource([ctx.config], AS_OF, "agent-os").outcomes;
    const key = taskKey(ctx.config, Q(2)) ?? "";
    expect(legacy.history.size).toBe(0);
    expect(legacy.byTask.get(key)?.state).toBe("verified");
    expect(legacy.byTask.get(taskKey(ctx.config, Q(4)) ?? "")?.state).toBe("failed");
    expect(scoped.byTask).toEqual(legacy.byTask);
    expect(scoped.history.get(key)?.timeline).toHaveLength(5);
  });
});

const firstPass = ({ total }: QualityReport) => {
  const { numerator, denominator, missing } = total.first_pass;
  return [numerator, denominator, missing];
};
/** `row` written next to the event `id`. */
const beside =
  (id: string, row: Line, place: "before" | "after"): Edit =>
  (one) => {
    if (one.event_id !== id) return [one];
    return place === "before" ? [row, one] : [one, row];
  };
const dropping =
  (...ids: string[]): Edit =>
  (row) =>
    ids.some((id) => id === row.event_id) ? [] : [row];

describe("evidence that is lost, unmatched or contested", () => {
  const ctx = loaded();
  const control = quality(ctx);
  const against = (report: QualityReport) => reasons(compareReports(parsed(control), parsed(report)));
  const revisionKey = (sha: string) => reportKey(ctx.config, `revision:${sha}`) ?? "";

  test("losing any record of the failed task blocks, while work awaiting its verdict does not", () => {
    expect(kinds(control)).toEqual([]);
    expect(firstPass(control)).toEqual([4, 6, 1]);
    for (const [lost, ...found] of [
      [["e-30", "e-31", "e-32", "e-33"], "first-submission-unknown", "attention-not-recorded", "usage-not-recorded"],
      [["e-30"], "first-submission-unknown"],
      [["e-31"], "first-verdict-unknown"],
      [["e-32"], "attention-not-recorded"],
      [["e-33"], "usage-not-recorded"],
    ] as const) {
      const report = quality(load(ctx, "control", dropping(...lost)));
      expect(kinds(report)).toEqual(expect.arrayContaining(found));
      expect(new Set(report.reconciliation.differences.map(({ task }) => task))).toEqual(new Set([reported(ctx, 4)]));
      expect(against(report)).toEqual(["candidate:evidence-not-reconciled"]);
      expect(snapshot(ctx, new Date(AS_OF).toISOString()).gaps.join()).toContain(found[0]);
    }
  });

  test("a correction or a retry of open work proves the first verdict was given", () => {
    for (const closing of [
      { record: "return", reason: "corrective" },
      { record: "run", attempt: 2 },
    ]) {
      load(ctx, "control");
      const at = "2026-11-20T12:00:00Z";
      append(ctx, QUALITY_EVENTS_FILE, { v: 1, event_id: "closing", task_id: Q(7), at, ...closing });
      const report = quality(ctx);
      expect(kinds(report)).toContain("first-verdict-unknown");
      expect(against(report)).toContain("candidate:evidence-not-reconciled");
    }
  });

  test("a resubmission after a failed evaluation shows a return nobody recorded", () => {
    const report = quality(load(ctx, "control", dropping("e-20")));
    expect(report.total.rework.numerator).toBe(0);
    expect(kinds(report)).toEqual(["return-not-recorded"]);
    expect(against(report)).toEqual(["candidate:evidence-not-reconciled"]);
  });

  test("an evaluation of a revision nobody submitted is named, and blocks, on failed work too", () => {
    const sha = "d9".repeat(20);
    const report = quality(
      load(ctx, "control", (row) => [row.event_id === "e-31" ? { ...row, revision: sha.toUpperCase() } : row]),
    );
    expect(firstPass(report)).toEqual([4, 5, 2]);
    expect(report.reconciliation.differences).toContainEqual({
      dimension: "revision",
      kind: "evaluation-not-submitted",
      task: reported(ctx, 4),
      attempt: 1,
      revision: revisionKey(sha),
    });
    expect(kinds(report)).toContain("failed-revision-not-evaluated");
    expect(against(report)).toEqual(["candidate:evidence-not-reconciled"]);
    expect(JSON.stringify(report)).not.toContain(sha);
  });

  test("a failed evaluation of a lost submission cannot be passed over for a later pass", () => {
    const report = quality(
      load(ctx, "control", (row) =>
        row.event_id === "e-3"
          ? [row, { ...row, event_id: "lost", at: "2026-11-02T18:30:00Z", revision: "9".repeat(40), verdict: "failed" }]
          : [row],
      ),
    );
    expect(firstPass(report)).toEqual([3, 5, 2]);
  });

  test("merges under names the outcomes never use leave the integration unresolved", () => {
    const report = quality(
      load(ctx, "control", (row) => [
        row.event_id === "e-12" || row.event_id === "e-13" ? { ...row, change: `pr/renamed-${row.event_id}` } : row,
      ]),
    );
    expect(report.total.integrated_volume).toMatchObject({ numerator: 3, unresolved: 1, value: null });
    expect(report.total.backlog).toMatchObject({ tasks: null, unknown: 1 });
    for (const sha of ["b1", "b2"])
      expect(report.reconciliation.differences).toContainEqual({
        dimension: "revision",
        kind: "integration-not-matched",
        task: reported(ctx, 2),
        revision: revisionKey(sha.repeat(20)),
      });
    expect(against(report)).toContain("candidate:evidence-not-reconciled");
  });

  test("without merge coverage no breakdown and no corrective volume claims a zero", async () => {
    load(ctx, "control", (row) => (row.of === "integrations" ? [] : [row]));
    const { total } = quality(ctx);
    expect(total.integrated_volume.unresolved).toBe(4);
    expect(total.defect_incidence).toMatchObject({
      affected_by_severity: null,
      incidents: { total: null, by_severity: null, production: null },
      immature: { tasks: null, affected: null },
      left_out: null,
    });
    expect(total.verified_volume.corrective).toBeNull();
    const argv = ["stats", "quality", "--workspace", "agent-os", "--from", DAYS.from, "--to", DAYS.to];
    const text = (await learn(ctx, [...argv, "--as-of", new Date(AS_OF).toISOString()])).out;
    expect(text).toContain(
      "incidents unknown (incomplete) (unknown; production unknown); tasks by worst defect: unknown",
    );
    expect(text).toContain("unknown of them corrective");
  });

  test("decisions and waiting each say how many tasks state them", () => {
    const only = { value: null, lower_bound: 0, sample_size: 1, missing: 6 };
    const some = quality(
      load(ctx, "control", (row) => [row.event_id === "e-5" ? { ...row, decisions: 0, wait_minutes: 0 } : row]),
    ).total.attention;
    expect(some).toMatchObject({ sample_size: 7, missing: 0, decisions: only, wait_minutes: only });
    const all = quality(load(ctx, "control", (row) => [row.record === "attention" ? { ...row, decisions: 2 } : row]))
      .total.attention;
    expect(all.decisions).toEqual({ value: 14, lower_bound: null, sample_size: 7, missing: 0 });
    expect(all.wait_minutes).toEqual({ value: null, lower_bound: 5, sample_size: 1, missing: 6 });
  });

  test("quality-compare never echoes positional paths", async () => {
    const path = "/private/customer-x/control.json";
    for (const args of [
      [path, "--candidate", "b", "--json"],
      ["--control", "a", "--candidate", "b", path, "--json"],
    ]) {
      const { code, out, err } = await learn(ctx, ["stats", "quality-compare", ...args]);
      expect(code).toBe(2);
      expect(out).toBe("");
      expect(err).not.toContain(path);
    }
  });

  test("a report that cannot be loaded is named by arm and code, never by path", async () => {
    const dir = scratch();
    const good = join(dir, "good.json");
    const invalid = join(dir, "invalid.json");
    writeFileSync(good, JSON.stringify(control));
    writeFileSync(invalid, "{ not json");
    for (const [path, reason] of [
      [join(dir, "absent.json"), "cannot read the ARM report (ENOENT)"],
      [dir, "cannot read the ARM report (EISDIR)"],
      [invalid, "the ARM file holds no quality report"],
    ] as const)
      for (const arm of ["control", "candidate"]) {
        const other = arm === "control" ? "candidate" : "control";
        const argv = ["stats", "quality-compare", `--${arm}`, path, `--${other}`, good, "--json"];
        const { code, out, err } = await learn(ctx, argv);
        expect({ code, out, err }).toEqual({
          code: 2,
          out: "",
          err: `ak learn stats quality-compare: ${reason.replace("ARM", arm)}`,
        });
      }
  });

  test("of two heads merged at one instant the first written decides, whatever its event id", () => {
    const at = "2026-11-02T21:00:00Z";
    for (const event_id of ["a-first", "z-last"]) {
      const other = { v: 1, record: "integration", event_id, task_id: Q(1), at, head_sha: "9".repeat(40) };
      const last = quality(load(ctx, "control", beside("e-4", other, "after")));
      expect(last.total).toEqual(control.total);
      expect(kinds(last)).toEqual(["integration-not-matched"]);
      const first = quality(load(ctx, "control", beside("e-4", other, "before")));
      expect(first.total.integrated_volume).toMatchObject({ numerator: 3, unresolved: 0, unaccepted: 1 });
      expect(kinds(first)).toEqual(["integrated-revision-not-accepted", "integration-not-matched"]);
      for (const report of [first, last]) expect(against(report)).toContain("candidate:evidence-not-reconciled");
    }
  });

  test("a matched failure stands beside an ambiguous verdict of the same instant, and not after an earlier pass", () => {
    for (const id of ["e-3", "e-10"])
      for (const [at, verdict, expected] of [
        [undefined, "passed", [3, 6, 1]],
        ["2026-11-02T18:30:00Z", "failed", [3, 6, 1]],
        ["2026-11-02T18:30:00Z", "passed", [3, 5, 2]],
      ] as const) {
        const early = at !== undefined && id === "e-10" ? "2026-11-03T15:30:00Z" : at;
        const report = quality(
          load(ctx, "control", (row) =>
            row.event_id === id
              ? [
                  { ...row, verdict: "failed" },
                  { ...row, at: early ?? row.at, event_id: "ambiguous", attempt: undefined, verdict },
                ]
              : [row],
          ),
        );
        expect(firstPass(report)).toEqual([...expected]);
      }
  });

  test("a numbered retry after an unnumbered run is not the first submission", () => {
    const report = quality(
      load(ctx, "control", (row) => {
        if (row.task_id !== Q(3)) return [row];
        if (row.event_id === "e-16") return [{ ...row, attempt: undefined }];
        return row.attempt === 1 || row.record === "return" || row.state === "failed" ? [] : [row];
      }),
    );
    expect(firstPass(report)).toEqual([4, 5, 2]);
    expect(report.total.rework).toMatchObject({ denominator: 6, missing: 1, value: null, lower_bound: null });
    expect(kinds(report)).toContain("first-submission-unknown");
  });

  test("an outcome that says the work was redone or reviewed refuses a withdrawal", () => {
    for (const [proof, tasks] of [
      [{ rework: true }, 7],
      [{ review_rounds: 1 }, 7],
      [{ rework: false, review_rounds: 0 }, 6],
    ] as const) {
      load(ctx, "control", (row) => (row.task_id === Q(4) && row.record !== "task" ? [] : [row]));
      append(ctx, WORK_INVENTORY_FILE, { v: 1, record: "exclusion", task_id: Q(4), reason: "withdrawn" });
      const at = "2026-11-10T15:00:00Z";
      append(ctx, TASK_OUTCOMES_FILE, { v: 2, task_id: Q(4), state: "abandoned", at, ...proof });
      const report = quality(ctx);
      expect(report.total.tasks).toBe(tasks);
      expect(kinds(report).includes("exclusion-not-admitted")).toBe(tasks === 7);
      expect(against(report).includes("candidate:exclusion-not-admitted")).toBe(tasks === 7);
    }
  });
});

/** No statement about outcomes reaches from `since` to `until`. */
const gap =
  (since: string, until: string): Edit =>
  (row) => {
    if (row.record !== "coverage" || row.of !== "outcomes") return [row];
    return [
      { ...row, until: since },
      { ...row, since: until },
    ];
  };

const withoutQ2: Edit = (row) =>
  row.task_id === Q(2) && row.record !== "task" && row.record !== "attempt" ? [] : [row];
const runOf = (attempt: number) => ({ v: 1, record: "run", task_id: Q(2), attempt, event_id: `r-${attempt}` });
const hourOf = (hour: number) => `2026-11-03T${hour}:00:00Z`;

const revisionsNamed = (report: QualityReport) =>
  report.reconciliation.differences.map(({ kind, attempt, revision }) => [kind, attempt, revision]);

const both = (report: QualityReport, label: string) => [
  report.total,
  ...report.cohorts.flatMap(({ labels, measures }) => (labels.work_class === label ? [measures] : [])),
];

const headlessFailure =
  (verdict: string): Edit =>
  (row) => [
    row.task_id === Q(4) && row.state === "failed"
      ? { ...row, head_sha: undefined }
      : row.event_id === "e-31"
        ? { ...row, verdict }
        : row,
  ];
const judgedLater =
  (verdict: string): Edit =>
  (row) => [
    row.event_id === "e-31"
      ? { ...row, at: "2026-11-11T15:00:00Z", verdict }
      : row.task_id === Q(4) && row.state === "failed"
        ? { ...row, at: "2026-11-11T15:00:00Z" }
        : row,
  ];
const evaluatedLate = (row: Line) => (row.event_id === "e-3" ? { ...row, at: "2026-11-02T19:30:00Z" } : row);

describe("evidence has to be established, and named when it is not", () => {
  const ctx = loaded();
  const control = quality(ctx);
  const compared = (report: QualityReport) => compareReports(parsed(control), parsed(report));
  const blocked = ["candidate:evidence-not-reconciled"];
  const gaps = () => snapshot(ctx, new Date(AS_OF).toISOString()).gaps.join();
  const revisionKey = (sha: string) => reportKey(ctx.config, `revision:${sha}`) ?? "";
  const edited = (edits: Record<string, Line>) => {
    const byId = new Map<JsonValue | undefined, Line>(Object.entries(edits));
    return quality(load(ctx, "control", (row) => [{ ...row, ...byId.get(row.event_id) }]));
  };

  test("R91: an unmatched failed, accepted or replaced revision blocks, and pending work does not", () => {
    const flipped = edited({ "e-31": { verdict: "passed" } });
    expect(firstPass(flipped)).toEqual([5, 6, 1]);
    expect(kinds(flipped)).toEqual(["failed-revision-not-evaluated"]);
    expect(reasons(compared(flipped))).toEqual(blocked);
    expect(gaps()).toContain("failed-revision-not-evaluated 1");
    for (const [lost, ...found] of [
      [["e-22"], "accepted-revision-not-evaluated", "submission-not-evaluated"],
      [["e-21", "e-22"], "accepted-revision-not-submitted", "accepted-revision-not-evaluated"],
    ] as const) {
      const report = quality(load(ctx, "control", dropping(...lost)));
      expect(kinds(report)).toEqual([...found]);
      expect(reasons(compared(report))).toEqual(blocked);
      expect(gaps()).toContain(found[0]);
    }
    const unnamed = quality(load(ctx, "control", dropping("e-30")));
    expect(kinds(unnamed)).toContain("failed-revision-not-submitted");
    expect(kinds(quality(load(ctx, "control")))).toEqual([]);
    expect(compared(quality(ctx)).promotion).toBe("evaluable");
  });

  test("R92: a later merge is held to its own change and revision together", () => {
    const merge = { v: 1, record: "integration", event_id: "later", task_id: Q(2), at: "2026-11-05T20:00:00Z" };
    for (const [change, head, matched] of [
      ["pr/1", "b2", false],
      ["pr/2", "b1", false],
      ["pr/1", "b1", true],
      ["pr/2", "B2", true],
      [undefined, "b9", false],
      [undefined, undefined, false],
    ] as const) {
      load(ctx, "control");
      const head_sha = head?.repeat(20);
      append(ctx, QUALITY_EVENTS_FILE, { ...merge, change, head_sha });
      const report = quality(ctx);
      expect(report.total.integrated_volume).toEqual(control.total.integrated_volume);
      const found = { dimension: "revision", kind: "integration-not-matched", task: reported(ctx, 2) };
      const named = head_sha === undefined ? found : { ...found, revision: revisionKey(head_sha) };
      expect(JSON.parse(JSON.stringify(report.reconciliation.differences))).toEqual(matched ? [] : [named]);
      expect(reasons(compared(report))).toEqual(matched ? [] : blocked);
      if (!matched) expect(gaps()).toContain("integration-not-matched 1");
      if (head_sha !== undefined) expect(JSON.stringify(report)).not.toContain(head_sha);
    }
  });

  test("R93: a record that leaves out its revision or attempt, or comes too late, is no evidence", () => {
    const failed = ["failed-revision-not-submitted", "failed-revision-not-evaluated"] as const;
    const late = { at: "2026-11-11T14:00:00Z" };
    const cases: Array<[Record<string, Line>, string, ...string[]]> = [
      [{ "e-30": { revision: undefined }, "e-31": { revision: undefined } }, ...failed],
      [{ "e-31": { revision: undefined } }, "evaluation-not-submitted", "failed-revision-not-evaluated"],
      [{ "e-31": { attempt: undefined } }, "evaluation-not-submitted", "failed-revision-not-evaluated"],
      [{ "e-30": { attempt: undefined } }, "evaluation-not-submitted", "failed-revision-not-evaluated"],
      [{ "e-31": { change: "pr/9" } }, "evaluation-not-submitted", "failed-revision-not-evaluated"],
      [{ "e-30": late, "e-31": { at: "2026-11-11T15:00:00Z" } }, ...failed],
      [{ "e-31": late }, "failed-revision-not-evaluated"],
      [{ "e-21": late, "e-22": late }, "accepted-revision-not-submitted", "accepted-revision-not-evaluated"],
    ];
    for (const [edits, first, ...rest] of cases) {
      const report = edited(edits);
      expect(kinds(report)).toEqual(expect.arrayContaining([first, ...rest]));
      expect(reasons(compared(report))).toEqual(expect.arrayContaining(blocked));
      expect(gaps()).toContain(first);
    }
  });

  test("R93: the failure of an earlier attempt is no evidence for a later one at the same head", () => {
    load(ctx, "control");
    const row = { v: 1, task_id: Q(4), attempt: 2, revision: "d1".repeat(20) };
    append(
      ctx,
      QUALITY_EVENTS_FILE,
      { ...row, record: "submission", event_id: "again", at: "2026-11-11T14:00:00Z" },
      { ...row, record: "evaluation", event_id: "ok", at: "2026-11-11T15:00:00Z", evaluator: "s", verdict: "passed" },
    );
    append(ctx, TASK_OUTCOMES_FILE, {
      v: 2,
      task_id: Q(4),
      state: "failed",
      at: "2026-11-11T16:00:00Z",
      head_sha: row.revision,
    });
    expect(kinds(quality(ctx))).toContain("failed-revision-not-evaluated");
  });

  test("R94: a return known to be missing leaves rework unknown in the total and in its cohort", () => {
    const report = quality(load(ctx, "control", dropping("e-20")));
    const [total, bugfix] = both(report, "bugfix").map(({ rework }) => parts(rework));
    const open = { numerator: 0, value: null, lower_bound: 0, missing: 1 };
    expect(total).toEqual({ ...open, denominator: 7, sample_size: 6 });
    expect(bugfix).toEqual({ ...open, denominator: 3, sample_size: 2 });
    const [, feature] = both(report, "feature").map(({ rework }) => parts(rework));
    expect(feature).toEqual(whole(0, 4, 0));
    const unjudged = quality(load(ctx, "control", dropping("e-19", "e-20")));
    expect(unjudged.total.rework).toMatchObject({ denominator: 7, value: null, missing: 1 });
  });

  test("R95: a later submission cannot explain away an earlier verdict", () => {
    const lost = "9".repeat(40);
    for (const retry of [
      [],
      [{ record: "submission", attempt: 2, at: "2026-11-03T10:00:00Z" }],
      [{ record: "submission", attempt: 1, at: "2026-11-02T18:45:00Z" }],
    ]) {
      load(ctx, "control");
      const row = { v: 1, task_id: Q(1), revision: lost };
      append(
        ctx,
        QUALITY_EVENTS_FILE,
        {
          ...row,
          record: "evaluation",
          event_id: "rival",
          at: "2026-11-02T18:30:00Z",
          attempt: 1,
          evaluator: "seat-1",
          verdict: "failed",
        },
        ...retry.map((one) => ({ ...row, ...one, event_id: "retry" })),
      );
      expect(firstPass(quality(ctx))).toEqual([3, 5, 2]);
    }
    load(ctx, "control");
    append(ctx, QUALITY_EVENTS_FILE, {
      v: 1,
      record: "evaluation",
      event_id: "sibling",
      task_id: Q(2),
      at: "2026-11-03T15:30:00Z",
      attempt: 1,
      change: "pr/1",
      revision: "b2".repeat(20),
      evaluator: "seat-1",
      verdict: "failed",
    });
    expect(firstPass(quality(ctx))).toEqual([3, 5, 2]);
  });

  test("R96: a partial wait is never rounded above what was recorded", () => {
    for (const [wait_minutes, bound] of [
      [0.00006, 0],
      [10 / 60, 0.1666],
      [1.005, 1.005],
      [5, 5],
    ] as const)
      expect(edited({ "e-5": { wait_minutes } }).total.attention.wait_minutes).toEqual({
        value: null,
        lower_bound: bound,
        sample_size: 1,
        missing: 6,
      });
    const every = quality(
      load(ctx, "control", (row) => [row.record === "attention" ? { ...row, wait_minutes: 0.00006 } : row]),
    );
    expect(every.total.attention.wait_minutes).toMatchObject({ value: 0.0004, lower_bound: null, missing: 0 });
  });

  test("an install that cannot be read is named by its position, never by its path", async () => {
    const good = install();
    const absent = join(scratch(), "private-install");
    for (const command of ["quality", "baseline"])
      for (const [dirs, position] of [
        [[absent], 1],
        [[good.config.configDir, absent], 2],
      ] as const) {
        const argv = ["stats", command, "--workspace", "agent-os", "--installs", dirs.join(","), "--json"];
        const { code, out, err } = await learn(ctx, argv);
        expect({ code, out }).toEqual({ code: 2, out: "" });
        expect(err).toContain(`ak learn stats ${command}: --installs: directory ${position} holds no learning runtime`);
        for (const dir of dirs) expect(err).not.toContain(dir);
        const spaced = await learn(ctx, [...argv.slice(0, 5), good.config.configDir, absent]);
        expect(spaced.code).toBe(2);
        expect(spaced.err).not.toContain(absent);
      }
  });

  test("without a whole inventory no corrective volume and no outcome claims a zero", async () => {
    const argv = ["stats", "quality", "--workspace", "agent-os", "--from", DAYS.from, "--to", DAYS.to];
    for (const gone of [[1, 2, 3, 4, 5, 6, 7], [3, 6], [6]]) {
      const report = quality(
        load(ctx, "control", (row, file) =>
          file === WORK_INVENTORY_FILE && gone.some((n) => row.task_id === Q(n)) ? [] : [row],
        ),
      );
      for (const measures of [report.total, ...report.cohorts.map((group) => group.measures)]) {
        expect(measures.outcomes).toBeNull();
        expect(measures.verified_volume.corrective).toBeNull();
      }
      const text = (await learn(ctx, [...argv, "--as-of", new Date(AS_OF).toISOString()])).out;
      expect(text).toContain("outcomes: unknown");
      expect(text).toContain("unknown of them corrective");
      expect(text).not.toContain("outcomes: none");
    }
  });

  test("a listing whose id names no workspace is counted apart and leaves completeness unknown", async () => {
    const broken = "agent-os:Q-4";
    load(ctx, "control", (row) => [row.task_id === Q(4) ? { ...row, task_id: broken } : row]);
    const report = quality(ctx);
    expect(report.sources.work_inventory.malformed).toBe(0);
    expect(report.not_counted.unassignable_tasks).toBe(1);
    expect(report.reconciliation.completeness).toEqual({
      state: "unknown",
      reason: "1 task(s) in the work inventory whose id names no workspace",
      through: null,
    });
    expect(report.agent_os.completeness).toBe("unknown");
    expect(report.total.evidence_coverage.value).toBeNull();
    expect(reasons(compared(report))).toContain("candidate:incomplete-inventory");
    expect(gaps()).toContain("completeness unknown");
    const argv = ["stats", "quality", "--workspace", "agent-os", "--from", DAYS.from, "--to", DAYS.to];
    const text = (await learn(ctx, [...argv, "--as-of", new Date(AS_OF).toISOString()])).out;
    expect(text).toContain("1 listed task(s) whose id names no workspace");
    for (const shown of [text, JSON.stringify(report)]) expect(shown).not.toContain(broken);
    // Listed only after the window, or under another workspace's id, it is no business of this report.
    const late = { v: 1, record: "task", started_at: "2026-12-05T12:00:00Z" };
    load(ctx, "control");
    append(ctx, WORK_INVENTORY_FILE, { ...late, task_id: broken }, { ...late, task_id: "other:linear:Q-4" });
    expect(quality(ctx).reconciliation.completeness.state).toBe("known");
    append(ctx, WORK_INVENTORY_FILE, { v: 1, record: "exclusion", task_id: "agent-os:Q-5", reason: "duplicate" });
    expect(quality(ctx).reconciliation.completeness.state).toBe("unknown");
  });

  test("R97: two records without a revision pass no first evaluation", () => {
    const report = edited({ "e-2": { revision: undefined }, "e-3": { revision: undefined } });
    expect(firstPass(report)).toEqual([3, 5, 2]);
    expect(kinds(report)).toContain("first-verdict-unknown");
    expect(reasons(compared(report))).toEqual(blocked);
  });

  test("R98: the acceptance of a sibling change does not extend the time evidence had", () => {
    const report = edited({ "e-10": { at: "2026-11-03T17:00:00Z" } });
    expect(kinds(report)).toEqual(["accepted-revision-not-evaluated"]);
    expect(reasons(compared(report))).toEqual(blocked);
  });

  test("R99: work carried into the window has its failures reconciled too", () => {
    load(ctx, "control", dropping("e-19"));
    const found = kinds(quality(ctx, { from: "2026-11-06" }));
    expect(found).toEqual(["submission-not-evaluated", "failed-revision-not-evaluated"]);
    expect(snapshot(ctx, new Date(AS_OF).toISOString(), "2026-11-09").gaps.join()).not.toContain("failed-revision");
    expect(kinds(quality(load(ctx, "control"), { from: "2026-11-06" }))).toEqual([]);
  });

  test("R100, R101: a merge is held to its change where no other record names one, and on its own day", () => {
    for (const [task, change, sha, from, to] of [
      [1, "pr/unrelated", "a1", DAYS.from, DAYS.to],
      [2, "pr/1", "b2", "2026-11-09", "2026-11-12"],
    ] as const) {
      load(ctx, "control");
      const before = quality(ctx, { from, to });
      const head_sha = sha.repeat(20);
      const at = "2026-11-10T20:00:00Z";
      append(ctx, QUALITY_EVENTS_FILE, {
        v: 1,
        record: "integration",
        event_id: "l",
        task_id: Q(task),
        at,
        change,
        head_sha,
      });
      const report = quality(ctx, { from, to });
      expect(report.reconciliation.differences).toEqual([
        {
          dimension: "revision",
          kind: "integration-not-matched",
          task: reported(ctx, task),
          revision: revisionKey(head_sha),
        },
      ]);
      expect([report.total, report.cohorts, report.strata]).toEqual([before.total, before.cohorts, before.strata]);
      expect(reasons(compareReports(parsed(before), parsed(report)))).toEqual(expect.arrayContaining(blocked));
    }
  });

  test("R102: no stratum claims zero failures or silent tasks while the inventory is not whole", () => {
    const report = quality(
      load(ctx, "control", (row, file) => (file === WORK_INVENTORY_FILE && row.task_id === Q(4) ? [] : [row])),
    );
    expect(report.strata.length).toBeGreaterThan(0);
    for (const row of report.strata) expect(row).toMatchObject({ failed: null, no_outcome: null });
    const comparison = compared(report);
    expect(reasons(comparison)).toContain("candidate:incomplete-inventory");
    expect(reasons(comparison)).not.toContain("candidate:outcomes-missing");
    for (const row of comparison.strata)
      expect(row).toMatchObject({ control: { no_outcome: 0 }, candidate: { no_outcome: null } });
    expect(renderComparison(comparison).join("\n")).toContain("unknown silent");
  });

  const failure = { v: 2, state: "failed" };
  const evaluation = { v: 1, record: "evaluation", evaluator: "seat-1" };
  const submission = { v: 1, record: "submission" };

  test("R103: a failure that names no revision still has to be evaluated", () => {
    const report = quality(load(ctx, "control", headlessFailure("passed")));
    expect(kinds(report)).toEqual(["failed-revision-not-evaluated"]);
    expect(reasons(compared(report))).toEqual(blocked);
    expect(gaps()).toContain("failed-revision-not-evaluated 1");
    expect(kinds(quality(load(ctx, "control", headlessFailure("failed"))))).toEqual([]);
  });

  test("R104: one change is judged by its own outcome, never by that of a sibling", () => {
    const open: Edit = (row) =>
      row.task_id === Q(2) && (row.record === "integration" || row.state === "verified") ? [] : [row];
    load(ctx, "control", (row, file) => (row.event_id === "e-11" ? [] : open(row, file)));
    const at = "2026-11-03T16:00:00Z";
    const sha = "b1".repeat(20);
    const base = quality(ctx);
    expect(kinds(base)).toEqual([]);
    load(ctx, "control", (row, file) =>
      row.event_id === "e-11" ? [] : row.event_id === "e-10" ? [{ ...row, verdict: "failed" }] : open(row, file),
    );
    append(ctx, TASK_OUTCOMES_FILE, { ...failure, task_id: Q(2), change: "pr/1", head_sha: sha, at });
    expect(kinds(quality(ctx))).toEqual([]);
    expect(reasons(compared(quality(ctx)))).not.toContain("candidate:evidence-not-reconciled");
    load(ctx, "control", (row, file) => (row.event_id === "e-10" || row.event_id === "e-11" ? [] : open(row, file)));
    const accepted = {
      v: 2,
      task_id: Q(2),
      change: "pr/1",
      state: "verified",
      head_sha: sha,
      at,
      evidence: check(sha),
    };
    append(ctx, TASK_OUTCOMES_FILE, accepted);
    const report = quality(ctx);
    expect(kinds(report)).toEqual(["accepted-revision-not-evaluated", "submission-not-evaluated"]);
    expect(reasons(compared(report))).toContain("candidate:evidence-not-reconciled");
  });

  test("R105: a check is dated by its own line, not by a later claim or an earlier check", () => {
    const sha = "a1".repeat(20);
    load(ctx, "control", (row) => [
      row.task_id === Q(1) && row.state === "verified" ? { ...row, head_sha: undefined } : evaluatedLate(row),
    ]);
    const line = { v: 2, task_id: Q(1) };
    append(ctx, TASK_OUTCOMES_FILE, { ...line, state: "claimed", head_sha: sha, at: "2026-11-02T20:00:00Z" });
    expect(kinds(quality(ctx))).toContain("accepted-revision-not-evaluated");
    // Reopened and checked again without a head: the second check needs the second attempt's evaluation.
    load(ctx, "control");
    append(
      ctx,
      TASK_OUTCOMES_FILE,
      { ...line, state: "pending", at: "2026-11-03T10:00:00Z" },
      { ...line, state: "verified", at: "2026-11-03T12:00:00Z", evidence: check(sha) },
    );
    const again = { task_id: Q(1), attempt: 2, revision: sha };
    append(
      ctx,
      QUALITY_EVENTS_FILE,
      { ...submission, ...again, event_id: "s2", at: "2026-11-03T11:00:00Z" },
      { ...evaluation, ...again, event_id: "v2", at: "2026-11-03T11:30:00Z", verdict: "failed" },
    );
    expect(kinds(quality(ctx))).toContain("accepted-revision-not-evaluated");
  });

  test("R106: a judgment inside the window is reconciled though no figure is about its task", () => {
    const before = quality(load(ctx, "control", judgedLater("failed")), { from: "2026-11-11" });
    expect(kinds(before)).toEqual([]);
    const report = quality(load(ctx, "control", judgedLater("passed")), { from: "2026-11-11" });
    expect(kinds(report)).toEqual(["failed-revision-not-evaluated"]);
    expect([report.total, report.cohorts, report.strata]).toEqual([before.total, before.cohorts, before.strata]);
    expect(reasons(compareReports(parsed(before), parsed(report)))).toContain("candidate:evidence-not-reconciled");
  });

  test("R107: submitted and evaluated, a change no outcome names is still unmatched once merged", () => {
    load(ctx, "control");
    const sha = "9".repeat(40);
    const row = { task_id: Q(1), change: "pr/unrelated" };
    append(
      ctx,
      QUALITY_EVENTS_FILE,
      { ...submission, ...row, attempt: 1, revision: sha, event_id: "s", at: "2026-11-03T10:00:00Z" },
      {
        ...evaluation,
        ...row,
        attempt: 1,
        revision: sha,
        event_id: "v",
        at: "2026-11-03T11:00:00Z",
        verdict: "passed",
      },
      { v: 1, record: "integration", ...row, head_sha: sha, event_id: "m", at: "2026-11-03T12:00:00Z" },
    );
    const report = quality(ctx);
    expect(report.total.integrated_volume).toEqual(control.total.integrated_volume);
    expect(report.reconciliation.differences).toContainEqual({
      dimension: "revision",
      kind: "integration-not-matched",
      task: reported(ctx, 1),
      revision: revisionKey(sha),
    });
    expect(reasons(compared(report))).toContain("candidate:evidence-not-reconciled");
  });

  test("R108: an evaluation with no submission, or of another attempt, is no evidence", () => {
    const report = quality(load(ctx, "control", dropping("e-30")));
    expect(kinds(report)).toEqual(
      expect.arrayContaining(["failed-revision-not-submitted", "failed-revision-not-evaluated"]),
    );
    load(ctx, "control");
    const twin = { ...submission, task_id: Q(4), attempt: 2, revision: "d1".repeat(20), event_id: "twin" };
    append(ctx, QUALITY_EVENTS_FILE, { ...twin, at: "2026-11-10T14:00:00Z" });
    expect(kinds(quality(ctx))).toContain("failed-revision-not-evaluated");
  });

  const first = { task_id: Q(1), attempt: 1, revision: "a1".repeat(20) };

  test("R109: order holds below a millisecond, and finer times than a microsecond are refused", () => {
    const second = "2026-11-02T18:00:00";
    for (const [sent, judged, passes] of [
      ["000900", "000100", 3],
      ["000100", "000900", 4],
    ] as const)
      expect(
        edited({ "e-2": { at: `${second}.${sent}Z` }, "e-3": { at: `${second}.${judged}Z` } }).total.first_pass
          .numerator,
      ).toBe(passes);
    expect(edited({ "e-2": { at: `${second}.0000001Z` } }).sources.quality_events.malformed).toBe(1);
    expect(edited({ "e-2": { at: `${second}.000000000Z` } }).sources.quality_events.malformed).toBe(0);
  });

  test("R110: of two submissions of one instant the first written is the first, and the last the latest", () => {
    for (const event_id of ["a-first", "z-last"])
      for (const [place, passes, failed] of [
        ["after", [4, 6, 1], true],
        ["before", [3, 6, 1], false],
      ] as const) {
        const twin = { ...first, revision: "9".repeat(40) };
        load(ctx, "control", beside("e-2", { ...submission, ...twin, event_id, at: "2026-11-02T18:00:00Z" }, place));
        const verdict = { ...evaluation, ...twin, event_id: `v-${event_id}`, verdict: "failed" };
        append(ctx, QUALITY_EVENTS_FILE, { ...verdict, at: "2026-11-02T18:30:00Z" });
        expect(firstPass(quality(ctx))).toEqual([...passes]);
        const other = { ...twin, task_id: Q(4) };
        const sent = { ...submission, ...other, event_id, at: "2026-11-10T14:00:00Z" };
        load(ctx, "control", (row, file) =>
          beside("e-30", sent, place)(row, file).flatMap((one) => headlessFailure("failed")(one, file)),
        );
        append(ctx, QUALITY_EVENTS_FILE, { ...verdict, ...other, at: "2026-11-10T14:30:00Z", verdict: "passed" });
        expect(kinds(quality(ctx)).includes("failed-revision-not-evaluated")).toBe(failed);
      }
  });

  test("R111: a submission without a revision makes the next evaluation ambiguous", () => {
    load(ctx, "control");
    const bare = { ...submission, ...first, revision: undefined, event_id: "bare", at: "2026-11-02T18:30:00Z" };
    append(ctx, QUALITY_EVENTS_FILE, bare);
    const report = quality(ctx);
    expect(firstPass(report)).toEqual([3, 5, 2]);
    expect(reasons(compared(report))).toEqual(blocked);
  });

  test("R112: a failure reopened at the same instant still shows the return is missing", () => {
    load(ctx, "control", dropping("e-19", "e-20"));
    append(ctx, TASK_OUTCOMES_FILE, { v: 2, task_id: Q(3), state: "pending", at: "2026-11-05T16:00:00Z" });
    const report = quality(ctx);
    for (const { rework } of both(report, "bugfix")) expect(rework).toMatchObject({ value: null, missing: 1 });
    expect(kinds(report)).toContain("return-not-recorded");
  });

  test("R113: a check replaced within its own instant still needs its evidence", () => {
    const sha = "9".repeat(40);
    load(ctx, "control", (row) =>
      row.task_id === Q(1) && row.state === "verified" ? [{ ...row, head_sha: sha, evidence: check(sha) }, row] : [row],
    );
    const report = quality(ctx);
    // Each line has its place, so the last check stands and the first one is still held to its evidence.
    expect(report.total).toEqual(control.total);
    expect(kinds(report)).toEqual(["accepted-revision-not-submitted", "accepted-revision-not-evaluated"]);
    expect(report.reconciliation.differences[0]?.revision).toBe(revisionKey(sha));
    expect(reasons(compared(report))).toEqual(blocked);
  });

  const merge = { v: 1, record: "integration" };
  const sentBack = { v: 1, record: "return", reason: "corrective", event_id: "back", task_id: Q(3) };
  /** Q-3 with its retry submitted, claimed and not evaluated, and never merged. */
  const retried: Edit = (row) => {
    if (row.event_id === "e-22" || row.event_id === "e-23") return [];
    return [row.task_id === Q(3) && row.state === "verified" ? { ...row, state: "claimed", evidence: undefined } : row];
  };

  test("R115: a corrective return judges the retry it follows, and awaits nothing before it", () => {
    const lost = [["submission-not-evaluated", 2, revisionKey("c2".repeat(20))]];
    expect(kinds(quality(load(ctx, "control", retried)))).toEqual([]);
    append(ctx, QUALITY_EVENTS_FILE, { ...sentBack, at: "2026-11-06T17:00:00Z" });
    expect(revisionsNamed(quality(ctx))).toEqual(lost);
    expect(reasons(compared(quality(ctx)))).toContain("candidate:evidence-not-reconciled");
    expect(gaps()).toContain("submission-not-evaluated 1");
    // On a day no figure is about, the return alone brings the task in.
    load(ctx, "control", (row, file) =>
      retried(row, file).flatMap((one) => (one.task_id === Q(3) && one.state === "claimed" ? [] : [one])),
    );
    append(ctx, TASK_OUTCOMES_FILE, { ...failure, state: "abandoned", task_id: Q(3), at: "2026-11-06T20:00:00Z" });
    expect(kinds(quality(ctx, { from: "2026-11-09" }))).toEqual([]);
    append(ctx, QUALITY_EVENTS_FILE, { ...sentBack, at: "2026-11-10T17:00:00Z" });
    expect(revisionsNamed(quality(ctx, { from: "2026-11-09" }))).toEqual(lost);
    // A change of scope judges nothing, and the return of the first attempt says nothing of the second.
    load(ctx, "control", retried);
    append(ctx, QUALITY_EVENTS_FILE, { ...sentBack, reason: "scope-change", at: "2026-11-06T17:00:00Z" });
    expect(kinds(quality(ctx))).toEqual([]);
  });

  test("R115: going on to a third attempt, or saying the work was redone, judges what was outstanding", () => {
    load(ctx, "control", retried);
    const run = { v: 1, record: "run", event_id: "third", task_id: Q(3), attempt: 3, at: "2026-11-07T12:00:00Z" };
    append(ctx, QUALITY_EVENTS_FILE, run);
    expect(kinds(quality(ctx))).toContain("submission-not-evaluated");
    const claim = { v: 2, task_id: Q(7), state: "claimed", at: "2026-11-20T12:00:00Z" };
    for (const [rework, found] of [
      [true, ["submission-not-evaluated"]],
      [false, []],
    ] as const) {
      load(ctx, "control");
      append(ctx, TASK_OUTCOMES_FILE, { ...claim, rework });
      expect(kinds(quality(ctx))).toEqual([...found]);
    }
  });

  test("R115: a failed sibling accounts for a return, and the other change still awaits its verdict", () => {
    const open: Edit = (row) => {
      if (row.task_id !== Q(2)) return [row];
      if (row.record === "integration" || row.state === "verified" || row.event_id === "e-11") return [];
      return [row.event_id === "e-10" ? { ...row, verdict: "failed" } : row];
    };
    load(ctx, "control", open);
    append(ctx, QUALITY_EVENTS_FILE, { ...sentBack, task_id: Q(2), at: "2026-11-03T17:00:00Z" });
    expect(kinds(quality(ctx))).toEqual([]);
    load(ctx, "control", (row, file) => (row.event_id === "e-10" ? [] : open(row, file)));
    append(ctx, QUALITY_EVENTS_FILE, { ...sentBack, task_id: Q(2), at: "2026-11-03T17:00:00Z" });
    expect(kinds(quality(ctx)).filter((kind) => kind === "submission-not-evaluated")).toHaveLength(2);
  });

  test("a return is of the failure it follows, never of a later or an earlier one", () => {
    for (const [at, found] of [
      ["2026-11-05T14:00:00Z", ["first-submission-unknown", "return-not-recorded"]],
      ["2026-11-05T15:30:00Z", []],
      ["2026-11-06T15:00:00Z", []],
      ["2026-11-06T15:30:00Z", ["return-not-recorded"]],
    ] as const)
      expect(kinds(edited({ "e-20": { at } }))).toEqual([...found]);
  });

  test("R116: a merge that names no change has to be of every change then required", () => {
    const ofAll = { ...merge, event_id: "whole", task_id: Q(2), at: "2026-11-05T20:00:00Z" };
    for (const sha of ["b1", "b2"]) {
      load(ctx, "control");
      append(ctx, QUALITY_EVENTS_FILE, { ...ofAll, head_sha: sha.repeat(20) });
      const report = quality(ctx);
      expect(report.total).toEqual(control.total);
      expect(report.reconciliation.differences).toEqual([
        {
          dimension: "revision",
          kind: "integration-not-matched",
          task: reported(ctx, 2),
          revision: revisionKey(sha.repeat(20)),
        },
      ]);
      expect(reasons(compared(report))).toEqual(blocked);
      expect(gaps()).toContain("integration-not-matched 1");
      expect(JSON.stringify(report)).not.toContain(sha.repeat(20));
    }
    // Once the sibling is abandoned, the merge is of the one change left.
    load(ctx, "control");
    const at = "2026-11-05T19:00:00Z";
    append(ctx, TASK_OUTCOMES_FILE, { ...failure, state: "abandoned", task_id: Q(2), change: "pr/2", at });
    append(ctx, QUALITY_EVENTS_FILE, { ...ofAll, head_sha: "b1".repeat(20) });
    expect(kinds(quality(ctx))).toEqual([]);
  });

  test("R117: an outcome that names a change after its merge does not match the merge", () => {
    const sha = "9".repeat(40);
    const row = { task_id: Q(1), change: "pr/new" };
    const names = { v: 2, ...row, state: "verified", head_sha: sha, evidence: check(sha) };
    for (const [at, found] of [
      ["2026-11-03T12:00:00.000001Z", ["integration-not-matched"]],
      ["2026-11-04T12:00:00Z", ["integration-not-matched"]],
      ["2026-11-03T12:00:00Z", []],
    ] as const) {
      load(ctx, "control");
      const sent = { ...row, attempt: 1, revision: sha };
      append(
        ctx,
        QUALITY_EVENTS_FILE,
        { ...submission, ...sent, event_id: "s", at: "2026-11-03T10:00:00Z" },
        { ...evaluation, ...sent, event_id: "v", at: "2026-11-03T11:00:00Z", verdict: "passed" },
        { ...merge, ...row, head_sha: sha, event_id: "m", at: "2026-11-03T12:00:00Z" },
      );
      append(ctx, TASK_OUTCOMES_FILE, { ...names, at });
      const report = quality(ctx);
      expect(kinds(report)).toEqual([...found]);
      expect(report.total.integrated_volume).toEqual(control.total.integrated_volume);
      expect(reasons(compared(report))).toEqual(found.length > 0 ? blocked : []);
      expect(gaps().includes("integration-not-matched 1")).toBe(found.length > 0);
    }
  });

  test("R118: a verdict or a coverage gap half a millisecond later is later", () => {
    const rival = { ...evaluation, event_id: "rival", task_id: Q(1), verdict: "failed" };
    for (const [at, found] of [
      ["2026-11-02T19:00:00.000500Z", [4, 6, 1]],
      ["2026-11-02T19:00:00Z", [4, 6, 1]],
      ["2026-11-02T18:59:59.999500Z", [3, 5, 2]],
    ] as const) {
      load(ctx, "control");
      append(ctx, QUALITY_EVENTS_FILE, { ...rival, at });
      expect(firstPass(quality(ctx))).toEqual([...found]);
    }
    // Q-1 is accepted at 19:00 and merged at 21:00. Coverage has to include the instant, and no more.
    for (const [of, verified, figure] of [
      ["outcomes", "2026-11-02T19:00:00", "verified_volume"],
      ["integrations", "2026-11-02T21:00:00", "integrated_volume"],
    ] as const)
      for (const [until, known] of [
        [`${verified}.000500Z`, 1],
        [`${verified}Z`, 0],
      ] as const) {
        const short = quality(
          load(ctx, "control", (row) => {
            if (row.record !== "coverage" || row.of !== of) return [row];
            return [
              { ...row, until },
              { ...row, since: "2026-11-02T23:00:00Z" },
            ];
          }),
          { to: "2026-11-03" },
        );
        expect(short.total[figure].numerator ?? 0).toBe(known);
      }
  });

  test("R119: the cutoff a report prints reads back as the cutoff it was made at", () => {
    const at = "2026-12-19T12:00:00.000900Z";
    load(ctx, "control");
    const update = {
      v: 1,
      record: "defect",
      event_id: "update",
      task_id: Q(3),
      at: "2026-12-19T12:00:00.000500Z",
      defect_id: "D-1",
      found_at: "2026-11-10T12:00:00Z",
      status: "dismissed",
    };
    append(ctx, QUALITY_EVENTS_FILE, update);
    append(ctx, WORK_INVENTORY_FILE, {
      v: 1,
      record: "coverage",
      since: "2026-10-30T06:00:00Z",
      until: "2026-12-16T06:00:00.000250Z",
    });
    const report = quality(ctx, { asOf: timestamp(at) });
    expect(report.as_of).toBe(at);
    expect(report.defects).toEqual([]);
    expect(quality(ctx, { asOf: timestamp(report.as_of) })).toEqual(report);
    expect(quality(ctx, { asOf: Math.floor(timestamp(at)) }).defects).toHaveLength(1);
    expect(report.reconciliation.completeness.through).toBe("2026-12-16T06:00:00.000250Z");
    const installs = { config: ctx.config, others: [] };
    const saved = baselineSnapshot(installs, { workspace: "agent-os", asOf: timestamp(at) });
    expect("error" in saved ? saved.error : saved.as_of).toBe(at);
    for (const text of ["2026-12-19T12:00:00.000001Z", "2026-12-19T12:00:00.999999Z", "2026-12-19T12:00:00.500Z"])
      expect(utc(timestamp(text))).toBe(text);
  });

  test("R119: assignments within one millisecond that differ are a conflict, and not for the unscoped reader", () => {
    const other = loaded((row, file) => {
      if (file !== WORK_INVENTORY_FILE) return [];
      return [row.task_id === Q(1) && row.assigned_at ? { ...row, assigned_at: "2026-11-02T15:00:00.000400Z" } : row];
    });
    load(ctx, "control");
    expect(quality(ctx, { others: [other] }).reconciliation.differences).toContainEqual({
      dimension: "task",
      kind: "inventory-conflict",
      field: "assigned_at",
      task: reported(ctx, 1),
    });
    const { inventory } = readTaskSource([ctx.config, other.config], AS_OF);
    expect(inventory.profiles.get(taskKey(ctx.config, Q(1)) ?? "")?.conflicts).toEqual([]);
  });

  test("R121: a merge of the whole task that fails one change establishes none of them", () => {
    const report = edited({ "e-13": { change: undefined } });
    expect(kinds(report)).toEqual(["integrated-revision-not-accepted", "integration-not-matched"]);
    expect(report.total.integrated_volume).toMatchObject({ numerator: 3, unaccepted: 1 });
    expect(report.total.defect_incidence.denominator).toBe(3);
    expect(reasons(compared(report))).toEqual(expect.arrayContaining(blocked));
  });

  test("R122: of the outcome lines of one instant the last written stands", () => {
    const line = { v: 2, task_id: Q(1), at: "2026-11-02T19:00:00Z" };
    for (const state of ["pending", "failed", "claimed"])
      for (const place of ["before", "after"]) {
        load(ctx, "control", (row) => {
          if (row.task_id !== Q(1) || row.state !== "verified") return [row];
          return place === "before" ? [{ ...line, state }, row] : [row, { ...line, state }];
        });
        const { total } = quality(ctx);
        const reopened = place === "after" && state !== "claimed";
        expect(total.verified_volume).toEqual(control.total.verified_volume);
        expect(total.integrated_volume).toMatchObject(
          reopened ? { numerator: 3, unaccepted: 1, unresolved: 0 } : control.total.integrated_volume,
        );
        expect(total.outcomes).toEqual(
          reopened && control.total.outcomes
            ? { ...control.total.outcomes, verified: 4, [state]: (state === "failed" ? 1 : 0) + 1 }
            : control.total.outcomes,
        );
      }
  });

  test("R122: work reopened at the instant of its check is accepted again only by a new one", () => {
    const line = { v: 2, task_id: Q(1) };
    const sha = "a1".repeat(20);
    load(ctx, "control");
    append(
      ctx,
      TASK_OUTCOMES_FILE,
      { ...line, state: "pending", at: "2026-11-02T19:00:00Z" },
      { ...line, state: "claimed", at: "2026-11-02T20:00:00Z" },
    );
    expect(quality(ctx).total.integrated_volume).toMatchObject({ numerator: 3, unresolved: 0, unaccepted: 1 });
    const again = { ...line, state: "verified", head_sha: sha, evidence: check(sha), at: "2026-11-02T20:30:00Z" };
    append(ctx, TASK_OUTCOMES_FILE, again);
    expect(quality(ctx).total).toEqual(control.total);
  });

  test("R123: a change submitted at the instant of the first verdict is of the first attempt when written before it", () => {
    const at = "2026-11-03T16:00:00Z";
    for (const [place, found] of [
      ["before", [3, 6, 1]],
      ["after", [4, 6, 1]],
    ] as const) {
      const second = { ...submission, task_id: Q(2), attempt: 1, change: "pr/2", revision: "b2".repeat(20) };
      load(ctx, "control", (row, file) => {
        if (row.event_id === "e-9") return [];
        if (row.change === "pr/2" && row.state === "claimed") return [{ ...row, at }];
        if (row.event_id === "e-11") return [{ ...row, verdict: "failed" }];
        return beside("e-10", { ...second, event_id: "e-9", at }, place)(row, file);
      });
      expect(firstPass(quality(ctx))).toEqual([...found]);
    }
  });

  test("R124: a return is of the change that failed, whatever its siblings did meanwhile", () => {
    const sent = { ...submission, task_id: Q(2), attempt: 1 };
    const [a, b] = ["b1", "b2"].map((sha) => sha.repeat(20));
    const failed = { ...evaluation, task_id: Q(2), attempt: 1, change: "pr/1", revision: a, verdict: "failed" };
    const returned = { ...sentBack, task_id: Q(2) };
    const again = { ...sent, attempt: 2, change: "pr/1", revision: "b3".repeat(20), event_id: "again" };
    const sibling = { ...sent, change: "pr/2", revision: b, event_id: "b" };
    const opening = { ...sent, change: "pr/1", revision: a, event_id: "a", at: hourOf(15) };
    for (const [records, lost] of [
      [
        [
          { ...returned, at: hourOf(16) },
          { ...sibling, at: hourOf(17) },
          { ...failed, event_id: "f", at: hourOf(18) },
          { ...again, at: hourOf(19) },
        ],
        false,
      ],
      [
        [
          { ...failed, event_id: "f", at: hourOf(16) },
          { ...sibling, at: hourOf(17) },
        ],
        false,
      ],
      [
        [
          { ...failed, event_id: "f", at: hourOf(16) },
          { ...sibling, at: hourOf(17) },
          { ...again, at: hourOf(18) },
        ],
        true,
      ],
      [
        [
          { ...failed, event_id: "f", at: hourOf(16) },
          { ...sibling, attempt: 2, at: hourOf(17) },
        ],
        true,
      ],
    ] as const) {
      load(ctx, "control", (row) =>
        row.task_id === Q(2) && row.record !== "task" && row.record !== "attempt" ? [] : [row],
      );
      append(ctx, QUALITY_EVENTS_FILE, opening, ...records);
      expect(kinds(quality(ctx)).includes("return-not-recorded")).toBe(lost);
    }
  });

  test("R125: a return lost by a retry inside the window is named when the first submission was before it", () => {
    const report = quality(load(ctx, "control", dropping("e-20")), { from: "2026-11-06" });
    expect(kinds(report)).toEqual(["return-not-recorded"]);
    const before = quality(load(ctx, "control"), { from: "2026-11-06" });
    expect(kinds(before)).toEqual([]);
    expect(reasons(compareReports(parsed(before), parsed(report)))).toEqual(expect.arrayContaining(blocked));
  });

  test("R126: a merge without a head blocks also when its own day is outside the window", () => {
    load(ctx, "control");
    append(ctx, QUALITY_EVENTS_FILE, { ...merge, event_id: "headless", task_id: Q(5), at: "2026-12-01T12:00:00Z" });
    const report = quality(ctx);
    expect(kinds(report)).toContain("integrated-revision-not-recorded");
    expect(report.total.integrated_volume).toEqual(control.total.integrated_volume);
    expect(reasons(compared(report))).toEqual(expect.arrayContaining(blocked));
    expect(gaps()).toContain("integrated-revision-not-recorded 1");
  });

  test("R128: any number of lines of one instant are read in the order they were written", () => {
    const at = "2026-11-02T19:00:00Z";
    for (const copies of [1, 40])
      for (const states of [
        ["verified", "failed"],
        ["failed", "verified"],
      ]) {
        load(ctx, "control", (row) => (row.task_id === Q(1) && row.v === 2 ? [] : [row]));
        const lines = states.flatMap((state) =>
          Array.from({ length: copies }, (_, n) => {
            const head_sha = String(10 + n).repeat(20);
            const evidence = state === "verified" ? check(head_sha) : undefined;
            return { v: 2, task_id: Q(1), change: `pr/${n}`, state, at, head_sha, evidence };
          }),
        );
        append(ctx, TASK_OUTCOMES_FILE, ...lines);
        const { total } = quality(ctx);
        expect(total.verified_volume).toEqual(control.total.verified_volume);
        expect(total.outcomes?.failed).toBe(states[1] === "failed" ? 2 : 1);
      }
  });

  test("R129: of two verdicts of one instant the first written is the first", () => {
    const twin = { ...evaluation, ...first, event_id: "twin", at: "2026-11-02T19:00:00Z" };
    for (const [place, verdict, found] of [
      ["after", "failed", [4, 6, 1]],
      ["before", "failed", [3, 6, 1]],
      ["before", "passed", [4, 6, 1]],
    ] as const) {
      load(ctx, "control", beside("e-3", { ...twin, verdict }, place));
      expect(firstPass(quality(ctx))).toEqual([...found]);
      expect(kinds(quality(ctx))).toEqual([]);
    }
  });

  test("R130, R144: work is first accepted once, whatever its instant or any later one also holds", () => {
    const plain = loaded();
    const sha = "a1".repeat(20);
    const line = { v: 2, task_id: Q(1) };
    load(ctx, "control");
    append(
      ctx,
      TASK_OUTCOMES_FILE,
      { ...line, state: "pending", at: "2026-11-02T19:00:00Z" },
      { ...line, state: "verified", head_sha: sha, evidence: check(sha), at: "2026-11-03T19:00:00Z" },
      ...Array.from({ length: 12 }, (_, n) => ({ ...line, change: `pr/${n}`, state: "pending", at: hourOf(20) })),
    );
    for (const [from, to] of [
      ["2026-11-02", "2026-11-03"],
      ["2026-11-03", "2026-11-04"],
    ] as const) {
      const { verified_volume: volume, latency } = quality(ctx, { from, to }).total;
      const before = quality(plain, { from, to }).total;
      expect(volume).toEqual(before.verified_volume);
      expect(latency.value).toBe(before.latency.value);
    }
  });

  test("R131: a change abandoned at the instant it is reopened completes the merges of the others", () => {
    const at = "2026-11-04T20:00:00Z";
    for (const states of [
      ["pending", "abandoned"],
      ["abandoned", "pending"],
    ]) {
      load(ctx, "control", dropping("e-13"));
      expect(quality(ctx).total.integrated_volume).toMatchObject({ numerator: 3, missing: 0 });
      for (const state of states) append(ctx, TASK_OUTCOMES_FILE, { v: 2, task_id: Q(2), change: "pr/2", state, at });
      const report = quality(ctx);
      expect(report.total.integrated_volume).toMatchObject({ numerator: 4, missing: 0, unresolved: 0 });
      expect(report.total.days[2]?.integrated).toBe(1);
    }
  });

  test("R132: of two attempts submitted at one instant, the last written is the one that failed", () => {
    for (const ids of [
      ["x-1", "x-2"],
      ["x-2", "x-1"],
    ])
      for (const [attempts, lost] of [
        [[1, 2], false],
        [[2, 1], true],
      ] as const) {
        load(ctx, "control", (row) =>
          row.task_id === Q(2) && row.record !== "task" && row.record !== "attempt" ? [] : [row],
        );
        const sent = { ...submission, task_id: Q(2), change: "pr/1", revision: "b1".repeat(20), at: hourOf(15) };
        append(ctx, QUALITY_EVENTS_FILE, ...attempts.map((attempt, n) => ({ ...sent, attempt, event_id: ids[n] })), {
          ...sent,
          attempt: 2,
          event_id: "b",
          change: "pr/2",
          at: hourOf(17),
        });
        append(ctx, TASK_OUTCOMES_FILE, { ...failure, task_id: Q(2), change: "pr/1", at: hourOf(16) });
        expect(kinds(quality(ctx)).includes("return-not-recorded")).toBe(lost);
      }
  });

  test("R135: a task stands as the last line of its last instant leaves it", () => {
    load(ctx, "control");
    append(ctx, TASK_OUTCOMES_FILE, { v: 2, task_id: Q(5), state: "pending", at: "2026-11-12T04:30:00Z" });
    const { total } = quality(ctx);
    expect(total.outcomes).toMatchObject({ verified: 4, pending: 1, missing: 0 });
    expect(total.verified_volume).toEqual(control.total.verified_volume);
    expect(total.backlog).toMatchObject({ tasks: 0, unknown: 0 });
  });

  test("R136: both changes written before the first verdict of their instant are of the first attempt", () => {
    const report = edited({ "e-10": { at: hourOf(15) }, "e-11": { verdict: "failed" } });
    expect(firstPass(report)).toEqual([3, 6, 1]);
    expect(kinds(report)).not.toContain("first-verdict-unknown");
  });

  test("R137: one failure accounts for one return", () => {
    const sent = { ...submission, task_id: Q(2) };
    const opening = { ...sent, attempt: 1, change: "pr/1", revision: "b1".repeat(20) };
    const returned = { ...sentBack, task_id: Q(2) };
    const records = [
      { ...opening, event_id: "a", at: hourOf(15) },
      { ...evaluation, ...opening, record: "evaluation", event_id: "f", verdict: "failed", at: hourOf(16) },
      { ...returned, at: hourOf(17) },
      { ...sent, attempt: 2, change: "pr/2", revision: "b2".repeat(20), event_id: "b", at: hourOf(18) },
    ];
    load(ctx, "control", (row) =>
      row.task_id === Q(2) && row.record !== "task" && row.record !== "attempt" ? [] : [row],
    );
    append(ctx, QUALITY_EVENTS_FILE, ...records);
    expect(kinds(quality(ctx))).not.toContain("submission-not-evaluated");
    append(ctx, QUALITY_EVENTS_FILE, { ...returned, event_id: "again", at: hourOf(19) });
    expect(revisionsNamed(quality(ctx))).toContainEqual(["submission-not-evaluated", 2, revisionKey("b2".repeat(20))]);
  });

  test("R138: merging a change named later does not integrate work accepted under no name", () => {
    for (const [sha, state] of [
      ["9".repeat(40), { numerator: 3, unresolved: 1 }],
      // At the same head it is the same work, which only now has its name.
      ["a1".repeat(20), { numerator: 4, unresolved: 0 }],
    ] as const) {
      const row = { task_id: Q(1), change: "pr/new" };
      const sent = { ...row, attempt: 1, revision: sha };
      load(ctx, "control", dropping("e-4"));
      append(
        ctx,
        QUALITY_EVENTS_FILE,
        { ...submission, ...sent, event_id: "s", at: hourOf(10) },
        { ...evaluation, ...sent, event_id: "v", at: hourOf(11), verdict: "passed" },
        { ...merge, ...row, head_sha: sha, event_id: "m", at: hourOf(13) },
      );
      append(ctx, TASK_OUTCOMES_FILE, {
        v: 2,
        ...row,
        state: "verified",
        head_sha: sha,
        evidence: check(sha),
        at: hourOf(12),
      });
      expect(quality(ctx).total.integrated_volume).toMatchObject(state);
    }
  });

  test("R139: a merge without a head at the instant of another decides only when written first, and blocks anyway", () => {
    const bare = { ...merge, event_id: "bare", task_id: Q(1), at: "2026-11-02T21:00:00Z" };
    for (const [place, figure, kind] of [
      ["before", { numerator: 3, value: null, unresolved: 1 }, "integrated-revision-not-recorded"],
      ["after", control.total.integrated_volume, "integration-not-matched"],
    ] as const) {
      const report = quality(load(ctx, "control", beside("e-4", bare, place)));
      expect(report.total.integrated_volume).toMatchObject(figure);
      expect(kinds(report)).toEqual([kind]);
      expect(reasons(compared(report))).toEqual(expect.arrayContaining(blocked));
    }
  });

  test("R141: the history of another workspace's tasks is not kept", () => {
    load(ctx, "control");
    const line = { v: 2, task_id: "other:linear:Q-1", at: "2026-11-02T19:00:00Z" };
    append(ctx, TASK_OUTCOMES_FILE, { ...line, state: "pending" }, { ...line, state: "failed" });
    const { outcomes } = readTaskSource([ctx.config], AS_OF, "agent-os");
    const foreign = outcomes.history.get(taskKey(ctx.config, "other:linear:Q-1") ?? "");
    expect(foreign).toMatchObject({ workspace: "other", timeline: [] });
    expect(quality(ctx)).toEqual(control);
  });

  test("of two lines of one instant that disagree on rework the last written stands", () => {
    const line = { v: 2, task_id: Q(5), state: "claimed", at: "2026-11-12T04:30:00Z" };
    for (const [said, numerator] of [
      [[true], 2],
      [[true, false], 1],
      [[false, true], 2],
    ] as const) {
      load(ctx, "control");
      append(ctx, TASK_OUTCOMES_FILE, ...said.map((rework) => ({ ...line, rework })));
      expect(quality(ctx).total.rework).toMatchObject({ numerator, missing: 0 });
    }
  });

  test("R143: work accepted between two lines of one instant was accepted, and in the other order never", () => {
    const line = { v: 2, task_id: Q(2), at: "2026-11-03T18:00:00Z" };
    for (const [place, accepted] of [
      ["after", 1],
      ["before", 0],
    ] as const) {
      load(ctx, "control", (row) => {
        // pr/1 is reopened at the instant that verifies pr/2, and nothing verifies it again.
        const reopened = { ...line, change: "pr/1", state: "pending" };
        if (row.task_id !== Q(2) || row.state !== "verified" || row.at !== line.at) return [row];
        return place === "before" ? [reopened, row] : [row, reopened];
      });
      const { total } = quality(ctx, { from: "2026-11-03", to: "2026-11-04" });
      expect(total.verified_volume).toMatchObject({ numerator: accepted, missing: 0 });
      expect(total.outcomes).toMatchObject({ verified: 0, pending: 1 });
    }
  });

  test("R145: of two heads submitted at one instant the first written was replaced, and the other waits", () => {
    const sent = { ...submission, task_id: Q(7), attempt: 1, revision: "9".repeat(40), at: "2026-11-20T10:00:00Z" };
    for (const [place, sha] of [
      ["before", "9".repeat(40)],
      ["after", "a7".repeat(20)],
    ] as const) {
      const report = quality(load(ctx, "control", beside("e-47", { ...sent, event_id: "twin" }, place)));
      expect(revisionsNamed(report)).toEqual([["submission-not-evaluated", 1, revisionKey(sha)]]);
      expect(reasons(compared(report))).toEqual(blocked);
    }
    // The same submission under a second id replaces nothing, and is still awaiting its verdict.
    const copy = { ...sent, revision: "A7".repeat(20), event_id: "copy" };
    expect(quality(load(ctx, "control", beside("e-47", copy, "after")))).toEqual(control);
  });

  test("R146: one failure accounts for one of two returns of one instant", () => {
    const sent = { ...submission, task_id: Q(2), attempt: 1, at: hourOf(15) };
    const failing = { change: "pr/1", revision: "b1".repeat(20) };
    const returned = { ...sentBack, task_id: Q(2), at: hourOf(17) };
    load(ctx, "control", (row) =>
      row.task_id === Q(2) && row.record !== "task" && row.record !== "attempt" ? [] : [row],
    );
    append(
      ctx,
      QUALITY_EVENTS_FILE,
      { ...sent, ...failing, event_id: "a" },
      { ...sent, change: "pr/2", revision: "b2".repeat(20), event_id: "b" },
      { ...evaluation, task_id: Q(2), attempt: 1, ...failing, event_id: "f", verdict: "failed", at: hourOf(16) },
      returned,
    );
    expect(kinds(quality(ctx))).not.toContain("submission-not-evaluated");
    append(ctx, QUALITY_EVENTS_FILE, { ...returned, event_id: "again" });
    expect(revisionsNamed(quality(ctx))).toContainEqual(["submission-not-evaluated", 1, revisionKey("b2".repeat(20))]);
  });

  test("R147: a repair whose first acceptance is not known leaves the corrective count unknown", () => {
    expect(control.total.verified_volume.corrective).toBe(1);
    // Q-6 repairs D-1. It started at 14:00 and was verified at 15:00 on November 11.
    load(ctx, "control", gap("2026-11-11T14:20:00Z", "2026-11-11T14:40:00Z"));
    const report = quality(ctx);
    expect(report.defects[0]?.corrective_tasks).toHaveLength(1);
    expect(both(report, "bugfix").map(({ verified_volume: { corrective } }) => corrective)).toEqual([null, null]);
    // Once it is known to be accepted, or known not to be by the end of the window, the count is whole.
    load(ctx, "control", gap("2026-11-11T15:30:00Z", "2026-11-11T15:40:00Z"));
    expect(quality(ctx).total.verified_volume.corrective).toBe(1);
    const early = { from: "2026-11-02", to: "2026-11-11" };
    load(ctx, "control", gap("2026-11-11T14:20:00Z", "2026-11-11T14:40:00Z"));
    expect(quality(ctx, early).total.verified_volume.corrective).toBe(0);
  });

  test("R149: a merge of the whole task is not of a submitted change that never had its head", () => {
    const sent = { task_id: Q(1), attempt: 1, change: "pr/new", revision: "9".repeat(40) };
    load(ctx, "control");
    append(
      ctx,
      QUALITY_EVENTS_FILE,
      { ...submission, ...sent, event_id: "s", at: "2026-11-02T20:00:00Z" },
      { ...evaluation, ...sent, event_id: "v", at: "2026-11-02T20:30:00Z", verdict: "passed" },
    );
    const report = quality(ctx);
    expect(kinds(report)).toEqual(["integrated-revision-not-accepted", "integration-not-matched"]);
    expect(report.total.integrated_volume).toMatchObject({ numerator: 3, unaccepted: 1 });
    expect(reasons(compared(report))).toEqual(expect.arrayContaining(blocked));
    expect(gaps()).toContain("integration-not-matched 1");
  });

  test("R150: a failed evaluation whose submission is lost still needs a return before the next attempt", () => {
    const row = { task_id: Q(2), revision: "b2".repeat(20) };
    for (const [at, attempt, lost] of [
      [undefined, 2, true],
      [undefined, 1, false],
      [hourOf(17), 2, false],
    ] as const) {
      load(ctx, "control", (one) => {
        if (one.event_id === "e-9") return [];
        return [one.event_id === "e-11" ? { ...one, at: hourOf(16), verdict: "failed" } : one];
      });
      const next = { ...submission, ...row, change: "pr/1", revision: "b3".repeat(20), attempt, event_id: "next" };
      append(ctx, QUALITY_EVENTS_FILE, { ...next, at: hourOf(19) });
      if (at !== undefined) append(ctx, QUALITY_EVENTS_FILE, { ...sentBack, task_id: Q(2), at });
      const report = quality(ctx);
      expect(kinds(report).includes("return-not-recorded")).toBe(lost);
      expect(kinds(report)).toContain("evaluation-not-submitted");
    }
  });

  const q2 = { task_id: Q(2), change: "pr/1" };
  const sentAt = (hour: number, attempt: number, sha: string) => ({
    ...submission,
    ...q2,
    attempt,
    revision: sha.repeat(20),
    event_id: `s-${hour}`,
    at: hourOf(hour),
  });
  const failedAt = (hour: number, attempt: number, sha: string) => ({
    ...evaluation,
    ...q2,
    attempt,
    revision: sha.repeat(20),
    event_id: `f-${hour}`,
    verdict: "failed",
    at: hourOf(hour),
  });
  const returnedAt = (hour: number) => ({ ...sentBack, task_id: Q(2), event_id: `r-${hour}`, at: hourOf(hour) });

  const flag = (hour: number, rework = true) => ({ v: 2, ...q2, state: "claimed", rework, at: hourOf(hour) });
  const failureOf = (revision?: string) => ({ ...failure, ...q2, head_sha: revision?.repeat(20), at: hourOf(17) });

  test("R152: after a merge of an unknown change, every day that may have completed the task is unknown", () => {
    const dropped = { v: 2, task_id: Q(2), change: "pr/2", state: "abandoned", at: "2026-11-05T20:00:00Z" };
    const third = { v: 2, task_id: Q(2), change: "pr/3", state: "pending", at: hourOf(17) };
    const stray = { "e-12": { change: "pr/unknown" } };
    for (const [edits, lines, integrated] of [
      // November 2 to 6. The stray of the 3rd may be of pr/1, so the merge of pr/2 on the 4th may be the last.
      [stray, [], [1, null, null, 0, 1]],
      // pr/2 is merged by nobody and abandoned on the 5th instead.
      [{ ...stray, "e-13": { at: "2026-12-10T20:00:00Z" } }, [dropped], [1, null, 0, null, 1]],
      // With a third change open, one stray cannot be both that are missing on the 4th.
      [stray, [third], [1, null, 0, 0, 1]],
      // A merge of each change settles it, whatever else was merged.
      [{}, [], [1, 0, 1, 0, 1]],
    ] as const) {
      const byId = new Map<JsonValue | undefined, Line>(Object.entries(edits));
      load(ctx, "control", (row) => [{ ...row, ...byId.get(row.event_id) }]);
      append(ctx, TASK_OUTCOMES_FILE, ...lines);
      const report = quality(ctx);
      expect(report.total.days.slice(0, 5).map((day) => day.integrated)).toEqual([...integrated]);
      expect(report.total.integrated_volume.unresolved).toBe(integrated[1] === null ? 1 : 0);
    }
  });

  test("R152: a day that completes the task after an uncertain one is as uncertain", () => {
    // Work accepted under no name waits beside pr/new. Merging pr/new leaves it open, and its own merge completes both.
    const sha = "9".repeat(40);
    const row = { task_id: Q(1), change: "pr/new" };
    load(ctx, "control", dropping("e-4"));
    append(
      ctx,
      QUALITY_EVENTS_FILE,
      { ...submission, ...row, attempt: 1, revision: sha, event_id: "s", at: hourOf(10) },
      { ...evaluation, ...row, attempt: 1, revision: sha, event_id: "v", at: hourOf(11), verdict: "passed" },
      { ...merge, ...row, head_sha: sha, event_id: "m", at: hourOf(13) },
      { ...merge, task_id: Q(1), head_sha: "a1".repeat(20), event_id: "n", at: "2026-11-05T13:00:00Z" },
    );
    append(ctx, TASK_OUTCOMES_FILE, {
      v: 2,
      ...row,
      state: "verified",
      head_sha: sha,
      evidence: check(sha),
      at: hourOf(12),
    });
    const { days } = quality(ctx).total;
    expect([days[1]?.integrated, days[3]?.integrated]).toEqual([null, null]);
  });

  test("R153: a failure of a head nobody submitted is not explained by the return of an older one", () => {
    for (const [back, failing, lost] of [
      [16, failedAt(17, 1, "b2"), true],
      [18, failedAt(17, 1, "b2"), false],
      [16, failedAt(17, 1, "b1"), false],
      [16, failureOf("b2"), true],
      [18, failureOf("b2"), false],
      // One that names no head may be of the submission that was sent back.
      [16, failureOf(), false],
    ] as const) {
      load(ctx, "control", withoutQ2);
      append(ctx, QUALITY_EVENTS_FILE, sentAt(15, 1, "b1"), returnedAt(back), sentAt(19, 1, "b3"));
      append(ctx, "verdict" in failing ? QUALITY_EVENTS_FILE : TASK_OUTCOMES_FILE, failing);
      const report = quality(ctx);
      expect(kinds(report).includes("return-not-recorded")).toBe(lost);
      if (lost) expect(reasons(compared(report))).toEqual(expect.arrayContaining(blocked));
    }
  });

  test("R154: a line that says the work was redone explains one resubmission, and no other", () => {
    for (const [returns, flags, lost] of [
      [[], [], true],
      [[17], [], true],
      [[17, 20], [], false],
      // The reported case: the first retry is flagged, and the second has nothing.
      [[17], [flag(18)], true],
      [[], [flag(18)], true],
      [[17], [flag(22)], false],
      [[], [flag(18), flag(22)], false],
      [[], [flag(22)], true],
      // Said before any retry, it is of the next.
      [[20], [flag(16)], false],
      [[17], [flag(22), flag(23, false)], true],
    ] as const) {
      load(ctx, "control", withoutQ2);
      append(
        ctx,
        QUALITY_EVENTS_FILE,
        sentAt(15, 1, "b1"),
        failedAt(16, 1, "b1"),
        sentAt(18, 2, "b2"),
        failedAt(19, 2, "b2"),
        sentAt(21, 3, "b3"),
        ...returns.map(returnedAt),
      );
      append(ctx, TASK_OUTCOMES_FILE, ...flags);
      const report = quality(ctx);
      expect(kinds(report).includes("return-not-recorded")).toBe(lost);
      expect(gaps().includes("return-not-recorded 1")).toBe(lost);
      // The task is reworked all the same once a return or the flag says so.
      const known = returns.length > 0 || flags.at(-1)?.rework === true;
      expect(report.total.rework.numerator).toBe(known ? 2 : 1);
    }
  });

  test("R155: work that went on to a retry with no submission lacks its first one, however it stands", () => {
    for (const [attempt, state, lost] of [
      [2, "pending", true],
      [2, "abandoned", true],
      // A first attempt that is under way or was given up had nothing to submit.
      [1, "pending", false],
      [1, "abandoned", false],
    ] as const) {
      load(ctx, "control", withoutQ2);
      append(ctx, QUALITY_EVENTS_FILE, { ...runOf(attempt), at: hourOf(16) });
      append(ctx, TASK_OUTCOMES_FILE, { v: 2, task_id: Q(2), state, at: hourOf(17) });
      const report = quality(ctx);
      expect(kinds(report).includes("first-submission-unknown")).toBe(lost);
      expect(firstPass(report)).toEqual([3, 5, lost ? 2 : 1]);
      expect(report.total.first_pass.submission_unrecorded).toBe(lost ? 1 : 0);
      if (lost) {
        expect(report.total.rework).toMatchObject({ value: null, missing: 1 });
        expect(reasons(compared(report))).toEqual(expect.arrayContaining(blocked));
      }
    }
  });

  test("R148: many verdicts and retries of one instant are read at once", () => {
    const row = { ...first, at: "2026-11-02T19:00:00Z" };
    load(ctx, "control");
    append(
      ctx,
      QUALITY_EVENTS_FILE,
      ...Array.from({ length: 200 }, (_, n) => ({ ...evaluation, ...row, event_id: `v-${n}`, verdict: "passed" })),
      ...Array.from({ length: 200 }, (_, n) => ({
        v: 1,
        record: "run",
        task_id: Q(1),
        attempt: 2,
        at: row.at,
        event_id: `r-${n}`,
      })),
    );
    expect(firstPass(quality(ctx))).toEqual([4, 6, 1]);
  });
});
