import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { processScratch } from "../helpers/process-tmp.ts";

const ROOT = resolve(import.meta.dir, "../..");
const SCRIPT = join(ROOT, "tools/evidence/zflow_host_proof.sh");

function hasUnixBash(): boolean {
  if (process.platform === "win32") return false;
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

  test.skipIf(!hasUnixBash())("passes bash syntax check and prints usage on --help", () => {
    const syntax = spawnSync("bash", ["-n", SCRIPT], { cwd: ROOT, encoding: "utf8" });
    expect(syntax.status, syntax.stderr).toBe(0);

    const help = spawnSync("bash", [SCRIPT, "--help"], { cwd: ROOT, encoding: "utf8" });
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain("zflow_host_proof.sh");
    expect(help.stdout).toContain("--supervisor-uid");
    expect(help.stdout).toContain("summary.json");
  });

  test.skipIf(!hasUnixBash())(
    "refuses missing args, unknown flags, invalid --supervisor-uid, /usr targets, and non-file --restricted-bun",
    () => {
      const missing = spawnSync("bash", [SCRIPT], { cwd: ROOT, encoding: "utf8" });
      expect(missing.status).toBe(2);

      const unknown = spawnSync("bash", [SCRIPT, "--bogus", "/var/tmp/unused-zflow-proof"], {
        cwd: ROOT,
        encoding: "utf8",
      });
      expect(unknown.status).toBe(2);

      const sameUid = spawnSync("bash", [SCRIPT, "--supervisor-uid", "65534", "/var/tmp/unused-zflow-proof"], {
        cwd: ROOT,
        encoding: "utf8",
      });
      expect(sameUid.status).toBe(2);
      expect(sameUid.stderr).toContain("65534");

      const badUid = spawnSync("bash", [SCRIPT, "--supervisor-uid", "abc", "/var/tmp/unused-zflow-proof"], {
        cwd: ROOT,
        encoding: "utf8",
      });
      expect(badUid.status).toBe(2);

      const usrTarget = spawnSync("bash", [SCRIPT, "/usr/local/nonexistent-zflow-proof"], {
        cwd: ROOT,
        encoding: "utf8",
      });
      expect(usrTarget.status).toBe(2);
      expect(usrTarget.stderr).toContain("/usr");

      const dirAsRestrictedBun = spawnSync(
        "bash",
        [SCRIPT, "--restricted-bun", "/tmp", "/var/tmp/unused-zflow-proof"],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(dirAsRestrictedBun.status).toBe(2);
      expect(dirAsRestrictedBun.stderr).toContain("regular file");
    },
  );

  test.skipIf(!hasUnixBash())("refuses existing output directories and symlinks (including trailing slash)", () => {
    const base = processScratch("ak-zflow-proof-existing-");
    const existing = join(base, "out");
    mkdirSync(existing, { recursive: true });

    const res = spawnSync("bash", [SCRIPT, existing], { cwd: ROOT, encoding: "utf8" });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("already exists");

    const trailing = spawnSync("bash", [SCRIPT, `${existing}/`], { cwd: ROOT, encoding: "utf8" });
    expect(trailing.status).toBe(2);
    expect(trailing.stderr).toContain("already exists");

    const dangling = join(base, "dangling-link");
    symlinkSync(join(base, "does-not-exist"), dangling);
    const linkRes = spawnSync("bash", [SCRIPT, `${dangling}/`], { cwd: ROOT, encoding: "utf8" });
    expect(linkRes.status).toBe(2);
    expect(linkRes.stderr).toContain("already exists");
  });

  test.skipIf(!hasUnixBash() || (process.platform === "linux" && process.getuid?.() === 0))(
    "fails closed on non-Linux or non-root hosts without creating the output directory",
    () => {
      const target = join(processScratch("ak-zflow-proof-nonroot-"), "out");
      const res = spawnSync("bash", [SCRIPT, target], { cwd: ROOT, encoding: "utf8" });
      expect(res.status).toBe(2);
      expect(existsSync(target)).toBe(false);
    },
  );
});
