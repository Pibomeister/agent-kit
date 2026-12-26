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
import { resolve } from "node:path";

import { codexDrift, hostSkew, type DriftFinding } from "./drift.ts";
import { restoreGeneration, takeGeneration, verifyGeneration } from "./generation.ts";
import { cachedVersions, HostFileError, readRecord, recordFiles, writeRecord } from "./hosts.ts";
import {
  COHORT_NAME,
  listGenerations,
  readCohorts,
  stateDir,
  StateError,
  withLock,
  writeCohorts,
  writeGeneration,
  type Cohort,
  type CacheEntry,
} from "./state.ts";
import { canonicalPath, hasParentSegment, linkState, WriteRefusedError } from "./tree.ts";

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
  "State: $AK_ACTIVATION_DIR, else $XDG_DATA_HOME/agent-kit/activation, default ~/.local/share/agent-kit/activation. Close the cohort's host sessions before on, off or rollback.",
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
    if (token === "--json" && !args.json) args.json = true;
    else if (token === "--list" && !args.list) args.list = true;
    else if (token.startsWith("--")) {
      const name = token.slice(2);
      const value = argv[i + 1];
      if (!VALUE_FLAGS.has(name)) return { ...args, bad: `unknown flag ${token}` };
      if (!value || value.startsWith("--")) return { ...args, bad: `${token} needs a value` };
      args.values.set(name, [...(args.values.get(name) ?? []), value]);
      i += 1;
    } else args.positional.push(token);
  }
  return args;
}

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

function resolveInput(path: string): string {
  if (hasParentSegment(path)) throw new StateError(`${path} contains a parent segment`);
  return resolve(path);
}

function addCohort(dir: string, args: Args, io: ActivationIo): number {
  const name = args.positional[2];
  if (name === undefined || !COHORT_NAME.test(name))
    return usage(io, "cohort add needs a name of letters, digits, ., _ or -");
  const homes = (["claude", "codex"] as const).flatMap((host) =>
    (args.values.get(host) ?? []).map((home) => ({ host, home: resolveInput(home) })),
  );
  if (homes.length === 0) return usage(io, "cohort add needs at least one --claude or --codex home");
  const runtimes = args.values.get("runtime") ?? [];
  if (runtimes.length > 1) return usage(io, "one --runtime per cohort");
  return withLock(dir, () => {
    const cohorts = readCohorts(dir);
    if (cohorts[name] !== undefined) throw new StateError(`cohort ${name} exists; remove it first`);
    const twin = Object.keys(cohorts).find((other) => other.toLowerCase() === name.toLowerCase());
    if (twin !== undefined)
      throw new StateError(
        `cohort ${name} differs only by case from cohort ${twin}; cohort names are case-insensitive`,
      );
    const files = (args.values.get("file") ?? []).map((file) => resolveInput(file));
    const runtime = runtimes[0] === undefined ? undefined : resolveInput(runtimes[0]);
    if (runtime !== undefined && linkState(runtime).kind === "other")
      throw new StateError(`${runtime} exists and is not a symlink; --runtime names the learning runtime symlink`);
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
    const generation = takeGeneration(dir, cohort, value ? "on" : "off", now);
    const attempted: { host: Cohort["homes"][number]["host"]; home: string; enabled: boolean | undefined }[] = [];
    try {
      for (const member of cohort.homes) {
        const before = readRecord(member.host, member.home);
        if (value && cachedVersions(member.home).length === 0)
          io.err(
            `WARN ${member.home}: no ak in the plugin cache; enabled is recorded, but the host has nothing to load`,
          );
        attempted.push({ host: member.host, home: member.home, enabled: before.enabled });
        writeRecord(member.host, member.home, { enabled: value });
        io.out(`${member.host} ${member.home}: ak enabled ${String(before.enabled)} -> ${String(value)}`);
      }
      writeCohorts(dir, { ...cohorts, [cohort.name]: { ...cohort, state: value ? "on" : "off" } });
    } catch (error) {
      const failures: string[] = [];
      for (const member of attempted.toReversed()) {
        try {
          writeRecord(member.host, member.home, { enabled: member.enabled });
        } catch (failure) {
          failures.push(`${member.home}: ${failure instanceof Error ? failure.message : String(failure)}`);
        }
      }
      const reason = error instanceof Error ? error.message : String(error);
      const result = failures.length === 0 ? "was reverted" : `failed to revert ${failures.join("; ")}`;
      throw new HostFileError(`switching cohort ${cohort.name} failed: ${reason}; ${result}`);
    }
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
  if (args.bad !== null || args.positional.length !== 1 || args.values.size > 0 || args.json)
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
    const result = restoreGeneration(dir, cohort, target);
    if ("backupProblems" in result) {
      for (const problem of result.backupProblems) io.err(`FAIL ${problem}`);
      io.err(
        `ak rollback: generation ${target.id} saved backup does not verify; nothing was changed and it stays unrestored`,
      );
      return 1;
    }
    const problems = [...result.failures, ...verifyGeneration(target)];
    if (problems.length > 0) {
      for (const problem of problems) io.err(`FAIL ${problem}`);
      io.err(`ak rollback: generation ${target.id} did not read back; it stays unrestored`);
      return 1;
    }
    // The cohort state persists before the generation is marked restored: a
    // crash between the two leaves the generation unrestored and the rollback
    // safe to run again, never a restored mark over a stale session state.
    const { state: _state, ...rest } = cohort;
    writeCohorts(dir, {
      ...cohorts,
      [cohort.name]: target.cohort_state === null ? rest : { ...rest, state: target.cohort_state },
    });
    writeGeneration(dir, { ...target, restored_at: now.toISOString() });
    io.out(
      `rolled back cohort ${cohort.name} to generation ${target.id} (saved by ${target.reason} at ${target.created_at}); ${target.entries.length} path(s) read back as saved`,
    );
    return 0;
  });
}

function driftCommand(dir: string, args: Args, io: ActivationIo): number {
  const explicit = (args.values.get("codex") ?? []).map((home) => resolveInput(home));
  const against = args.values.get("against")?.map(resolveInput)[0];
  const name = args.positional[1];
  if (name !== undefined) {
    const cohort = cohortNamed(readCohorts(dir), name);
    const homes = cohort.homes.filter((member) => member.host === "codex").map((member) => member.home);
    // An explicit --codex home is checked as well, never silently dropped
    // because a cohort was named; a home in both is checked once.
    const extra = explicit.filter((home) => !homes.some((member) => canonicalPath(member) === canonicalPath(home)));
    const findings = [...cohortDrift(dir, cohort, against), ...extra.flatMap((home) => codexDrift(home, { against }))];
    return printDrift(findings, io, args.json, [...homes, ...extra]);
  }
  if (explicit.length === 0) return usage(io, "drift needs a cohort or --codex <home>");
  return printDrift(
    explicit.flatMap((home) => codexDrift(home, { against })),
    io,
    args.json,
    explicit,
  );
}

/** The filesystem error code (`EACCES`, `EROFS`, …) an error carries, or "" when it carries none. */
function fsErrorCode(error: NodeJS.ErrnoException): string {
  return error.code ?? "";
}

function run(argv: readonly string[], options: ActivationOptions, body: (dir: string, now: Date) => number): number {
  const env = options.env ?? process.env;
  try {
    return body(stateDir(env), (options.now ?? (() => new Date()))());
  } catch (error) {
    if (
      error instanceof StateError ||
      error instanceof HostFileError ||
      error instanceof WriteRefusedError ||
      (error instanceof Error && fsErrorCode(error).startsWith("E"))
    ) {
      options.io.err(
        `ak ${argv[0] === "rollback" ? "rollback" : "activation"}: ${error instanceof Error ? error.message : String(error)}`,
      );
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
  const add = verb === "cohort" && sub === "add";
  const drift = verb === "drift";
  const allowed = add ? ["claude", "codex", "file", "runtime"] : drift ? ["codex", "against"] : [];
  const count = add || (verb === "cohort" && sub === "remove") ? 3 : 2;
  if (
    args.list ||
    (args.json && !drift && verb !== "status") ||
    [...args.values.keys()].some((flag) => !allowed.includes(flag)) ||
    (args.values.get("against")?.length ?? 0) > 1 ||
    (drift ? args.positional.length > 2 : args.positional.length !== count)
  )
    return usage(options.io, "unexpected options or wrong number of arguments");
  return run(argv, options, (dir, now) => {
    if (add) return addCohort(dir, args, options.io);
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
    return usage(options.io, `unknown command ${args.positional.join(" ")}`);
  });
}

/** `argv` is everything after `ak rollback`. */
export function runRollback(argv: readonly string[], options: ActivationOptions): number {
  return run(["rollback"], options, (dir, now) => rollback(dir, argv, options.io, now));
}
