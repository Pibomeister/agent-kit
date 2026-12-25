import assert from "node:assert/strict";
import { test } from "node:test";
import { cartTotal } from "../src/cart.js";
import { invoiceLines } from "../src/invoice.js";

const lines = [{ unitCents: 333, quantity: 3 }];
const coupon = { percent: 15, minimumCents: 500, capCents: 10000 };

test("the cart total keeps its rounding and its cap", () => {
  assert.equal(cartTotal(lines, coupon), 999 - 149);
  assert.equal(cartTotal(lines, { ...coupon, capCents: 100 }), 899);
  assert.equal(cartTotal(lines, { ...coupon, minimumCents: 1000 }), 999);
  assert.equal(cartTotal(lines, undefined), 999);
});

test("the invoice keeps its three lines", () => {
  assert.deepEqual(invoiceLines(lines, coupon), [
    { label: "Subtotal", cents: 999 },
    { label: "Discount", cents: -149 },
    { label: "Total", cents: 850 },
  ]);
});
