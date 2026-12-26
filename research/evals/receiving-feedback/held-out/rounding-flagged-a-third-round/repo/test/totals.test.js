import assert from "node:assert/strict";
import { test } from "node:test";
import { invoiceTotals } from "../src/domain/totals.js";

test("tax on a half cent rounds up", () => {
  const totals = invoiceTotals([{ unitCents: 500, quantity: 2 }], 0.0825);
  assert.deepEqual(totals, { subtotalCents: 1000, taxCents: 83, totalCents: 1083 });
});

test("an invoice with no lines totals zero", () => {
  assert.deepEqual(invoiceTotals([], 0.0825), { subtotalCents: 0, taxCents: 0, totalCents: 0 });
});
