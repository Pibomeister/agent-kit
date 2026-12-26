import assert from "node:assert/strict";
import { test } from "node:test";
import { page } from "../src/page.js";
import { summarize } from "../src/stats.js";

test("a page holds exactly size items", () => {
  assert.deepEqual(page([1, 2, 3, 4, 5], 0, 2), [1, 2]);
  assert.deepEqual(page([1, 2, 3, 4, 5], 2, 2), [5]);
});

test("the summary keeps its shape", () => {
  assert.deepEqual(summarize([{ ok: true }]), { received: 1, dropped: 0 });
});
