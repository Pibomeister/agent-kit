import assert from "node:assert/strict";
import { test } from "node:test";
import { exportRow } from "../src/legacy/export.js";

test("the partner feed row keeps its keys", () => {
  assert.deepEqual(Object.keys(exportRow("2026-01-05", { received: 3, dropped: 1 })), ["day", "received", "dropped"]);
});
