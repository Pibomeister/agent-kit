/**
 * File-backed pairing for the existing supervisor oracle. Candidate stdout is
 * never a trusted verdict. Isolation stays with the runner.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { readbackReport, type ObservationOracle } from "../runner/observation-oracle.ts";
import { structuredOutcome } from "../runner/structured-result.ts";

const REQUIRED_RESULTS = ["setup", "reproduction", "neighbor"] as const;

interface PairFiles {
  setup: string;
  reproduction: string;
  neighbor: string;
}

export function writePair(tree: string, files: PairFiles): PairFiles {
  mkdirSync(tree, { recursive: true });
  writeFileSync(join(tree, "setup.txt"), files.setup);
  writeFileSync(join(tree, "reproduction.txt"), files.reproduction);
  writeFileSync(join(tree, "neighbor.txt"), files.neighbor);
  return {
    setup: "setup.txt",
    reproduction: "reproduction.txt",
    neighbor: "neighbor.txt",
  };
}

export function supervisorOracle(expected: PairFiles, baselineReproduction: string): ObservationOracle {
  return {
    version: 3,
    expected: {
      setup: expected.setup,
      reproduction: expected.reproduction,
      neighbor: expected.neighbor,
    },
    readbacks: {
      setup: "setup.txt",
      reproduction: "reproduction.txt",
      neighbor: "neighbor.txt",
    },
    baseline: baselineReproduction,
  };
}

export function observePair(tree: string, oracle: ObservationOracle, reproduction = "reproduction", baseline = false) {
  const report = readbackReport(tree, oracle, reproduction);
  return {
    report,
    outcome: structuredOutcome(report, 0, [...REQUIRED_RESULTS], baseline ? reproduction : undefined),
  };
}
