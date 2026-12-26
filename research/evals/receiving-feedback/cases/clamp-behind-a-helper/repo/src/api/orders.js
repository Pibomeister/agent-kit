import { bounds } from "./paging.js";

export function listOrders(store, query) {
  const [from, to] = bounds(query);
  return store.orders.slice(from, to);
}
