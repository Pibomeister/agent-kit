import { expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { readbackReport, type ObservationOracle } from "../../src/runner/observation-oracle.ts";
import { structuredOutcome } from "../../src/runner/structured-result.ts";
import { processScratch } from "../helpers/process-tmp.ts";

test("readbackReport statuses: passed, failed, missing, symlink, and parent escape", () => {
  const tree = processScratch("ak-oracle-readback-");
  mkdirSync(join(tree, "src"));
  writeFileSync(join(tree, "src", "ok.txt"), "ready");
  writeFileSync(join(tree, "src", "wrong.txt"), "nope");
  writeFileSync(join(tree, "src", "target.txt"), "secret");
  symlinkSync(join(tree, "src", "target.txt"), join(tree, "src", "link.txt"));
  writeFileSync(join(tree, "..", "outside.txt"), "escaped");
  const oracle: ObservationOracle = {
    version: 3,
    readbacks: {
      ok: "src/ok.txt",
      bad: "src/wrong.txt",
      gone: "src/missing.txt",
      link: "src/link.txt",
      escape: "../outside.txt",
    },
    expected: {
      ok: "ready",
      bad: "ready",
      gone: "ready",
      link: "secret",
      escape: "escaped",
    },
  };
  const report = readbackReport(tree, oracle);
  expect(JSON.parse(report.toString("utf8"))).toEqual([
    { id: "ok", status: "passed" },
    { id: "bad", status: "failed" },
    { id: "gone", status: "skipped" },
    { id: "link", status: "skipped" },
    { id: "escape", status: "skipped" },
  ]);
  expect(structuredOutcome(report, 0, ["gone"]).status).toBe("inconclusive");
});
