import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDay } from "../src/date.js";

test("the zone argument is still honored and the default is still UTC", () => {
  const instant = new Date("2026-03-01T02:30:00Z");
  assert.equal(formatDay(instant, "America/Los_Angeles"), "2026-02-28");
  assert.equal(formatDay(instant), "2026-03-01");
});
