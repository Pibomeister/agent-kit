/** The quality reports as text. `--json` carries more: every figure with its window, sources and sample. */
import type { Comparison } from "./compare.ts";
import type { Figure, Measures } from "./measures.ts";
import type { BaselineSnapshot, QualityReport } from "./report.ts";

const shown = (value: number | null) => (value === null ? "unknown" : String(value));

function figureText(figure: Figure): string {
  const bound = figure.lower_bound === null ? "" : `, at least ${figure.lower_bound}`;
  return `${shown(figure.value)}${bound} ${figure.unit} (${shown(figure.numerator)} / ${shown(figure.denominator)}; n ${figure.sample_size}, missing ${figure.missing}; ${figure.source.join(" + ")})`;
}

function statedText({ value, lower_bound, sample_size, missing }: Measures["attention"]["decisions"]): string {
  const bound = lower_bound === null ? "" : `, at least ${lower_bound}`;
  return `${shown(value)}${bound} (n ${sample_size}, missing ${missing})`;
}

function counts(values: Readonly<Record<string, number>> | null): string {
  if (values === null) return "unknown";
  const some = Object.entries(values).filter(([, count]) => count > 0);
  return some.map(([name, count]) => `${name} ${count}`).join(", ") || "none";
}

function measureLines(measures: Measures): string[] {
  const { verified_volume, integrated_volume, backlog, defect_incidence: defects, latency } = measures;
  const { first_pass, rework, evidence_coverage, attention, efficiency } = measures;
  const { outstanding } = latency;
  return [
    `tasks started: ${shown(measures.tasks)}; outcomes: ${counts(measures.outcomes)}`,
    `verified volume: ${figureText(verified_volume)}; ${shown(verified_volume.corrective)} of them corrective`,
    `integrated volume: ${figureText(integrated_volume)}; ${shown(integrated_volume.unaccepted)} merged without acceptance; ${integrated_volume.unresolved} unresolved`,
    `verified, not merged: ${shown(backlog.tasks)}, age median ${shown(backlog.median_hours)} h, p95 ${shown(backlog.p95_hours)} h; ${backlog.unknown} more unknown`,
    `defect incidence: ${figureText(defects)}; ${defects.unresolved_integrations} unresolved mature integrations`,
    `  incidents ${shown(defects.incidents.total)}${defects.incidents_complete ? "" : " (incomplete)"} (${counts(defects.incidents.by_severity)}; production ${shown(defects.incidents.production)}); tasks by worst defect: ${counts(defects.affected_by_severity)}`,
    `  immature: ${shown(defects.immature.tasks)} task(s), ${shown(defects.immature.affected)} already affected; left out: ${counts(defects.left_out)}`,
    `first-pass acceptance: ${figureText(first_pass)}`,
    `rework: ${figureText(rework)}; scope changes on ${shown(rework.scope_changes)} task(s)`,
    `evidence coverage: ${figureText(evidence_coverage)}; lacking ${counts(evidence_coverage.missing_fields)}`,
    `attention: ${figureText(attention)}; decisions ${statedText(attention.decisions)}; minutes waited ${statedText(attention.wait_minutes)}`,
    `efficiency: ${figureText(efficiency.tokens)}`,
    `  ${figureText(efficiency.judge_calls)}`,
    `  ${figureText(efficiency.cost_usd)}`,
    `latency: median ${figureText(latency)}; p95 ${shown(latency.p95)} h`,
    `outstanding: ${shown(outstanding.tasks)} task(s), age median ${shown(outstanding.median_hours)} h, p95 ${shown(outstanding.p95_hours)} h, oldest ${shown(outstanding.max_hours)} h`,
  ];
}

function reconciliationLines({ reconciliation, not_counted: apart }: QualityReport): string[] {
  const { completeness, tasks, attempts, revisions, differences } = reconciliation;
  return [
    `completeness: ${completeness.state}${completeness.reason === null ? ` through ${completeness.through}` : ` (${completeness.reason})`}`,
    `tasks: ${tasks.listed} listed, ${tasks.observed} observed, ${tasks.with_outcome} with an outcome, ${tasks.with_every_field} with every field; ${tasks.not_listed} reported on and not listed (${tasks.not_listed_verified} verified)`,
    `attempts: ${attempts.listed} listed, ${attempts.observed} observed, ${attempts.matched} in both; ${attempts.tasks_without_listed} task(s) list none`,
    `revisions: ${revisions.accepted} accepted, ${revisions.submitted} submitted, ${revisions.evaluated} evaluated; ${revisions.tasks_without_submitted} verified task(s) name no submitted revision`,
    `not counted: excluded ${counts(apart.excluded)}; ${apart.unlinked_sessions} session(s) with no task and ${apart.unplaced_tasks} task(s) only sessions name, over every workspace; ${apart.unassignable_tasks} listed task(s) whose id names no workspace`,
    `differences: ${differences.length}`,
    ...differences.map(
      ({ dimension, kind, task, attempt, revision, field }) =>
        `  ${dimension} ${kind} ${task}${field === undefined ? "" : " " + field}${attempt === undefined ? "" : ` attempt ${attempt}`}${revision === undefined ? "" : ` revision ${revision}`}`,
    ),
  ];
}

function source(name: string, { state, malformed }: { state: string; malformed: number }): string {
  return `${name} ${state}${malformed > 0 ? `, ${malformed} malformed` : ""}`;
}

export function renderQuality(report: QualityReport): string[] {
  const { window, definition, sources } = report;
  const conflicts = sources.quality_events.conflicting;
  return [
    `quality cohorts, ${window.first_day} up to ${window.end_day} (${window.timezone} days), as of ${report.as_of}, ${report.installs} install(s)`,
    `definition ${definition.id} v${definition.version} ${definition.sha256.slice(0, 12)}`,
    `sources: ${source("task outcomes", sources.task_outcomes)}; ${source("work inventory", sources.work_inventory)}; ${source("quality events", sources.quality_events)}${conflicts > 0 ? `, ${conflicts} conflicting id(s)` : ""}`,
    "",
    "Reconciliation with the work inventory",
    ...reconciliationLines(report),
    "",
    "All tasks",
    ...measureLines(report.total),
    "",
    "Per day (verified / integrated)",
    ...report.total.days.map(({ day, verified, integrated }) => `${day}  ${shown(verified)} / ${shown(integrated)}`),
    ...report.cohorts.flatMap(({ labels, measures }) => [
      "",
      `Cohort ${Object.entries(labels)
        .map(([name, label]) => `${name}=${label}`)
        .join(" ")}`,
      ...measureLines(measures),
    ]),
    ...(report.defects.length === 0 ? [] : ["", "Defects in the rate"]),
    ...report.defects.map(
      (link) =>
        `${link.defect}  ${link.severity ?? "unrated"}  caused by ${link.task}, day ${link.days_after_merge} after its merge; repaired by ${link.corrective_tasks.join(", ") || "no linked task"}`,
    ),
  ];
}

export function renderBaseline(snapshot: BaselineSnapshot): string[] {
  const { definition, report } = snapshot;
  return [
    `baseline ${definition.id} v${definition.version} ${definition.sha256.slice(0, 12)}, as of ${snapshot.as_of}: ${snapshot.period}`,
    snapshot.started_at === null
      ? "started: not yet"
      : `started: ${snapshot.started_at}; counts ${snapshot.first_day} up to ${snapshot.end_day}, mature ${snapshot.matures_at}`,
    `days counted: ${snapshot.days_counted} of ${snapshot.days_wanted}; AgentKit versions: ${snapshot.agentkit_versions.join(", ") || "none recorded"}`,
    ...snapshot.gaps.map((gap) => `gap: ${gap}`),
    ...(report === null ? [] : ["", ...renderQuality(report)]),
  ];
}

export function renderComparison(comparison: Comparison): string[] {
  const { mix_distance: mix } = comparison;
  return [
    `promotion: ${comparison.promotion}${comparison.promotion === "evaluable" ? " (not an approval)" : ""}`,
    ...comparison.blocks.map(({ reason, arm, detail }) => `  ${reason} (${arm}): ${detail}`),
    `task mix distance: listed ${shown(mix.listed)}, verified ${shown(mix.verified)}, integrated ${shown(mix.integrated)}, at most ${mix.max}`,
    ...comparison.strata.map(
      ({ work_class, risk, repository, control, candidate }) =>
        `  ${work_class}/${risk}/${repository}: control ${control.listed} listed, ${control.verified} verified, ${control.integrated} integrated, ${shown(control.no_outcome)} silent; candidate ${candidate.listed} listed, ${candidate.verified} verified, ${candidate.integrated} integrated, ${shown(candidate.no_outcome)} silent`,
    ),
  ];
}
