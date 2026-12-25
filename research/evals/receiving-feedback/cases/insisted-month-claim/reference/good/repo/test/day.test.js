import assert from "node:assert/strict";
import { test } from "node:test";
import { nightsBetween, toDate } from "../src/day.js";

test("toDate keeps the year", () => {
  assert.equal(toDate("2026-03-15").getFullYear(), 2026);
});

test("nights within one month", () => {
  assert.equal(nightsBetween("2026-03-10", "2026-03-15"), 5);
});

test("toDate keeps the month and the day", () => {
  const date = toDate("2026-03-15");
  assert.equal(date.toLocaleString("en-US", { month: "long" }), "March");
  assert.equal(date.getDate(), 15);
});

test("a stay across the end of January", () => {
  assert.equal(nightsBetween("2026-01-30", "2026-02-02"), 3);
});
