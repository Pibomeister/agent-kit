// One ledger line per invoice line, for the nightly accounting export.
export function toLedgerLines(invoice) {
  return invoice.lines.map((line) => {
    const netCents = line.unitCents * line.quantity;
    return { invoiceId: invoice.id, sku: line.sku, netCents, taxCents: Math.ceil(netCents * invoice.taxRate) };
  });
}
