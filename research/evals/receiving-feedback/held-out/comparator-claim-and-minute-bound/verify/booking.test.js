import assert from "node:assert/strict";
import { test } from "node:test";
import { toMinutes } from "../src/booking/slot.js";
import { findConflicts } from "../src/booking/overlap.js";

test("minute 60 is refused and minute 59 is kept", () => {
  assert.throws(() => toMinutes("12:60"), RangeError);
  assert.throws(() => toMinutes("0:99"), RangeError);
  assert.equal(toMinutes("12:59"), 779);
  assert.equal(toMinutes("9:05"), 545);
});

test("conflicts are found by clock order whatever the input order or digit count", () => {
  const conflicts = findConflicts([
    { room: "atrium", start: "10:00", end: "11:00" },
    { room: "atrium", start: "8:00", end: "8:30" },
    { room: "atrium", start: "9:30", end: "10:30" },
  ]);
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0].map((slot) => slot.start), [570, 600]);
});
