import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { runRoute } from "../../src/routing/cli.ts";
import { DEFAULT_ROUTING_TABLE } from "../../src/routing/defaults.ts";
import { parseJson, type JsonValue } from "../helpers/json.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ak-route-cli-"));
  dirs.push(dir);
  return dir;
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
    expect(await runRoute(["check", "--json"], c1.io)).toBe(0);
    expect(parseJson(c1.out.join("\n"))).toMatchObject({
      ok: true,
      excluded: 2,
      unavailable: 1,
      scenarios: DEFAULT_ROUTING_TABLE.scenarios.length,
    });

    const c2 = capture();
    expect(await runRoute(["tiers", "--json"], c2.io)).toBe(0);
    const summary = parseJson(c2.out.join("\n"));
    const tiers = field(summary, "tiers") ?? null;
    expect(arrayField(tiers, "small").map((item) => field(item, "id"))).toEqual([
      "factory/glm-5.3-flash",
      "openai-codex/gpt-6-luna",
      "anthropic/haiku-5.5",
    ]);
    expect(field(arrayField(tiers, "small")[0] ?? null, "costMultiplier")).toBe(0.06);
    expect(field(arrayField(tiers, "small")[0] ?? null, "placementStatus")).toBe("confirmed");
    expect(field(arrayField(tiers, "small")[2] ?? null, "placementStatus")).toBe("inferred");
    expect(arrayField(tiers, "mid").map((item) => field(item, "id"))).toEqual([
      "anthropic/sonnet-5.5",
      "kimi-code/k3.1-pro",
    ]);
    expect(arrayField(tiers, "frontier").map((item) => field(item, "id"))).toEqual(["anthropic/opus-5.5"]);

    const c3 = capture();
    expect(await runRoute(["tiers"], c3.io)).toBe(0);
    expect(c3.out.join("\n")).toContain("0.06x");
    expect(c3.out.join("\n")).toContain("placement=confirmed");
    expect(c3.out.join("\n")).toContain("pending_sections:");

    const c4 = capture();
    expect(await runRoute(["scenarios", "--json"], c4.io)).toBe(0);
    const scenarioNames = arrayField(parseJson(c4.out.join("\n")), "scenarios").map((item) => field(item, "scenario"));
    expect(scenarioNames).toEqual(DEFAULT_ROUTING_TABLE.scenarios.map((route) => route.scenario));
  });

  test("select fails closed on unknown --exclude-family and --exclude-model", async () => {
    const c1 = capture();
    expect(await runRoute(["select", "--scenario", "review", "--exclude-family", "claude", "--json"], c1.io)).toBe(1);
    expect(parseJson(c1.out.join("\n"))).toMatchObject({ ok: false });

    const c2 = capture();
    expect(await runRoute(["select", "--scenario", "review", "--exclude-model", "sonnet-5.5", "--json"], c2.io)).toBe(
      1,
    );
    expect(parseJson(c2.out.join("\n"))).toMatchObject({ ok: false });
  });

  test("select respects --quota-file fail-closed semantics shared with council", async () => {
    const dir = tempDir();
    const quotaPath = join(dir, "quota.json");
    writeFileSync(
      quotaPath,
      JSON.stringify({
        providers: [
          { provider: "droid", state: { status: "fresh" }, windows: [{ percentRemaining: 0 }] },
          { provider: "codex", state: { status: "stale" }, windows: [{ percentRemaining: 90 }] },
          { provider: "claude", state: { status: "fresh" }, windows: [{ percentRemaining: 42 }] },
          {
            provider: "kimi",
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
    const code = await runRoute(["select", "--scenario", "scout", "--quota-file", quotaPath, "--json"], c.io);
    expect(code).toBe(0);
    const parsed = parseJson(c.out.join("\n"));
    expect(parsed).toMatchObject({
      ok: true,
      scenarioSourceStatus: "provisional",
      tableCompleteness: "partial",
      selected: { id: "anthropic/haiku-5.5" },
    });
    expect(arrayField(parsed, "skipped")).toContainEqual({ id: "factory/glm-5.3-flash", reason: "no-spare-quota" });
    expect(arrayField(parsed, "skipped")).toContainEqual({ id: "openai-codex/gpt-6-luna", reason: "no-spare-quota" });

    const cFail = capture();
    const failCode = await runRoute(
      ["select", "--scenario", "scout", "--exclude-family", "anthropic", "--quota-file", quotaPath, "--json"],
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
printf '%s\n' '{"providers":[{"provider":"kimi","state":{"status":"fresh"},"windows":[{"percentRemaining":77}]}]}'
`,
      "utf8",
    );
    chmodSync(fakeBin, 0o755);

    const c = capture();
    const code = await runRoute(["select", "--scenario", "review", "--quota", "--json"], c.io, {
      ...process.env,
      PATH: `${dir}:${process.env.PATH ?? ""}`,
    });
    expect(code).toBe(0);
    expect(parseJson(c.out.join("\n"))).toMatchObject({
      ok: true,
      selected: { id: "kimi-code/k3.1-pro" },
    });

    // Failing quota-axi must exit 2 (never fail open without quota check).
    const failDir = tempDir();
    const failBin = join(failDir, "quota-axi");
    writeFileSync(failBin, "#!/bin/sh\necho broken >&2\nexit 7\n", "utf8");
    chmodSync(failBin, 0o755);
    const cFail = capture();
    const failCode = await runRoute(["select", "--scenario", "review", "--quota", "--json"], cFail.io, {
      ...process.env,
      PATH: `${failDir}:/usr/bin:/bin`,
    });
    expect(failCode).toBe(2);
    expect(cFail.out).toEqual([]);
    expect(cFail.err.join("\n")).toContain("quota-axi exited 7");

    // Missing quota-axi binary on PATH must also exit 2 (never fail open).
    const emptyDir = tempDir();
    const cMissing = capture();
    const missingCode = await runRoute(["select", "--scenario", "review", "--quota", "--json"], cMissing.io, {
      ...process.env,
      PATH: emptyDir,
    });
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
        "--scenario",
        "review",
        "--exclude-family",
        "anthropic",
        "--json",
      ],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    expect(parseJson(Buffer.from(proc.stdout).toString("utf8"))).toMatchObject({
      ok: true,
      tier: "mid",
      selected: { id: "kimi-code/k3.1-pro" },
    });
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
});
