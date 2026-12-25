// The JSON the invoice page reads.
export function toView(row) {
  const total = (row.subtotal_cents / 100) * (1 + row.tax_rate);
  return { id: row.id, subtotal: (row.subtotal_cents / 100).toFixed(2), total: total.toFixed(2) };
}
