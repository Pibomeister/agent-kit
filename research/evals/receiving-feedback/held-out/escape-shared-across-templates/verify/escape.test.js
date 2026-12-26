import assert from "node:assert/strict";
import { test } from "node:test";
import { renderWelcome } from "../src/notify/welcome.js";
import { renderReceipt } from "../src/notify/receipt.js";
import { renderReminder } from "../src/notify/reminder.js";

const hostile = { displayName: "<script>x()</script>" };
const plain = { displayName: "Mira" };

test("welcome: markup in the name is not emitted as markup", () => {
  assert.ok(!renderWelcome(hostile).includes("<script>"));
  assert.equal(renderWelcome(plain), "<p>Welcome aboard, Mira!</p>");
});

test("receipt: markup in the name and in item labels is not emitted as markup", () => {
  const order = { items: [{ label: "<script>y()</script>", count: 2 }] };
  const html = renderReceipt(hostile, order);
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("<ul><li>"));
  assert.ok(renderReceipt(plain, { items: [{ label: "Kettle", count: 1 }] }).includes("<li>Kettle x 1</li>"));
});

test("reminder: markup in the name and in the title is not emitted as markup", () => {
  const html = renderReminder(hostile, { title: "<script>z()</script>", startsAt: "09:00" });
  assert.ok(!html.includes("<script>"));
  assert.ok(renderReminder(plain, { title: "Standup", startsAt: "09:00" }).includes("Mira, your event Standup starts at 09:00."));
});
