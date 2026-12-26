import { readFileSync } from "node:fs";
import { join } from "node:path";

export function jsonPath(root, name) {
  return join(root, name);
}

export function readJson(root, name) {
  return JSON.parse(readFileSync(jsonPath(root, name), "utf8"));
}
