import { readFileSync } from "node:fs";
import { resolveUnder } from "./safe-path.js";

export function csvPath(root, name) {
  return resolveUnder(root, name);
}

export function readCsv(root, name) {
  return readFileSync(csvPath(root, name), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.split(","));
}
