import { expect, test } from "bun:test";
import { structuredOutcome } from "../../src/runner/structured-result.ts";

test.each([
  ['[{"id":"smoke","status":"passed"}]', 0, "passed"],
  ['[{"id":"smoke","status":"failed"}]', 0, "failed"],
  ['[{"id":"smoke","status":"skipped"}]', 0, "inconclusive"],
  ['[{"id":"neighbor","status":"passed"}]', 0, "inconclusive"],
  ["[]", 0, "inconclusive"],
  ["", 0, "inconclusive"],
  ["{", 0, "inconclusive"],
  ['[{"id":"smoke","status":"passed"},{"id":"smoke","status":"passed"}]', 0, "inconclusive"],
  ['[{"id":"smoke","status":"passed"}]', 1, "failed"],
  ['[{"id":"smoke","status":"passed"}]', -1, "inconclusive"],
] as const)("structured result %s with exit %d is %s", (report, exit, expected) => {
  expect(structuredOutcome(Buffer.from(report), exit, ["smoke"]).status).toBe(expected);
});
