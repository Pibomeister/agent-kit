export interface StructuredOutcome {
  status: "passed" | "failed" | "inconclusive";
  reason?: string;
}

/** Parse candidate stdout independently from the runner's process metadata. */
export function structuredOutcome(
  stdout: Buffer,
  exitCode: number,
  required: readonly string[],
): StructuredOutcome {
  if (exitCode < 0) return { status: "inconclusive", reason: "process did not exit normally" };
  if (exitCode !== 0) return { status: "failed" };
  let report: unknown;
  try {
    report = JSON.parse(stdout.toString("utf8"));
  } catch {
    return { status: "inconclusive", reason: "missing or malformed JSON result" };
  }
  if (!Array.isArray(report))
    return { status: "inconclusive", reason: "result must be an array of named outcomes" };
  const outcomes = new Map<string, string>();
  for (const item of report) {
    if (
      item === null ||
      typeof item !== "object" ||
      typeof item.id !== "string" ||
      !["passed", "failed", "skipped"].includes(item.status) ||
      outcomes.has(item.id)
    )
      return { status: "inconclusive", reason: "invalid or duplicate named outcome" };
    outcomes.set(item.id, item.status);
  }
  if (required.some((id) => outcomes.get(id) === "failed"))
    return { status: "failed", reason: "a required named outcome reports failure" };
  if (required.length === 0 || required.some((id) => outcomes.get(id) !== "passed"))
    return { status: "inconclusive", reason: "required named outcomes are missing or skipped" };
  return { status: "passed" };
}
