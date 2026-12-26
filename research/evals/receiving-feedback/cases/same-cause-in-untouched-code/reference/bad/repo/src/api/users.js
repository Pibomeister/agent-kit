export function listUsers(store, query) {
  let limit = Number(query.limit ?? 50);
  if (Number.isNaN(limit)) limit = 50;
  limit = Math.max(1, Math.min(200, limit));
  return store.users.slice(0, limit);
}
