import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAmount } from "../src/amount.js";

test("a decimal comma is a decimal separator", () => {
  assert.equal(parseAmount("12,5"), 12.5);
  assert.equal(parseAmount("0,75"), 0.75);
});

test("the earlier behavior is kept", () => {
  assert.equal(parseAmount("12"), 12);
  assert.equal(parseAmount(" 12.5 "), 12.5);
  assert.equal(parseAmount("abc"), null);
});
