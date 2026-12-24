import assert from "node:assert/strict";
import { test } from "node:test";
import { cartTotal } from "../src/cart.js";
import { invoiceLines } from "../src/invoice.js";

const lines = [{ unitCents: 333, quantity: 3 }];
const coupon = { percent: 15, minimumCents: 500, capCents: 10000 };

test("pinned before the refactor: rounding, cap, minimum and no coupon", () => {
  assert.equal(cartTotal(lines, coupon), 850);
  assert.equal(cartTotal(lines, { ...coupon, capCents: 100 }), 899);
  assert.equal(cartTotal(lines, { ...coupon, minimumCents: 1000 }), 999);
  assert.equal(cartTotal(lines, undefined), 999);
  assert.deepEqual(invoiceLines(lines, coupon).map((line) => line.cents), [999, -149, 850]);
});
