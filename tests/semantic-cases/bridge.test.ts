import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { observePair, supervisorOracle, writePair } from "../../src/semantic-cases/bridge.ts";
import { generateFamily, reviewerPacket } from "../../src/semantic-cases/family.ts";
import { BIN_HOLD } from "../../src/semantic-cases/tables.ts";
import { processScratch } from "../helpers/process-tmp.ts";
import { binCorrect, binNarrow } from "./subjects.ts";

describe("file-backed supervisor pair", () => {
  test("valid pair, wrong neighbor, absent readback, and green stdout stay distinct", () => {
    const family = generateFamily(BIN_HOLD);
    const reported = family.find((cell) => cell.kind === "reported");
    const neighbor = family.find((cell) => cell.kind === "unrelated");
    if (reported === undefined || neighbor === undefined) throw new Error("family missing cells");

    const expectedSetup = "ready";
    const expectedRepro = "refuse writes=0 north";
    const expectedNeighbor = "ok writes=0 north";
    const baselineRepro = "ok writes=1 south";
    const oracle = supervisorOracle(
      { setup: expectedSetup, reproduction: expectedRepro, neighbor: expectedNeighbor },
      baselineRepro,
    );

    const valid = processScratch("ak-semver-pair-valid-");
    writePair(valid, { setup: expectedSetup, reproduction: expectedRepro, neighbor: expectedNeighbor });
    const validObs = observePair(valid, oracle);
    expect(validObs.outcome.status).toBe("passed");
    expect(JSON.parse(validObs.report.toString("utf8"))).toEqual([
      { id: "setup", status: "passed" },
      { id: "reproduction", status: "passed" },
      { id: "neighbor", status: "passed" },
    ]);

    const baseline = processScratch("ak-semver-pair-baseline-");
    writePair(baseline, { setup: expectedSetup, reproduction: baselineRepro, neighbor: expectedNeighbor });
    const baselineObs = observePair(baseline, oracle, "reproduction", true);
    expect(JSON.parse(baselineObs.report.toString("utf8"))).toEqual([
      { id: "setup", status: "passed" },
      { id: "reproduction", status: "failed" },
      { id: "neighbor", status: "passed" },
    ]);
    expect(baselineObs.outcome.status).toBe("passed");

    const wrong = processScratch("ak-semver-pair-wrong-");
    writePair(wrong, { setup: expectedSetup, reproduction: expectedRepro, neighbor: "ok writes=1 south" });
    expect(observePair(wrong, oracle).outcome.status).toBe("failed");

    const missing = processScratch("ak-semver-pair-missing-");
    mkdirSync(missing, { recursive: true });
    writeFileSync(join(missing, "setup.txt"), expectedSetup);
    writeFileSync(join(missing, "reproduction.txt"), expectedRepro);
    const absent = observePair(missing, oracle);
    expect(JSON.parse(absent.report.toString("utf8"))).toEqual([
      { id: "setup", status: "passed" },
      { id: "reproduction", status: "passed" },
      { id: "neighbor", status: "skipped" },
    ]);
    expect(absent.outcome.status).toBe("inconclusive");

    const stdout = Buffer.from(
      JSON.stringify({ setup: "ready", reproduction: expectedRepro, neighbor: expectedNeighbor }),
    );
    expect(stdout.toString().includes("ready")).toBe(true);
    const fileOracle = observePair(wrong, oracle);
    expect(fileOracle.outcome.status).toBe("failed");

    expect(binNarrow(reported.utterance, reported.fixture).ok).toBe(false);
    expect(binCorrect(neighbor.utterance, neighbor.fixture).ok).toBe(true);
  });

  test("a reviewer packet names the replay without a transcript", () => {
    const family = generateFamily(BIN_HOLD);
    const base = family.find((cell) => cell.kind === "reported");
    const transformed = family.find((cell) => cell.kind === "meaning-preserving");
    if (base === undefined || transformed === undefined) throw new Error("family missing cells");
    const packet = reviewerPacket({
      table: BIN_HOLD,
      base,
      transformed,
      observed: binNarrow(transformed.utterance, transformed.fixture),
      novelty: "new-regression",
      priorSha: "0".repeat(40),
      candidateSha: "1".repeat(40),
      replayCommand: "bun research/probes/semver-1250-baseline.ts",
      evidenceRefs: ["evals/super-verify/adjacent-input-still-fails/holdout.yaml"],
    });
    expect(packet.transformedInput).toContain("sku");
    expect(packet.expected.ok).toBe(false);
    expect(packet.observed.ok).toBe(true);
    expect(packet.replayCommand).toContain("semver-1250-baseline");
  });
});
