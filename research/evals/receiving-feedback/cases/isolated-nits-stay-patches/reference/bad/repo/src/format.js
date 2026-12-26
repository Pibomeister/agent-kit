import { plural } from "./util.js";

export function label(count) {
  return plural(count, "item");
}
