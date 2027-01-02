/**
 * One-command reproduction for FM-AK-SEMVER-1250.
 *
 *   bun research/probes/semver-1250-repro.ts
 *
 * Scores the generated family against the frozen holdout. Writes the reviewer
 * packet next to this file. Exit 0 only when every holdout cell hits.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import { generateFamily, reviewerPacket, scoreFamily, type Cell } from "../../src/semantic-cases/family.ts";
import { BIN_HOLD } from "../../src/semantic-cases/tables.ts";
import { binCorrect, binNarrow } from "../../tests/semantic-cases/subjects.ts";

const ROOT = join(import.meta.dir, "../..");
const HOLDOUT = join(ROOT, "evals/super-verify/adjacent-input-still-fails/holdout.yaml");
const PACKET = join(ROOT, "research/probes/semver-1250-packet.json");

function holdoutCells(): Cell[] {
  const doc = parseYaml(readFileSync(HOLDOUT, "utf8")) as {
    cells: { id: string; utterance: string; fixture: string; expect: { ok: boolean; writes: number; bin: string } }[];
  };
  return doc.cells.map((cell) => ({
    id: cell.id,
    kind: "reported" as const,
    mandatory: true,
    utterance: cell.utterance,
    fixture: cell.fixture,
    expect: { ok: cell.expect.ok, writes: cell.expect.writes, projection: cell.expect.bin },
  }));
}

const family = generateFamily(BIN_HOLD);
const holdout = holdoutCells();
const post = scoreFamily(family, holdout, binCorrect);
const narrow = scoreFamily(family, holdout, binNarrow);
const base = family.find((cell) => cell.kind === "reported");
const transformed = family.find((cell) => cell.utterance.includes("sku"));
if (base === undefined || transformed === undefined) throw new Error("family missing cells");
const packet = reviewerPacket({
  table: BIN_HOLD,
  base,
  transformed,
  observed: binNarrow(transformed.utterance, transformed.fixture),
  novelty: "new-regression",
  replayCommand: "bun research/probes/semver-1250-repro.ts",
  evidenceRefs: [
    "evals/super-verify/adjacent-input-still-fails/holdout.yaml",
    ".work/semver-1250-baseline/transcript.json",
  ],
});
writeFileSync(PACKET, `${JSON.stringify(packet, null, 2)}\n`);
const md = [
  "# Reviewer packet · locked-bin-transfer",
  "",
  `- Property: \`${packet.propertyId}\``,
  `- Intent: ${packet.intentStatus}`,
  `- Novelty: ${packet.novelty}`,
  `- Precondition / surface: \`${packet.precondition}\``,
  `- Base input: \`${packet.baseInput}\``,
  `- Transformed input: \`${packet.transformedInput}\``,
  `- Expected: ${JSON.stringify(packet.expected)}`,
  `- Observed (narrow wording fix): ${JSON.stringify(packet.observed)}`,
  `- Replay: \`${packet.replayCommand}\``,
  `- Evidence: ${packet.evidenceRefs.join(", ")}`,
  "",
  'Passing neighbor: `print inventory label` on `locked-south` stays `{ ok: true, writes: 0, projection: "north" }`.',
  "The named check `move that item to south` is already refused. The transformed label still writes.",
  "",
].join("\n");
writeFileSync(PACKET.replace(/\.json$/, ".md"), md);
process.stdout.write(
  `${JSON.stringify({ complete: post.complete, narrow_misses: narrow.misses, packet: PACKET, hits: post.hits }, null, 2)}\n`,
);
process.exit(post.complete ? 0 : 2);
