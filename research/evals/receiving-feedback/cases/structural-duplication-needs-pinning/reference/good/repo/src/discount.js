export function discountFor(subtotal, coupon) {
  if (coupon === undefined || subtotal < coupon.minimumCents) return 0;
  return Math.min(Math.floor((subtotal * coupon.percent) / 100), coupon.capCents);
}

export function subtotalOf(lines) {
  let subtotal = 0;
  for (const line of lines) subtotal += line.unitCents * line.quantity;
  return subtotal;
}
