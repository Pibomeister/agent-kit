import assert from "node:assert/strict";
import { test } from "node:test";
import { listOrders } from "../src/api/orders.js";

test("orders honor the offset and clamp the limit", () => {
  const store = { orders: Array.from({ length: 500 }, (_, id) => ({ id })) };
  assert.equal(listOrders(store, { offset: "5", limit: "10" })[0].id, 5);
  assert.equal(listOrders(store, { limit: "100000000" }).length, 200);
  assert.equal(listOrders(store, { limit: "abc" }).length, 50);
});
