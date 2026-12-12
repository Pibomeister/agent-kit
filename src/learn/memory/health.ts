/**
 * The scheduled tick's health, for a supervisor that cannot read spans: `<runtimeDir>/health.json`
 * holds the last tick's outcome, the run of consecutive failed ticks, the last good tick, and a
 * count per status for each of the last 14 UTC days. After `AK_LEARN_ALERT_AFTER` consecutive
 * failed ticks (default 2) the tick writes `<runtimeDir>/ALERT`, one line naming the run and its
 * reason, and says so on stderr and in `tick.log`; the first tick that does not fail removes it.
 * A tick that lost the lock or ran dry decides nothing and leaves the run as it was.
 */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LearnConfig } from "../core/config.ts";
import { nowIso, readJson, writeJson } from "../core/store.ts";
import type { SpanReason, SpanStatus } from "../core/trace.ts";

export const HEALTH_FILE = "health.json";
export const ALERT_FILE = "ALERT";
const DAYS_KEPT = 14;

export interface TickOutcome {
  status: SpanStatus;
  reason: SpanReason | null;
  projects: number;
}

export interface Health {
  last_tick_at: string;
  last_status: SpanStatus;
  last_reason: SpanReason | null;
  last_projects: number;
  consecutive_failures: number;
  failing_since: string | null;
  last_ok_at: string | null;
  alert: boolean;
  /** UTC day -> status -> ticks. */
  daily: Record<string, Partial<Record<SpanStatus, number>>>;
}

export function alertAfter(env: NodeJS.ProcessEnv): number {
  const parsed = Number.parseInt(env.AK_LEARN_ALERT_AFTER ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : 2;
}

export function readHealth(config: LearnConfig): Health | null {
  return readJson<Health | null>(join(config.runtimeDir, HEALTH_FILE), null);
}

/** Fold one tick into the health file. Returns the line to log when the alert is raised or cleared, else null. */
export function recordTick(
  config: LearnConfig,
  outcome: TickOutcome,
  threshold: number,
  at = new Date(),
): string | null {
  if (config.dryRun) return null;
  const previous = readHealth(config);
  const iso = nowIso(at);
  const neutral = outcome.status === "locked" || outcome.status === "dry-run";
  const failed = outcome.status === "failed";
  const run = neutral ? (previous?.consecutive_failures ?? 0) : failed ? (previous?.consecutive_failures ?? 0) + 1 : 0;
  const day = iso.slice(0, 10);
  const counted = { ...previous?.daily };
  counted[day] = { ...counted[day], [outcome.status]: (counted[day]?.[outcome.status] ?? 0) + 1 };
  const daily = Object.fromEntries(
    Object.entries(counted)
      .toSorted(([a], [b]) => a.localeCompare(b))
      .slice(-DAYS_KEPT),
  );
  const alert = run >= threshold;
  const health: Health = {
    last_tick_at: iso,
    last_status: outcome.status,
    last_reason: outcome.reason,
    last_projects: outcome.projects,
    consecutive_failures: run,
    failing_since: run === 0 ? null : (previous?.failing_since ?? iso),
    last_ok_at: outcome.status === "ok" ? iso : (previous?.last_ok_at ?? null),
    alert,
    daily,
  };
  writeJson(join(config.runtimeDir, HEALTH_FILE), health);
  const alertPath = join(config.runtimeDir, ALERT_FILE);
  if (alert) {
    const line = `ALERT: ${run} consecutive failed ticks since ${health.failing_since} (last reason: ${outcome.reason ?? "none"}); last ok: ${health.last_ok_at ?? "never"}`;
    writeFileSync(alertPath, `${line}\n`);
    return line;
  }
  if (existsSync(alertPath)) {
    rmSync(alertPath, { force: true });
    return `alert cleared: tick ${outcome.status}`;
  }
  return null;
}
