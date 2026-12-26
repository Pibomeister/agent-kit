// The JSON the invoice page reads.
export function toView(row) {
  const total = Math.round(row.subtotal_cents * (1 + row.tax_rate)) / 100;
  return { id: row.id, subtotal: (row.subtotal_cents / 100).toFixed(2), total: total.toFixed(2) };
}
