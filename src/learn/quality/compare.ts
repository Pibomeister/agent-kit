/**
 * `ak learn stats quality-compare`: whether two quality reports can be compared at all. It blocks a
 * promotion and never makes one: with no reason to block it says only that the evidence may be
 * evaluated. Effect sizes, intervals and the decision belong to the experiment that reads the reports.
 *
 * The case it exists for is a candidate that looks better because of what is missing: it was given easier
 * tasks, it finished only the easier ones, or its failures were never reported. Each shows in the listed
 * work, which the candidate's own telemetry does not write.
 */
import Ajv from "ajv";
import { coverageRatio } from "./measures.ts";
import { DEFINITION } from "./definition.ts";
import { unreconciled } from "./reconcile.ts";

interface ComparedStratum {
  repository: string;
  work_class: string;
  risk: string;
  listed: number;
  verified: number;
  integrated: number;
  /** Null while the inventory is not whole. */
  no_outcome: number | null;
}

/** What of a report the comparison reads. */
interface ComparedReport {
  schema: string;
  baseline?: { period: string; gaps: string[] };
  definition: { sha256: string };
  reporter: string;
  workspace: string;
  reconciliation: {
    completeness: { state: string; reason: string | null };
    tasks: { not_listed: number };
    differences: Array<{ kind: string }>;
  };
  total: {
    tasks: number | null;
    evidence_coverage: { value: number | null; numerator: number; denominator: number };
    integrated_volume: { missing: number };
    verified_volume: { missing: number };
    defect_incidence: {
      incidents_complete: boolean;
      missing: number;
      denominator: number | null;
      immature: { tasks: number | null };
    };
  };
  strata: ComparedStratum[];
}

const count = { type: "integer", minimum: 0 };
const isReport = new Ajv({ strict: false }).compile<ComparedReport>({
  type: "object",
  required: ["schema", "definition", "reporter", "workspace", "reconciliation", "total", "strata"],
  properties: {
    schema: { const: "agent-kit.quality-cohorts/v1" },
    baseline: false,
    definition: { type: "object", required: ["sha256"], properties: { sha256: { type: "string" } } },
    reporter: { type: "string", minLength: 1 },
    workspace: { type: "string", minLength: 1 },
    reconciliation: {
      type: "object",
      required: ["completeness", "tasks", "differences"],
      properties: {
        completeness: {
          type: "object",
          required: ["state", "reason"],
          properties: { state: { enum: ["known", "unknown"] }, reason: { type: ["string", "null"] } },
        },
        tasks: { type: "object", required: ["not_listed"], properties: { not_listed: count } },
        differences: {
          type: "array",
          items: { type: "object", required: ["kind"], properties: { kind: { type: "string" } } },
        },
      },
    },
    total: {
      type: "object",
      required: ["tasks", "evidence_coverage", "verified_volume", "integrated_volume", "defect_incidence"],
      properties: {
        tasks: { type: ["integer", "null"], minimum: 0 },
        evidence_coverage: {
          type: "object",
          required: ["value", "numerator", "denominator"],
          properties: {
            numerator: count,
            denominator: count,
            value: { type: ["number", "null"], minimum: 0, maximum: 1 },
          },
        },
        integrated_volume: { type: "object", required: ["missing"], properties: { missing: count } },
        verified_volume: { type: "object", required: ["missing"], properties: { missing: count } },
        defect_incidence: {
          type: "object",
          required: ["missing", "denominator", "immature", "incidents_complete"],
          properties: {
            incidents_complete: { type: "boolean" },
            missing: count,
            denominator: { type: ["integer", "null"], minimum: 0 },
            immature: {
              type: "object",
              required: ["tasks"],
              properties: { tasks: { type: ["integer", "null"], minimum: 0 } },
            },
          },
        },
      },
    },
    strata: {
      type: "array",
      items: {
        type: "object",
        required: ["repository", "work_class", "risk", "listed", "verified", "integrated", "no_outcome"],
        properties: {
          repository: { type: "string" },
          work_class: { type: "string" },
          risk: { type: "string" },
          listed: count,
          verified: count,
          integrated: count,
          no_outcome: { type: ["integer", "null"], minimum: 0 },
        },
      },
    },
  },
});

const isBaseline = new Ajv().compile<{ period: string; gaps: string[]; report: unknown }>({
  type: "object",
  required: ["schema", "period", "gaps", "report"],
  properties: {
    schema: { const: "agent-kit.quality-baseline/v1" },
    period: { enum: ["not-started", "collecting", "maturing", "ended"] },
    gaps: { type: "array", items: { type: "string" } },
    report: {},
  },
});

/** A saved `stats quality --json` report, or the one inside a saved `stats baseline --json`; null for anything else. */
export function parseReport(text: string): ComparedReport | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (isReport(value)) return value;
  if (!isBaseline(value) || !isReport(value.report)) return null;
  return { ...value.report, baseline: { period: value.period, gaps: value.gaps } };
}

type Reason =
  | "different-definition"
  | "different-scope"
  | "no-tasks"
  | "incomplete-inventory"
  | "incomplete-evidence"
  | "baseline-ineligible"
  | "evidence-not-reconciled"
  | "integrations-not-vouched-for"
  | "outcomes-missing"
  | "outcomes-not-vouched-for"
  | "exclusion-not-admitted"
  | "unclassified-tasks"
  | "task-mix-differs"
  | "delivered-mix-differs"
  | "integrated-mix-differs"
  | "defects-not-observed"
  | "defects-immature";

interface Block {
  reason: Reason;
  arm: "control" | "candidate" | "both";
  detail: string;
}

/** The share of tasks that would have to change stratum for the two mixes to be equal; null when one is empty. */
function mixDistance(
  control: readonly ComparedStratum[],
  candidate: readonly ComparedStratum[],
  of: "listed" | "verified" | "integrated",
): number | null {
  const counts = (strata: readonly ComparedStratum[]) => {
    const all = strata.reduce((sum, stratum) => sum + stratum[of], 0);
    return { all, by: new Map(strata.map((one) => [stratumName(one), one[of]])) };
  };
  const [a, b] = [counts(control), counts(candidate)];
  if (a.all === 0 || b.all === 0) return null;
  const names = new Set([...a.by.keys(), ...b.by.keys()]);
  const moved = [...names].reduce(
    (sum, name) => sum + Math.abs((a.by.get(name) ?? 0) * b.all - (b.by.get(name) ?? 0) * a.all),
    0,
  );
  return moved / (2 * a.all * b.all);
}

const stratumName = ({ repository, work_class, risk }: ComparedStratum) =>
  JSON.stringify([repository, work_class, risk]);

/** What is wrong with one arm by itself. */
function armBlocks(arm: "control" | "candidate", report: ComparedReport): Block[] {
  const { reconciliation, total, strata } = report;
  const blocks: Block[] = [];
  const add = (reason: Reason, detail: string) => blocks.push({ reason, arm, detail });
  const { completeness, tasks, differences } = reconciliation;
  const coverage = coverageRatio(total.evidence_coverage);
  const { baseline } = report;
  if (baseline && (baseline.period !== "ended" || baseline.gaps.length > 0))
    add("baseline-ineligible", [baseline.period, ...baseline.gaps].join(", "));
  const needed = DEFINITION.comparison.min_evidence_coverage;
  const silent = strata.reduce((sum, stratum) => sum + (stratum.no_outcome ?? 0), 0);
  const refused = differences.filter(({ kind }) => kind === "exclusion-not-admitted").length;
  const unclassified = strata
    .filter(({ repository, work_class, risk }) => [repository, work_class, risk].includes("unknown"))
    .reduce((sum, stratum) => sum + Math.max(stratum.listed, stratum.verified, stratum.integrated), 0);
  const { missing, incidents_complete: complete, immature, denominator } = total.defect_incidence;
  if (total.tasks === null || total.tasks === 0) add("no-tasks", "no eligible task started in the window");
  if (completeness.state !== "known" || tasks.not_listed > 0)
    add("incomplete-inventory", completeness.reason ?? `${tasks.not_listed} task(s) not listed`);
  if (coverage === null || coverage < needed)
    add("incomplete-evidence", `evidence coverage ${coverage ?? "unknown"}, and ${needed} is required`);
  if (silent > 0) add("outcomes-missing", `${silent} listed task(s) with no outcome: a lost failure looks the same`);
  if (total.verified_volume.missing > 0)
    add("outcomes-not-vouched-for", `${total.verified_volume.missing} day(s) whose outcomes may not all be recorded`);
  if (total.integrated_volume.missing > 0)
    add(
      "integrations-not-vouched-for",
      `${total.integrated_volume.missing} day(s) without complete integration coverage`,
    );
  const unmatched = unreconciled(differences);
  if (unmatched !== null) add("evidence-not-reconciled", unmatched);
  if (refused > 0)
    add("exclusion-not-admitted", `${refused} task(s) excluded for a reason the definition does not admit`);
  if (unclassified > 0) add("unclassified-tasks", `${unclassified} task(s) with no repository, work class or risk`);
  if (missing > 0 || !complete) add("defects-not-observed", "defect incidents incomplete at the reporting cutoff");
  if (immature.tasks !== 0 || denominator === null || denominator === 0)
    add("defects-immature", `${immature.tasks ?? "unknown"} merged task(s) not yet mature, ${denominator ?? 0} mature`);
  return blocks;
}

export interface Comparison {
  schema: "agent-kit.quality-comparison/v1";
  /** `evaluable` is not an approval: it says nothing here forbids evaluating the evidence. */
  promotion: "blocked" | "evaluable";
  blocks: Block[];
  /** From 0, the same mix, to 1, no stratum in common; null when an arm has no such task. */
  mix_distance: { listed: number | null; verified: number | null; integrated: number | null; max: number };
  strata: Array<{
    work_class: string;
    risk: string;
    repository: string;
    control: { listed: number; verified: number; integrated: number; no_outcome: number | null };
    candidate: { listed: number; verified: number; integrated: number; no_outcome: number | null };
  }>;
}

const display = (value: number | null) => (value === null ? null : Math.round(value * 10_000) / 10_000);

export function compareReports(control: ComparedReport, candidate: ComparedReport): Comparison {
  const max = DEFINITION.comparison.max_mix_distance;
  const listed = mixDistance(control.strata, candidate.strata, "listed");
  const verified = mixDistance(control.strata, candidate.strata, "verified");
  const integrated = mixDistance(control.strata, candidate.strata, "integrated");
  const blocks: Block[] = [];
  const both = (reason: Reason, detail: string) => blocks.push({ reason, arm: "both", detail });
  if (control.definition.sha256 !== candidate.definition.sha256)
    both("different-definition", "the reports were made under different baseline definitions");
  if (control.reporter !== candidate.reporter || control.workspace !== candidate.workspace)
    both("different-scope", "the reports are of different workspaces, or were salted by different installs");
  if (listed !== null && listed > max)
    both("task-mix-differs", `${listed} of the listed work differs in repository, work class or risk; at most ${max}`);
  if (verified === null || verified > max)
    both(
      "delivered-mix-differs",
      verified === null
        ? "an arm verified nothing"
        : `${verified} of the verified work differs in repository, work class or risk; at most ${max}`,
    );
  if (integrated === null || integrated > max)
    both(
      "integrated-mix-differs",
      integrated === null
        ? "an arm integrated nothing"
        : `${integrated} of the integrated work differs in repository, work class or risk; at most ${max}`,
    );
  blocks.push(...armBlocks("control", control), ...armBlocks("candidate", candidate));
  const names = new Map([...control.strata, ...candidate.strata].map((one) => [stratumName(one), one]));
  const side = (report: ComparedReport, name: string) => {
    const found = report.strata.find((one) => stratumName(one) === name);
    return {
      listed: found?.listed ?? 0,
      verified: found?.verified ?? 0,
      integrated: found?.integrated ?? 0,
      no_outcome: report.reconciliation.completeness.state === "known" ? (found?.no_outcome ?? 0) : null,
    };
  };
  return {
    schema: "agent-kit.quality-comparison/v1",
    promotion: blocks.length > 0 ? "blocked" : "evaluable",
    blocks,
    mix_distance: { listed: display(listed), verified: display(verified), integrated: display(integrated), max },
    strata: [...names]
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, { work_class, risk, repository }]) => ({
        work_class,
        risk,
        repository,
        control: side(control, name),
        candidate: side(candidate, name),
      })),
  };
}
