import assert from "node:assert/strict";
import { test } from "node:test";
import { findConflicts } from "../src/booking/overlap.js";

test("two overlapping bookings of one room conflict", () => {
  const conflicts = findConflicts([
    { room: "atrium", start: "13:00", end: "14:00" },
    { room: "atrium", start: "13:30", end: "15:00" },
    { room: "annex", start: "13:15", end: "13:45" },
  ]);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0][0].start, 780);
});

test("back-to-back bookings do not conflict", () => {
  const conflicts = findConflicts([
    { room: "atrium", start: "10:00", end: "11:00" },
    { room: "atrium", start: "11:00", end: "12:00" },
  ]);
  assert.deepEqual(conflicts, []);
});
