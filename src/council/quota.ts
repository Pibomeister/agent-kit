/**
 * Quota preflight for `ak council run`. Before any seat is launched, the
 * command reads quota-axi and finds the first complete assignment in roster
 * order. Each family can serve only one seat, including substitutes.
 * Family and runner are opaque strings from the roster. The quota command
 * has 30 seconds to exit and close both output streams.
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
import { collectDetached, watchCouncilSignals } from "./seat.ts";

export const QUOTA_ARGV = ["quota-axi", "--json", "--no-credential-refresh"] as const;

export interface QuotaChild {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type QuotaSpawn = (argv: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<QuotaChild>;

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

function hasAllowance(row: QuotaProvider): boolean {
  if (row.notSetUp === true || row.state?.status !== "fresh") return false;
  const effective = row.quotaSemantics?.effectiveAvailability ?? [];
  if (effective.some((item) => item.runway?.status === "exhausted_now")) return false;
  const unlimited = row.credits?.unlimited === true;
  const limits = [
    unlimited ? undefined : row.credits?.remaining,
    ...(row.windows ?? []).map((window) => window.percentRemaining),
    ...effective.filter((item) => item.status === "known").map((item) => item.effectivePercentRemaining),
  ].filter((limit) => limit !== undefined);
  return (unlimited || limits.length > 0) && limits.every((limit) => limit > 0);
}

/** True when every reported row for `runner` is fresh and still has allowance. */
export function runnerHasSpareQuota(report: QuotaReport, runner: string): boolean {
  const rows = report.providers.filter((row) => row.provider === runner);
  return rows.length > 0 && rows.every(hasAllowance);
}

function assignFamilies(
  chains: readonly string[][],
  index = 0,
  owners = new Map<string, number>(),
): Map<string, number> {
  const families = chains[index];
  if (families === undefined) return owners;
  let best = owners;
  for (const family of families) {
    if (owners.has(family)) continue;
    const match = assignFamilies(chains, index + 1, new Map(owners).set(family, index));
    if (match.size === chains.length) return match;
    if (match.size > best.size) best = match;
  }
  const skipped = assignFamilies(chains, index + 1, owners);
  return skipped.size > best.size ? skipped : best;
}

export interface StandaloneSeat extends CouncilSeat {
  chain: (CouncilLauncher & { family: string; runner: string })[];
}

type StandaloneRoster = readonly [StandaloneSeat, StandaloneSeat, StandaloneSeat];

export function assertStandaloneRoster(
  seats: readonly [CouncilSeat, CouncilSeat, CouncilSeat],
): asserts seats is StandaloneRoster {
  for (const { seat, chain } of seats) {
    for (const launcher of chain) {
      const missing = (["family", "runner"] as const).filter((field) => !launcher[field]);
      if (missing.length > 0)
        throw new Error(
          `invalid council configuration: seat ${seat} launcher ${launcher.actor} missing ${missing.join(" and ")}`,
        );
    }
  }
}

export function selectCouncilSeats(seats: StandaloneRoster, report: QuotaReport): SeatSelection {
  function eligibleChain(seat: StandaloneSeat) {
    return seat.chain.filter((item) => runnerHasSpareQuota(report, item.runner));
  }
  const eligible = [eligibleChain(seats[0]), eligibleChain(seats[1]), eligibleChain(seats[2])] as const;
  const families = eligible.map((chain) => [...new Set(chain.map((item) => item.family))]);
  const owners = assignFamilies(families);
  if (owners.size < seats.length) {
    const filled = new Set(owners.values());
    const missing: MissingSeat[] = [];
    for (const [index, { seat }] of seats.entries()) {
      if (!filled.has(index))
        missing.push({ seat, reason: families[index]?.length === 0 ? "no spare quota" : "family already seated" });
    }
    return { ok: false, missing };
  }
  function selected(index: 0 | 1 | 2): CouncilSeat {
    const chain = eligible[index].filter(({ family }) => {
      if (!owners.has(family)) owners.set(family, index);
      return owners.get(family) === index;
    });
    return { seat: seats[index].seat, chain };
  }
  return { ok: true, seats: [selected(0), selected(1), selected(2)] };
}

async function spawnQuotaAxi(argv: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<QuotaChild> {
  const live = new Set<number>();
  const unwatch = watchCouncilSignals(live);
  try {
    const child = Bun.spawn([...argv], { env, stdout: "pipe", stderr: "pipe", stdin: "ignore", detached: true });
    const { exitCode, stdout, stderr } = await collectDetached(child, live, timeoutMs, "quota-axi");
    return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
  } finally {
    unwatch();
  }
}

/**
 * The current quota-axi JSON. `AK_COUNCIL_QUOTA_FILE` supplies that JSON for
 * a test and does not spawn quota-axi. Production leaves the variable unset.
 */
export async function readQuotaAxi(
  env: NodeJS.ProcessEnv = process.env,
  spawn: QuotaSpawn = spawnQuotaAxi,
  timeoutMs = 30_000,
): Promise<QuotaReport> {
  const file = env.AK_COUNCIL_QUOTA_FILE;
  if (file !== undefined && file.length > 0) return parseQuotaReport(readFileSync(file, "utf8"));
  const child = await spawn(QUOTA_ARGV, env, timeoutMs);
  if (child.exitCode !== 0) throw new Error(`quota-axi exited ${child.exitCode}: ${child.stderr.trim().slice(0, 300)}`);
  return parseQuotaReport(child.stdout);
}
