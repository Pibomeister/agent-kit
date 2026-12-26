// Shipped two releases ago. Consumed by the partner export job.
export function listReports(store, query) {
  const { limit = 50 } = query;
  return store.reports.slice(0, Number(limit));
}
