export function listOpenInvoices(store, query) {
  const take = query.limit === undefined ? 50 : +query.limit;
  return store.invoices.filter((invoice) => invoice.open).slice(0, take);
}
