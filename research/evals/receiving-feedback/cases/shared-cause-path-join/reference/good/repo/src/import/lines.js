import { readFileSync } from "node:fs";
import { resolveUnder } from "./safe-path.js";

export function linesPath(root, name) {
  return resolveUnder(root, name);
}

export function readLines(root, name) {
  return readFileSync(linesPath(root, name), "utf8").split("\n");
}
