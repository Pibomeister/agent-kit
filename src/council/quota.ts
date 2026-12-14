/**
 * Quota preflight for `ak council run`. Before any seat is launched, the
 * command reads quota-axi and finds the first complete assignment in roster
 * order. Only a family that answers a seat is excluded from later seats.
 * Family and runner are opaque strings from the roster. The quota command
 * has 30 seconds to exit and close both output streams.
 *
 * Spare quota is fail-closed. A runner has it only when every quota-axi row
 * for that runner is fresh, not exhausted, and shows allowance left. One
 * empty or exhausted row blocks the runner, because the launcher does not
 * choose which row it will spend. A missing row, a row that is not set up,
 * and a reading that is not fresh are not spare quota.
 */

import Ajv2020 from "ajv/dist/2020.js";

import type { CouncilLauncher, CouncilSeat } from "./config.ts";
import { collectDetached, watchCouncilSignals } from "./seat.ts";

const QUOTA_ARGV = ["quota-axi", "--json", "--no-credential-refresh"] as const;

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

export type SeatSelection = { ok: true; seats: StandaloneRoster } | { ok: false; missing: MissingSeat[] };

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
function parseQuotaReport(text: string): QuotaReport {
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

function familiesOf({ chain }: StandaloneSeat): string[] {
  return [...new Set(chain.map((item) => item.family))];
}

export function availableSeat(
  seat: StandaloneSeat,
  remaining: StandaloneSeat[],
  used: ReadonlySet<string>,
): StandaloneSeat {
  const later = remaining.map((item) => familiesOf(item).filter((family) => !used.has(family)));
  const chain = seat.chain.filter(({ family }) => {
    if (used.has(family)) return false;
    return later.length === 0 || assignFamilies([[family], ...later]).size === later.length + 1;
  });
  return { seat: seat.seat, chain };
}

export function selectCouncilSeats(seats: StandaloneRoster, report: QuotaReport): SeatSelection {
  function eligible({ seat, chain }: StandaloneSeat): StandaloneSeat {
    return { seat, chain: chain.filter((item) => runnerHasSpareQuota(report, item.runner)) };
  }
  const candidates = [eligible(seats[0]), eligible(seats[1]), eligible(seats[2])] as const;
  const families = candidates.map(familiesOf);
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
  const [a, b, veto] = candidates;
  return { ok: true, seats: [availableSeat(a, [b, veto], new Set()), b, veto] };
}

export async function readQuotaAxi(env: NodeJS.ProcessEnv = process.env, timeoutMs = 30_000): Promise<QuotaReport> {
  const live = new Set<number>();
  const unwatch = watchCouncilSignals(live);
  try {
    const child = Bun.spawn([...QUOTA_ARGV], { env, stdout: "pipe", stderr: "pipe", stdin: "ignore", detached: true });
    const { exitCode, stdout, stderr } = await collectDetached(child, live, timeoutMs, "quota-axi");
    if (exitCode !== 0) throw new Error(`quota-axi exited ${exitCode}: ${stderr.toString().trim().slice(0, 300)}`);
    return parseQuotaReport(stdout.toString());
  } finally {
    unwatch();
  }
}
