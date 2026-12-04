import { expect, test } from "bun:test";
import { structuredOutcome } from "../../src/runner/structured-result.ts";

test("baseline requires exactly the expected regression with working setup and neighbor", () => {
  const report = Buffer.from(
    JSON.stringify([
      { id: "setup", status: "passed" },
      { id: "reproduction", status: "failed" },
      { id: "neighbor", status: "passed" },
    ]),
  );
  expect(structuredOutcome(report, 0, ["setup", "reproduction", "neighbor"], "reproduction").status).toBe("passed");
  expect(structuredOutcome(report, 1, ["setup", "reproduction", "neighbor"], "reproduction").status).toBe("failed");
  expect(structuredOutcome(report, 0, ["setup", "neighbor"], "reproduction").status).toBe("inconclusive");
});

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
