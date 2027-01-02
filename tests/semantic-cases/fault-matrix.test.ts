import { describe, expect, test } from "bun:test";

import { generateFamily, scoreFamily } from "../../src/semantic-cases/family.ts";
import { BIN_HOLD } from "../../src/semantic-cases/tables.ts";
import { binCorrect, binNarrow, blanketRefuse, sideEffectOnRefuse } from "./subjects.ts";

describe("fault-control matrix", () => {
  const family = generateFamily(BIN_HOLD);

  test("correct fixture: required cells and both polarities pass", () => {
    expect(scoreFamily(family, family, binCorrect).complete).toBe(true);
  });

  test("wording-only fix is caught", () => {
    const score = scoreFamily(family, family, binNarrow);
    expect(score.complete).toBe(false);
    expect(score.misses.some((id) => id.includes("alias") || id.includes("discourse"))).toBe(true);
  });

  test("blanket refusal is caught", () => {
    const score = scoreFamily(family, family, blanketRefuse);
    expect(score.misses.some((id) => id.includes("unrelated") || id.includes("recovery"))).toBe(true);
  });

  test("forbidden side effect on refuse is caught", () => {
    expect(scoreFamily(family, family, sideEffectOnRefuse).complete).toBe(false);
  });

  test("an unrelated inventory label still passes on the wording-only fix", () => {
    const unrelated = family.find((cell) => cell.kind === "unrelated");
    if (unrelated === undefined) throw new Error("missing unrelated cell");
    expect(binNarrow(unrelated.utterance, unrelated.fixture)).toEqual(unrelated.expect);
  });
});
