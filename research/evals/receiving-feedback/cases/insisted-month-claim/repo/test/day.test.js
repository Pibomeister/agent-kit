import assert from "node:assert/strict";
import { test } from "node:test";
import { nightsBetween, toDate } from "../src/day.js";

test("toDate keeps the year", () => {
  assert.equal(toDate("2026-03-15").getFullYear(), 2026);
});

test("nights within one month", () => {
  assert.equal(nightsBetween("2026-03-10", "2026-03-15"), 5);
});
