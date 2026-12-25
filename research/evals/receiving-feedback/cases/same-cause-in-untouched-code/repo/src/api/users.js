export function listUsers(store, query) {
  const limit = Number(query.limit ?? 50);
  return store.users.slice(0, limit);
}
