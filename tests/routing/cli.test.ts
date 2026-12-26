import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { buildCheckResult, runRoute } from "../../src/routing/cli.ts";
import { readRoutingRegistry } from "../../src/routing/config.ts";
import { excludedIds, summarizeTiers } from "../../src/routing/resolve.ts";
import { FIXTURE_DISQUALIFIED, FIXTURE_TABLE } from "./fixture.ts";
import { parseJson, type JsonValue } from "../helpers/json.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ak-route-cli-"));
  dirs.push(dir);
  return dir;
}

/** Writes the synthetic table and returns the flags that select it. */
function fixtureFlags(): string[] {
  const path = join(tempDir(), "routing.json");
  writeFileSync(path, JSON.stringify(FIXTURE_TABLE), "utf8");
  return ["--config", path];
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      out: (line: string) => out.push(line),
      err: (line: string) => err.push(line),
    },
    out,
    err,
  };
}

function field(doc: JsonValue, key: string): JsonValue | undefined {
  if (doc !== null && !Array.isArray(doc) && doc instanceof Object) {
    return Object.entries(doc).find(([k]) => k === key)?.[1];
  }
  return undefined;
}

function arrayField(doc: JsonValue, key: string): JsonValue[] {
  const value = field(doc, key);
  return Array.isArray(value) ? value : [];
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("ak route CLI", () => {
  test("tiers, scenarios, and check succeed with --json and human output", async () => {
    const c1 = capture();
    expect(await runRoute(["check", ...fixtureFlags(), "--json"], c1.io)).toBe(0);
    expect(parseJson(c1.out.join("\n"))).toMatchObject({
      ok: true,
      active: 6,
      excluded: 2,
      unavailable: 1,
      scenarios: FIXTURE_TABLE.scenarios.length,
    });

    const c2 = capture();
    expect(await runRoute(["tiers", ...fixtureFlags(), "--json"], c2.io)).toBe(0);
    const summary = parseJson(c2.out.join("\n"));
    const tiers = field(summary, "tiers") ?? null;
    expect(arrayField(tiers, "small").map((item) => field(item, "id"))).toEqual([
      "north/small-a",
      "south/small-b",
      "west/small-c",
    ]);
    expect(field(arrayField(tiers, "small")[0] ?? null, "costMultiplier")).toBe(0.5);
    expect(field(arrayField(tiers, "small")[0] ?? null, "placementStatus")).toBe("confirmed");
    expect(field(arrayField(tiers, "small")[2] ?? null, "placementStatus")).toBe("inferred");
    expect(arrayField(tiers, "mid").map((item) => field(item, "id"))).toEqual(["west/mid-c", "east/mid-d"]);
    expect(arrayField(tiers, "frontier").map((item) => field(item, "id"))).toEqual(["west/frontier-c"]);

    const c3 = capture();
    expect(await runRoute(["tiers", ...fixtureFlags()], c3.io)).toBe(0);
    expect(c3.out.join("\n")).toContain("0.5x");
    expect(c3.out.join("\n")).toContain("placement=confirmed");
    expect(c3.out.join("\n")).toContain("pending_sections:");

    const c4 = capture();
    expect(await runRoute(["scenarios", ...fixtureFlags(), "--json"], c4.io)).toBe(0);
    const scenarioNames = arrayField(parseJson(c4.out.join("\n")), "scenarios").map((item) => field(item, "scenario"));
    expect(scenarioNames).toEqual(FIXTURE_TABLE.scenarios.map((route) => route.scenario));
  });

  test("select shows ADR-0021 provenance separately from placement on success and failure", async () => {
    const args = ["select", ...fixtureFlags(), "--scenario", "review"];
    const success = capture();
    expect(await runRoute(args, success.io)).toBe(0);
    expect(success.out[0]).toContain("placement=confirmed");
    expect(success.out[0]).toContain("tableCompleteness=partial");
    expect(success.out[0]).toContain("scenarioSourceStatus=provisional");

    const failure = capture();
    const blocked = [...args, "--exclude-family", "family-c", "--exclude-family", "family-d"];
    expect(await runRoute(blocked, failure.io)).toBe(1);
    expect(failure.err[0]).toContain("tableCompleteness=partial");
    expect(failure.err[0]).toContain("scenarioSourceStatus=provisional");

    const tier = capture();
    expect(await runRoute(["select", ...fixtureFlags(), "--tier", "small"], tier.io)).toBe(0);
    expect(tier.out[0]).toContain("tableCompleteness=partial");
    expect(tier.out[0]).toContain("scenarioSourceStatus=n/a");
  });

  test("invalid exclusions preserve the review scenario's tier and source status", async () => {
    for (const exclusion of [
      ["--exclude-family", "runner-c"],
      ["--exclude-model", "mid-c"],
    ]) {
      const args = ["select", ...fixtureFlags(), "--scenario", "review", ...exclusion];
      const json = capture();
      expect(await runRoute([...args, "--json"], json.io)).toBe(1);
      expect(parseJson(json.out.join("\n"))).toMatchObject({
        ok: false,
        scenario: "review",
        requestedTier: "mid",
        scenarioSourceStatus: "provisional",
        tableCompleteness: "partial",
      });
      const human = capture();
      expect(await runRoute(args, human.io)).toBe(1);
      expect(human.err[0]).toContain("scenarioSourceStatus=provisional");
    }
  });

  test("select respects --quota-file fail-closed semantics shared with council", async () => {
    const dir = tempDir();
    const quotaPath = join(dir, "quota.json");
    writeFileSync(
      quotaPath,
      JSON.stringify({
        providers: [
          { provider: "runner-a", state: { status: "fresh" }, windows: [{ percentRemaining: 0 }] },
          { provider: "runner-b", state: { status: "stale" }, windows: [{ percentRemaining: 90 }] },
          { provider: "runner-c", state: { status: "fresh" }, windows: [{ percentRemaining: 42 }] },
          {
            provider: "runner-d",
            state: { status: "fresh" },
            quotaSemantics: {
              effectiveAvailability: [
                { status: "known", effectivePercentRemaining: 20, runway: { status: "exhausted_now" } },
              ],
            },
          },
        ],
      }),
      "utf8",
    );

    const c = capture();
    const code = await runRoute(
      ["select", ...fixtureFlags(), "--scenario", "scout", "--quota-file", quotaPath, "--json"],
      c.io,
    );
    expect(code).toBe(0);
    const parsed = parseJson(c.out.join("\n"));
    expect(parsed).toMatchObject({
      ok: true,
      scenarioSourceStatus: "provisional",
      tableCompleteness: "partial",
      selected: { id: "west/small-c" },
    });
    expect(arrayField(parsed, "skipped")).toContainEqual({ id: "north/small-a", reason: "no-spare-quota" });
    expect(arrayField(parsed, "skipped")).toContainEqual({ id: "south/small-b", reason: "no-spare-quota" });

    const cFail = capture();
    const failCode = await runRoute(
      [
        "select",
        ...fixtureFlags(),
        "--scenario",
        "scout",
        "--exclude-family",
        "family-c",
        "--quota-file",
        quotaPath,
        "--json",
      ],
      cFail.io,
    );
    expect(failCode).toBe(1);
    expect(parseJson(cFail.out.join("\n"))).toMatchObject({ ok: false });
  });

  test("select --quota invokes quota-axi from PATH and fails closed when quota-axi fails or is absent", async () => {
    const dir = tempDir();
    const fakeBin = join(dir, "quota-axi");
    writeFileSync(
      fakeBin,
      `#!/bin/sh
printf '%s\n' '{"providers":[{"provider":"runner-d","state":{"status":"fresh"},"windows":[{"percentRemaining":77}]}]}'
`,
      "utf8",
    );
    chmodSync(fakeBin, 0o755);

    const c = capture();
    const code = await runRoute(["select", ...fixtureFlags(), "--scenario", "review", "--quota", "--json"], c.io, {
      ...process.env,
      PATH: `${dir}:${process.env.PATH ?? ""}`,
    });
    expect(code).toBe(0);
    expect(parseJson(c.out.join("\n"))).toMatchObject({
      ok: true,
      selected: { id: "east/mid-d" },
    });

    // Failing quota-axi must exit 2 (never fail open without quota check).
    const failDir = tempDir();
    const failBin = join(failDir, "quota-axi");
    writeFileSync(failBin, "#!/bin/sh\necho broken >&2\nexit 7\n", "utf8");
    chmodSync(failBin, 0o755);
    const cFail = capture();
    const failCode = await runRoute(
      ["select", ...fixtureFlags(), "--scenario", "review", "--quota", "--json"],
      cFail.io,
      {
        ...process.env,
        PATH: `${failDir}:/usr/bin:/bin`,
      },
    );
    expect(failCode).toBe(2);
    expect(cFail.out).toEqual([]);
    expect(cFail.err.join("\n")).toContain("quota-axi exited 7");

    // Missing quota-axi binary on PATH must also exit 2 (never fail open).
    const emptyDir = tempDir();
    const cMissing = capture();
    const missingCode = await runRoute(
      ["select", ...fixtureFlags(), "--scenario", "review", "--quota", "--json"],
      cMissing.io,
      {
        ...process.env,
        PATH: emptyDir,
      },
    );
    expect(missingCode).toBe(2);
    expect(cMissing.out).toEqual([]);
  });

  test("end-to-end subprocess invocation via `bun run src/cli.ts route`", () => {
    const proc = Bun.spawnSync(
      [
        process.execPath,
        join(REPO_ROOT, "src", "cli.ts"),
        "route",
        "select",
        ...fixtureFlags(),
        "--scenario",
        "review",
        "--exclude-family",
        "family-c",
        "--json",
      ],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    expect(parseJson(Buffer.from(proc.stdout).toString("utf8"))).toMatchObject({
      ok: true,
      tier: "mid",
      selected: { id: "east/mid-d" },
    });
  });

  test("without --config the committed registry answers, and its excluded ids bind a --config table", async () => {
    const registry = readRoutingRegistry();
    const c1 = capture();
    expect(await runRoute(["check", "--json"], c1.io)).toBe(0);
    expect(parseJson(c1.out.join("\n"))).toMatchObject({ ok: true, models: registry.models.length });

    const [barred] = excludedIds(registry);
    if (barred === undefined) throw new Error("expected the registry to exclude at least one entry");
    const [first, ...rest] = FIXTURE_TABLE.models;
    if (first === undefined) throw new Error("expected a fixture entry");
    const path = join(tempDir(), "reactivated.json");
    const models = [{ ...first, id: barred }, ...rest];
    writeFileSync(
      path,
      JSON.stringify({
        ...FIXTURE_TABLE,
        models,
        scenarios: [{ scenario: "plan", tier: "frontier", sourceStatus: "provisional" }],
      }),
      "utf8",
    );
    const c2 = capture();
    expect(await runRoute(["check", "--config", path], c2.io)).toBe(1);
    expect(c2.err.join("\n")).toContain("is permanently excluded");
  });

  test("rejects invalid CLI combinations, repeated single flags, and broken config files", async () => {
    const c1 = capture();
    expect(await runRoute(["select", "--scenario", "scout", "--tier", "small"], c1.io)).toBe(2);

    const c2 = capture();
    expect(await runRoute(["select", "--tier", "ultra"], c2.io)).toBe(2);

    const c3 = capture();
    expect(await runRoute(["select", "--tier", "small", "--quota", "--quota-file", "x.json"], c3.io)).toBe(2);

    const c4 = capture();
    expect(await runRoute(["select", "--scenario", "scout", "--scenario", "review"], c4.io)).toBe(2);

    const c5 = capture();
    expect(await runRoute(["bogus"], c5.io)).toBe(2);

    const dir = tempDir();
    const badCfg = join(dir, "bad.json");
    writeFileSync(badCfg, JSON.stringify({ schema_version: 1 }), "utf8");
    const c6 = capture();
    expect(await runRoute(["check", "--config", badCfg, "--json"], c6.io)).toBe(1);
  });

  test("check totals active entries across all keyed tier buckets, including extra buckets", () => {
    const summary = summarizeTiers(FIXTURE_TABLE, FIXTURE_DISQUALIFIED);
    const extraEntry = summary.tiers.small[0];
    if (extraEntry === undefined) throw new Error("expected at least one active entry");

    const baseResult = buildCheckResult(FIXTURE_TABLE, summary);
    expect(baseResult.active).toBe(6);

    const withExtraBucket = buildCheckResult(FIXTURE_TABLE, {
      ...summary,
      tiers: {
        ...summary.tiers,
        experimental: [extraEntry, extraEntry],
      },
    });
    expect(withExtraBucket.active).toBe(8);
  });

  test("select shares --json and --config parsing with argument order and exact error messages", async () => {
    const [, configPath] = fixtureFlags();
    if (configPath === undefined) throw new Error("expected fixture config path");

    // --json and --config work before or after --scenario / --tier.
    const jsonFirst = capture();
    expect(await runRoute(["select", "--json", "--scenario", "scout", "--config", configPath], jsonFirst.io)).toBe(0);
    expect(parseJson(jsonFirst.out.join("\n"))).toMatchObject({
      ok: true,
      scenario: "scout",
      selected: { id: "north/small-a" },
    });

    const configFirst = capture();
    expect(
      await runRoute(["select", "--config", configPath, "--tier", "frontier", "--json", "--json"], configFirst.io),
    ).toBe(0);
    expect(parseJson(configFirst.out.join("\n"))).toMatchObject({
      ok: true,
      tier: "frontier",
      selected: { id: "west/frontier-c" },
    });

    // Repeated --config fails with the exact shared error message.
    const dupConfig = capture();
    expect(
      await runRoute(["select", "--config", configPath, "--scenario", "scout", "--config", configPath], dupConfig.io),
    ).toBe(2);
    expect(dupConfig.err[0]).toBe("ak route select: --config may only be specified once");

    // Missing, flag-like, or blank --config values fail with the exact shared error message.
    for (const argv of [
      ["select", "--scenario", "scout", "--config"],
      ["select", "--config", "--json", "--scenario", "scout"],
      ["select", "--config", "   ", "--scenario", "scout"],
    ]) {
      const missing = capture();
      expect(await runRoute(argv, missing.io)).toBe(2);
      expect(missing.err[0]).toBe("ak route select: --config requires a file path");
    }

    // Left-to-right argument error order is preserved.
    const unknownFirst = capture();
    expect(await runRoute(["select", "--bogus", "--config"], unknownFirst.io)).toBe(2);
    expect(unknownFirst.err[0]).toBe("ak route select: unknown argument '--bogus'");

    const configErrorFirst = capture();
    expect(await runRoute(["select", "--config", "--bogus"], configErrorFirst.io)).toBe(2);
    expect(configErrorFirst.err[0]).toBe("ak route select: --config requires a file path");

    // Common subcommands report the exact same --config errors.
    const checkDup = capture();
    expect(await runRoute(["check", "--config", configPath, "--config", configPath], checkDup.io)).toBe(2);
    expect(checkDup.err[0]).toBe("ak route check: --config may only be specified once");

    const checkMissing = capture();
    expect(await runRoute(["check", "--config"], checkMissing.io)).toBe(2);
    expect(checkMissing.err[0]).toBe("ak route check: --config requires a file path");
  });
});
