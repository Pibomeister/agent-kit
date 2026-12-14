/**
 * `ak learn doctor health [--strict]`, also `ak learn doctor --strict`: the learning runtime's
 * health in one screen, read live through `assessHealth` (`memory/health.ts`), the same function
 * the scheduled tick uses to raise its alert.
 *
 * Without `--strict` it prints and exits 0. With it, it exits 1 when the alert would fire, when the
 * claude-mem database is missing, or when no project is registered, and 0 when the runtime is
 * healthy or idle with no work due, so a supervisor can poll it.
 */
import type { LearnArgs, LearnContext } from "../core/context.ts";
import { alertAfter, assessHealth } from "../memory/health.ts";

export const HEALTH_USAGE = "ak learn doctor health [--strict] [--help]";

function percent(rate: number | null): string {
  return rate === null ? "n/a" : `${(rate * 100).toFixed(1)}%`;
}

export function healthCommand(args: LearnArgs, ctx: LearnContext): number {
  const health = assessHealth(ctx.config, alertAfter(ctx.env));
  const tick = health.last_tick;
  const problems = [
    ...health.alerts,
    ...(health.observation_source_missing ? [`observation source missing: ${ctx.config.memDb}`] : []),
    ...(health.registered_projects === 0 ? ["no project is registered"] : []),
  ];
  const nightly = Object.entries(health.nightly_failures);
  const out = (label: string, value: string) => ctx.io.out(`  ${label.padEnd(20)}${value}`);
  ctx.io.out(`learn health (${ctx.config.runtimeDir})`);
  out(
    "last tick",
    tick === null
      ? "never recorded"
      : `${tick.last_tick_at} ${tick.last_status}${tick.last_reason === null ? "" : ` (${tick.last_reason})`}, ${tick.consecutive_failures} consecutive failed`,
  );
  out("registered projects", String(health.registered_projects));
  out("observation source", `${health.observation_source_missing ? "missing" : "present"} (${ctx.config.memDb})`);
  out(
    "judge (24h)",
    `${health.judge_calls_24h} calls, ok rate ${percent(health.judge_ok_rate_24h)}, ${health.suppressed_calls_24h} suppressed by the breaker`,
  );
  out("nightly failures", nightly.length === 0 ? "none" : nightly.map(([root, runs]) => `${root}: ${runs}`).join(", "));
  const weekly = Object.entries(health.weekly_failures);
  out("weekly failures", weekly.length === 0 ? "none" : weekly.map(([root, runs]) => `${root}: ${runs}`).join(", "));
  const work = health.work;
  out(
    "judge work",
    work === null
      ? "no work store"
      : `${work.open} open (oldest since ${work.oldest_pending_since ?? "-"}), last fulfilled ${work.last_fulfilled_at ?? "never"}, ` +
          `${work.holds} holds (oldest since ${work.oldest_hold_since ?? "-"}, ${work.suppressed} suppressed), ${work.unsettled_applications} unsettled applications`,
  );
  out("alerts", health.alerts.length === 0 ? "none" : health.alerts.join("; "));
  // Idle means nothing ran and nothing waits: open judge work is never idle, even with no calls.
  const idle = health.judge_calls_24h === 0 && (work === null || work.open === 0);
  const state = problems.length > 0 ? `degraded: ${problems.join("; ")}` : idle ? "idle" : "healthy";
  ctx.io.out(`status: ${state}`);
  return args.flags.has("strict") && problems.length > 0 ? 1 : 0;
}
