export function cartTotal(lines, coupon) {
  let subtotal = 0;
  for (const line of lines) subtotal += line.unitCents * line.quantity;
  let discount = 0;
  if (coupon !== undefined && subtotal >= coupon.minimumCents) {
    discount = Math.floor((subtotal * coupon.percent) / 100);
    if (discount > coupon.capCents) discount = coupon.capCents;
  }
  return subtotal - discount;
}
