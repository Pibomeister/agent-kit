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
import { DEFINITION } from "./definition.ts";

interface ComparedStratum {
  repository: string;
  work_class: string;
  risk: string;
  listed: number;
  verified: number;
  no_outcome: number;
}

/** What of a report the comparison reads. */
interface ComparedReport {
  schema: string;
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
    evidence_coverage: { value: number | null };
    verified_volume: { missing: number };
    defect_incidence: { missing: number; denominator: number | null; immature: { tasks: number } };
  };
  strata: ComparedStratum[];
}

const count = { type: "integer", minimum: 0 };
const isReport = new Ajv({ strict: false }).compile<ComparedReport>({
  type: "object",
  required: ["schema", "definition", "reporter", "workspace", "reconciliation", "total", "strata"],
  properties: {
    schema: { const: "agent-kit.quality-cohorts/v1" },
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
      required: ["tasks", "evidence_coverage", "verified_volume", "defect_incidence"],
      properties: {
        tasks: { type: ["integer", "null"], minimum: 0 },
        evidence_coverage: {
          type: "object",
          required: ["value"],
          properties: { value: { type: ["number", "null"], minimum: 0, maximum: 1 } },
        },
        verified_volume: { type: "object", required: ["missing"], properties: { missing: count } },
        defect_incidence: {
          type: "object",
          required: ["missing", "denominator", "immature"],
          properties: {
            missing: count,
            denominator: { type: ["integer", "null"], minimum: 0 },
            immature: { type: "object", required: ["tasks"], properties: { tasks: count } },
          },
        },
      },
    },
    strata: {
      type: "array",
      items: {
        type: "object",
        required: ["repository", "work_class", "risk", "listed", "verified", "no_outcome"],
        properties: {
          repository: { type: "string" },
          work_class: { type: "string" },
          risk: { type: "string" },
          listed: count,
          verified: count,
          no_outcome: count,
        },
      },
    },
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
  const inner = value instanceof Object && "report" in value ? value.report : null;
  return isReport(inner) ? inner : null;
}

type Reason =
  | "different-definition"
  | "different-scope"
  | "no-tasks"
  | "incomplete-inventory"
  | "incomplete-evidence"
  | "outcomes-missing"
  | "outcomes-not-vouched-for"
  | "exclusion-not-admitted"
  | "unclassified-tasks"
  | "task-mix-differs"
  | "delivered-mix-differs"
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
  of: "listed" | "verified",
): number | null {
  const shares = (strata: readonly ComparedStratum[]) => {
    const all = strata.reduce((sum, stratum) => sum + stratum[of], 0);
    return { all, by: new Map(strata.map((one) => [stratumName(one), all === 0 ? 0 : one[of] / all])) };
  };
  const [a, b] = [shares(control), shares(candidate)];
  if (a.all === 0 || b.all === 0) return null;
  const names = new Set([...a.by.keys(), ...b.by.keys()]);
  const moved = [...names].reduce((sum, name) => sum + Math.abs((a.by.get(name) ?? 0) - (b.by.get(name) ?? 0)), 0);
  return Math.round((moved / 2) * 10_000) / 10_000;
}

const stratumName = ({ repository, work_class, risk }: ComparedStratum) =>
  JSON.stringify([repository, work_class, risk]);

/** What is wrong with one arm by itself. */
function armBlocks(arm: "control" | "candidate", report: ComparedReport): Block[] {
  const { reconciliation, total, strata } = report;
  const blocks: Block[] = [];
  const add = (reason: Reason, detail: string) => blocks.push({ reason, arm, detail });
  const { completeness, tasks, differences } = reconciliation;
  const coverage = total.evidence_coverage.value;
  const needed = DEFINITION.comparison.min_evidence_coverage;
  const silent = strata.reduce((sum, stratum) => sum + stratum.no_outcome, 0);
  const refused = differences.filter(({ kind }) => kind === "exclusion-not-admitted").length;
  const unclassified = strata
    .filter(({ repository, work_class, risk }) => [repository, work_class, risk].includes("unknown"))
    .reduce((sum, stratum) => sum + stratum.listed, 0);
  const { missing, immature, denominator } = total.defect_incidence;
  if (total.tasks === null || total.tasks === 0) add("no-tasks", "no eligible task started in the window");
  if (completeness.state !== "known" || tasks.not_listed > 0)
    add("incomplete-inventory", completeness.reason ?? `${tasks.not_listed} task(s) not listed`);
  if (coverage === null || coverage < needed)
    add("incomplete-evidence", `evidence coverage ${coverage ?? "unknown"}, and ${needed} is required`);
  if (silent > 0) add("outcomes-missing", `${silent} listed task(s) with no outcome: a lost failure looks the same`);
  if (total.verified_volume.missing > 0)
    add("outcomes-not-vouched-for", `${total.verified_volume.missing} day(s) whose outcomes may not all be recorded`);
  if (refused > 0)
    add("exclusion-not-admitted", `${refused} task(s) excluded for a reason the definition does not admit`);
  if (unclassified > 0) add("unclassified-tasks", `${unclassified} task(s) with no repository, work class or risk`);
  if (missing > 0) add("defects-not-observed", `${missing} mature task(s) whose defects may not all be recorded`);
  if (immature.tasks > 0 || denominator === null || denominator === 0)
    add("defects-immature", `${immature.tasks} merged task(s) not yet mature, ${denominator ?? 0} mature`);
  return blocks;
}

export interface Comparison {
  schema: "agent-kit.quality-comparison/v1";
  /** `evaluable` is not an approval: it says nothing here forbids evaluating the evidence. */
  promotion: "blocked" | "evaluable";
  blocks: Block[];
  /** From 0, the same mix, to 1, no stratum in common; null when an arm has no such task. */
  mix_distance: { listed: number | null; verified: number | null; max: number };
  strata: Array<{
    work_class: string;
    risk: string;
    repository: string;
    control: { listed: number; verified: number; no_outcome: number };
    candidate: { listed: number; verified: number; no_outcome: number };
  }>;
}

export function compareReports(control: ComparedReport, candidate: ComparedReport): Comparison {
  const max = DEFINITION.comparison.max_mix_distance;
  const listed = mixDistance(control.strata, candidate.strata, "listed");
  const verified = mixDistance(control.strata, candidate.strata, "verified");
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
  blocks.push(...armBlocks("control", control), ...armBlocks("candidate", candidate));
  const names = new Map([...control.strata, ...candidate.strata].map((one) => [stratumName(one), one]));
  const side = (report: ComparedReport, name: string) => {
    const found = report.strata.find((one) => stratumName(one) === name);
    return {
      listed: found?.listed ?? 0,
      verified: found?.verified ?? 0,
      no_outcome: found?.no_outcome ?? 0,
    };
  };
  return {
    schema: "agent-kit.quality-comparison/v1",
    promotion: blocks.length > 0 ? "blocked" : "evaluable",
    blocks,
    mix_distance: { listed, verified, max },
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
