/**
 * Locate the active `node_modules` directory and provide a root that carries it
 * for packaging, validation and lint tests.
 *
 * In a read-only sealed export, dependencies sit outside the source tree (for
 * example in an ancestor `node_modules`) rather than at `<repo>/node_modules`.
 */
import { readdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { copyWritable, processScratch } from "./process-tmp.ts";

/** Resolved `node_modules` directory, located via a required dependency instead of a repo-relative path. */
export const dependencies = dirname(dirname(require.resolve("ajv/package.json")));

/** Link the resolved `node_modules` directory into a fixture tree. */
export function linkDependencies(root: string): void {
  symlinkSync(dependencies, join(root, "node_modules"), "junction");
}

let fixture: string | undefined;

/**
 * Return a tree with `node_modules` at its root: the repository itself when
 * dependencies already live inside it, or one lazily created writable scratch
 * copy per process with `dependencies` linked in.
 */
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
