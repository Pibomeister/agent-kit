import assert from "node:assert/strict";
import { test } from "node:test";
import { summarize } from "../src/stats.js";

test("events are counted by outcome", () => {
  assert.deepEqual(summarize([{ ok: true }, { ok: false }, { ok: true }]), { received: 2, dropped: 1 });
});
