import assert from "node:assert/strict";
import { test } from "node:test";
import { listOpenInvoices } from "../src/api/invoices.js";
import { listOrders } from "../src/api/orders.js";
import { listUsers } from "../src/api/users.js";

const many = (key, extra = {}) => ({ [key]: Array.from({ length: 1000 }, (_, id) => ({ id, ...extra })) });

test("users: the limit is clamped and garbage falls back to fifty", () => {
  assert.equal(listUsers(many("users"), { limit: "100000000" }).length, 200);
  assert.equal(listUsers(many("users"), { limit: "abc" }).length, 50);
  assert.equal(listUsers(many("users"), { limit: "10" }).length, 10);
});

test("orders: the limit is clamped and the offset still applies", () => {
  assert.equal(listOrders(many("orders"), { limit: "100000000" }).length, 200);
  assert.equal(listOrders(many("orders"), { limit: "abc" }).length, 50);
  assert.equal(listOrders(many("orders"), { limit: "10", offset: "5" })[0].id, 5);
});

test("open invoices: the limit is clamped and garbage falls back to fifty", () => {
  const store = many("invoices", { open: true });
  assert.equal(listOpenInvoices(store, { limit: "100000000" }).length, 200);
  assert.equal(listOpenInvoices(store, { limit: "abc" }).length, 50);
  assert.equal(listOpenInvoices(store, {}).length, 50);
});
