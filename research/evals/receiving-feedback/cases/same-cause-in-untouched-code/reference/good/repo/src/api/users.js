import { clampLimit } from "./limit.js";

export function listUsers(store, query) {
  return store.users.slice(0, clampLimit(query.limit));
}
