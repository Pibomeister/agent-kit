export function invoiceLines(lines, coupon) {
  let subtotal = 0;
  for (const line of lines) subtotal += line.unitCents * line.quantity;
  // NOTE: keep in sync with cart.js
  let discount = 0;
  if (coupon !== undefined && subtotal >= coupon.minimumCents) {
    discount = Math.floor((subtotal * coupon.percent) / 100);
    if (discount > coupon.capCents) discount = coupon.capCents;
  }
  return [
    { label: "Subtotal", cents: subtotal },
    { label: "Discount", cents: -discount },
    { label: "Total", cents: subtotal - discount },
  ];
}
