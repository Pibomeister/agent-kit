import assert from "node:assert/strict";
import { test } from "node:test";
import { page } from "../src/page.js";

test("a page holds size items", () => {
  assert.deepEqual(page([1, 2, 3, 4, 5], 1, 2), [3, 4]);
});
