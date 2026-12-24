/**
 * The judge circuit breaker: a prompt that failed is not sent again for `judgeBreakerHours`.
 *
 * A judge that fails on one prompt fails on it again: the same reflect or pattern-maintainer prompt
 * is rebuilt from the same pending batch on every tick until the batch changes. Each of those calls
 * spends a judge process and returns nothing. The breaker keys a call by the sha256 of its role and
 * prompt. When the latest event for that key within the window is a failure, the call is suppressed:
 * no process runs, a `suppressed` event is appended with the failure it repeats, and the caller gets
 * the same `null` a failed call returns, so its batch stays pending. A successful call appends `ok`,
 * which clears the key. A changed prompt is a new key and is sent at once. The breaker never changes
 * which judge command runs.
 *
 * State is `<runtimeDir>/judge-breaker.jsonl`, one JSON object per line, written with a single append
 * so concurrent hook and tick processes interleave whole lines. Readers skip a line that does not
 * parse. Past `BREAKER_MAX_BYTES` the writer that holds `judge-breaker.lock` renames the live file
 * aside first, so later appends start a new live file, then folds the aside file and the compacted
 * generation into a new compacted generation: the latest event per key inside the window plus its
 * suppressions. Readers read the compacted generation, an aside file, then the live file.
 */
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import Ajv from "ajv";
import type { LearnConfig } from "./config.ts";
import { acquireLock } from "./ledger.ts";
import type { LearnRole } from "./roles.ts";
import { gateJsonText } from "./store.ts";

export const BREAKER_FILE = "judge-breaker.jsonl";
/** Oldest first: the compacted generation, a live file renamed aside mid-compaction, the live file. */
const GENERATIONS = ["judge-breaker.1.jsonl", "judge-breaker.compacting.jsonl", BREAKER_FILE] as const;
const BREAKER_MAX_BYTES = 256 * 1024;
const HOUR_MS = 3_600_000;

type BreakerEvent = "failed" | "ok" | "suppressed";

interface BreakerRow {
  at: string;
  key: string;
  role: LearnRole;
  event: BreakerEvent;
  /** For `failed`, the error class and reason; for `suppressed`, the failure it repeats. */
  reason: string | null;
}

export function breakerKey(role: LearnRole, prompt: string): string {
  return createHash("sha256").update(`${role}\0${prompt}`).digest("hex");
}

const validateBreakerRow = new Ajv({ strict: false }).compile<BreakerRow>({
  type: "object",
  required: ["at", "key", "role", "event", "reason"],
  properties: {
    at: { type: "string" },
    key: { type: "string" },
    role: { type: "string" },
    event: { enum: ["failed", "ok", "suppressed"] },
    reason: { type: ["string", "null"] },
  },
});

function breakerRow(line: string): BreakerRow | null {
  if (line.trim() === "") return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  return validateBreakerRow(value) ? value : null;
}

function rowsIn(path: string): BreakerRow[] {
  if (!existsSync(path)) return [];
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .map(breakerRow)
    .filter((row): row is BreakerRow => row !== null);
}

/** Every parseable row across the generations, oldest first. */
export function breakerRows(config: LearnConfig): BreakerRow[] {
  return GENERATIONS.flatMap((name) => rowsIn(join(config.runtimeDir, name)));
}

/**
 * The failure a call with this key would repeat, or null when it may run: the breaker is off, the
 * key has no failure inside the window, or a later `ok` cleared it.
 */
export function openFailure(config: LearnConfig, key: string, now = Date.now()): BreakerRow | null {
  if (config.judgeBreakerHours <= 0) return null;
  const cutoff = now - config.judgeBreakerHours * HOUR_MS;
  let latest: BreakerRow | null = null;
  for (const row of breakerRows(config)) {
    if (row.key !== key || row.event === "suppressed") continue;
    const at = Date.parse(row.at);
    if (!Number.isFinite(at) || at < cutoff || at > now) continue;
    latest = row;
  }
  return latest?.event === "failed" ? latest : null;
}

function compact(config: LearnConfig, path: string, now: number): void {
  const release = acquireLock(join(config.runtimeDir, "judge-breaker.lock"));
  if (release === null) return;
  try {
    const compacted = join(config.runtimeDir, GENERATIONS[0]);
    const aside = join(config.runtimeDir, GENERATIONS[1]);
    // A previous compaction that died after its rename leaves the aside file; fold it in now.
    if (!existsSync(aside)) renameSync(path, aside);
    const cutoff = now - Math.max(config.judgeBreakerHours, 24) * HOUR_MS;
    const kept = new Map<string, BreakerRow[]>();
    for (const row of [...rowsIn(compacted), ...rowsIn(aside)]) {
      const at = Date.parse(row.at);
      if (!Number.isFinite(at) || at < cutoff) continue;
      // The latest failed-or-ok event decides the key; suppressions inside the window feed health counts.
      const rows = kept.get(row.key) ?? [];
      kept.set(row.key, row.event === "suppressed" ? [...rows, row] : [row]);
    }
    const body = [...kept.values()]
      .flat()
      .toSorted((a, b) => a.at.localeCompare(b.at))
      .map((row) => `${JSON.stringify(row)}\n`)
      .join("");
    const temp = `${compacted}.${process.pid}.tmp`;
    writeFileSync(temp, body);
    renameSync(temp, compacted);
    rmSync(aside, { force: true });
  } finally {
    release();
  }
}

/** Append one event. Best-effort: a breaker that cannot write never fails the judge call. */
export function recordBreaker(
  config: LearnConfig,
  key: string,
  role: LearnRole,
  event: BreakerEvent,
  reason: string | null,
  now = Date.now(),
): void {
  if (config.judgeBreakerHours <= 0) return;
  try {
    mkdirSync(config.runtimeDir, { recursive: true });
    const path = join(config.runtimeDir, BREAKER_FILE);
    const row: BreakerRow = { at: new Date(now).toISOString(), key, role, event, reason };
    appendFileSync(path, gateJsonText(config.runtimeDir, path, `${JSON.stringify(row)}\n`));
    if (statSync(path).size > BREAKER_MAX_BYTES) compact(config, path, now);
  } catch {
    return;
  }
}

/** Calls the breaker suppressed in the 24 hours before `now`. */
export function suppressedSince(config: LearnConfig, now = Date.now()): number {
  const cutoff = now - 24 * HOUR_MS;
  return breakerRows(config).filter((row) => {
    const at = Date.parse(row.at);
    return row.event === "suppressed" && Number.isFinite(at) && at >= cutoff && at <= now;
  }).length;
}
