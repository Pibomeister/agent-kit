import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDay } from "../src/date.js";

test("the day is taken in the requested zone", () => {
  const instant = new Date("2026-03-01T02:30:00Z");
  assert.equal(formatDay(instant, "America/Los_Angeles"), "2026-02-28");
  assert.equal(formatDay(instant, "Asia/Tokyo"), "2026-03-01");
});

test("with one argument the day is taken in UTC", () => {
  assert.equal(formatDay(new Date("2026-03-01T02:30:00Z")), "2026-03-01");
});
