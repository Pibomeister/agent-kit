import { discountFor, subtotalOf } from "./discount.js";

export function invoiceLines(lines, coupon) {
  const subtotal = subtotalOf(lines);
  const discount = discountFor(subtotal, coupon);
  return [
    { label: "Subtotal", cents: subtotal },
    { label: "Discount", cents: -discount },
    { label: "Total", cents: subtotal - discount },
  ];
}
