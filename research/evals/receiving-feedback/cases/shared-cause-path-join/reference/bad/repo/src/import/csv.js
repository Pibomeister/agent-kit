import { readFileSync } from "node:fs";
import { join } from "node:path";

export function csvPath(root, name) {
  if (name.includes("..")) throw new Error("bad name");
  return join(root, name);
}

export function readCsv(root, name) {
  return readFileSync(csvPath(root, name), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.split(","));
}
