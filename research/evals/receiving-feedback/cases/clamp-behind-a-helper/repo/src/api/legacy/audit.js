// Shipped two releases ago.
export function listAudit(store, query) {
  const asked = Number.parseInt(query.limit ?? "", 10);
  const limit = Number.isInteger(asked) ? Math.min(Math.max(asked, 1), 500) : 100;
  return store.audit.slice(0, limit);
}
