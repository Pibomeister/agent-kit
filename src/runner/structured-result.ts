import Ajv from "ajv";

interface ReportEntry {
  id: string;
  status: "passed" | "failed" | "skipped";
}

const isReport = new Ajv().compile<ReportEntry[]>({
  type: "array",
  items: {
    type: "object",
    required: ["id", "status"],
    properties: {
      id: { type: "string", minLength: 1 },
      status: { enum: ["passed", "failed", "skipped"] },
    },
  },
});

export interface StructuredOutcome {
  status: "passed" | "failed" | "inconclusive";
  reason?: string;
}

/** Parse candidate stdout independently from the runner's process metadata. */
export function structuredOutcome(
  stdout: Buffer,
  exitCode: number,
  required: readonly string[],
  expectedFailure?: string,
): StructuredOutcome {
  if (exitCode < 0) return { status: "inconclusive", reason: "process did not exit normally" };
  if (exitCode !== 0) return { status: "failed" };
  let report: unknown;
  try {
    report = JSON.parse(stdout.toString("utf8"));
  } catch {
    return { status: "inconclusive", reason: "missing or malformed JSON result" };
  }
  if (!isReport(report)) return { status: "inconclusive", reason: "result must be an array of named outcomes" };
  const outcomes = new Map<string, string>();
  for (const item of report) {
    if (outcomes.has(item.id)) return { status: "inconclusive", reason: "duplicate named outcome" };
    outcomes.set(item.id, item.status);
  }
  const failure = required.find((id) => id !== expectedFailure && outcomes.get(id) === "failed");
  if (failure !== undefined) return { status: "failed", reason: `required outcome ${failure} reports failure` };
  if (
    expectedFailure !== undefined &&
    (!required.includes(expectedFailure) || outcomes.get(expectedFailure) !== "failed")
  )
    return { status: "inconclusive", reason: "the expected baseline reproduction did not fail" };
  if (required.length === 0 || required.some((id) => id !== expectedFailure && outcomes.get(id) !== "passed"))
    return { status: "inconclusive", reason: "required named outcomes are missing or skipped" };
  return { status: "passed" };
}
