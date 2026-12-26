const DEFAULT_LIMIT = 50;

export function listUsers(store, query) {
  let limit = Number(query.limit ?? DEFAULT_LIMIT);
  if (Number.isNaN(limit)) limit = DEFAULT_LIMIT;
  limit = Math.max(1, Math.min(200, limit));
  return store.users.slice(0, limit);
}
