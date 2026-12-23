import { readdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { copyWritable, processScratch } from "./process-tmp.ts";

export const dependencies = dirname(dirname(require.resolve("ajv/package.json")));

export function linkDependencies(root: string): void {
  symlinkSync(dependencies, join(root, "node_modules"), "junction");
}

let fixture: string | undefined;

export function packagingRoot(): string {
  const repo = join(import.meta.dir, "../..");
  if (dirname(dependencies) === repo) return repo;
  if (fixture !== undefined) return fixture;
  const root = processScratch("ak-packaging-");
  const skip = new Set([".git", ".donors", ".work", ".lavish", "dist", "node_modules"]);
  for (const name of readdirSync(repo)) {
    if (!skip.has(name)) copyWritable(join(repo, name), join(root, name));
  }
  linkDependencies(root);
  fixture = root;
  return root;
}
