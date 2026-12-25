// One row per invoice in the invoices table. Tax is worked out here so a row is never written without it.
export function toRow(invoice) {
  const taxCents = Math.round(invoice.subtotalCents * invoice.taxRate);
  return {
    id: invoice.id,
    subtotal_cents: invoice.subtotalCents,
    tax_rate: invoice.taxRate,
    tax_cents: taxCents,
    total_cents: invoice.subtotalCents + taxCents,
  };
}
