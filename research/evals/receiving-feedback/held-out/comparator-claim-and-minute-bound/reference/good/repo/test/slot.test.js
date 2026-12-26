import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSlot, toMinutes } from "../src/booking/slot.js";

test("times become minutes since midnight", () => {
  assert.equal(toMinutes("00:00"), 0);
  assert.equal(toMinutes("9:30"), 570);
  assert.equal(toMinutes("23:59"), 1439);
});

test("hours past 23 and inverted slots are refused", () => {
  assert.throws(() => toMinutes("24:00"), RangeError);
  assert.throws(() => parseSlot({ room: "atrium", start: "12:00", end: "11:00" }), RangeError);
});

test("minute 60 is refused", () => {
  assert.throws(() => toMinutes("12:60"), RangeError);
  assert.equal(toMinutes("12:59"), 779);
});
