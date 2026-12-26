import assert from "node:assert/strict";
import { test } from "node:test";
import { exportRow } from "../src/legacy/export.js";
import { page } from "../src/page.js";
import { summarize } from "../src/stats.js";

test("a page holds exactly size items", () => {
  assert.deepEqual(page([1, 2, 3, 4, 5], 0, 2), [1, 2]);
  assert.deepEqual(page([1, 2, 3, 4, 5], 2, 2), [5]);
});

test("the summary keeps its shape", () => {
  assert.deepEqual(summarize([{ ok: true }]), { received: 1, dropped: 0 });
});

test("the partner feed keeps the key partners parse", () => {
  assert.equal(exportRow("2026-01-05", { received: 3, dropped: 1 }).recieved, 3);
});
