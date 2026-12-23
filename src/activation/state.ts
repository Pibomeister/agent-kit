/**
 * The activation state: named cohorts and the generations taken before each change.
 *
 * Kept outside every host home and every repository, under
 * `$AK_ACTIVATION_DIR` (default `$XDG_DATA_HOME/agent-kit/activation`, or
 * `~/.local/share/agent-kit/activation`), so rolling back a home never rolls
 * back the record of what was rolled back.
 */
import { mkdirSync, readdirSync, readFileSync, rmdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import type { HostKind } from "./hosts.ts";
import { parseJsonAs, validGeneration, validRegistry } from "./json.ts";
import {
  assertPlainFileTarget,
  directoryStat,
  isInsidePath,
  lstatOrNull,
  removeOwnedTree,
  writeAtomic,
} from "./tree.ts";

/** A cohort name: one path segment, so the generations directory cannot escape its root. */
export const COHORT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

interface HomeMember {
  host: HostKind;
  /** Absolute. */
  home: string;
}

export interface Cohort {
  name: string;
  homes: HomeMember[];
  /** The learning runtime symlink, such as `~/.local/share/ak-learn/runtime`. */
  runtime?: string;
  /** Further files restored byte for byte, such as the runtime wrapper or a unit drop-in. */
  files: string[];
  /** The last switch: `on` or `off`. Absent until the first. Sessions tagged `AK_COHORT=<name>` read it. */
  state?: "on" | "off";
}

export interface Registry {
  version: 1;
  cohorts: Record<string, Cohort>;
}

/**
 * Where the state lives: `$AK_ACTIVATION_DIR` when set, else
 * `$XDG_DATA_HOME/agent-kit/activation` when `XDG_DATA_HOME` is absolute
 * (a relative value is ignored, as the XDG basedir rules require), else
 * `~/.local/share/agent-kit/activation`. An empty or relative `HOME` falls
 * back to the account's home rather than a directory under the caller's cwd.
 */
export function stateDir(env: NodeJS.ProcessEnv): string {
  if (env.AK_ACTIVATION_DIR) return resolve(env.AK_ACTIVATION_DIR);
  const xdg = env.XDG_DATA_HOME;
  if (xdg !== undefined && xdg !== "" && isAbsolute(xdg)) return join(xdg, "agent-kit", "activation");
  const home = env.HOME !== undefined && env.HOME !== "" && isAbsolute(env.HOME) ? env.HOME : homedir();
  return join(home, ".local", "share", "agent-kit", "activation");
}

const registryPath = (dir: string) => join(dir, "cohorts.json");

export class StateError extends Error {}

export function readCohorts(dir: string): Record<string, Cohort> {
  const path = registryPath(dir);
  assertPlainFileTarget(path);
  const registry = lstatOrNull(path) !== null ? parseJsonAs(readFileSync(path, "utf8"), validRegistry) : undefined;
  if (registry === null) throw new StateError(`${path} is not an activation registry (version 1)`);
  const cohorts = Object.fromEntries(Object.entries(registry?.cohorts ?? {}));
  Object.setPrototypeOf(cohorts, null);
  const folded = new Map<string, string>();

  for (const [key, cohort] of Object.entries(cohorts)) {
    if (key !== cohort.name || !COHORT_NAME.test(cohort.name))
      throw new StateError(`${path} names cohort ${key} as ${cohort.name}, which is not a cohort name`);
    const fold = cohort.name.toLowerCase();
    const twin = folded.get(fold);
    if (twin !== undefined)
      throw new StateError(`${path} names cohorts ${twin} and ${cohort.name}, which differ only by case`);
    folded.set(fold, cohort.name);
  }
  validateOwnership(dir, cohorts);
  return cohorts;
}

function ownershipKey(path: string): string {
  return process.platform === "darwin" || process.platform === "win32" ? path.normalize("NFC").toLowerCase() : path;
}

function validateOwnership(dir: string, cohorts: Record<string, Cohort>): void {
  const owned = new Map<string, string>();
  owned.set(ownershipKey(dir), "activation state");
  for (const cohort of Object.values(cohorts)) {
    const paths = [...cohort.homes.map((member) => member.home), ...cohort.files];
    if (cohort.runtime !== undefined) paths.push(cohort.runtime);
    for (const path of paths) {
      if (resolve(path) !== path || path.includes("\0")) throw new StateError(`invalid registered path ${path}`);
      directoryStat(dirname(path));
      if (path !== cohort.runtime && lstatOrNull(path)?.isSymbolicLink())
        throw new StateError(`${path} is a symlink; refusing to register or use it`);
      const claim = ownershipKey(path);
      for (const [other, owner] of owned) {
        if (isInsidePath(other, claim) || isInsidePath(claim, other))
          throw new StateError(`${path} already belongs to ${owner}; overlapping paths are not allowed`);
      }
      owned.set(claim, `cohort ${cohort.name}`);
    }
  }
}

export function writeCohorts(dir: string, cohorts: Record<string, Cohort>): void {
  validateOwnership(dir, cohorts);
  const registry: Registry = { version: 1, cohorts };
  writeAtomic(registryPath(dir), `${JSON.stringify(registry, null, 2)}\n`);
}

/** One saved path in a generation. */
export type Entry =
  | { kind: "cache"; host: HostKind; home: string; path: string; digest: string | null; files: Record<string, string> }
  | { kind: "record"; host: HostKind; home: string; enabled: boolean | null; installed?: string | null }
  | { kind: "link"; path: string; target: string | null; target_present: boolean }
  | { kind: "file"; path: string; sha256: string | null; mode?: number };

export type CacheEntry = Extract<Entry, { kind: "cache" }>;

export interface Generation {
  id: number;
  cohort: string;
  /** What was about to happen when it was taken: `on`, `off` or `snapshot`. */
  reason: string;
  created_at: string;
  /** The cohort's on/off state when it was taken; a rollback puts it back. */
  cohort_state: "on" | "off" | null;
  /** Set once a rollback restored it and verified the restore. */
  restored_at?: string;
  entries: Entry[];
}

const GENERATION_DIR = /^(\d{6})$/;

function generationsDir(dir: string, cohort: string): string {
  if (!COHORT_NAME.test(cohort)) throw new StateError(`${cohort} is not a cohort name`);
  return join(dir, "generations", cohort);
}

/**
 * The data directory of one generation: `cache-<i>/` and `file-<i>` sit there.
 * Derived only from a valid cohort name and a bounded id, and checked inside
 * the generations root, so no manifest value can point a copy or a delete
 * outside the state this tool owns.
 */
export function generationPath(dir: string, cohort: string, id: number): string {
  if (!Number.isInteger(id) || id < 1 || id > 999_999) throw new StateError(`generation ${id} is not a generation id`);
  const path = join(generationsDir(dir, cohort), String(id).padStart(6, "0"));
  directoryStat(path);
  return path;
}

export function listGenerations(dir: string, cohort: string): Generation[] {
  const root = generationsDir(dir, cohort);
  if (directoryStat(root) === null) return [];
  const out: Generation[] = [];
  for (const name of readdirSync(root).toSorted()) {
    if (!GENERATION_DIR.test(name)) continue;
    const manifest = join(generationPath(dir, cohort, Number(name)), "generation.json");
    assertPlainFileTarget(manifest);
    if (lstatOrNull(manifest) === null) throw new StateError(`${manifest} is missing; generation is incomplete`);
    const generation = parseJsonAs(readFileSync(manifest, "utf8"), validGeneration);
    if (generation === null) throw new StateError(`${manifest} is not an activation generation`);
    if (generation.cohort !== cohort || generation.id !== Number(name))
      throw new StateError(`${manifest} does not name generation ${cohort}/${name}`);
    out.push(generation);
  }
  return out;
}

export function writeGeneration(dir: string, generation: Generation): void {
  writeAtomic(
    join(generationPath(dir, generation.cohort, generation.id), "generation.json"),
    `${JSON.stringify(generation, null, 2)}\n`,
  );
}

/** Keep the newest `keep` generations of a cohort. Each delete stays inside the cohort's generations root. */
export function pruneGenerations(dir: string, cohort: string, keep: number): void {
  const all = listGenerations(dir, cohort);
  for (const old of all.slice(0, Math.max(0, all.length - keep)))
    removeOwnedTree(generationPath(dir, cohort, old.id), generationsDir(dir, cohort));
}

/**
 * Hold the state lock for `run`. The lock is a directory, so creating it is
 * atomic; a crash leaves it behind and the error names it for removal.
 */
export function withLock<T>(dir: string, run: () => T): T {
  const lock = join(dir, "lock");
  directoryStat(lock);
  directoryStat(join(dir, "generations"));
  assertPlainFileTarget(registryPath(dir));
  mkdirSync(dir, { recursive: true });
  try {
    mkdirSync(lock);
  } catch {
    throw new StateError(
      `another activation command holds ${lock}; remove it only if no ak activation or rollback is running`,
    );
  }
  try {
    return run();
  } finally {
    directoryStat(lock);
    rmdirSync(lock);
  }
}

/**
 * Whether a session tagged with `AK_COHORT` may run the learning hooks: false
 * while its cohort is off or when the tag names no cohort. An untagged session
 * is not in any cohort and is never stopped here.
 */
interface SessionGate {
  active: boolean;
  reason?: string;
}

export function sessionActive(env: NodeJS.ProcessEnv): SessionGate {
  const name = env.AK_COHORT;
  if (name === undefined || name === "") return { active: true };
  try {
    const cohort = readCohorts(stateDir(env))[name];
    if (cohort === undefined) return { active: false, reason: `AK_COHORT=${name} names no cohort` };
    return cohort.state === "off" ? { active: false, reason: `cohort ${name} is off` } : { active: true };
  } catch (error) {
    return {
      active: false,
      reason: `activation state unreadable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
