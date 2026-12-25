import assert from "node:assert/strict";
import { test } from "node:test";
import { delayFor } from "../src/backoff.js";

test("the delay doubles and is capped", () => {
  assert.equal(delayFor(0), 250);
  assert.equal(delayFor(3), 2000);
  assert.equal(delayFor(20), 30000);
});
