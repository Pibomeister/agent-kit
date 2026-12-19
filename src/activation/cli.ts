/**
 * `ak activation` and `ak rollback`: switch `ak` on and off for one named
 * cohort of host homes, put a cohort back as it was before its last change,
 * and report Codex plugin cache drift.
 *
 * Design and host evidence: `docs/decisions/0020-cohort-activation-and-rollback.md`.
 *
 * - A cohort is a set of Claude Code and Codex homes, with optionally the
 *   learning runtime symlink and files such as its wrapper. A home belongs to
 *   at most one cohort, so a switch never reaches a home another cohort owns.
 * - A session joins a cohort by running with `AK_COHORT=<name>`; the learning
 *   hooks of a session whose cohort is `off` do nothing.
 * - `on`, `off` and `snapshot` save a generation first. `ak rollback` restores
 *   the newest generation not yet restored, re-reads every saved path and
 *   exits 0 only when all of them read back as saved.
 * - Nothing here records Codex hook trust, starts a host, or signs in.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { codexDrift, hostSkew, type DriftFinding } from "./drift.ts";
import { restoreGeneration, takeGeneration, verifyGeneration } from "./generation.ts";
import { cachedVersions, HostFileError, preflightRecord, readRecord, recordFiles, writeRecord } from "./hosts.ts";
import {
  listGenerations,
  readCohorts,
  stateDir,
  StateError,
  withLock,
  writeCohorts,
  writeGeneration,
  type Cohort,
  type CacheEntry,
  type Generation,
} from "./state.ts";

interface ActivationIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

interface ActivationOptions {
  io: ActivationIo;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

const USAGE = [
  "ak activation — switch ak on and off for one named cohort of host homes",
  "",
  "  ak activation cohort add <name> [--claude <home>]... [--codex <home>]... [--runtime <link>] [--file <path>]...",
  "  ak activation cohort list | cohort remove <name>",
  "  ak activation on <name> | off <name>      save a generation, then set ak@agent-kit enabled in each member home only",
  "  ak activation snapshot <name>             save a generation without a change (before ak update or a runtime switch)",
  "  ak activation status <name> [--json]      enablement, cached versions and drift per member home",
  "  ak activation drift [<name>] [--codex <home>]... [--against <bundle>] [--json]  Codex plugin cache drift; exit 1 on drift",
  "  ak rollback <name> [--list]               restore the newest unrestored generation and verify it; exit 1 unless it reads back",
  "",
  "Sessions: run a host with AK_COHORT=<name>; its learning hooks do nothing while that cohort is off.",
  "State: $AK_ACTIVATION_DIR, default ~/.local/share/agent-kit/activation. Close the cohort's host sessions before on, off or rollback.",
];

interface Args {
  positional: string[];
  values: Map<string, string[]>;
  json: boolean;
  list: boolean;
  bad: string | null;
}

const VALUE_FLAGS = new Set(["claude", "codex", "runtime", "file", "against"]);

function parseArgs(argv: readonly string[]): Args {
  const args: Args = { positional: [], values: new Map(), json: false, list: false, bad: null };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (token === "--json") args.json = true;
    else if (token === "--list") args.list = true;
    else if (token.startsWith("--")) {
      const name = token.slice(2);
      const value = argv[i + 1];
      if (!VALUE_FLAGS.has(name)) return { ...args, bad: `unknown flag ${token}` };
      if (value === undefined || value.startsWith("--")) return { ...args, bad: `${token} needs a value` };
      args.values.set(name, [...(args.values.get(name) ?? []), value]);
      i += 1;
    } else args.positional.push(token);
  }
  return args;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function usage(io: ActivationIo, problem?: string): number {
  if (problem) io.err(`ak activation: ${problem}`);
  for (const line of USAGE) io.err(line);
  return 2;
}

function cohortNamed(cohorts: Record<string, Cohort>, name: string | undefined): Cohort {
  if (name === undefined) throw new StateError("name a cohort");
  const cohort = cohorts[name];
  if (cohort === undefined) throw new StateError(`no cohort named ${name}; ak activation cohort list shows them`);
  return cohort;
}

/** Fail before any write when a member's record files cannot be read and edited. */
function preflight(cohort: Cohort): void {
  for (const member of cohort.homes) {
    if (!existsSync(member.home)) throw new HostFileError(`${member.home} does not exist; nothing was changed`);
    preflightRecord(member.host, member.home);
  }
}

/** The paths `generation` would write that are not members of `cohort` now. */
function outsideCohort(cohort: Cohort, generation: Generation): string[] {
  const homes = new Set(cohort.homes.map((member) => `${member.host}:${member.home}`));
  return generation.entries.flatMap((entry) => {
    if (entry.kind === "cache" || entry.kind === "record")
      return homes.has(`${entry.host}:${entry.home}`) ? [] : [entry.home];
    if (entry.kind === "link") return entry.path === cohort.runtime ? [] : [entry.path];
    return cohort.files.includes(entry.path) ? [] : [entry.path];
  });
}

function addCohort(dir: string, args: Args, io: ActivationIo): number {
  const name = args.positional[2];
  if (name === undefined || !NAME.test(name)) return usage(io, "cohort add needs a name of letters, digits, ., _ or -");
  const homes = (["claude", "codex"] as const).flatMap((host) =>
    (args.values.get(host) ?? []).map((home) => ({ host, home: resolve(home) })),
  );
  if (homes.length === 0) return usage(io, "cohort add needs at least one --claude or --codex home");
  const runtimes = args.values.get("runtime") ?? [];
  if (runtimes.length > 1) return usage(io, "one --runtime per cohort");
  return withLock(dir, () => {
    const cohorts = readCohorts(dir);
    if (cohorts[name] !== undefined) throw new StateError(`cohort ${name} exists; remove it first`);
    const owned = new Map<string, string>();
    for (const other of Object.values(cohorts)) {
      for (const member of other.homes) owned.set(member.home, other.name);
      if (other.runtime !== undefined) owned.set(other.runtime, other.name);
      for (const file of other.files) owned.set(file, other.name);
    }
    const files = (args.values.get("file") ?? []).map((file) => resolve(file));
    const runtime = runtimes[0] === undefined ? undefined : resolve(runtimes[0]);
    const claimed = [...homes.map((member) => member.home), ...(runtime === undefined ? [] : [runtime]), ...files];
    if (new Set(claimed).size !== claimed.length) throw new StateError("a path is named twice");
    for (const path of claimed) {
      const owner = owned.get(path);
      if (owner !== undefined) throw new StateError(`${path} already belongs to cohort ${owner}`);
    }
    const cohort: Cohort = { name, homes, files };
    if (runtime !== undefined) cohort.runtime = runtime;
    writeCohorts(dir, { ...cohorts, [name]: cohort });
    io.out(
      `cohort ${name}: ${homes.length} home(s)${runtime ? ", runtime link" : ""}${files.length ? `, ${files.length} file(s)` : ""}`,
    );
    return 0;
  });
}

function switchCohort(dir: string, name: string | undefined, value: boolean, io: ActivationIo, now: Date): number {
  return withLock(dir, () => {
    const cohorts = readCohorts(dir);
    const cohort = cohortNamed(cohorts, name);
    preflight(cohort);
    const generation = takeGeneration(dir, cohort, value ? "on" : "off", now);
    for (const member of cohort.homes) {
      const before = readRecord(member.host, member.home);
      if (value && cachedVersions(member.home).length === 0)
        io.err(`WARN ${member.home}: no ak in the plugin cache; enabled is recorded, but the host has nothing to load`);
      writeRecord(member.host, member.home, { enabled: value });
      io.out(`${member.host} ${member.home}: ak enabled ${String(before.enabled)} -> ${String(value)}`);
    }
    writeCohorts(dir, { ...cohorts, [cohort.name]: { ...cohort, state: value ? "on" : "off" } });
    io.out(
      `cohort ${cohort.name} ${value ? "on" : "off"}; generation ${generation.id} saved; ak rollback ${cohort.name} restores it`,
    );
    return 0;
  });
}

interface SavedCache {
  entry?: CacheEntry;
  id?: number;
}

function savedCache(dir: string, cohort: Cohort, home: string): SavedCache {
  const newest = listGenerations(dir, cohort.name).at(-1);
  const entry = newest?.entries.find(
    (candidate): candidate is CacheEntry => candidate.kind === "cache" && candidate.home === home,
  );
  return { entry, id: newest?.id };
}

function cohortDrift(dir: string, cohort: Cohort, against?: string): DriftFinding[] {
  const codexHomes = cohort.homes.filter((member) => member.host === "codex").map((member) => member.home);
  const claudeHomes = cohort.homes.filter((member) => member.host === "claude").map((member) => member.home);
  return [
    ...codexHomes.flatMap((home) => {
      const saved = savedCache(dir, cohort, home);
      return codexDrift(home, { against, saved: saved.entry, savedId: saved.id });
    }),
    ...hostSkew(claudeHomes, codexHomes),
  ];
}

function printDrift(findings: DriftFinding[], io: ActivationIo, json: boolean, homes: string[]): number {
  const failing = findings.filter((finding) => finding.fails);
  if (json) io.out(JSON.stringify({ drift: failing.length > 0, homes, findings }, null, 2));
  else {
    for (const finding of findings)
      io.out(`${finding.fails ? "DRIFT" : "NOTE "} ${finding.kind} ${finding.home}: ${finding.detail}`);
    io.out(
      failing.length > 0
        ? `drift: ${failing.length} finding(s) in ${homes.length} Codex home(s)`
        : `no drift in ${homes.length} Codex home(s)`,
    );
  }
  return failing.length > 0 ? 1 : 0;
}

function status(dir: string, name: string | undefined, io: ActivationIo, json: boolean): number {
  const cohort = cohortNamed(readCohorts(dir), name);
  const generations = listGenerations(dir, cohort.name);
  const homes = cohort.homes.map((member) => ({
    host: member.host,
    home: member.home,
    enabled: readRecord(member.host, member.home).enabled ?? null,
    versions: cachedVersions(member.home),
    files: recordFiles(member.host, member.home),
  }));
  const drift = cohortDrift(dir, cohort);
  if (json) {
    io.out(
      JSON.stringify(
        { cohort: cohort.name, state: cohort.state ?? null, homes, generations: generations.length, drift },
        null,
        2,
      ),
    );
    return 0;
  }
  io.out(`cohort ${cohort.name}: ${cohort.state ?? "never switched"}; ${generations.length} generation(s)`);
  for (const home of homes)
    io.out(
      `  ${home.host} ${home.home}: enabled ${String(home.enabled)}; cache ${home.versions.join(", ") || "empty"}`,
    );
  for (const finding of drift) io.out(`  ${finding.fails ? "DRIFT" : "NOTE"} ${finding.kind}: ${finding.detail}`);
  if (cohort.homes.some((member) => member.host === "codex"))
    io.out(
      "  NOTE Codex skips the plugin's Stop hook until it is trusted in /hooks; agent-kit never records that trust",
    );
  return 0;
}

function rollback(dir: string, argv: readonly string[], io: ActivationIo, now: Date): number {
  const args = parseArgs(argv);
  if (args.bad !== null || args.positional.length !== 1 || args.values.size > 0)
    return usage(io, args.bad ?? "usage: ak rollback <cohort> [--list]");
  return withLock(dir, () => {
    const cohorts = readCohorts(dir);
    const cohort = cohortNamed(cohorts, args.positional[0]);
    const generations = listGenerations(dir, cohort.name);
    if (args.list) {
      for (const g of generations)
        io.out(
          `${g.id}\t${g.reason}\t${g.created_at}\t${g.restored_at ? `restored ${g.restored_at}` : "not restored"}`,
        );
      return 0;
    }
    const target = generations.filter((g) => g.restored_at === undefined).at(-1);
    if (target === undefined) {
      io.err(`ak rollback: cohort ${cohort.name} has no unrestored generation`);
      return 1;
    }
    const outside = [...new Set(outsideCohort(cohort, target))];
    if (outside.length > 0)
      throw new StateError(
        `generation ${target.id} names ${outside.join(", ")}, which cohort ${cohort.name} does not hold now; nothing was changed`,
      );
    preflight(cohort);
    const failures = restoreGeneration(dir, target);
    const problems = [...failures, ...verifyGeneration(target)];
    if (problems.length > 0) {
      for (const problem of problems) io.err(`FAIL ${problem}`);
      io.err(`ak rollback: generation ${target.id} did not read back; it stays unrestored`);
      return 1;
    }
    writeGeneration(dir, { ...target, restored_at: now.toISOString() });
    const { state: _state, ...rest } = cohort;
    writeCohorts(dir, {
      ...cohorts,
      [cohort.name]: target.cohort_state === null ? rest : { ...rest, state: target.cohort_state },
    });
    io.out(
      `rolled back cohort ${cohort.name} to generation ${target.id} (saved by ${target.reason} at ${target.created_at}); ${target.entries.length} path(s) read back as saved`,
    );
    return 0;
  });
}

function driftCommand(dir: string, args: Args, io: ActivationIo): number {
  const explicit = (args.values.get("codex") ?? []).map((home) => resolve(home));
  const against = args.values.get("against")?.[0];
  const name = args.positional[1];
  if (name !== undefined) {
    const cohort = cohortNamed(readCohorts(dir), name);
    const homes = cohort.homes.filter((member) => member.host === "codex").map((member) => member.home);
    return printDrift(cohortDrift(dir, cohort, against), io, args.json, homes);
  }
  if (explicit.length === 0) return usage(io, "drift needs a cohort or --codex <home>");
  return printDrift(
    explicit.flatMap((home) => codexDrift(home, { against })),
    io,
    args.json,
    explicit,
  );
}

function run(argv: readonly string[], options: ActivationOptions, body: (dir: string, now: Date) => number): number {
  const env = options.env ?? process.env;
  try {
    return body(stateDir(env), (options.now ?? (() => new Date()))());
  } catch (error) {
    if (error instanceof StateError || error instanceof HostFileError) {
      options.io.err(`ak ${argv[0] === "rollback" ? "rollback" : "activation"}: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

/** `argv` is everything after `ak activation`. */
export function runActivation(argv: readonly string[], options: ActivationOptions): number {
  const args = parseArgs(argv);
  if (args.bad !== null) return usage(options.io, args.bad);
  const [verb, sub] = args.positional;
  return run(argv, options, (dir, now) => {
    if (verb === "cohort" && sub === "add") return addCohort(dir, args, options.io);
    if (verb === "cohort" && sub === "list") {
      for (const cohort of Object.values(readCohorts(dir)))
        options.io.out(
          `${cohort.name}\t${cohort.state ?? "never switched"}\t${cohort.homes.map((m) => `${m.host}:${m.home}`).join(" ")}`,
        );
      return 0;
    }
    if (verb === "cohort" && sub === "remove")
      return withLock(dir, () => {
        const cohorts = readCohorts(dir);
        cohortNamed(cohorts, args.positional[2]);
        const { [args.positional[2] ?? ""]: _removed, ...rest } = cohorts;
        writeCohorts(dir, rest);
        options.io.out(`cohort ${args.positional[2]} removed; its homes and generations are untouched`);
        return 0;
      });
    if (verb === "on" || verb === "off") return switchCohort(dir, sub, verb === "on", options.io, now);
    if (verb === "snapshot")
      return withLock(dir, () => {
        const cohort = cohortNamed(readCohorts(dir), sub);
        const generation = takeGeneration(dir, cohort, "snapshot", now);
        options.io.out(
          `cohort ${cohort.name}: generation ${generation.id} saved; ak rollback ${cohort.name} restores it`,
        );
        return 0;
      });
    if (verb === "status") return status(dir, sub, options.io, args.json);
    if (verb === "drift") return driftCommand(dir, args, options.io);
    return usage(options.io, verb === undefined ? undefined : `unknown verb ${verb}`);
  });
}

/** `argv` is everything after `ak rollback`. */
export function runRollback(argv: readonly string[], options: ActivationOptions): number {
  return run(["rollback"], options, (dir, now) => rollback(dir, argv, options.io, now));
}
