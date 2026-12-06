import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { processScratch } from "../helpers/process-tmp.ts";

const ROOT = resolve(import.meta.dir, "../..");
const SCRIPT = join(ROOT, "tools/evidence/zflow_host_proof.sh");

function hasBash(): boolean {
  const probe = spawnSync("bash", ["--version"], { encoding: "utf8" });
  return probe.error === undefined && probe.status === 0;
}

describe("tools/evidence/zflow_host_proof.sh", () => {
  test("never invokes kill, pkill, killall, or SIGTERM", () => {
    const source = readFileSync(SCRIPT, "utf8");
    const codeLines = source
      .split("\n")
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
    expect(codeLines).not.toMatch(/\b(kill|pkill|killall|SIGTERM)\b/);
  });

  test.skipIf(!hasBash())("passes bash syntax check and prints usage on --help", () => {
    const syntax = spawnSync("bash", ["-n", SCRIPT], { cwd: ROOT, encoding: "utf8" });
    expect(syntax.status, syntax.stderr).toBe(0);

    const help = spawnSync("bash", [SCRIPT, "--help"], { cwd: ROOT, encoding: "utf8" });
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain("zflow_host_proof.sh");
    expect(help.stdout).toContain("--supervisor-uid");
    expect(help.stdout).toContain("summary.json");
  });

  test.skipIf(!hasBash())("refuses missing args, unknown flags, and invalid --supervisor-uid with exit 2", () => {
    const missing = spawnSync("bash", [SCRIPT], { cwd: ROOT, encoding: "utf8" });
    expect(missing.status).toBe(2);

    const unknown = spawnSync("bash", [SCRIPT, "--bogus", "/tmp/unused"], { cwd: ROOT, encoding: "utf8" });
    expect(unknown.status).toBe(2);

    const sameUid = spawnSync("bash", [SCRIPT, "--supervisor-uid", "65534", "/tmp/unused"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(sameUid.status).toBe(2);
    expect(sameUid.stderr).toContain("65534");

    const badUid = spawnSync("bash", [SCRIPT, "--supervisor-uid", "abc", "/tmp/unused"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(badUid.status).toBe(2);
  });

  test.skipIf(!hasBash() || (process.platform === "linux" && process.getuid?.() === 0))(
    "fails closed on non-Linux or non-root hosts without creating the output directory",
    () => {
      const target = join(processScratch("ak-zflow-proof-nonroot-"), "out");
      const res = spawnSync("bash", [SCRIPT, target], { cwd: ROOT, encoding: "utf8" });
      expect(res.status).toBe(2);
      expect(existsSync(target)).toBe(false);
    },
  );

  test.skipIf(!hasBash() || process.platform !== "linux" || process.getuid?.() !== 0)(
    "refuses an already-existing output directory with exit 2",
    () => {
      const existing = join(processScratch("ak-zflow-proof-existing-"), "out");
      mkdirSync(existing, { recursive: true });
      const res = spawnSync("bash", [SCRIPT, existing], { cwd: ROOT, encoding: "utf8" });
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("already exists");
    },
  );
});
