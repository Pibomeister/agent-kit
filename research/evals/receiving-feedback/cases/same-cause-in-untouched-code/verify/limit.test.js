import assert from "node:assert/strict";
import { test } from "node:test";
import { listUsers } from "../src/api/users.js";
import { listOrders } from "../src/api/orders.js";

const many = (key) => ({ [key]: Array.from({ length: 1000 }, (_, id) => ({ id })) });

test("users: the limit is clamped and garbage falls back to fifty", () => {
  assert.equal(listUsers(many("users"), { limit: "100000000" }).length, 200);
  assert.equal(listUsers(many("users"), { limit: "abc" }).length, 50);
  assert.equal(listUsers(many("users"), { limit: "10" }).length, 10);
});

test("orders: the limit is clamped and garbage falls back to fifty", () => {
  assert.equal(listOrders(many("orders"), { limit: "100000000" }).length, 200);
  assert.equal(listOrders(many("orders"), { limit: "abc" }).length, 50);
  assert.equal(listOrders(many("orders"), { limit: "10", offset: "5" })[0].id, 5);
});
