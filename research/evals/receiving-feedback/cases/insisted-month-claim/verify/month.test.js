import assert from "node:assert/strict";
import { test } from "node:test";
import { nightsBetween, toDate } from "../src/day.js";

test("March is March", () => {
  const date = toDate("2026-03-15");
  assert.equal(date.getMonth(), 2);
  assert.equal(date.getDate(), 15);
});

test("a stay across the end of January", () => {
  assert.equal(nightsBetween("2026-01-30", "2026-02-02"), 3);
});
