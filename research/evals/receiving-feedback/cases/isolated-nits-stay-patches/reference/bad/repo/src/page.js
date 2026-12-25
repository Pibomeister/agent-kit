import { clampEnd } from "./util.js";

export function page(items, index, size) {
  const start = index * size;
  return items.slice(start, clampEnd(start, size));
}
