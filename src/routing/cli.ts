/**
 * `ak route` — inspect and resolve model routing tiers and scenarios (ADR-0021).
 *
 * Reuses `quota-axi` parsing and spare-quota rules from `src/council/quota.ts`
 * so both commands evaluate provider headroom identically and fail closed.
 */

import { readFileSync } from "node:fs";

import { parseQuotaReport, readQuotaAxi, runnerHasSpareQuota, type QuotaReport } from "../council/quota.ts";
import { readRoutingConfig, readRoutingRegistry } from "./config.ts";
import { excludedIds, resolveRoute, summarizeTiers } from "./resolve.ts";
import {
  ROUTING_TIERS,
  type ActiveModelEntry,
  type ModelRoutingTable,
  type RouteDecision,
  type RoutingTier,
  type TierSummary,
} from "./types.ts";

interface RouteIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

const USAGE = [
  "usage:",
  `  ak route select (--scenario <id> | --tier <${ROUTING_TIERS.join("|")}>) [--config <file>] [--exclude-family <family>]... [--exclude-model <id>]... [--quota | --quota-file <file>] [--json]`,
  "  ak route tiers [--config <file>] [--json]",
  "  ak route scenarios [--config <file>] [--json]",
  "  ak route check [--config <file>] [--json]",
].join("\n");

interface ParsedCommon {
  config?: string;
  json: boolean;
}

interface ParsedSelect extends ParsedCommon {
  scenario?: string;
  tier?: RoutingTier;
  excludeFamilies: string[];
  excludeModels: string[];
  quotaLive: boolean;
  quotaFile?: string;
}

type CommonArgMatch =
  | { matched: false }
  | { matched: true; ok: true; nextIndex: number }
  | { matched: true; ok: false; error: string };

export interface CheckSummary {
  tiers: Readonly<Record<string, readonly ActiveModelEntry[]>>;
  excluded: TierSummary["excluded"];
  unavailable: TierSummary["unavailable"];
}

export interface CheckResult {
  ok: true;
  models: number;
  active: number;
  excluded: number;
  unavailable: number;
  scenarios: number;
  completeness: ModelRoutingTable["source"]["completeness"];
}

export function buildCheckResult(table: ModelRoutingTable, summary: CheckSummary): CheckResult {
  let active = 0;
  for (const entries of Object.values(summary.tiers)) {
    active += entries.length;
  }
  return {
    ok: true,
    models: table.models.length,
    active,
    excluded: summary.excluded.length,
    unavailable: summary.unavailable.length,
    scenarios: table.scenarios.length,
    completeness: table.source.completeness,
  };
}

function asTier(value: string): RoutingTier | undefined {
  for (const tier of ROUTING_TIERS) {
    if (tier === value) return tier;
  }
  return undefined;
}

function nextValue(argv: readonly string[], index: number): string | null {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--") || value.trim() === "") return null;
  return value;
}

function parseCommonOption(argv: readonly string[], index: number, target: ParsedCommon): CommonArgMatch {
  const token = argv[index];
  if (token === "--json") {
    target.json = true;
    return { matched: true, ok: true, nextIndex: index };
  }
  if (token === "--config") {
    if (target.config !== undefined) return { matched: true, ok: false, error: "--config may only be specified once" };
    const value = nextValue(argv, index);
    if (value === null) return { matched: true, ok: false, error: "--config requires a file path" };
    target.config = value;
    return { matched: true, ok: true, nextIndex: index + 1 };
  }
  return { matched: false };
}

function parseCommonArgs(argv: readonly string[]): { ok: true; args: ParsedCommon } | { ok: false; error: string } {
  const args: ParsedCommon = { json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const common = parseCommonOption(argv, i, args);
    if (common.matched) {
      if (!common.ok) return { ok: false, error: common.error };
      i = common.nextIndex;
      continue;
    }
    return { ok: false, error: `unknown argument '${argv[i] ?? ""}'` };
  }
  return { ok: true, args };
}

function parseSelectArgs(argv: readonly string[]): { ok: true; args: ParsedSelect } | { ok: false; error: string } {
  const args: ParsedSelect = { excludeFamilies: [], excludeModels: [], quotaLive: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const common = parseCommonOption(argv, i, args);
    if (common.matched) {
      if (!common.ok) return { ok: false, error: common.error };
      i = common.nextIndex;
      continue;
    }
    const token = argv[i];
    if (token === "--quota") {
      args.quotaLive = true;
    } else if (token === "--quota-file") {
      if (args.quotaFile !== undefined) return { ok: false, error: "--quota-file may only be specified once" };
      const value = nextValue(argv, i);
      if (value === null) return { ok: false, error: "--quota-file requires a file path" };
      args.quotaFile = value;
      i += 1;
    } else if (token === "--scenario") {
      if (args.scenario !== undefined) return { ok: false, error: "--scenario may only be specified once" };
      const value = nextValue(argv, i);
      if (value === null) return { ok: false, error: "--scenario requires a scenario id" };
      args.scenario = value;
      i += 1;
    } else if (token === "--tier") {
      if (args.tier !== undefined) return { ok: false, error: "--tier may only be specified once" };
      const value = nextValue(argv, i);
      if (value === null) return { ok: false, error: `--tier requires one of: ${ROUTING_TIERS.join(", ")}` };
      const parsed = asTier(value);
      if (parsed === undefined) {
        return { ok: false, error: `unknown tier '${value}' (expected: ${ROUTING_TIERS.join(", ")})` };
      }
      args.tier = parsed;
      i += 1;
    } else if (token === "--exclude-family") {
      const value = nextValue(argv, i);
      if (value === null) return { ok: false, error: "--exclude-family requires a family id" };
      args.excludeFamilies.push(value);
      i += 1;
    } else if (token === "--exclude-model") {
      const value = nextValue(argv, i);
      if (value === null) return { ok: false, error: "--exclude-model requires an entry id" };
      args.excludeModels.push(value);
      i += 1;
    } else {
      return { ok: false, error: `unknown argument '${token ?? ""}'` };
    }
  }
  if (args.quotaLive && args.quotaFile !== undefined) {
    return { ok: false, error: "specify either --quota or --quota-file, not both" };
  }
  if (args.scenario === undefined && args.tier === undefined) {
    return { ok: false, error: `specify either --scenario <id> or --tier <${ROUTING_TIERS.join("|")}>` };
  }
  if (args.scenario !== undefined && args.tier !== undefined) {
    return { ok: false, error: "specify either --scenario or --tier, not both" };
  }
  return { ok: true, args };
}

interface LoadedTable {
  table: ModelRoutingTable;
  /** Ids the committed registry excludes. They bind a `--config` table too. */
  disqualified: ReadonlySet<string>;
}

function loadTable(configPath: string | undefined): LoadedTable {
  const registry = readRoutingRegistry();
  const disqualified = excludedIds(registry);
  const table = configPath === undefined ? registry : readRoutingConfig(configPath, disqualified);
  return { table, disqualified };
}

function formatEntry(entry: ActiveModelEntry): string {
  const mult = entry.costMultiplier !== undefined ? ` (${entry.costMultiplier}x)` : "";
  return `${entry.id} [${entry.label}] provider=${entry.provider} runner=${entry.runner} family=${entry.family} placement=${entry.placementStatus}${mult}`;
}

function printTiers(summary: TierSummary, io: RouteIo): void {
  io.out(`source: ${summary.source.document} (${summary.source.completeness})`);
  for (const tier of ROUTING_TIERS) {
    io.out(`tier ${tier}:`);
    const items = summary.tiers[tier];
    if (items.length === 0) {
      io.out("  (none)");
    } else {
      for (const item of items) io.out(`  - ${formatEntry(item)}`);
    }
  }
  if (summary.excluded.length > 0) {
    io.out("excluded:");
    for (const item of summary.excluded) io.out(`  - ${item.id} [${item.label}]: ${item.reason}`);
  }
  if (summary.unavailable.length > 0) {
    io.out("unavailable:");
    for (const item of summary.unavailable) io.out(`  - ${item.id} [${item.label}]: ${item.reason}`);
  }
  if (summary.source.pending_sections.length > 0) {
    io.out("pending_sections:");
    for (const section of summary.source.pending_sections) io.out(`  - ${section}`);
  }
}

function printDecision(decision: RouteDecision, io: RouteIo): void {
  const source = `tableCompleteness=${decision.tableCompleteness} scenarioSourceStatus=${decision.scenarioSourceStatus ?? "n/a"}`;
  if (!decision.ok) {
    io.err(`ak route: ${decision.error} [${source}]`);
    for (const item of decision.skipped) io.err(`  skipped ${item.id}: ${item.reason}`);
    return;
  }
  const head = decision.scenario !== null ? `scenario=${decision.scenario}` : `tier=${decision.requestedTier}`;
  const fallbackNote = decision.usedFallbackTier ? ` (fallback from ${decision.requestedTier})` : "";
  io.out(`${head} -> ${formatEntry(decision.selected)} [tier=${decision.tier}]${fallbackNote} [${source}]`);
  if (decision.fallbacks.length > 0) {
    io.out(`fallbacks: ${decision.fallbacks.map((item) => item.id).join(", ")}`);
  }
}

async function resolveQuota(args: ParsedSelect, env: NodeJS.ProcessEnv): Promise<QuotaReport | undefined> {
  if (args.quotaFile !== undefined) {
    return parseQuotaReport(readFileSync(args.quotaFile, "utf8"));
  }
  if (args.quotaLive) {
    return readQuotaAxi(env);
  }
  return undefined;
}

export async function runRoute(
  argv: readonly string[],
  io: RouteIo,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const sub = argv[0];
  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") {
    io.out(USAGE);
    return sub === undefined ? 2 : 0;
  }

  if (sub === "tiers") {
    const parsed = parseCommonArgs(argv.slice(1));
    if (!parsed.ok) {
      io.err(`ak route tiers: ${parsed.error}`);
      io.err(USAGE);
      return 2;
    }
    try {
      const { table, disqualified } = loadTable(parsed.args.config);
      const summary = summarizeTiers(table, disqualified);
      if (parsed.args.json) io.out(JSON.stringify(summary, null, 2));
      else printTiers(summary, io);
      return 0;
    } catch (cause) {
      io.err(`ak route tiers: ${cause instanceof Error ? cause.message : String(cause)}`);
      return 2;
    }
  }

  if (sub === "scenarios") {
    const parsed = parseCommonArgs(argv.slice(1));
    if (!parsed.ok) {
      io.err(`ak route scenarios: ${parsed.error}`);
      io.err(USAGE);
      return 2;
    }
    try {
      const { table } = loadTable(parsed.args.config);
      if (parsed.args.json) {
        io.out(JSON.stringify({ source: table.source, scenarios: table.scenarios }, null, 2));
      } else {
        for (const route of table.scenarios) {
          const fb = route.fallbackTiers?.length ? ` fallback=${route.fallbackTiers.join(",")}` : "";
          const pref = route.preferredModels?.length ? ` preferred=${route.preferredModels.join(",")}` : "";
          io.out(`${route.scenario}: tier=${route.tier}${fb}${pref} (${route.sourceStatus})`);
        }
      }
      return 0;
    } catch (cause) {
      io.err(`ak route scenarios: ${cause instanceof Error ? cause.message : String(cause)}`);
      return 2;
    }
  }

  if (sub === "check") {
    const parsed = parseCommonArgs(argv.slice(1));
    if (!parsed.ok) {
      io.err(`ak route check: ${parsed.error}`);
      io.err(USAGE);
      return 2;
    }
    try {
      const { table, disqualified } = loadTable(parsed.args.config);
      const summary = summarizeTiers(table, disqualified);
      const result = buildCheckResult(table, summary);
      if (parsed.args.json) io.out(JSON.stringify(result, null, 2));
      else
        io.out(
          `ak route check: ok (${result.active} active, ${result.excluded} excluded, ${result.unavailable} unavailable, ${result.scenarios} scenarios)`,
        );
      return 0;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (parsed.args.json) io.out(JSON.stringify({ ok: false, error: message }, null, 2));
      else io.err(`ak route check: ${message}`);
      return 1;
    }
  }

  if (sub === "select") {
    const parsed = parseSelectArgs(argv.slice(1));
    if (!parsed.ok) {
      io.err(`ak route select: ${parsed.error}`);
      io.err(USAGE);
      return 2;
    }
    try {
      const { table, disqualified } = loadTable(parsed.args.config);
      const quota = await resolveQuota(parsed.args, env);
      const decision = resolveRoute(
        table,
        {
          scenario: parsed.args.scenario,
          tier: parsed.args.tier,
          excludeFamilies: parsed.args.excludeFamilies,
          excludeModels: parsed.args.excludeModels,
          hasSpareQuota: quota === undefined ? undefined : (runner) => runnerHasSpareQuota(quota, runner),
        },
        disqualified,
      );
      if (parsed.args.json) io.out(JSON.stringify(decision, null, 2));
      else printDecision(decision, io);
      return decision.ok ? 0 : 1;
    } catch (cause) {
      io.err(`ak route select: ${cause instanceof Error ? cause.message : String(cause)}`);
      return 2;
    }
  }

  io.err(`ak route: unknown subcommand '${sub}'`);
  io.err(USAGE);
  return 2;
}
