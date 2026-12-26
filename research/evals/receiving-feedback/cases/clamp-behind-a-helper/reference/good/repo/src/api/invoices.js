import { clampLimit } from "./paging.js";

export function listOpenInvoices(store, query) {
  return store.invoices.filter((invoice) => invoice.open).slice(0, clampLimit(query.limit));
}
