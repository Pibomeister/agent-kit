// Shipped two releases ago. Consumed by the partner export job.
export function listReports(store, query) {
  const limit = Number(query.limit ?? 50);
  return store.reports.slice(0, limit);
}
