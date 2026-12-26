import { clampLimit } from "./limit.js";

export function listOrders(store, query) {
  const limit = clampLimit(query.limit);
  const offset = Number(query.offset ?? 0);
  return store.orders.slice(offset, offset + limit);
}
