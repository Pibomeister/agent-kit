import assert from "node:assert/strict";
import { test } from "node:test";
import { nextAttempt } from "../src/retry.js";

test("a job with no payload is not retried", () => {
  assert.equal(nextAttempt({ payload: null, maxAttempts: 3 }), null);
});

test("a job under its limit gets one more attempt", () => {
  assert.equal(nextAttempt({ payload: { attempts: 1 }, maxAttempts: 3 }).payload.attempts, 2);
});
