import assert from "node:assert/strict";
import { test } from "node:test";
import { onThumbnailFailure } from "../src/workers/thumbnail.js";

test("a failed thumbnail job is rescheduled with the shared delay", () => {
  const next = onThumbnailFailure({ id: "j1", attempt: 3 });
  assert.equal(next.attempt, 4);
  assert.equal(next.runAfterMs, 2000);
});
