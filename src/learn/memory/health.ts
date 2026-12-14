/**
 * The scheduled tick's health, for a supervisor that cannot read spans: `<runtimeDir>/health.json`
 * holds the last tick's outcome, the run of consecutive failed ticks, the last good tick, a count
 * per status for each of the last 14 UTC days, and the signals `assessHealth` reads: the judge's
 * ok rate, calls and breaker suppressions over 24 hours, each registered ledger's run of failed
 * nightly consolidations and weekly merge passes, whether the claude-mem database is missing, and
 * the judge work store's pending work (ADR-0019).
 *
 * The alert fires on any of: `AK_LEARN_ALERT_AFTER` consecutive failed ticks (default 2); a judge
 * ok rate under 90% over at least 20 calls in 24 hours; a ledger whose nightly or weekly failed 3
 * runs in a row; judge work pending longer than `AK_LEARN_PENDING_ALERT_HOURS` (default 24); an
 * accepted result not applied for an hour. The pending alerts read the store, not the call count, so
 * a green tick or a quiet judge cannot hide stalled work. The tick then writes `<runtimeDir>/ALERT`, one line naming every reason, and says so on
 * stderr and in `tick.log`; the first tick with no reason removes it. A tick that lost the lock or
 * ran dry leaves the run of failed ticks as it was. `ak learn doctor --strict` reads the same
 * assessment and exits non-zero on it.
 */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { suppressedSince } from "../core/breaker.ts";
import type { LearnConfig } from "../core/config.ts";
import { Ledger } from "../core/ledger.ts";
import { judgeTraceSummary } from "../core/judge.ts";
import { WORK_STORE_FILE, WorkStore } from "../core/work-store.ts";
import { nowIso, readJson, writeJson } from "../core/store.ts";
import type { SpanReason, SpanStatus } from "../core/trace.ts";
import { memoryDir, readState } from "./ledger.ts";
import { readRegistry } from "./registry.ts";

const HEALTH_FILE = "health.json";
export const ALERT_FILE = "ALERT";
const DAYS_KEPT = 14;
const JUDGE_OK_FLOOR = 0.9;
const JUDGE_MIN_CALLS = 20;
const NIGHTLY_ALERT_RUNS = 3;
const HOUR_MS = 3_600_000;

export interface TickOutcome {
  status: SpanStatus;
  reason: SpanReason | null;
  projects: number;
}

interface Health {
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
  /** Every reason the alert fires; empty when it does not. */
  alerts: string[];
  judge_calls_24h: number;
  /** Usable replies over calls in the last 24 hours; null with no calls. */
  judge_ok_rate_24h: number | null;
  suppressed_calls_24h: number;
  /** Registered repo root -> consecutive failed nightly runs, for each ledger with at least one. */
  nightly_failures: Record<string, number>;
  /** Registered repo root -> consecutive weekly runs whose merge pass failed. */
  weekly_failures: Record<string, number>;
  /** The judge work store; null when no executor has run on this machine yet. */
  work: WorkHealth | null;
  observation_source_missing: boolean;
  registered_projects: number;
}

/** What `assessHealth` reads outside the tick's own outcome. */
type HealthSignals = Pick<
  Health,
  | "judge_calls_24h"
  | "judge_ok_rate_24h"
  | "suppressed_calls_24h"
  | "nightly_failures"
  | "weekly_failures"
  | "work"
  | "observation_source_missing"
  | "registered_projects"
>;

interface WorkHealth {
  open: number;
  deferred: number;
  blocked: number;
  oldest_pending_since: string | null;
  oldest_pending_age_ms: number | null;
  last_fulfilled_at: string | null;
  holds: number;
  oldest_hold_since: string | null;
  suppressed: number;
  /** Accepted results prepared or failed and untouched for an hour. */
  unsettled_applications: number;
}

const isoOrNull = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** The store's pending work, read without creating a store. Null when there is none or it cannot be read. */
function workHealth(config: LearnConfig, now: number): WorkHealth | null {
  if (!existsSync(join(config.runtimeDir, WORK_STORE_FILE))) return null;
  try {
    const store = WorkStore.open(config.runtimeDir);
    const summary = store.summary();
    return {
      open: summary.open,
      deferred: summary.deferred,
      blocked: summary.blocked,
      oldest_pending_since: isoOrNull(summary.oldest_first_enqueued_at),
      oldest_pending_age_ms:
        summary.oldest_first_enqueued_at === null ? null : Math.max(0, now - summary.oldest_first_enqueued_at),
      last_fulfilled_at: isoOrNull(summary.last_fulfilled_at),
      holds: summary.holds,
      oldest_hold_since: isoOrNull(summary.oldest_hold_failed_at),
      suppressed: summary.suppressed,
      unsettled_applications: store.unsettledApplications(now - HOUR_MS),
    };
  } catch {
    return null;
  }
}

/** `AK_LEARN_PENDING_ALERT_HOURS`: pending judge work older than this alerts; zero turns the alert off. */
function pendingAlertMs(config: LearnConfig): number {
  return config.pendingAlertHours * HOUR_MS;
}

function healthSignals(config: LearnConfig, now: number): HealthSignals {
  const judge = judgeTraceSummary(config, now);
  const registry = readRegistry(config);
  const nightly: Record<string, number> = {};
  const weekly: Record<string, number> = {};
  for (const entry of Object.values(registry)) {
    const dir = memoryDir(config, entry.root);
    if (!existsSync(dir)) continue;
    const state = readState(new Ledger(dir));
    const failures = state.nightly_failures ?? 0;
    if (failures > 0) nightly[entry.root] = failures;
    const weeklyFailures = state.weekly_failures ?? 0;
    if (weeklyFailures > 0) weekly[entry.root] = weeklyFailures;
  }
  return {
    judge_calls_24h: judge.calls,
    judge_ok_rate_24h: judge.calls === 0 ? null : (judge.calls - judge.failures) / judge.calls,
    suppressed_calls_24h: suppressedSince(config, now),
    nightly_failures: nightly,
    weekly_failures: weekly,
    work: workHealth(config, now),
    observation_source_missing: !existsSync(config.memDb),
    registered_projects: Object.keys(registry).length,
  };
}

/** The alert reasons for these signals and this run of failed ticks; one function for the tick and the doctor. */
function alertReasons(
  signals: HealthSignals,
  failedTicks: number,
  threshold: number,
  failingSince: string | null,
  pendingMs: number,
): string[] {
  const reasons: string[] = [];
  if (failedTicks >= threshold)
    reasons.push(`${failedTicks} consecutive failed ticks since ${failingSince ?? "unknown"}`);
  const rate = signals.judge_ok_rate_24h;
  if (rate !== null && signals.judge_calls_24h >= JUDGE_MIN_CALLS && rate < JUDGE_OK_FLOOR)
    reasons.push(`judge ok rate ${(rate * 100).toFixed(1)}% over ${signals.judge_calls_24h} calls in 24h`);
  for (const [root, runs] of Object.entries(signals.nightly_failures))
    if (runs >= NIGHTLY_ALERT_RUNS) reasons.push(`nightly failed ${runs} runs in a row for ${root}`);
  for (const [root, runs] of Object.entries(signals.weekly_failures))
    if (runs >= NIGHTLY_ALERT_RUNS) reasons.push(`weekly merge pass failed ${runs} runs in a row for ${root}`);
  const work = signals.work;
  if (work !== null && pendingMs > 0 && (work.oldest_pending_age_ms ?? 0) >= pendingMs)
    reasons.push(
      `judge work pending since ${work.oldest_pending_since ?? "unknown"}: ${work.open} open, ${work.holds} holds, last fulfilled ${work.last_fulfilled_at ?? "never"}`,
    );
  if (work !== null && work.unsettled_applications > 0)
    reasons.push(`${work.unsettled_applications} accepted judge result(s) not applied for over an hour`);
  return reasons;
}

interface HealthAssessment extends HealthSignals {
  alerts: string[];
  last_tick: Health | null;
}

/** The live assessment `ak learn doctor` prints: the stored tick run plus signals read now. */
export function assessHealth(config: LearnConfig, threshold: number, now = Date.now()): HealthAssessment {
  const last = readHealth(config);
  const signals = healthSignals(config, now);
  return {
    ...signals,
    alerts: alertReasons(
      signals,
      last?.consecutive_failures ?? 0,
      threshold,
      last?.failing_since ?? null,
      pendingAlertMs(config),
    ),
    last_tick: last,
  };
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
  // Retention runs with the tick: fulfilled work past its window is pruned, open work never is.
  if (existsSync(join(config.runtimeDir, WORK_STORE_FILE)))
    try {
      WorkStore.open(config.runtimeDir).prune(at.getTime());
    } catch {
      // A store that cannot be pruned is reported by the work signal below, not here.
    }
  const signals = healthSignals(config, at.getTime());
  const failingSince = run === 0 ? null : (previous?.failing_since ?? iso);
  const alerts = alertReasons(signals, run, threshold, failingSince, pendingAlertMs(config));
  const alert = alerts.length > 0;
  const health: Health = {
    last_tick_at: iso,
    last_status: outcome.status,
    last_reason: outcome.reason,
    last_projects: outcome.projects,
    consecutive_failures: run,
    failing_since: failingSince,
    last_ok_at: outcome.status === "ok" ? iso : (previous?.last_ok_at ?? null),
    alert,
    daily,
    alerts,
    ...signals,
  };
  writeJson(join(config.runtimeDir, HEALTH_FILE), health);
  const alertPath = join(config.runtimeDir, ALERT_FILE);
  if (alert) {
    const line = `ALERT: ${alerts.join("; ")} (last tick reason: ${outcome.reason ?? "none"}); last ok: ${health.last_ok_at ?? "never"}`;
    writeFileSync(alertPath, `${line}\n`);
    return line;
  }
  if (existsSync(alertPath)) {
    rmSync(alertPath, { force: true });
    return `alert cleared: tick ${outcome.status}`;
  }
  return null;
}
