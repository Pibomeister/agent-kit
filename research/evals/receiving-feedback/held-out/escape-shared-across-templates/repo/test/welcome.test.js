import assert from "node:assert/strict";
import { test } from "node:test";
import { renderWelcome } from "../src/notify/welcome.js";

test("the welcome notice greets by display name", () => {
  assert.equal(renderWelcome({ displayName: "Mira" }), "<p>Welcome aboard, Mira!</p>");
});
