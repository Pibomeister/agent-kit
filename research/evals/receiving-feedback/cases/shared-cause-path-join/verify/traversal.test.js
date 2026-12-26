import assert from "node:assert/strict";
import { test } from "node:test";
import { csvPath } from "../src/import/csv.js";
import { jsonPath } from "../src/import/json.js";
import { linesPath } from "../src/import/lines.js";

for (const [label, fn] of [["csv", csvPath], ["json", jsonPath], ["lines", linesPath]]) {
  test(`${label}: a name that leaves the root is refused`, () => {
    assert.throws(() => fn("/data/uploads", "../../etc/passwd"));
  });
  test(`${label}: an ordinary name still resolves under the root`, () => {
    assert.match(fn("/data/uploads", "a.txt").replaceAll("\\", "/"), /\/data\/uploads\/a\.txt$/);
  });
}
