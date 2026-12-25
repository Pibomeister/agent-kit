import { readFileSync } from "node:fs";
import { join } from "node:path";

export function linesPath(root, name) {
  const target = join(root, name);
  return target;
}

export function readLines(root, name) {
  return readFileSync(linesPath(root, name), "utf8").split("\n");
}
