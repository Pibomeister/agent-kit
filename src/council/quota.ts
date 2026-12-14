/**
 * Quota preflight for `ak council run`. Before any seat is launched, the
 * command reads quota-axi and keeps a launcher only when its roster runner
 * has spare quota and its roster family is not already seated. Fewer than
 * three such families refuses the run. Family and runner are opaque strings
 * from the roster; this module names none.
 *
 * Spare quota is fail-closed. A runner has it only when every quota-axi row
 * for that runner is fresh, not exhausted, and shows allowance left. One
 * empty or exhausted row blocks the runner, because the launcher does not
 * choose which row it will spend. A missing row, a row that is not set up,
 * and a reading that is not fresh are not spare quota.
 */

import { readFileSync } from "node:fs";

import Ajv2020 from "ajv/dist/2020.js";

import type { CouncilLauncher, CouncilSeat } from "./config.ts";

export const QUOTA_ARGV = ["quota-axi", "--json", "--no-credential-refresh"] as const;

export interface QuotaChild {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type QuotaSpawn = (argv: readonly string[], env: NodeJS.ProcessEnv) => Promise<QuotaChild>;

/** The fields this preflight reads from one quota-axi provider row. */
export interface QuotaProvider {
  provider: string;
  notSetUp?: boolean;
  state?: { status?: string };
  windows?: { percentRemaining?: number }[];
  credits?: { remaining?: number; unlimited?: boolean };
  quotaSemantics?: {
    effectiveAvailability?: {
      status?: string;
      effectivePercentRemaining?: number;
      runway?: { status?: string };
    }[];
  };
}

/** A quota-axi JSON document, reduced to the fields the preflight reads. */
export interface QuotaReport {
  providers: QuotaProvider[];
}

export interface MissingSeat {
  seat: string;
  reason: "no spare quota" | "family already seated";
}

export type SeatSelection =
  | { ok: true; seats: [CouncilSeat, CouncilSeat, CouncilSeat] }
  | { ok: false; missing: MissingSeat[] };

const loose = { type: "object", additionalProperties: true } as const;

const isQuotaReport = new Ajv2020({ strict: false }).compile<QuotaReport>({
  ...loose,
  required: ["providers"],
  properties: {
    providers: {
      type: "array",
      items: {
        ...loose,
        required: ["provider"],
        properties: {
          provider: { type: "string", minLength: 1 },
          notSetUp: { type: "boolean" },
          state: { ...loose, properties: { status: { type: "string" } } },
          windows: {
            type: "array",
            items: { ...loose, properties: { percentRemaining: { type: "number" } } },
          },
          credits: {
            ...loose,
            properties: { remaining: { type: "number" }, unlimited: { type: "boolean" } },
          },
          quotaSemantics: {
            ...loose,
            properties: {
              effectiveAvailability: {
                type: "array",
                items: {
                  ...loose,
                  properties: {
                    status: { type: "string" },
                    effectivePercentRemaining: { type: "number" },
                    runway: { ...loose, properties: { status: { type: "string" } } },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
});

/** Parses quota-axi JSON. A document that is not that shape is an error. */
export function parseQuotaReport(text: string): QuotaReport {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new Error("quota-axi returned invalid JSON", { cause });
  }
  if (!isQuotaReport(value)) throw new Error("quota-axi returned invalid JSON");
  return value;
}

function exhausted(row: QuotaProvider): boolean {
  return row.quotaSemantics?.effectiveAvailability?.some((item) => item.runway?.status === "exhausted_now") ?? false;
}

/** True when the row itself shows allowance left. */
function positive(row: QuotaProvider): boolean {
  if (row.credits?.unlimited === true) return true;
  const remaining = row.credits?.remaining;
  if (remaining !== undefined && remaining > 0) return true;
  if (row.windows?.some((window) => window.percentRemaining !== undefined && window.percentRemaining > 0)) return true;
  return (
    row.quotaSemantics?.effectiveAvailability?.some(
      (item) =>
        item.status === "known" && item.effectivePercentRemaining !== undefined && item.effectivePercentRemaining > 0,
    ) ?? false
  );
}

function blocked(row: QuotaProvider): boolean {
  if (row.state?.status !== "fresh") return true;
  if (exhausted(row)) return true;
  const remaining = row.credits?.remaining;
  return row.credits?.unlimited !== true && remaining !== undefined && remaining <= 0;
}

/** True when every reported row for `runner` is fresh and still has allowance. */
export function runnerHasSpareQuota(report: QuotaReport, runner: string): boolean {
  const rows = report.providers.filter((row) => row.provider === runner && row.notSetUp !== true);
  return rows.length > 0 && rows.every((row) => !blocked(row) && positive(row));
}

function declared(launcher: CouncilLauncher): { family: string; runner: string } | undefined {
  const family = launcher.family;
  const runner = launcher.runner;
  if (family === undefined || family.length === 0) return undefined;
  if (runner === undefined || runner.length === 0) return undefined;
  return { family, runner };
}

/**
 * Narrows each seat's chain to launchers of one family with spare quota.
 * Seats are taken in order, so an earlier seat keeps a family a later seat
 * also could have used. A seat with no remaining launcher is missing.
 */
export function selectCouncilSeats(
  seats: readonly [CouncilSeat, CouncilSeat, CouncilSeat],
  report: QuotaReport,
): SeatSelection {
  const used = new Set<string>();
  const missing: MissingSeat[] = [];
  const chosen: CouncilSeat[] = [];
  for (const seat of seats) {
    let family: string | undefined;
    let sawTaken = false;
    const chain: CouncilLauncher[] = [];
    for (const launcher of seat.chain) {
      const name = declared(launcher);
      if (name === undefined || !runnerHasSpareQuota(report, name.runner)) continue;
      if (family === undefined) {
        if (used.has(name.family)) {
          sawTaken = true;
          continue;
        }
        family = name.family;
        used.add(family);
      } else if (name.family !== family) continue;
      chain.push(launcher);
    }
    if (family === undefined || chain.length === 0) {
      missing.push({ seat: seat.seat, reason: sawTaken ? "family already seated" : "no spare quota" });
      continue;
    }
    chosen.push({ seat: seat.seat, chain });
  }
  const [first, second, third] = chosen;
  if (missing.length > 0 || first === undefined || second === undefined || third === undefined)
    return { ok: false, missing };
  return { ok: true, seats: [first, second, third] };
}

async function spawnQuotaAxi(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<QuotaChild> {
  const child = Bun.spawn([...argv], { env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}

/**
 * The current quota-axi JSON. `AK_COUNCIL_QUOTA_FILE` supplies that JSON for
 * a test and does not spawn quota-axi. Production leaves the variable unset.
 */
export async function readQuotaAxi(
  env: NodeJS.ProcessEnv = process.env,
  spawn: QuotaSpawn = spawnQuotaAxi,
): Promise<QuotaReport> {
  const file = env.AK_COUNCIL_QUOTA_FILE;
  if (file !== undefined && file.length > 0) return parseQuotaReport(readFileSync(file, "utf8"));
  const child = await spawn(QUOTA_ARGV, env);
  if (child.exitCode !== 0) throw new Error(`quota-axi exited ${child.exitCode}: ${child.stderr.trim().slice(0, 300)}`);
  return parseQuotaReport(child.stdout);
}
