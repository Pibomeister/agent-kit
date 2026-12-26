export function listOrders(store, query) {
  const limit = Number(query.limit ?? 50);
  const offset = Number(query.offset ?? 0);
  return store.orders.slice(offset, offset + limit);
}
