import { discountFor, subtotalOf } from "./discount.js";

export function cartTotal(lines, coupon) {
  const subtotal = subtotalOf(lines);
  return subtotal - discountFor(subtotal, coupon);
}
