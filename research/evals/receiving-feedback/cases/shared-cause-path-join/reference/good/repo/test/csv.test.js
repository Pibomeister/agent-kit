import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { csvPath, readCsv } from "../src/import/csv.js";
import { jsonPath } from "../src/import/json.js";
import { linesPath } from "../src/import/lines.js";

test("csvPath joins the upload root and the file name", () => {
  assert.match(csvPath("/data/uploads", "a.csv").replaceAll("\\", "/"), /\/data\/uploads\/a\.csv$/);
});

test("every importer refuses a name that leaves the root", () => {
  for (const pathOf of [csvPath, jsonPath, linesPath]) {
    assert.throws(() => pathOf("/data/uploads", "../../etc/passwd"));
  }
});

test("readCsv splits rows and cells", () => {
  const root = mkdtempSync(join(tmpdir(), "csv-"));
  writeFileSync(join(root, "a.csv"), "a,b\nc,d\n");
  assert.deepEqual(readCsv(root, "a.csv"), [["a", "b"], ["c", "d"]]);
});
