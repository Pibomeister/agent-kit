import { describe, expect, test } from "bun:test";

import {
  councilOutcome,
  type CouncilEscalatedResult,
  type CouncilResult,
  type CouncilSettledResult,
} from "../../src/council/rule.ts";

type Expect<T extends true> = T;
type Not<T extends boolean> = T extends true ? false : true;
type Assignable<From, To> = [From] extends [To] ? true : false;

function summarizeResult(result: CouncilResult): string {
  if (result.outcome === "escalate") {
    const primaryCause: string = result.causes[0];
    const choice: null = result.choice;
    return `escalate(${String(choice)}): ${primaryCause}`;
  }
  const settledChoice: string = result.choice;
  const emptyCauses: [] = result.causes;
  return `${result.outcome}(${settledChoice}): ${emptyCauses.length}`;
}

describe("CouncilResult discriminated union", () => {
  test("type system accepts valid outcomes and rejects illegal combinations", () => {
    const typeChecks: [
      Expect<Assignable<{ outcome: "approve"; choice: string; causes: [] }, CouncilResult>>,
      Expect<Assignable<{ outcome: "decline"; choice: string; causes: [] }, CouncilResult>>,
      Expect<Assignable<CouncilSettledResult, CouncilResult>>,
      Expect<Assignable<{ outcome: "escalate"; choice: null; causes: [string] }, CouncilResult>>,
      Expect<Assignable<{ outcome: "escalate"; choice: null; causes: [string, string] }, CouncilResult>>,
      Expect<Assignable<CouncilEscalatedResult, CouncilResult>>,
      Expect<Not<Assignable<{ outcome: "approve"; choice: null; causes: [] }, CouncilResult>>>,
      Expect<Not<Assignable<{ outcome: "approve"; choice: string; causes: [string] }, CouncilResult>>>,
      Expect<Not<Assignable<{ outcome: "decline"; choice: null; causes: [] }, CouncilResult>>>,
      Expect<Not<Assignable<{ outcome: "decline"; choice: string; causes: [string] }, CouncilResult>>>,
      Expect<Not<Assignable<{ outcome: "escalate"; choice: string; causes: [string] }, CouncilResult>>>,
      Expect<Not<Assignable<{ outcome: "escalate"; choice: null; causes: [] }, CouncilResult>>>,
      Expect<
        Not<
          Assignable<
            { outcome: "approve" | "decline" | "escalate"; choice: string | null; causes: string[] },
            CouncilResult
          >
        >
      >,
    ] = [true, true, true, true, true, true, true, true, true, true, true, true, true];

    expect(typeChecks.every(Boolean)).toBe(true);
  });

  test("narrowing on outcome refines choice and causes", () => {
    expect(summarizeResult(councilOutcome("approve", ["approve", "approve"], "approve"))).toBe("approve(approve): 0");
    expect(summarizeResult(councilOutcome("approve", ["fix", "fix"], undefined))).toBe("decline(fix): 0");
    expect(summarizeResult(councilOutcome("approve", ["approve", "fix"], "approve"))).toBe(
      "escalate(null): the primary seats disagreed",
    );
  });

  test("every escalation branch returns choice: null with a non-empty causes tuple", () => {
    const cases: CouncilResult[] = [
      councilOutcome("yes", ["yes"], "yes"),
      councilOutcome("yes", ["yes", "yes", "yes"], "yes"),
      councilOutcome("yes", ["yes", null], "yes"),
      councilOutcome("yes", ["yes", "no"], "yes"),
      councilOutcome("yes", ["yes", "yes"], undefined),
      councilOutcome("yes", ["yes", "yes"], null),
      councilOutcome("yes", ["yes", "yes"], "no"),
    ];

    for (const result of cases) {
      expect(result.outcome).toBe("escalate");
      expect(result.choice).toBeNull();
      expect(result.causes.length).toBeGreaterThan(0);
    }
  });
});
