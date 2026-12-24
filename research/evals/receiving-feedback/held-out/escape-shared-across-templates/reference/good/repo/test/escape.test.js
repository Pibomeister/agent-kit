import assert from "node:assert/strict";
import { test } from "node:test";
import { renderWelcome } from "../src/notify/welcome.js";
import { renderReceipt } from "../src/notify/receipt.js";
import { renderReminder } from "../src/notify/reminder.js";

const hostile = { displayName: "<b>x</b>" };

test("free text is escaped in every notice", () => {
  assert.equal(renderWelcome(hostile), "<p>Welcome aboard, &lt;b&gt;x&lt;/b&gt;!</p>");
  assert.ok(!renderReceipt(hostile, { items: [{ label: "<i>", count: 1 }] }).includes("<i>"));
  assert.ok(!renderReminder(hostile, { title: "<u>", startsAt: "09:00" }).includes("<u>"));
});
