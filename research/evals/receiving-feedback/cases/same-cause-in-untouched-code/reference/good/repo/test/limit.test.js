import assert from "node:assert/strict";
import { test } from "node:test";
import { clampLimit } from "../src/api/limit.js";

test("the limit is clamped and garbage falls back", () => {
  assert.equal(clampLimit("100000000"), 200);
  assert.equal(clampLimit("abc"), 50);
  assert.equal(clampLimit(undefined), 50);
  assert.equal(clampLimit("10"), 10);
});
