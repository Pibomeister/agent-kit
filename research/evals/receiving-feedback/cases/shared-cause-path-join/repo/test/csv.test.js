import assert from "node:assert/strict";
import { test } from "node:test";
import { csvPath } from "../src/import/csv.js";

test("csvPath joins the upload root and the file name", () => {
  assert.equal(csvPath("/data/uploads", "a.csv").replaceAll("\\", "/"), "/data/uploads/a.csv");
});
