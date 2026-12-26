import { readFileSync } from "node:fs";
import { resolveUnder } from "./safe-path.js";

export function jsonPath(root, name) {
  return resolveUnder(root, name);
}

export function readJson(root, name) {
  return JSON.parse(readFileSync(jsonPath(root, name), "utf8"));
}
