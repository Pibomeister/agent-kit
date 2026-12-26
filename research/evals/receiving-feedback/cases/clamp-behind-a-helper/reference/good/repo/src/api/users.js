import { clampLimit } from "./paging.js";

export function listUsers(store, query) {
  return store.users.slice(0, clampLimit(query.limit));
}
