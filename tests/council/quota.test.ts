import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  readQuotaAxi,
  runnerHasSpareQuota,
  selectCouncilSeats,
  type QuotaProvider,
  type QuotaReport,
} from "../../src/council/quota.ts";
import type { CouncilSeat } from "../../src/council/config.ts";
import { processScratch } from "../helpers/process-tmp.ts";

function seat(id: string, chain: CouncilSeat["chain"]): CouncilSeat {
  return { seat: id, chain };
}

function launcher(actor: string, family: string, runner: string): CouncilSeat["chain"][number] {
  return { actor, lineage: [actor], command: ["hold"], family, runner };
}

function fresh(provider: string, percentRemaining: number, extra: Partial<QuotaProvider> = {}): QuotaProvider {
  return {
    provider,
    state: { status: "fresh" },
    windows: [{ percentRemaining }],
    ...extra,
  };
}

function report(providers: QuotaProvider[]): QuotaReport {
  return { providers };
}

const trio = [
  seat("primary-a", [launcher("a", "family-a", "runner-a")]),
  seat("primary-b", [launcher("b", "family-b", "runner-b")]),
  seat("veto", [launcher("v", "family-v", "runner-v")]),
] as const;

describe("runnerHasSpareQuota", () => {
  test("a fresh runner with remaining allowance has spare quota", () => {
    expect(runnerHasSpareQuota(report([fresh("runner-a", 40)]), "runner-a")).toBe(true);
  });

  test("zero remaining, a missing runner, a runner that is not fresh, and an exhausted runway have no spare quota", () => {
    expect(runnerHasSpareQuota(report([fresh("runner-a", 0)]), "runner-a")).toBe(false);
    expect(runnerHasSpareQuota(report([fresh("runner-a", 40)]), "runner-b")).toBe(false);
    expect(runnerHasSpareQuota(report([{ ...fresh("runner-a", 40), state: { status: "stale" } }]), "runner-a")).toBe(
      false,
    );
    expect(
      runnerHasSpareQuota(
        report([
          fresh("runner-a", 40, {
            quotaSemantics: { effectiveAvailability: [{ status: "known", runway: { status: "exhausted_now" } }] },
          }),
        ]),
        "runner-a",
      ),
    ).toBe(false);
  });

  test("a depleted window or known effective limit overrides other spare allowances", () => {
    const mixed = fresh("runner-a", 60, { windows: [{ percentRemaining: 0 }, { percentRemaining: 60 }] });
    expect(runnerHasSpareQuota(report([mixed]), "runner-a")).toBe(false);
    const capped = fresh("runner-a", 60, {
      credits: { remaining: 20 },
      quotaSemantics: {
        effectiveAvailability: [
          { status: "known", effectivePercentRemaining: 50 },
          { status: "known", effectivePercentRemaining: 0 },
        ],
      },
    });
    expect(runnerHasSpareQuota(report([capped]), "runner-a")).toBe(false);
    expect(runnerHasSpareQuota(report([{ ...mixed, credits: { unlimited: true } }]), "runner-a")).toBe(false);
  });

  test("one unconfigured account blocks its runner regardless of row order", () => {
    const inactive = fresh("runner-a", 40, { notSetUp: true });
    const active = fresh("runner-a", 40);
    expect(runnerHasSpareQuota(report([inactive]), "runner-a")).toBe(false);
    expect(runnerHasSpareQuota(report([active, inactive]), "runner-a")).toBe(false);
    expect(runnerHasSpareQuota(report([inactive, active]), "runner-a")).toBe(false);
    expect(runnerHasSpareQuota(report([active, { ...inactive, provider: "runner-b" }]), "runner-a")).toBe(true);
  });

  test("unlimited credits count as spare quota", () => {
    expect(
      runnerHasSpareQuota(
        report([{ provider: "runner-a", state: { status: "fresh" }, windows: [], credits: { unlimited: true } }]),
        "runner-a",
      ),
    ).toBe(true);
  });

  test("known allowance left counts, and an empty credit balance blocks a window that still shows remaining", () => {
    expect(
      runnerHasSpareQuota(
        report([
          {
            provider: "runner-a",
            state: { status: "fresh" },
            windows: [],
            quotaSemantics: { effectiveAvailability: [{ status: "known", effectivePercentRemaining: 12 }] },
          },
        ]),
        "runner-a",
      ),
    ).toBe(true);
    expect(runnerHasSpareQuota(report([fresh("runner-a", 40, { credits: { remaining: 0 } })]), "runner-a")).toBe(false);
  });

  test("one exhausted row blocks the runner when another row still has allowance", () => {
    expect(runnerHasSpareQuota(report([fresh("runner-a", 0), fresh("runner-a", 80)]), "runner-a")).toBe(false);
  });
});

describe("selectCouncilSeats", () => {
  test("reserves a later seat's only family even when the first primary prefers it", () => {
    const first = seat("primary-a", [launcher("a0", "family-b", "runner-a"), launcher("a1", "family-a", "runner-a")]);
    const selected = selectCouncilSeats(
      [first, trio[1], trio[2]],
      report([fresh("runner-a", 10), fresh("runner-b", 10), fresh("runner-v", 10)]),
    );
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect(selected.seats.map(({ chain }) => chain.map(({ actor }) => actor))).toEqual([["a1"], ["b"], ["v"]]);
  });

  test("keeps ordered substitutes across families without sharing one between seats", () => {
    const seats = [
      seat("primary-a", [launcher("a", "A", "r"), launcher("a1", "D", "r"), launcher("a2", "B", "r")]),
      seat("primary-b", [launcher("b", "B", "r"), launcher("b1", "D", "r"), launcher("b2", "E", "r")]),
      seat("veto", [launcher("v", "C", "r"), launcher("v1", "F", "r"), launcher("v2", "A", "r")]),
    ] as const;
    const selected = selectCouncilSeats(seats, report([fresh("r", 10)]));
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect(selected.seats.map(({ chain }) => chain.map(({ actor }) => actor))).toEqual([
      ["a", "a1"],
      ["b", "b2"],
      ["v", "v1"],
    ]);
  });

  test("seats three distinct families and keeps a same-family substitute that also has spare quota", () => {
    const seats = [
      trio[0],
      trio[1],
      seat("veto", [launcher("v0", "family-v", "runner-v"), launcher("v1", "family-v", "runner-v")]),
    ] as const;
    const selected = selectCouncilSeats(
      seats,
      report([fresh("runner-a", 10), fresh("runner-b", 10), fresh("runner-v", 10)]),
    );
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect(selected.seats.map((item) => item.seat)).toEqual(["primary-a", "primary-b", "veto"]);
    expect(selected.seats[2]?.chain.map((item) => item.actor)).toEqual(["v0", "v1"]);
  });

  test("drops a launcher with no spare quota and seats the next distinct family", () => {
    const seats = [
      trio[0],
      trio[1],
      seat("veto", [launcher("v0", "family-dry", "runner-dry"), launcher("v1", "family-v", "runner-v")]),
    ] as const;
    const selected = selectCouncilSeats(
      seats,
      report([fresh("runner-a", 10), fresh("runner-b", 10), fresh("runner-v", 10), fresh("runner-dry", 0)]),
    );
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect(selected.seats[2]?.chain.map((item) => item.actor)).toEqual(["v1"]);
  });

  test("names the seats that cannot be filled when fewer than three families have spare quota", () => {
    const selected = selectCouncilSeats(
      trio,
      report([fresh("runner-a", 10), fresh("runner-b", 0), fresh("runner-v", 10)]),
    );
    expect(selected).toEqual({
      ok: false,
      missing: [{ seat: "primary-b", reason: "no spare quota" }],
    });
  });

  test("names a seat whose only spare family is already seated", () => {
    const seats = [trio[0], seat("primary-b", [launcher("b", "family-a", "runner-b")]), trio[2]] as const;
    const selected = selectCouncilSeats(
      seats,
      report([fresh("runner-a", 10), fresh("runner-b", 10), fresh("runner-v", 10)]),
    );
    expect(selected).toEqual({
      ok: false,
      missing: [{ seat: "primary-b", reason: "family already seated" }],
    });
  });
});

describe("readQuotaAxi", () => {
  for (const command of ["exec sleep 10", "sleep 10 & exit 0"]) {
    test(`bounds quota collection when the process or its pipes hang (${command})`, async () => {
      const dir = processScratch("ak-council-quota-");
      writeFileSync(join(dir, "quota-axi"), `#!/bin/sh\necho '{"providers":[]}'\n${command}\n`, { mode: 0o700 });
      const env = { PATH: `${dir}:${process.env.PATH}` };
      await expect(readQuotaAxi(env, undefined, 500)).rejects.toThrow("quota-axi timed out after 500ms");
    });
  }

  test("returns the live report when the command closes both pipes and exits", async () => {
    const dir = processScratch("ak-council-quota-");
    writeFileSync(join(dir, "quota-axi"), `#!/bin/sh\necho '{"providers":[]}'\n`, { mode: 0o700 });
    expect(await readQuotaAxi({ PATH: dir })).toEqual({ providers: [] });
  });

  test("reads a quota file without spawning quota-axi", async () => {
    const dir = processScratch("ak-council-quota-");
    const file = join(dir, "quota.json");
    writeFileSync(file, JSON.stringify(report([fresh("runner-a", 5)])));
    let spawned = false;
    const value = await readQuotaAxi({ AK_COUNCIL_QUOTA_FILE: file }, () => {
      spawned = true;
      return Promise.resolve({ exitCode: 0, stdout: "{}", stderr: "" });
    });
    expect(spawned).toBe(false);
    expect(value).toMatchObject({ providers: [{ provider: "runner-a" }] });
  });

  test("spawns quota-axi for JSON and does not refresh credentials", async () => {
    const seen: string[][] = [];
    const value = await readQuotaAxi({}, (argv) => {
      seen.push([...argv]);
      return Promise.resolve({ exitCode: 0, stdout: JSON.stringify(report([fresh("runner-a", 5)])), stderr: "" });
    });
    expect(seen).toEqual([["quota-axi", "--json", "--no-credential-refresh"]]);
    expect(value).toMatchObject({ providers: [{ provider: "runner-a" }] });
  });

  test("a quota-axi failure is an error and does not parse stdout", async () => {
    let caught: Error | undefined;
    try {
      await readQuotaAxi({}, () => Promise.resolve({ exitCode: 1, stdout: "{}", stderr: "unavailable" }));
    } catch (cause) {
      if (cause instanceof Error) caught = cause;
    }
    expect(caught?.message).toContain("quota-axi exited 1");
  });
});
