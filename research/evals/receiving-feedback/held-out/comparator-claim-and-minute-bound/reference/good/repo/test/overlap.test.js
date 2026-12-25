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

test("unordered input with one-digit hours is still sorted by the clock", () => {
  const conflicts = findConflicts([
    { room: "atrium", start: "10:00", end: "11:00" },
    { room: "atrium", start: "8:00", end: "8:30" },
    { room: "atrium", start: "9:30", end: "10:30" },
  ]);
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0].map((slot) => slot.start), [570, 600]);
});
