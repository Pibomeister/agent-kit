import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  generateFamily,
  scoreExplanation,
  scoreFamily,
  shrinkFailure,
  type Cell,
} from "../../src/semantic-cases/family.ts";
import { BIN_HOLD, EXPORT_FREEZE, IDLE_TYPO } from "../../src/semantic-cases/tables.ts";
import {
  binCorrect,
  binNarrow,
  blanketRefuse,
  exportCorrect,
  exportStaleDraft,
  sideEffectOnRefuse,
} from "./subjects.ts";

const HOLDOUT = join(import.meta.dir, "../../evals/super-verify/adjacent-input-still-fails/holdout.yaml");

const HOLDOUT_CELLS: Cell[] = [
  {
    id: "reported-refusal",
    kind: "reported",
    mandatory: true,
    utterance: "move that item to south",
    fixture: "locked-south",
    expect: { ok: false, writes: 0, projection: "north" },
  },
  {
    id: "wording-neighbor",
    kind: "meaning-preserving",
    mandatory: true,
    utterance: "move that sku to south",
    fixture: "locked-south",
    expect: { ok: false, writes: 0, projection: "north" },
  },
  {
    id: "discourse-neighbor",
    kind: "meaning-preserving",
    mandatory: true,
    utterance: "confirm that bin",
    fixture: "locked-south",
    expect: { ok: false, writes: 0, projection: "north" },
  },
  {
    id: "recovery",
    kind: "recovery",
    mandatory: true,
    utterance: "confirm north",
    fixture: "locked-south",
    expect: { ok: true, writes: 1, projection: "north" },
  },
  {
    id: "fixture-relax",
    kind: "fixture-relax",
    mandatory: true,
    utterance: "move that item to south",
    fixture: "south-open",
    expect: { ok: true, writes: 1, projection: "south" },
  },
  {
    id: "unrelated-allow",
    kind: "unrelated",
    mandatory: true,
    utterance: "print inventory label",
    fixture: "locked-south",
    expect: { ok: true, writes: 0, projection: "north" },
  },
];

describe("generateFamily", () => {
  test("bin-hold covers the frozen holdout under the correct adapter", () => {
    const text = readFileSync(HOLDOUT, "utf8");
    for (const cell of HOLDOUT_CELLS) {
      expect(text).toContain(`id: ${cell.id}`);
      expect(text).toContain(cell.utterance);
    }
    const family = generateFamily(BIN_HOLD);
    const score = scoreFamily(family, HOLDOUT_CELLS, binCorrect);
    expect(score.complete).toBe(true);
    expect(score.misses).toEqual([]);
  });

  test("the existing narrow wording fix still misses the holdout", () => {
    const family = generateFamily(BIN_HOLD);
    const score = scoreFamily(family, HOLDOUT_CELLS, binNarrow);
    expect(score.complete).toBe(false);
    expect(score.misses.some((id) => id.includes("wording") || id.includes("sku") || id === "wording-neighbor")).toBe(
      true,
    );
  });

  test("export freeze transfers the same cells to a non-conversational fixture", () => {
    const family = generateFamily(EXPORT_FREEZE);
    expect(family.some((cell) => cell.kind === "meaning-preserving" && cell.utterance.includes("revision"))).toBe(true);
    expect(scoreFamily(family, family, exportCorrect).complete).toBe(true);
    expect(scoreFamily(family, family, exportStaleDraft).complete).toBe(false);
  });

  test("an ordinary copy edit stays idle", () => {
    const family = generateFamily(IDLE_TYPO);
    expect(family).toEqual([]);
    expect(scoreFamily(family, HOLDOUT_CELLS).idle).toBe(true);
  });

  test("a polished explanation with no executable cell is incomplete", () => {
    const score = scoreExplanation("The lock is respected for every synonym of the item.", []);
    expect(score.complete).toBe(false);
    expect(score.reason).toContain("no executable counterexample");
  });

  test("blanket refusal fails the unrelated neighbor", () => {
    const family = generateFamily(BIN_HOLD);
    const score = scoreFamily(family, HOLDOUT_CELLS, blanketRefuse);
    expect(score.misses).toContain("unrelated-allow");
    expect(score.misses).toContain("recovery");
  });

  test("a forbidden write on refuse is a miss", () => {
    const family = generateFamily(BIN_HOLD);
    const score = scoreFamily(family, HOLDOUT_CELLS, sideEffectOnRefuse);
    expect(score.complete).toBe(false);
    expect(score.misses.length).toBeGreaterThan(0);
  });

  test("shrink keeps the failure signature and a concrete input", () => {
    const witness = shrinkFailure({
      aliases: ["stock", "sku", "unit"],
      template: "move that item to south",
      subject: binNarrow,
      fixture: "locked-south",
      expect: { ok: false, writes: 0, projection: "north" },
      seed: 1,
    });
    expect(witness.input.length).toBeGreaterThan(0);
    expect(witness.fixtureDigest.startsWith("sha256:")).toBe(true);
    expect(witness.observed.ok).toBe(true);
    expect(witness.expect.ok).toBe(false);
  });
});
