/**
 * `ak lifecycle record|check`: the gate records the lifecycle phases leave, and the check super-ship
 * runs before it ships. Standalone only: every case is a plain temp git repository, with no Firstmate
 * home, binding or ledger anywhere.
 */
import { dependencies, packagingRoot } from "../helpers/dependencies.ts";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { runCli } from "../../src/cli.ts";
import { loadCatalog } from "../../src/catalog/load.ts";
import {
  defaultEvidenceDir,
  PRE_SHIP_GATES,
  readRecords,
  recordGate,
  takeSnapshot,
  type Gate,
  type GateRecord,
} from "../../src/lifecycle/gate.ts";
import * as lifecycle from "../../src/lifecycle/gate.ts";
import { GATE_FILE, planBundle } from "../../src/packaging/plan.ts";
import { asJsonObject } from "../../src/lifecycle/behavior-policy.ts";
import { artifactHash } from "../../src/util/hash.ts";
import { makeTree } from "../helpers/tree.ts";
import { verificationPopulations } from "../helpers/verification-cases.ts";

// Every case spawns git and the CLI several times, so the 5s default times out on a shared host.
setDefaultTimeout(60_000);

const REPO = join(import.meta.dir, "..", "..");

function git(cwd: string, ...args: string[]): string {
  const run = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr ?? ""}`);
  return (run.stdout ?? "").trim();
}

/** A repository on branch `feature`, one commit in, with the work uncommitted on top as a session leaves it. */
function buildRepo(): string {
  const dir = makeTree({ "src/a.js": "export const a = 1;\n" });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "src/a.js"), "export const a = 2;\n");
  return dir;
}

// Initializing and committing a repository is pure fixture construction but repeatedly competes
// for subprocess slots on a loaded host. Copy one module-level template for each isolated test.
const REPO_TEMPLATE = buildRepo();

function repo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ak-lifecycle-repo-")));
  cpSync(REPO_TEMPLATE, dir, { recursive: true });
  return dir;
}

function ak(cwd: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(["lifecycle", ...argv], { cwd, io: { out: (l) => out.push(l), err: (l) => err.push(l) } });
  return { code, out, err: err.join("\n") };
}

const record = (cwd: string, ...gates: Gate[]) => {
  for (const g of gates) {
    const branch = git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD");
    const pointer = pointerPath(cwd, branch);
    if (g === "verify" && existsSync(pointer)) {
      const run = JSON.parse(readFileSync(pointer, "utf8")).run_id as string;
      const metadata = JSON.parse(readFileSync(join(defaultEvidenceDir(cwd), "runs", run, "run.json"), "utf8"));
      const named = join(cwd, `${metadata.ticket.id}.json`);
      const ticketPath = existsSync(named) ? named : join(cwd, ".git", named.slice(named.lastIndexOf("/") + 1));
      const recorded = ak(cwd, "record", "--gate", g, "--receipt", receipt(cwd, run, ticketPath));
      expect(recorded.code, recorded.err).toBe(0);
    } else {
      expect(ak(cwd, "record", "--gate", g).code).toBe(0);
    }
  }
};

interface TicketOverrides {
  acceptance_criteria: readonly { id: string; text: string; surface: "frontend" | "backend" | "none" }[];
  verification: readonly {
    id: string;
    check: string;
    kind: "command" | "probe" | "manual";
    supports: readonly string[];
    recipe?: { id: string; hash: string };
    evidence_required?: readonly string[];
  }[];
}

function ticket(cwd: string, id: string, overrides?: TicketOverrides): string {
  const path = join(cwd, `${id}.json`);
  writeFileSync(
    path,
    `${JSON.stringify({
      schema: "ticket",
      schema_version: 1,
      id,
      acceptance_criteria: overrides?.acceptance_criteria ?? [{ id: "AC-1", text: "The behavior is verified." }],
      verification: overrides?.verification ?? [
        { id: "project-check", check: "Run the project check.", kind: "command", supports: ["AC-1"] },
      ],
      approvals: [{ role: "human", approved_at: "2026-09-29T00:00:00Z" }],
    })}\n`,
  );
  return path;
}

interface AdditionalArtifact {
  name: string;
  contents: string;
  kind: string;
}

function receipt(
  cwd: string,
  run: string,
  ticketPath: string,
  extra: Record<string, unknown> = {},
  additionalArtifacts: readonly AdditionalArtifact[] = [],
): string {
  const snapshot = takeSnapshot(cwd);
  if (typeof snapshot === "string") throw new Error(snapshot);
  const receiptDir = mkdtempSync(join(tmpdir(), "ak-receipt-"));
  const outputPath = join(receiptDir, "verification-output.log");
  writeFileSync(outputPath, "1 pass, 0 fail\n");
  const outputDigest = `sha256:${createHash("sha256").update(readFileSync(outputPath)).digest("hex")}`;
  const added = additionalArtifacts.map((artifact) => {
    writeFileSync(join(receiptDir, artifact.name), artifact.contents);
    return {
      path: artifact.name,
      digest: `sha256:${createHash("sha256").update(artifact.contents).digest("hex")}`,
      kind: artifact.kind,
    };
  });
  const doc = {
    schema: "verification",
    schema_version: 1,
    id: `verification-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    project: { id: "demo" },
    run_id: run,
    created_by: { role: "runner" },
    inputs: [],
    source_revision: snapshot,
    created_at: "2026-09-29T00:00:00Z",
    status: "passed",
    kind: "command",
    command: { argv: ["bun", "test"] },
    exit_status: 0,
    output_digest: outputDigest,
    artifacts: [{ path: "verification-output.log", digest: outputDigest, kind: "log" }, ...added],
    environment: { id: "test", isolated: true, secrets_policy: "none" },
    supports: ["AC-1"],
    check: "project-check",
    ticket: {
      id: JSON.parse(readFileSync(ticketPath, "utf8")).id,
      schema: "ticket",
      hash: artifactHash(JSON.parse(readFileSync(ticketPath, "utf8"))),
    },
    ...extra,
  };
  const path = join(receiptDir, `${doc.id}.json`);
  writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);
  return path;
}

function openedRun(cwd: string, ticketPath: string): string {
  const line = ak(cwd, "open", "--ticket", ticketPath).out[0];
  const run = line?.match(/^opened run (.+)$/)?.[1];
  if (run === undefined) throw new Error(`open did not return a run id: ${String(line)}`);
  return run;
}

function open(cwd: string, id: string): string {
  const ticketPath = ticket(cwd, id);
  const base = git(cwd, "rev-parse", "HEAD");
  const r = ak(cwd, "open", "--ticket", ticketPath);
  expect(r.code).toBe(0);
  const match = r.out[0]?.match(/^opened run (.+)$/);
  expect(match).not.toBeNull();
  const run = match![1]!;
  const metadata = JSON.parse(readFileSync(join(defaultEvidenceDir(cwd), "runs", run, "run.json"), "utf8"));
  expect(metadata).toMatchObject({
    run_id: run,
    ticket: { id, hash: artifactHash(JSON.parse(readFileSync(ticketPath, "utf8"))) },
    opened_at: expect.any(String),
    branch: "feature",
    base,
    schema_version: 2,
    behavior: {
      run_id: run,
      mode: "off",
      required_checks: [],
    },
  });
  return run;
}

/** A reference written into the current verify record by hand, the way `record` no longer will for a receipt of another head. */
function plant(cwd: string, run: string, receiptPath: string): void {
  const bytes = readFileSync(receiptPath);
  const hex = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(join(defaultEvidenceDir(cwd), run, "artifacts", hex), bytes);
  const gateDir = join(defaultEvidenceDir(cwd), run, "verify");
  const path = join(gateDir, readdirSync(gateDir)[0]!);
  const gate = JSON.parse(readFileSync(path, "utf8"));
  gate.evidence.push({ id: JSON.parse(bytes.toString()).id, schema: "verification", hash: `sha256:${hex}` });
  writeFileSync(path, JSON.stringify(gate));
}

/** The branch pointer `open` persists: the readable branch name plus a hash of the full name. */
const pointerPath = (cwd: string, branch: string): string =>
  join(
    defaultEvidenceDir(cwd),
    "branches",
    `${branch.replace(/[^A-Za-z0-9._:-]/g, "-")}-${createHash("sha256").update(branch).digest("hex").slice(0, 12)}.json`,
  );

function expectRunAliasesRefused(dir: string, invoke: (...argv: string[]) => ReturnType<typeof ak>): void {
  const ticketPath = ticket(dir, "alias-proof");
  const opened = invoke("open", "--ticket", ticketPath);
  expect(opened.code).toBe(0);
  const run = opened.out[0]?.match(/^opened run (.+)$/)?.[1];
  if (run === undefined) throw new Error("Missing run id");
  for (const gate of ["build-checks", "review-full", "review-readiness"])
    expect(invoke("record", "--gate", gate).code).toBe(0);
  const id = "verification-alias";
  const failed = receipt(dir, run, ticketPath, { id, status: "failed", exit_status: 1 });
  expect(invoke("record", "--gate", "verify", "--receipt", failed).code).toBe(0);
  expect(invoke("check", "--evidence").err).toContain("evidence failed");
  const gateDir = join(defaultEvidenceDir(dir), run, "verify");
  const file = readdirSync(gateDir)[0];
  if (file === undefined) throw new Error("Missing verification record");
  const path = join(gateDir, file);
  const before = readFileSync(path, "utf8");
  const aliases = [run.replace("-", "+")];
  // Case aliases collide only on a case-insensitive filesystem.
  if (existsSync(join(defaultEvidenceDir(dir), run.toUpperCase(), "verify"))) aliases.push(run.toUpperCase());
  for (const alias of aliases) {
    const attempted = invoke("record", "--gate", "verify", "--run", alias);
    expect(attempted.code, alias).toBe(1);
    expect(attempted.err).toContain(`was recorded for run ${run}`);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(invoke("check", "--evidence").err).toContain("evidence failed");
  }
  const passed = receipt(dir, run, ticketPath, { id });
  expect(invoke("record", "--gate", "verify", "--receipt", passed).code).toBe(0);
  const checked = invoke("check", "--evidence");
  expect(checked.code).toBe(1);
  expect(checked.err).toContain("evidence unstable");
}

describe("ak lifecycle check, standalone", () => {
  test("run-id aliases cannot erase a recorded failure", () => {
    const dir = repo();
    expectRunAliasesRefused(dir, (...argv) => ak(dir, ...argv));
  });
  test("a described-green claim without execution evidence is refused", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "described-green");
    const run = openedRun(dir, ticketPath);
    record(dir, "build-checks", "review-full", "review-readiness");
    const claimed = receipt(dir, run, ticketPath, {
      notes: "The suite was green.",
      output_digest: undefined,
      artifacts: undefined,
    });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", claimed).code).toBe(0);
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("receipt must have required property 'output_digest'");
  });

  test("a verifier seat that is also the building seat is refused", () => {
    const dir = repo();
    const recipeHash = `sha256:${"a".repeat(64)}`;
    const ticketPath = ticket(dir, "self-verification", {
      acceptance_criteria: [{ id: "AC-1", text: "The service answers health requests.", surface: "backend" }],
      verification: [
        {
          id: "project-check",
          check: "Exercise the running service.",
          kind: "command",
          supports: ["AC-1"],
          recipe: { id: "service-runtime", hash: recipeHash },
          evidence_required: ["smoke-test"],
        },
      ],
    });
    const run = openedRun(dir, ticketPath);
    expect(
      ak(
        dir,
        "record",
        "--gate",
        "build-checks",
        "--class",
        "green",
        "--author-kind",
        "agent",
        "--host",
        "codex",
        "--seat-id",
        "build-1",
      ).code,
    ).toBe(0);
    record(dir, "review-full", "review-readiness");
    const sameSeat = receipt(dir, run, ticketPath, {
      created_by: { role: "verifier" },
      recipe: { id: "service-runtime", hash: recipeHash },
      evidence_kind: "smoke-test",
      verifier_seat: {
        id: "build-1",
        implementer_seat: "build-1",
        isolation: "runner-attested",
        attestation: { id: "seat-build-1", hash: `sha256:${"b".repeat(64)}` },
      },
    });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", sameSeat).code).toBe(0);
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain(
      "refused: receipt " +
        basename(sameSeat, ".json") +
        " was produced by implementer seat build-1; an independent verifier seat is required",
    );
  });

  test("a changed recipe digest is refused, and a host-unattested verifier only once the build gate records a seat", () => {
    for (const variant of ["changed-recipe", "host-unattested", "guided"] as const) {
      const dir = repo();
      const recipeHash = `sha256:${"1".repeat(64)}`;
      const ticketPath = ticket(dir, variant, {
        acceptance_criteria: [{ id: "AC-1", text: "The service answers health requests.", surface: "backend" }],
        verification: [
          {
            id: "project-check",
            check: "Exercise the running service.",
            kind: "command",
            supports: ["AC-1"],
            recipe: { id: "service-runtime", hash: recipeHash },
            evidence_required: ["smoke-test"],
          },
        ],
      });
      const run = openedRun(dir, ticketPath);
      const seatFlags =
        variant === "host-unattested"
          ? ["--class", "green", "--author-kind", "agent", "--host", "codex", "--seat-id", "build-1"]
          : [];
      expect(ak(dir, "record", "--gate", "build-checks", ...seatFlags).code).toBe(0);
      record(dir, "review-full", "review-readiness");
      const receiptPath = receipt(dir, run, ticketPath, {
        created_by: { role: "verifier" },
        recipe: {
          id: "service-runtime",
          hash: variant === "changed-recipe" ? `sha256:${"2".repeat(64)}` : recipeHash,
        },
        evidence_kind: "smoke-test",
        verifier_seat: {
          id: "verify-3",
          implementer_seat: "build-1",
          isolation: variant === "changed-recipe" ? "runner-attested" : "host-unattested",
          attestation: variant === "changed-recipe" ? { id: "seat-verify-3", hash: `sha256:${"3".repeat(64)}` } : null,
        },
      });
      expect(ak(dir, "record", "--gate", "verify", "--receipt", receiptPath).code).toBe(0);
      const checked = ak(dir, "check");
      if (variant === "guided") {
        expect(checked.code).toBe(0);
        expect(checked.err).toContain(
          `note: verifier seat verify-3 on receipt ${basename(receiptPath, ".json")} is host-unattested: worker-attested evidence, counted for guided ship only`,
        );
        expect(JSON.parse(ak(dir, "check", "--json").out.join("\n"))).toMatchObject({
          outcome: "allowed",
          trust: "worker-attested",
        });
        continue;
      }
      expect(checked.code).toBe(1);
      if (variant === "changed-recipe") {
        expect(checked.err).toContain("refused: evidence recipe-mismatch");
      } else {
        expect(checked.err).toContain(
          "refused: verifier seat verify-3 is host-unattested; autonomous ship requires a runner attestation",
        );
      }
    }
  });

  test("a generic passing log does not cover a required screenshot", () => {
    const dir = repo();
    const recipeHash = `sha256:${"c".repeat(64)}`;
    const ticketPath = ticket(dir, "missing-screenshot", {
      acceptance_criteria: [{ id: "AC-1", text: "The settings route renders.", surface: "frontend" }],
      verification: [
        {
          id: "project-check",
          check: "Drive the settings route.",
          kind: "probe",
          supports: ["AC-1"],
          recipe: { id: "settings-runtime", hash: recipeHash },
          evidence_required: ["rendered-screenshot"],
        },
      ],
    });
    const run = openedRun(dir, ticketPath);
    record(dir, "build-checks", "review-full", "review-readiness");
    const logOnly = receipt(dir, run, ticketPath, {
      created_by: { role: "verifier" },
      recipe: { id: "settings-runtime", hash: recipeHash },
      evidence_kind: "log",
      verifier_seat: {
        id: "verify-1",
        implementer_seat: "build-1",
        isolation: "runner-attested",
        attestation: { id: "seat-verify-1", hash: `sha256:${"d".repeat(64)}` },
      },
    });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", logOnly).code).toBe(0);
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain(
      `refused: criterion AC-1 requires frontend evidence rendered-screenshot, but no current receipt at`,
    );
  });

  test("surface evidence filed under a check that does not require it does not cover", () => {
    const dir = repo();
    const recipeHash = `sha256:${"4".repeat(64)}`;
    const ticketPath = ticket(dir, "borrowed-surface", {
      acceptance_criteria: [{ id: "AC-1", text: "The settings route renders.", surface: "frontend" }],
      verification: [
        { id: "project-check", check: "Run the unit tests.", kind: "command", supports: ["AC-1"] },
        {
          id: "runtime",
          check: "Drive the settings route.",
          kind: "probe",
          supports: ["AC-1"],
          recipe: { id: "settings-runtime", hash: recipeHash },
          evidence_required: ["rendered-screenshot"],
        },
      ],
    });
    const run = openedRun(dir, ticketPath);
    expect(
      ak(
        dir,
        "record",
        "--gate",
        "build-checks",
        "--class",
        "green",
        "--author-kind",
        "agent",
        "--host",
        "codex",
        "--seat-id",
        "build-1",
      ).code,
    ).toBe(0);
    record(dir, "review-full", "review-readiness");
    const borrowed = receipt(
      dir,
      run,
      ticketPath,
      {
        created_by: { role: "verifier" },
        recipe: { id: "settings-runtime", hash: `sha256:${"5".repeat(64)}` },
        evidence_kind: "rendered-screenshot",
        verifier_seat: { id: "build-1", implementer_seat: "other", isolation: "host-unattested", attestation: null },
      },
      [{ name: "settings.png", contents: "png\n", kind: "screenshot" }],
    );
    expect(ak(dir, "record", "--gate", "verify", "--receipt", borrowed).code).toBe(0);
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("refused: criterion AC-1 requires frontend evidence rendered-screenshot");
    expect(checked.err).toContain("was produced by implementer seat build-1");
  });

  test("a recorded implementer seat requires a runner-attested verifier seat on every receipt", () => {
    for (const variant of ["implementer", "verifier"] as const) {
      const dir = repo();
      const ticketPath = ticket(dir, `declared-independence-${variant}`);
      const run = openedRun(dir, ticketPath);
      expect(
        ak(
          dir,
          "record",
          "--gate",
          "build-checks",
          "--class",
          "green",
          "--author-kind",
          "agent",
          "--host",
          "codex",
          "--seat-id",
          "build-1",
        ).code,
      ).toBe(0);
      record(dir, "review-full", "review-readiness");
      const receiptPath = receipt(
        dir,
        run,
        ticketPath,
        variant === "implementer"
          ? { created_by: { role: "implementer" } }
          : {
              created_by: { role: "verifier" },
              verifier_seat: {
                id: "verify-8",
                implementer_seat: "build-1",
                isolation: "runner-attested",
                attestation: { id: "seat-verify-8", hash: `sha256:${"8".repeat(64)}` },
              },
            },
      );
      expect(ak(dir, "record", "--gate", "verify", "--receipt", receiptPath).code).toBe(0);
      const checked = ak(dir, "check");
      if (variant === "verifier") {
        expect(checked.code).toBe(0);
        continue;
      }
      expect(checked.code).toBe(1);
      expect(checked.err).toContain(
        `refused: receipt ${basename(receiptPath, ".json")} was created by implementer; an independent verifier seat is required`,
      );
      expect(checked.err).toContain("names no verifier seat");
    }
  });

  test("a build seat recorded at an earlier commit still requires a verifier seat after a flagless re-record", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "seat-survives-fix-round");
    const run = openedRun(dir, ticketPath);
    expect(
      ak(
        dir,
        "record",
        "--gate",
        "build-checks",
        "--class",
        "green",
        "--author-kind",
        "agent",
        "--host",
        "codex",
        "--seat-id",
        "build-1",
      ).code,
    ).toBe(0);
    git(dir, "add", "src/a.js");
    git(dir, "commit", "-q", "-m", "fix round");
    record(dir, "build-checks", "review-full", "review-readiness");
    const selfCheck = receipt(dir, run, ticketPath, { created_by: { role: "implementer" } });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", selfCheck).code).toBe(0);
    const refused = ak(dir, "check");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(
      `refused: receipt ${basename(selfCheck, ".json")} was created by implementer; an independent verifier seat is required`,
    );
    const sameSeat = receipt(dir, run, ticketPath, {
      created_by: { role: "verifier" },
      verifier_seat: {
        id: "build-1",
        implementer_seat: "other",
        isolation: "runner-attested",
        attestation: { id: "seat-build-1", hash: `sha256:${"9".repeat(64)}` },
      },
    });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", sameSeat).code).toBe(0);
    expect(ak(dir, "check").err).toContain(
      `refused: receipt ${basename(sameSeat, ".json")} was produced by implementer seat build-1`,
    );
  });

  test("a frontend criterion whose checks omit evidence_required is refused", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "frontend-without-kinds", {
      acceptance_criteria: [{ id: "AC-1", text: "The settings route renders.", surface: "frontend" }],
      verification: [{ id: "project-check", check: "Run the unit tests.", kind: "command", supports: ["AC-1"] }],
    });
    openedRun(dir, ticketPath);
    record(dir, "build-checks", "review-full", "review-readiness", "verify");
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain(
      "refused: criterion AC-1 declares frontend surface, but no named check requires an evidence kind for it",
    );
  });

  test("a verifier receipt carrying evidence under a recipe-less check covers its criterion", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "recipe-less", {
      acceptance_criteria: [{ id: "AC-1", text: "The parser accepts the input.", surface: "none" }],
      verification: [{ id: "project-check", check: "Run the unit tests.", kind: "command", supports: ["AC-1"] }],
    });
    const run = openedRun(dir, ticketPath);
    record(dir, "build-checks", "review-full", "review-readiness");
    const logged = receipt(dir, run, ticketPath, {
      created_by: { role: "verifier" },
      recipe: { id: "project-runtime", hash: `sha256:${"6".repeat(64)}` },
      evidence_kind: "log",
      verifier_seat: {
        id: "verify-6",
        implementer_seat: "build-1",
        isolation: "runner-attested",
        attestation: { id: "seat-verify-6", hash: `sha256:${"7".repeat(64)}` },
      },
    });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", logged).code).toBe(0);
    expect(ak(dir, "check").code).toBe(0);
  });

  test("every declared artifact is copied and re-hashed", () => {
    const dir = repo();
    const recipeHash = `sha256:${"e".repeat(64)}`;
    const ticketPath = ticket(dir, "trace-artifact", {
      acceptance_criteria: [{ id: "AC-1", text: "The request trace completes.", surface: "backend" }],
      verification: [
        {
          id: "project-check",
          check: "Trace the running request.",
          kind: "probe",
          supports: ["AC-1"],
          recipe: { id: "trace-runtime", hash: recipeHash },
          evidence_required: ["trace"],
        },
      ],
    });
    const run = openedRun(dir, ticketPath);
    record(dir, "build-checks", "review-full", "review-readiness");
    const traceContents = "trace event\n";
    const traced = receipt(
      dir,
      run,
      ticketPath,
      {
        created_by: { role: "verifier" },
        recipe: { id: "trace-runtime", hash: recipeHash },
        evidence_kind: "trace",
        verifier_seat: {
          id: "verify-2",
          implementer_seat: "build-1",
          isolation: "runner-attested",
          attestation: { id: "seat-verify-2", hash: `sha256:${"f".repeat(64)}` },
        },
      },
      [{ name: "request.trace", contents: traceContents, kind: "trace" }],
    );
    const traceDigest = `sha256:${createHash("sha256").update(traceContents).digest("hex")}`;
    expect(ak(dir, "record", "--gate", "verify", "--receipt", traced).code).toBe(0);
    expect(ak(dir, "check").code).toBe(0);
    const stored = join(defaultEvidenceDir(dir), run, "artifacts", traceDigest.replace(/^sha256:/, ""));
    writeFileSync(stored, "tampered\n");
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("evidence artifact-missing");
  });
  test("a gate record carries delegation class and implementer author kind plus host", () => {
    const dir = repo();
    const recorded = ak(
      dir,
      "record",
      "--gate",
      "build-checks",
      "--class",
      "yellow-agent",
      "--author-kind",
      "agent",
      "--host",
      "codex",
    );
    expect(recorded.code).toBe(0);
    const gateDir = join(defaultEvidenceDir(dir), "feature", "build-checks");
    const [recordFile] = readdirSync(gateDir);
    expect(recordFile).toBeDefined();
    if (recordFile === undefined) throw new Error("gate record was not written");
    const gate: unknown = JSON.parse(readFileSync(join(gateDir, recordFile), "utf8"));
    expect(gate).toMatchObject({
      class: "yellow-agent",
      implementer: { author_kind: "agent", host: "codex" },
    });
  });

  test("an unknown subcommand names the one it was probably meant to be", () => {
    const r = ak(repo(), "chek");
    expect(r.code).toBe(2);
    expect(r.err.split("\n")[0]).toBe("ak lifecycle: unknown subcommand 'chek'; did you mean check?");
  });

  test("a named run the store has never held is flagged as a likely typo, with the runs it does hold", () => {
    const dir = repo();
    expect(ak(dir, "record", "--gate", "build-checks").code).toBe(0);
    const typo = ak(dir, "check", "--run", "featuer");
    expect(typo.code).toBe(1);
    expect(typo.err).toContain(`note: in ${defaultEvidenceDir(dir)}, unknown run 'featuer'; did you mean feature?`);
    const known = ak(dir, "check", "--run", "feature");
    expect(known.code).toBe(1);
    expect(known.err).not.toContain("unknown run");
  });

  test("a --host outside the shipped adapters is refused before it can replace a readable record", () => {
    const dir = repo();
    const identity = ["--class", "green", "--author-kind", "agent"];
    expect(ak(dir, "record", "--gate", "build-checks", ...identity, "--host", "codex").code).toBe(0);
    const blank = ak(dir, "record", "--gate", "build-checks", ...identity, "--host=");
    expect(blank.code).toBe(2);
    expect(blank.err).toContain("--host must be one of claude-code, codex,");
    const model = ak(dir, "record", "--gate", "build-checks", ...identity, "--host", "sonnet-4");
    expect(model.code).toBe(2);
    expect(model.err).toContain("--host must be one of claude-code, codex,");
    expect(ak(dir, "record", "--gate", "build-checks", ...identity, "--host", "claude-code").code).toBe(0);
    expect(ak(dir, "record", "--gate", "build-checks", ...identity, "--host", "codex").code).toBe(0);
    const records = readRecords(defaultEvidenceDir(dir), "feature", "build-checks");
    expect(records.map((entry) => entry.implementer)).toEqual([{ author_kind: "agent", host: "codex" }]);
    const programmatic = recordGate({
      dir: defaultEvidenceDir(dir),
      run: "feature",
      gate: "build-checks",
      project: dir,
      implementer: { author_kind: "agent", host: "sonnet-4" },
    });
    expect(programmatic.ok).toBe(false);
    const gateDir = join(defaultEvidenceDir(dir), "feature", "build-checks");
    const [recordFile] = readdirSync(gateDir);
    if (recordFile === undefined) throw new Error("gate record was not written");
    const path = join(gateDir, recordFile);
    const written: unknown = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(
      path,
      JSON.stringify(Object.assign({}, written, { implementer: { author_kind: "agent", host: "sonnet-4" } })),
    );
    expect(readRecords(defaultEvidenceDir(dir), "feature", "build-checks")).toEqual([]);
  });

  test("re-recording a snapshot without the identity flags keeps its class and implementer", () => {
    const dir = repo();
    const identity = ["--class", "yellow-agent", "--author-kind", "agent", "--host", "codex"];
    expect(ak(dir, "record", "--gate", "build-checks", ...identity).code).toBe(0);
    expect(ak(dir, "record", "--gate", "build-checks").code).toBe(0);
    const records = readRecords(defaultEvidenceDir(dir), "feature", "build-checks");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      class: "yellow-agent",
      implementer: { author_kind: "agent", host: "codex" },
    });
  });

  test("a record whose implementer is null is skipped, not thrown on", () => {
    const dir = repo();
    expect(ak(dir, "record", "--gate", "build-checks").code).toBe(0);
    const gateDir = join(defaultEvidenceDir(dir), "feature", "build-checks");
    const [recordFile] = readdirSync(gateDir);
    if (recordFile === undefined) throw new Error("gate record was not written");
    const path = join(gateDir, recordFile);
    const written: unknown = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify(Object.assign({}, written, { implementer: null })));
    expect(readRecords(defaultEvidenceDir(dir), "feature", "build-checks")).toEqual([]);
  });

  test("a run with every phase's record for the head passes", () => {
    const dir = repo();
    record(dir, ...PRE_SHIP_GATES);
    const r = ak(dir, "check");
    expect(r.err).toContain("note: v1 marker, no evidence references: history, not proof");
    expect(r.code).toBe(0);
    expect(r.out[0]).toContain(`ok: run feature has current evidence for ${PRE_SHIP_GATES.join(", ")}`);
  });

  test("a v1 marker remains phase evidence but is never promoted to verification evidence", () => {
    const dir = repo();
    record(dir, ...PRE_SHIP_GATES);

    const compatible = ak(dir, "check");
    expect(compatible.code).toBe(0);
    expect(compatible.err).toContain("note: v1 marker, no evidence references: history, not proof");

    const strengthened = ak(dir, "check", "--evidence");
    expect(strengthened.code).toBe(1);
    expect(strengthened.err).toContain("refused: evidence unavailable");
  });

  test("a design report offered as the only verification evidence is refused", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "design-report-only");
    const run = openedRun(dir, ticketPath);
    record(dir, "build-checks", "review-full", "review-readiness");
    expect(ak(dir, "record", "--gate", "verify").code).toBe(0);
    const reportDir = mkdtempSync(join(tmpdir(), "ak-design-report-"));
    const reportPath = join(reportDir, "design-report.json");
    writeFileSync(
      reportPath,
      `${JSON.stringify({
        schema: "review",
        schema_version: 1,
        id: "design-report-1",
        mode: "full",
        verdict: "approved",
      })}\n`,
    );
    plant(dir, run, reportPath);
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("evidence design-report");
    expect(checked.err).toContain("design-review artifact, not a verifier receipt");
    expect(checked.err).not.toContain("evidence malformed");
  });

  test("a runtime verifier receipt covers the criterion that a design report cannot", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "evidenced-task");
    const opened = ak(dir, "open", "--ticket", ticketPath);
    const run = opened.out[0]!.replace(/^opened run /, "");
    record(dir, "build-checks", "review-full", "review-readiness");
    expect(ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticketPath)).code).toBe(0);

    const checked = ak(dir, "check", "--json");
    expect(checked.code).toBe(0);
    const decision = JSON.parse(checked.out.join("\n"));
    expect(decision).toMatchObject({
      run_id: run,
      transition: "ship",
      outcome: "allowed",
      trust: "worker-attested",
      reasons: [],
    });
    expect(readdirSync(join(defaultEvidenceDir(dir), run, "decisions"))).toHaveLength(1);
  });

  test("an opened task's current marker without receipts is refused", () => {
    const dir = repo();
    const run = open(dir, "missing-evidence");
    record(dir, "build-checks", "review-full", "review-readiness");
    expect(ak(dir, "record", "--gate", "verify").code).toBe(0);
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("refused: evidence missing");
    expect(run).toMatch(/^feature-[0-9a-f]{12}$/);
  });

  test("ship-preflight is refused without a receipt for the exact head, and records nothing", () => {
    const dir = repo();
    const run = open(dir, "ship-missing-evidence");
    record(dir, "build-checks", "review-full", "review-readiness");
    expect(ak(dir, "record", "--gate", "verify").code).toBe(0);
    const shipped = ak(dir, "record", "--gate", "ship-preflight");
    expect(shipped.code).toBe(1);
    expect(shipped.err).toContain("refused: evidence missing");
    expect(shipped.err).toContain("AC-1 has no passed evidence at this head");
    expect(readRecords(defaultEvidenceDir(dir), run, "ship-preflight")).toEqual([]);
    record(dir, "verify");
    expect(ak(dir, "record", "--gate", "ship-preflight").code).toBe(0);
  });

  test("a forged binding_run_id does not skip the ship-preflight re-check", () => {
    const dir = repo();
    const run = open(dir, "ship-forged-parent");
    const evidence = defaultEvidenceDir(dir);
    const runPath = join(evidence, "runs", run, "run.json");
    const parsed: unknown = JSON.parse(readFileSync(runPath, "utf8"));
    if (!asJsonObject(parsed)) throw new Error("run.json is not an object");
    parsed.binding_run_id = "forged-parent";
    parsed.binding_evidence_location = evidence;
    writeFileSync(runPath, `${JSON.stringify(parsed, null, 2)}\n`);
    const charterPath = join(dir, "forged-charter.json");
    writeFileSync(charterPath, `${JSON.stringify({ schema: "charter", run_id: "forged-parent" })}\n`);
    writeFileSync(
      join(evidence, "..", "forged-parent.json"),
      `${JSON.stringify({
        id: "forged-parent",
        charter_path: charterPath,
        charter_hash: `sha256:${"a".repeat(64)}`,
        charter: { run_id: "forged-parent" },
        start_authority: { covers: "autopilot.start" },
        implementer: "forged",
        excluded_actors: [],
        revision: git(dir, "rev-parse", "HEAD"),
        diff_hash: `sha256:${"b".repeat(64)}`,
        created_at: "2026-10-01T00:00:00Z",
        run_state: "building",
        cards: {},
        evidence: {},
        decisions: [],
        budget_consumption: {},
        effects: {},
        events: {},
        open_escalation: null,
        behavior: { mode: "on", required_checks: [] },
      })}\n`,
    );
    const shipped = ak(dir, "record", "--gate", "ship-preflight");
    expect(shipped.code).toBe(1);
    expect(shipped.err).toContain("has no current evidence");
    expect(readRecords(evidence, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight is refused when the only receipt is bound to another head", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "ship-stale-evidence");
    const run = openedRun(dir, ticketPath);
    record(dir, "build-checks", "review-full", "review-readiness");
    expect(ak(dir, "record", "--gate", "verify").code).toBe(0);
    const stale = receipt(dir, run, ticketPath, {
      source_revision: { repo: "demo", revision: "f".repeat(40), diff_hash: `sha256:${"0".repeat(64)}` },
    });
    plant(dir, run, stale);
    const shipped = ak(dir, "record", "--gate", "ship-preflight");
    expect(shipped.code).toBe(1);
    expect(shipped.err).toContain("refused: evidence wrong-revision");
    expect(shipped.err).toContain(basename(stale, ".json"));
    expect(readRecords(defaultEvidenceDir(dir), run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight is refused when the ticket declares criteria but no named verification", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "ship-half-declared", {
      acceptance_criteria: [{ id: "AC-1", text: "The behavior is verified.", surface: "none" }],
      verification: [],
    });
    const run = openedRun(dir, ticketPath);
    record(dir, "build-checks", "review-full", "review-readiness");
    expect(ak(dir, "record", "--gate", "verify").code).toBe(0);
    const shipped = ak(dir, "record", "--gate", "ship-preflight");
    expect(shipped.code).toBe(1);
    expect(shipped.err).toContain("has no acceptance criteria or named verification");
    expect(readRecords(defaultEvidenceDir(dir), run, "ship-preflight")).toEqual([]);
  });

  test("a wrong-task receipt is refused by name", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "wrong-task");
    const run = ak(dir, "open", "--ticket", ticketPath).out[0]!.replace(/^opened run /, "");
    record(dir, "build-checks", "review-full", "review-readiness");
    const extra = { ticket: { id: "another-task", schema: "ticket", hash: `sha256:${"f".repeat(64)}` } };
    expect(ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticketPath, extra)).code).toBe(0);
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("refused: evidence wrong-task");
    expect(checked.err).not.toContain("evidence unstable");
  });

  test("a receipt bound to another revision is not recorded, and one referenced by hand is refused by name", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "wrong-revision");
    const run = ak(dir, "open", "--ticket", ticketPath).out[0]!.replace(/^opened run /, "");
    record(dir, "build-checks", "review-full", "review-readiness");
    const snapshot = takeSnapshot(dir) as Exclude<ReturnType<typeof takeSnapshot>, string>;
    const stale = receipt(dir, run, ticketPath, { source_revision: { ...snapshot, revision: "f".repeat(40) } });
    const recorded = ak(dir, "record", "--gate", "verify", "--receipt", stale);
    expect(recorded.code).toBe(0);
    expect(recorded.err).toContain(stale);
    expect(recorded.err).toContain("f".repeat(40));
    const unevidenced = ak(dir, "check");
    expect(unevidenced.code).toBe(1);
    expect(unevidenced.err).toContain("refused: evidence missing");

    plant(dir, run, stale);
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("refused: evidence wrong-revision");
  });

  test("a failed receipt left from the previous head does not refuse the next head", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "leftover-failure");
    const run = ak(dir, "open", "--ticket", ticketPath).out[0]!.replace(/^opened run /, "");
    const leftover = receipt(dir, run, ticketPath, { status: "failed", exit_status: 1 });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", leftover).code).toBe(0);
    const before = git(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "src/a.js"), "export const a = 21;\n");
    git(dir, "commit", "-qam", "fix");

    record(dir, "build-checks", "review-full", "review-readiness");
    const recorded = ak(
      dir,
      "record",
      "--gate",
      "verify",
      "--receipt",
      leftover,
      "--receipt",
      receipt(dir, run, ticketPath),
    );
    expect(recorded.code).toBe(0);
    expect(recorded.err).toContain(leftover);
    expect(recorded.err).toContain(before);
    const checked = ak(dir, "check", "--json");
    expect(checked.code).toBe(0);
    expect(JSON.parse(checked.out.join("\n"))).toMatchObject({ outcome: "allowed", reasons: [] });
  });

  test("a failed receipt bound to the new head still refuses there after a later passing re-record", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "failure-at-new-head");
    const run = ak(dir, "open", "--ticket", ticketPath).out[0]!.replace(/^opened run /, "");
    writeFileSync(join(dir, "src/a.js"), "export const a = 22;\n");
    git(dir, "commit", "-qam", "next head");
    record(dir, "build-checks", "review-full", "review-readiness");
    const id = "verification-new-head";
    expect(
      ak(
        dir,
        "record",
        "--gate",
        "verify",
        "--receipt",
        receipt(dir, run, ticketPath, { id, status: "failed", exit_status: 1 }),
      ).code,
    ).toBe(0);
    expect(ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticketPath, { id })).code).toBe(0);
    expect(ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticketPath)).code).toBe(0);
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("refused: evidence unstable: AC-1 has both failed and passed evidence at this head");
  });

  test("a zero-exit failure is failed evidence for its criterion", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "zero-exit");
    const run = ak(dir, "open", "--ticket", ticketPath).out[0]!.replace(/^opened run /, "");
    record(dir, "build-checks", "review-full", "review-readiness");
    const failed = receipt(dir, run, ticketPath, {
      status: "failed",
      exit_status: 0,
      exit_disagreement: { verdict_from: "output", output_reports: "2 fail" },
    });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", failed).code).toBe(0);
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("refused: evidence failed: AC-1 has failed evidence at this head");
  });

  test("one-byte edits to a stored receipt or output are refused", () => {
    for (const target of ["receipt", "output"] as const) {
      const dir = repo();
      const ticketPath = ticket(dir, `tampered-${target}`);
      const run = ak(dir, "open", "--ticket", ticketPath).out[0]!.replace(/^opened run /, "");
      record(dir, "build-checks", "review-full", "review-readiness");
      const receiptPath = receipt(dir, run, ticketPath);
      const receiptDoc = JSON.parse(readFileSync(receiptPath, "utf8"));
      expect(ak(dir, "record", "--gate", "verify", "--receipt", receiptPath).code).toBe(0);
      const gateDir = join(defaultEvidenceDir(dir), run, "verify");
      const gateRecord = JSON.parse(readFileSync(join(gateDir, readdirSync(gateDir)[0]!), "utf8"));
      const hash = target === "receipt" ? gateRecord.evidence[0].hash : receiptDoc.output_digest;
      const stored = join(defaultEvidenceDir(dir), run, "artifacts", hash.replace(/^sha256:/, ""));
      writeFileSync(stored, Buffer.concat([readFileSync(stored), Buffer.from("x")]));
      const checked = ak(dir, "check");
      expect(checked.code).toBe(1);
      expect(checked.err).toContain(target === "receipt" ? "evidence digest-mismatch" : "evidence output-missing");

      expect(ak(dir, "record", "--gate", "verify", "--receipt", receiptPath).code).toBe(0);
      expect(ak(dir, "check").code).toBe(0);
    }
  });

  test("a receipt for a check that did not run neither counts nor refuses beside passed evidence", () => {
    for (const status of ["not-run", "not-applicable"] as const) {
      const dir = repo();
      const ticketPath = ticket(dir, `unrun-${status}`);
      const run = ak(dir, "open", "--ticket", ticketPath).out[0]!.replace(/^opened run /, "");
      record(dir, "build-checks", "review-full", "review-readiness");
      const unrun = receipt(dir, run, ticketPath, {
        status,
        reason: "the check does not apply to this change",
        exit_status: undefined,
        output_digest: undefined,
        artifacts: undefined,
      });
      expect(ak(dir, "record", "--gate", "verify", "--receipt", unrun).code).toBe(0);

      const alone = ak(dir, "check");
      expect(alone.code).toBe(1);
      expect(alone.err).toContain("refused: evidence uncovered: AC-1 has no passed evidence at this head");
      expect(alone.err).not.toContain("output-missing");

      expect(ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticketPath)).code).toBe(0);
      const checked = ak(dir, "check", "--json");
      expect(checked.code).toBe(0);
      expect(JSON.parse(checked.out.join("\n"))).toMatchObject({ outcome: "allowed", reasons: [] });
    }
  });

  test("a ticket ref binds by id and artifact hash, with or without a schema, and never another schema", () => {
    for (const [schema, code] of [
      [undefined, 0],
      ["charter", 1],
    ] as const) {
      const dir = repo();
      const ticketPath = ticket(dir, `ticket-ref-${schema ?? "bare"}`);
      const run = ak(dir, "open", "--ticket", ticketPath).out[0]!.replace(/^opened run /, "");
      record(dir, "build-checks", "review-full", "review-readiness");
      const ref = JSON.parse(readFileSync(receipt(dir, run, ticketPath), "utf8")).ticket;
      const bound = receipt(dir, run, ticketPath, { ticket: { id: ref.id, hash: ref.hash, schema } });
      expect(ak(dir, "record", "--gate", "verify", "--receipt", bound).code).toBe(0);
      const checked = ak(dir, "check");
      expect(checked.code).toBe(code);
      if (code === 1) expect(checked.err).toContain("refused: evidence wrong-task");
    }
  });

  test("record refuses a receipt whose output log is not among its artifacts", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "unlisted-log");
    const run = ak(dir, "open", "--ticket", ticketPath).out[0]!.replace(/^opened run /, "");
    const unlisted = receipt(dir, run, ticketPath, { artifacts: undefined });
    const refused = ak(dir, "record", "--gate", "verify", "--receipt", unlisted);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(unlisted);
    expect(refused.err).toContain(JSON.parse(readFileSync(unlisted, "utf8")).output_digest);
    expect(existsSync(join(defaultEvidenceDir(dir), run, "verify"))).toBe(false);
  });

  test("a corrected receipt re-recorded under the same id replaces the defective one at this head", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "corrected-receipt");
    const run = ak(dir, "open", "--ticket", ticketPath).out[0]!.replace(/^opened run /, "");
    record(dir, "build-checks", "review-full", "review-readiness");
    const id = "verification-corrected";
    expect(
      ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticketPath, { id, check: undefined })).code,
    ).toBe(0);
    const defective = ak(dir, "check");
    expect(defective.code).toBe(1);
    expect(defective.err).toContain("refused: evidence unknown-check");

    expect(ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticketPath, { id })).code).toBe(0);
    expect(ak(dir, "check").code).toBe(0);
  });

  test("a failed receipt stays refused after a passing receipt is re-recorded under its id", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "sticky-failure");
    const run = ak(dir, "open", "--ticket", ticketPath).out[0]!.replace(/^opened run /, "");
    record(dir, "build-checks", "review-full", "review-readiness");
    const id = "verification-sticky";
    expect(
      ak(
        dir,
        "record",
        "--gate",
        "verify",
        "--receipt",
        receipt(dir, run, ticketPath, { id, status: "failed", exit_status: 1 }),
      ).code,
    ).toBe(0);
    expect(ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticketPath, { id })).code).toBe(0);
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("refused: evidence unstable: AC-1 has both failed and passed evidence at this head");
  });

  const environment = { id: "test", isolated: true, secrets_policy: "none" };
  const reference = { id: "reference-1", hash: `sha256:${"a".repeat(64)}`, schema: null };
  const schemaOnlyFailures: [string, NonNullable<Parameters<typeof receipt>[3]>][] = [
    ["project.repo", { project: { id: "demo", repo: null } }],
    ["created_by.skill", { created_by: { role: "runner", skill: null } }],
    ["created_by.operation", { created_by: { role: "runner", operation: 7 } }],
    ["command.cwd type", { command: { argv: ["bun", "test"], cwd: null } }],
    ["absolute command.cwd", { command: { argv: ["bun", "test"], cwd: "/outside" } }],
    ["command.started_at", { command: { argv: ["bun", "test"], started_at: null } }],
    ["command.duration_ms", { command: { argv: ["bun", "test"], duration_ms: "1" } }],
    ["created_at without an offset", { created_at: "2026-09-29T00:00:00" }],
    ["output_excerpt", { output_excerpt: null }],
    ["environment.image_digest", { environment: { ...environment, image_digest: null } }],
    ["environment.toolchain", { environment: { ...environment, toolchain: null } }],
    ["toolchain entry", { environment: { ...environment, toolchain: [null] } }],
    ["toolchain name", { environment: { ...environment, toolchain: [{ name: null, version: "1" }] } }],
    ["toolchain version", { environment: { ...environment, toolchain: [{ name: "bun", version: null }] } }],
    ["environment.config_digest", { environment: { ...environment, config_digest: 7 } }],
    ["ticket.schema", { ticket: { ...reference, id: "sticky-malformed" } }],
    ["finding.schema", { finding: reference }],
    ["edited_locations with none listed", { edited_locations: [] }],
    ["edited_locations without a revision", { edited_locations: [{ path: "src/a.js" }] }],
    ["recipe.schema", { recipe: reference }],
    ["notes", { notes: null }],
    ["probe.observed", { probe: { name: "health", target: "service", observed: 7 } }],
    ["weakened_checks", { weakened_checks: null }],
    ["weakened_checks entry", { weakened_checks: [null] }],
    ["weakened_checks what", { weakened_checks: [{ what: null, detail: "Changed", decision: reference }] }],
    ["weakened_checks detail", { weakened_checks: [{ what: "threshold-lowered", detail: null, decision: reference }] }],
    [
      "weakened_checks decision",
      { weakened_checks: [{ what: "threshold-lowered", detail: "Changed", decision: null }] },
    ],
    [
      "weakened_checks decision.schema",
      { weakened_checks: [{ what: "threshold-lowered", detail: "Changed", decision: reference }] },
    ],
    [
      "weakened_checks decision.id",
      {
        weakened_checks: [
          { what: "threshold-lowered", detail: "Changed", decision: { ...reference, schema: "decision", id: null } },
        ],
      },
    ],
    [
      "weakened_checks decision.hash",
      {
        weakened_checks: [
          { what: "threshold-lowered", detail: "Changed", decision: { ...reference, schema: "decision", hash: null } },
        ],
      },
    ],
  ];
  for (const [name, extra] of schemaOnlyFailures) {
    test(`a schema-invalid failed receipt stays sticky after replacement: ${name}`, () => {
      const dir = repo();
      const ticketPath = ticket(dir, "sticky-malformed");
      const run = openedRun(dir, ticketPath);
      record(dir, "build-checks", "review-full", "review-readiness");
      const id = "verification-sticky-malformed";
      const failed = receipt(dir, run, ticketPath, { id, status: "failed", exit_status: 1, ...extra });
      expect(ak(dir, "record", "--gate", "verify", "--receipt", failed).code).toBe(0);
      expect(ak(dir, "check", "--evidence").err).toContain("evidence malformed");
      expect(ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticketPath, { id })).code).toBe(0);
      const checked = ak(dir, "check", "--evidence");
      expect(checked.code).toBe(1);
      expect(checked.err).toContain("evidence malformed");
    });
  }
  test.each(["canonical", "file-bytes"] as const)(
    "a new receipt corrects a failed receipt by its %s hash without changing the original",
    (hashDomain) => {
      const dir = repo();
      const ticketPath = ticket(dir, "corrected-failure");
      const run = openedRun(dir, ticketPath);
      record(dir, "build-checks", "review-full", "review-readiness");
      const original = receipt(dir, run, ticketPath, {
        id: "verification-original",
        status: "failed",
        exit_status: 1,
        approvals: [
          { artifact_hash: `sha256:${"a".repeat(64)}`, by: "human", authority: "explicit", at: "2026-09-29T00:00:00Z" },
        ],
      });
      const originalBytes = readFileSync(original);
      const originalHash = `sha256:${createHash("sha256").update(originalBytes).digest("hex")}`;
      const canonicalHash = artifactHash(JSON.parse(originalBytes.toString()));
      expect(canonicalHash).not.toBe(originalHash);
      expect(ak(dir, "record", "--gate", "verify", "--receipt", original).code).toBe(0);

      const corrected = receipt(dir, run, ticketPath, {
        id: "verification-corrected",
        supersedes: { id: "verification-original", hash: hashDomain === "canonical" ? canonicalHash : originalHash },
      });
      expect(ak(dir, "record", "--gate", "verify", "--receipt", corrected).code).toBe(0);
      const stored = readFileSync(join(defaultEvidenceDir(dir), run, "artifacts", originalHash.slice(7)));
      expect(stored).toEqual(originalBytes);
      expect(`sha256:${createHash("sha256").update(stored).digest("hex")}`).toBe(originalHash);
      const checked = ak(dir, "check", "--evidence", "--json");
      expect(checked.code, checked.err || checked.out.join("\n")).toBe(0);
      expect(JSON.parse(checked.out.join("\n"))).toMatchObject({
        outcome: "allowed",
        inputs: { evidence: [{ id: "verification-original", hash: originalHash }, { id: "verification-corrected" }] },
      });
    },
  );

  test("a correction naming a different hash leaves the failed receipt effective", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "wrong-correction-hash");
    const run = openedRun(dir, ticketPath);
    record(dir, "build-checks", "review-full", "review-readiness");
    expect(
      ak(
        dir,
        "record",
        "--gate",
        "verify",
        "--receipt",
        receipt(dir, run, ticketPath, { id: "verification-original", status: "failed", exit_status: 1 }),
      ).code,
    ).toBe(0);
    expect(
      ak(
        dir,
        "record",
        "--gate",
        "verify",
        "--receipt",
        receipt(dir, run, ticketPath, {
          id: "verification-corrected",
          supersedes: { id: "verification-original", hash: `sha256:${"f".repeat(64)}` },
        }),
      ).code,
    ).toBe(0);
    expect(ak(dir, "check").err).toContain("refused: evidence unstable: AC-1 has both failed and passed evidence");
  });

  test("a correction from a different check leaves the failed receipt effective", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "cross-check-correction", {
      acceptance_criteria: [
        { id: "AC-1", text: "The behavior is verified.", surface: "none" },
        { id: "AC-2", text: "The code is linted.", surface: "none" },
      ],
      verification: [
        { id: "project-check", check: "Run the project check.", kind: "command", supports: ["AC-1"] },
        { id: "lint-check", check: "Run the linter.", kind: "command", supports: ["AC-2"] },
      ],
    });
    const run = openedRun(dir, ticketPath);
    record(dir, "build-checks", "review-full", "review-readiness");
    const original = receipt(dir, run, ticketPath, { id: "verification-original", status: "failed", exit_status: 1 });
    const originalHash = `sha256:${createHash("sha256").update(readFileSync(original)).digest("hex")}`;
    expect(ak(dir, "record", "--gate", "verify", "--receipt", original).code).toBe(0);
    const correction = receipt(dir, run, ticketPath, {
      id: "verification-lint",
      check: "lint-check",
      supports: ["AC-2"],
      supersedes: { id: "verification-original", hash: originalHash },
    });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", correction).code).toBe(0);
    expect(ak(dir, "check").err).toContain("refused: evidence failed: AC-1 has failed evidence");
  });

  test("a correction covering fewer criteria leaves the failed receipt effective", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "partial-correction", {
      acceptance_criteria: [
        { id: "AC-1", text: "The behavior is verified.", surface: "none" },
        { id: "AC-2", text: "The other behavior is verified.", surface: "none" },
      ],
      verification: [
        { id: "project-check", check: "Run the project check.", kind: "command", supports: ["AC-1", "AC-2"] },
      ],
    });
    const run = openedRun(dir, ticketPath);
    record(dir, "build-checks", "review-full", "review-readiness");
    const original = receipt(dir, run, ticketPath, {
      id: "verification-original",
      status: "failed",
      exit_status: 1,
      supports: ["AC-1", "AC-2"],
    });
    const originalHash = `sha256:${createHash("sha256").update(readFileSync(original)).digest("hex")}`;
    expect(ak(dir, "record", "--gate", "verify", "--receipt", original).code).toBe(0);
    const correction = receipt(dir, run, ticketPath, {
      id: "verification-partial",
      supersedes: { id: "verification-original", hash: originalHash },
    });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", correction).code).toBe(0);
    expect(ak(dir, "check").err).toContain("AC-2 has failed evidence");
  });

  test("a later pass never overwrites a failure for the same criterion and head", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "unstable-check");
    const run = ak(dir, "open", "--ticket", ticketPath).out[0]!.replace(/^opened run /, "");
    record(dir, "build-checks", "review-full", "review-readiness");
    const failed = receipt(dir, run, ticketPath, { status: "failed", exit_status: 1 });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", failed).code).toBe(0);
    expect(ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticketPath)).code).toBe(0);
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("refused: evidence unstable: AC-1 has both failed and passed evidence at this head");
  });

  for (const missing of PRE_SHIP_GATES) {
    test(`refuses when ${missing} left no record`, () => {
      const dir = repo();
      record(dir, ...PRE_SHIP_GATES.filter((g) => g !== missing));
      const r = ak(dir, "check");
      expect(r.code).toBe(1);
      expect(r.err).toContain(`refused: gate ${missing} has no current evidence`);
      for (const other of PRE_SHIP_GATES.filter((g) => g !== missing)) expect(r.err).not.toContain(`gate ${other} `);
    });
  }

  test("a record for an earlier state of the tree is stale", () => {
    const dir = repo();
    record(dir, ...PRE_SHIP_GATES);
    writeFileSync(join(dir, "src/a.js"), "export const a = 3;\n");
    const r = ak(dir, "check");
    expect(r.code).toBe(1);
    expect(r.err).toContain("refused: gate verify has no current evidence (the latest record is for");
    expect(r.err).toContain("refused: gate review-readiness has no current evidence");
    // build-checks and review-full were on this revision, which is still the head's.
    expect(r.err).not.toContain("gate build-checks");
  });

  test("refusal messages name the latest record by recorded time", () => {
    const dir = repo();
    record(dir, "verify", "review-full");
    writeFileSync(join(dir, "src/a.js"), "export const a = 3;\n");
    record(dir, "verify", "review-full");

    const latest: Partial<Record<Gate, GateRecord>> = {};
    for (const gate of ["verify", "review-full"] as const) {
      const evidence = join(defaultEvidenceDir(dir), "feature", gate);
      const files = readdirSync(evidence)
        .filter((name) => name.endsWith(".json"))
        .toSorted();
      expect(files).toHaveLength(2);
      for (const [index, file] of files.entries()) {
        const path = join(evidence, file);
        const gateRecord = JSON.parse(readFileSync(path, "utf8")) as GateRecord;
        gateRecord.recorded_at = index === 0 ? "2026-01-02T00:00:00.000Z" : "2026-01-01T00:00:00.000Z";
        writeFileSync(path, `${JSON.stringify(gateRecord, null, 2)}\n`);
        if (index === 0) latest[gate] = gateRecord;
      }
    }

    writeFileSync(join(dir, "src/a.js"), "export const a = 4;\n");
    const r = ak(dir, "check", "--gates", "verify,review-full");
    expect(r.code).toBe(1);
    for (const gate of ["verify", "review-full"] as const) {
      const snapshot = latest[gate]!.snapshot;
      const named = `${snapshot.revision.slice(0, 12)}/${snapshot.diff_hash.replace(/^sha256:/, "").slice(0, 12)}`;
      expect(r.err).toContain(
        gate === "verify" ? `the latest record is for ${named}` : `the full review is for ${named}`,
      );
    }
  });

  test("a record without a recorded time is ignored, not trusted and not fatal", () => {
    const dir = repo();
    record(dir, ...PRE_SHIP_GATES);
    const evidence = join(defaultEvidenceDir(dir), "feature", "verify");
    const [file] = readdirSync(evidence).filter((name) => name.endsWith(".json"));
    const good = JSON.parse(readFileSync(join(evidence, file!), "utf8")) as Partial<GateRecord>;
    delete good.recorded_at;
    writeFileSync(join(evidence, "zz-foreign.json"), `${JSON.stringify(good, null, 2)}\n`);
    expect(ak(dir, "check").code).toBe(0);

    writeFileSync(join(evidence, file!), `${JSON.stringify(good, null, 2)}\n`);
    const r = ak(dir, "check");
    expect(r.code).toBe(1);
    expect(r.err).toContain("refused: gate verify has no current evidence (no record for run feature");
  });

  test("a full review at H1 plus a delta review after a fix at H2 passes without another full review", () => {
    const dir = repo();
    const run = open(dir, "fix-cycle");
    record(dir, "build-checks", "verify", "review-full");
    git(dir, "commit", "-qam", "build");
    writeFileSync(join(dir, "src/a.js"), "export const a = 4;\n"); // the fix for a review finding
    record(dir, "verify", "review-readiness");
    expect(ak(dir, "check").err).toContain("refused: gate review-full has no current evidence (the full review is for");
    record(dir, "review-delta");
    const checked = ak(dir, "check");
    expect(checked.code).toBe(0);
    expect(checked.out[0]).toContain(`ok: run ${run}`);
    expect(
      readdirSync(join(defaultEvidenceDir(dir), run, "review-full")).filter((name) => name.endsWith(".json")),
    ).toHaveLength(1);
  });

  test("build-checks from another line of history does not count", () => {
    const dir = repo();
    git(dir, "commit", "-qam", "elsewhere");
    record(dir, "build-checks");
    git(dir, "reset", "-q", "--hard", "main"); // the built commit is no longer in this branch's history
    writeFileSync(join(dir, "src/a.js"), "export const a = 5;\n");
    record(dir, "verify", "review-full", "review-readiness");
    const r = ak(dir, "check");
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      "refused: gate build-checks has no current evidence (every record is for a revision that is not an ancestor",
    );
  });

  test("a branch name reused after its run was merged does not inherit that run's records", () => {
    const dir = repo();
    record(dir, "build-checks");
    git(dir, "commit", "-qam", "build");
    record(dir, ...PRE_SHIP_GATES);
    expect(ak(dir, "check").code).toBe(0);
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--no-ff", "-m", "merge feature", "feature");
    git(dir, "checkout", "-q", "feature");
    git(dir, "merge", "-q", "--ff-only", "main");
    writeFileSync(join(dir, "src/a.js"), "export const a = 6;\n"); // new work that skips super-build
    record(dir, "verify", "review-delta", "review-readiness");
    const r = ak(dir, "check");
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      "refused: gate build-checks has no current evidence (every record is for a revision that is not an ancestor",
    );
    expect(r.err).toContain("since it left main at");
    expect(r.err).toContain("refused: gate review-full has no current evidence");
  });

  test("the v1 branch run warns when a squash reuse inherits records", () => {
    const dir = repo();
    record(dir, "build-checks");
    git(dir, "commit", "-qam", "task one");
    record(dir, ...PRE_SHIP_GATES);
    expect(ak(dir, "check").code).toBe(0);

    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--squash", "feature");
    git(dir, "commit", "-qm", "squash task one");
    git(dir, "checkout", "-q", "feature");
    git(dir, "merge", "-q", "--no-edit", "main");
    writeFileSync(join(dir, "src/a.js"), "export const a = 7;\n");
    record(dir, "verify", "review-delta", "review-readiness");

    const inherited = ak(dir, "check");
    expect(inherited.code).toBe(0);
    expect(inherited.err).toContain(
      "note: build-checks for run feature was recorded before this branch last took main (",
    );
    expect(inherited.err).toContain("if this branch was reused for a new task, open a new run");
  });

  test("on a clone, the note and the refusal name the default branch, not the remote HEAD ref", () => {
    const seed = makeTree({ "src/a.js": "export const a = 1;\n" });
    git(seed, "init", "-q", "-b", "main");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "init");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ak-gate-clone-")));
    git(root, "clone", "-q", "--bare", seed, "origin.git");
    git(root, "clone", "-q", "origin.git", "work");
    const dir = join(root, "work");
    git(dir, "checkout", "-q", "-b", "feature");
    writeFileSync(join(dir, "src/a.js"), "export const a = 2;\n");
    record(dir, "build-checks");
    git(dir, "commit", "-qam", "task one");
    record(dir, ...PRE_SHIP_GATES);

    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--squash", "feature");
    git(dir, "commit", "-qm", "squash task one");
    git(dir, "push", "-q", "origin", "main");
    git(dir, "checkout", "-q", "feature");
    git(dir, "merge", "-q", "--no-edit", "origin/main");
    writeFileSync(join(dir, "src/a.js"), "export const a = 7;\n");
    record(dir, "verify", "review-delta", "review-readiness");

    const inherited = ak(dir, "check");
    expect(inherited.code).toBe(0);
    expect(inherited.err).toContain(
      "note: build-checks for run feature was recorded before this branch last took main (",
    );

    git(dir, "reset", "-q", "--hard", "origin/main");
    writeFileSync(join(dir, "src/a.js"), "export const a = 8;\n");
    record(dir, "verify", "review-delta", "review-readiness");
    const refused = ak(dir, "check");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("since it left main at");
    expect(refused.err).not.toContain("refs/remotes/origin/HEAD");
  });

  test("an explicit fresh run inherits no records", () => {
    const dir = repo();
    record(dir, ...PRE_SHIP_GATES);
    const freshRun = ak(dir, "check", "--run", "task-2");
    expect(freshRun.code).toBe(1);
    for (const gate of PRE_SHIP_GATES) {
      expect(freshRun.err).toContain(`refused: gate ${gate} has no current evidence (no record for run task-2`);
    }
  });

  test("a fresh follow-up run must record and check its own build-checks", () => {
    const dir = repo();
    open(dir, "first-task");
    record(dir, ...PRE_SHIP_GATES);
    const followUp = open(dir, "follow-up");
    record(dir, "verify", "review-full", "review-readiness");
    const omitted = ak(dir, "check", "--evidence", "--gates", "verify,review-full,review-delta,review-readiness");
    expect(omitted.code).toBe(1);
    expect(omitted.err).toContain("ship decision did not check required gate build-checks");
    const missing = ak(dir, "check", "--evidence");
    expect(missing.code).toBe(1);
    expect(missing.err).toContain(`gate build-checks has no current evidence (no record for run ${followUp}`);
    record(dir, "build-checks");
    expect(ak(dir, "check", "--evidence").code).toBe(0);
    expect(ak(dir, "check", "--evidence", "--gates", "verify,review-full,review-delta,review-readiness").err).toContain(
      "ship decision did not check required gate build-checks",
    );
  });

  test("a closed strengthened run rejects squash reuse and a newly opened run sees none of its records", () => {
    const dir = repo();
    const first = open(dir, "task-1");
    record(dir, ...PRE_SHIP_GATES, "ship-preflight");
    const closed = JSON.parse(readFileSync(join(defaultEvidenceDir(dir), "runs", first, "run.json"), "utf8"));
    expect(closed.closed_at).toEqual(expect.any(String));
    expect(ak(dir, "record", "--gate", "verify").err).toContain("run closed; open a new run");

    git(dir, "add", "task-1.json");
    git(dir, "commit", "-qm", "task one");
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--squash", "feature");
    git(dir, "commit", "-qm", "squash task one");
    git(dir, "checkout", "-q", "feature");
    git(dir, "merge", "-q", "--no-edit", "main");
    writeFileSync(join(dir, "src/a.js"), "export const a = 8;\n");
    expect(ak(dir, "record", "--gate", "verify").err).toContain("run closed; open a new run");

    const second = open(dir, "task-2");
    expect(second).not.toBe(first);
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain(`gate build-checks has no current evidence (no record for run ${second}`);
    expect(checked.err).toContain(`gate review-full has no current evidence (no record for run ${second}`);
  });

  test("a closed run accepts ship-preflight again at the head that closed it, and nothing at a new head", () => {
    const dir = repo();
    const run = open(dir, "dry-run-then-publish");
    record(dir, ...PRE_SHIP_GATES, "ship-preflight");
    expect(ak(dir, "check").code).toBe(0);

    const again = ak(dir, "record", "--gate", "ship-preflight");
    expect(again.err).toBe("");
    expect(again.code).toBe(0);
    expect(again.out[0]).toContain(`recorded ship-preflight for run ${run}`);
    expect(ak(dir, "record", "--gate", "ship-preflight").code).toBe(0);
    for (const gate of PRE_SHIP_GATES) {
      const other = ak(dir, "record", "--gate", gate);
      expect(other.code).toBe(1);
      expect(other.err).toContain("run closed; open a new run");
    }

    writeFileSync(join(dir, "src/a.js"), "export const a = 9;\n");
    for (const gate of ["ship-preflight", "verify"] as const) {
      const moved = ak(dir, "record", "--gate", gate);
      expect(moved.code).toBe(1);
      expect(moved.err).toContain("run closed; open a new run");
    }
  });

  test("a pointer whose run names another branch is absent, so the colliding branch stays on the v1 path", () => {
    const dir = repo();
    git(dir, "checkout", "-q", "-b", "feat/x");
    const opened = ak(dir, "open", "--ticket", ticket(dir, "collide"));
    expect(opened.code).toBe(0);
    const run = opened.out[0]!.replace(/^opened run /, "");
    record(dir, ...PRE_SHIP_GATES);

    git(dir, "checkout", "-q", "-b", "feat-x");
    const before = ak(dir, "check");
    expect(before.code).toBe(1);
    expect(before.err).toContain("no record for run feat-x ");
    record(dir, ...PRE_SHIP_GATES);
    const v1 = ak(dir, "check");
    expect(v1.code).toBe(0);
    expect(v1.out[0]).toContain("ok: run feat-x has current evidence");

    git(dir, "checkout", "-q", "feat/x");
    expect(ak(dir, "check").out[0]).toContain(`ok: run ${run} has current evidence`);
  });

  test("a run opened on a branch that starts with a separator is one a receipt can name", () => {
    for (const [branch, shape] of [
      ["_wip", /^wip-[0-9a-f]{12}$/],
      ["__", /^[0-9a-f]{12}$/],
    ] as const) {
      const dir = repo();
      git(dir, "checkout", "-q", "-b", branch);
      const written = ticket(dir, "separator-branch");
      const ticketPath = join(dir, ".git", "separator-branch.json");
      renameSync(written, ticketPath);
      const run = ak(dir, "open", "--ticket", ticketPath).out[0]!.replace(/^opened run /, "");
      expect(run).toMatch(shape);
      record(dir, ...PRE_SHIP_GATES);
      const checked = ak(dir, "check", "--json");
      expect(checked.code, checked.err).toBe(0);
      expect(JSON.parse(checked.out.join("\n"))).toMatchObject({ run_id: run, outcome: "allowed" });
    }
  });

  test("two opened branches whose names differ only in a separator each resolve their own run", () => {
    const dir = repo();
    const runs: Record<string, string> = {};
    for (const branch of ["feat/x", "feat-x"]) {
      git(dir, "checkout", "-q", "-b", branch);
      const opened = ak(dir, "open", "--ticket", ticket(dir, "collide"));
      expect(opened.code).toBe(0);
      runs[branch] = opened.out[0]!.replace(/^opened run /, "");
      expect(JSON.parse(readFileSync(pointerPath(dir, branch), "utf8")).run_id).toBe(runs[branch]!);
    }
    expect(runs["feat/x"]).not.toBe(runs["feat-x"]);

    git(dir, "checkout", "-q", "feat/x");
    record(dir, ...PRE_SHIP_GATES, "ship-preflight");
    expect(ak(dir, "check").out[0]).toContain(`ok: run ${runs["feat/x"]} has current evidence`);
    const closed = ak(dir, "record", "--gate", "verify");
    expect(closed.code).toBe(1);
    expect(closed.err).toContain("run closed; open a new run");

    git(dir, "checkout", "-q", "feat-x");
    const other = ak(dir, "check");
    expect(other.code).toBe(1);
    expect(other.err).toContain(`no record for run ${runs["feat-x"]} `);
    record(dir, ...PRE_SHIP_GATES);
    expect(ak(dir, "check").out[0]).toContain(`ok: run ${runs["feat-x"]} has current evidence`);
  });

  test("records taken before the first commit survive a mid-task merge from main on an opened run", () => {
    const dir = repo();
    const run = open(dir, "precommit");
    record(dir, "build-checks", "verify", "review-full");
    git(dir, "add", "precommit.json");
    git(dir, "commit", "-qam", "first task commit");

    git(dir, "checkout", "-q", "main");
    writeFileSync(join(dir, "main.txt"), "upstream\n");
    git(dir, "add", "main.txt");
    git(dir, "commit", "-qm", "main advances");
    git(dir, "checkout", "-q", "feature");
    git(dir, "merge", "-q", "--no-edit", "main");
    writeFileSync(join(dir, "src/a.js"), "export const a = 10;\n");
    record(dir, "verify", "review-delta", "review-readiness");

    const checked = ak(dir, "check");
    expect(checked.err).toBe("");
    expect(checked.code).toBe(0);
    expect(checked.out[0]).toContain(`ok: run ${run}`);
  });

  test("commits and a mid-task merge from main keep the opened run id and its earlier records", () => {
    const dir = repo();
    const run = open(dir, "continuation");
    git(dir, "add", "continuation.json");
    git(dir, "commit", "-qam", "first task commit");
    record(dir, "build-checks", "verify", "review-full");

    git(dir, "checkout", "-q", "main");
    writeFileSync(join(dir, "main.txt"), "upstream\n");
    git(dir, "add", "main.txt");
    git(dir, "commit", "-qm", "main advances");
    git(dir, "checkout", "-q", "feature");
    git(dir, "merge", "-q", "--no-edit", "main");
    writeFileSync(join(dir, "src/a.js"), "export const a = 9;\n");
    record(dir, "verify", "review-delta", "review-readiness");

    const checked = ak(dir, "check");
    expect(checked.code).toBe(0);
    expect(checked.err).toBe("");
    expect(checked.out[0]).toContain(`ok: run ${run}`);
    const pointer = JSON.parse(readFileSync(pointerPath(dir, "feature"), "utf8"));
    expect(pointer.run_id).toBe(run);
  });

  test("work on the default branch itself keeps build-checks recorded before its commit", () => {
    const dir = repo();
    git(dir, "checkout", "-q", "main");
    record(dir, "build-checks");
    git(dir, "commit", "-qam", "build");
    record(dir, "verify", "review-full", "review-readiness");
    const r = ak(dir, "check");
    expect(r.err).toContain("note: v1 marker, no evidence references: history, not proof");
    expect(r.code).toBe(0);
  });

  test("records live under the git common directory, so a linked worktree's run is found from any worktree", () => {
    const dir = repo();
    git(dir, "commit", "-qam", "work");
    const linked = join(mkdtempSync(join(tmpdir(), "ak-wt-")), "wt");
    git(dir, "worktree", "add", "-q", "-b", "topic", linked);
    const r = ak(linked, "record", "--gate", "verify");
    expect(r.code).toBe(0);
    expect(r.out[0]).toContain(join(realpathSync(dir), ".git", "agent-kit", "evidence", "topic", "verify"));
    expect(ak(dir, "check", "--run", "topic", "--gates", "verify", "--project", linked).code).toBe(0);
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  test("an explicit run and directory are what a Firstmate worker passes, and a detached head needs one", () => {
    const dir = repo();
    const store = mkdtempSync(join(tmpdir(), "ak-store-"));
    expect(ak(dir, "record", "--gate", "verify", "--run", "ak-T-1", "--dir", store).code).toBe(0);
    expect(ak(dir, "check", "--gates", "verify", "--run", "ak-T-1", "--dir", store).code).toBe(0);
    expect(ak(dir, "check", "--gates", "verify").code).toBe(1);
    git(dir, "checkout", "-q", "--detach");
    const r = ak(dir, "check");
    expect(r.code).toBe(2);
    expect(r.err).toContain("pass --run <id>");
    expect(existsSync(join(store, "runs", "ak-T-1", "run.json"))).toBe(false);
    expect(existsSync(join(store, "branches"))).toBe(false);
  });

  test("bad usage exits 2 and names the gates", () => {
    const dir = repo();
    expect(ak(dir, "record", "--gate", "deploy").err).toContain("--gate must be one of build-checks");
    expect(ak(dir, "check", "--gates", "verify,merge").code).toBe(2);
    expect(ak(dir, "nope").code).toBe(2);
  });
});

describe("the gate a bundle carries", () => {
  test("a packaged gate child uses the baseline environment unless the opt-in is passed explicitly", () => {
    const { catalog } = loadCatalog(REPO);
    if (catalog === null) throw new Error("no catalog");
    const file = planBundle({ root: packagingRoot(), catalog }, "codex", {}).files.get(GATE_FILE);
    if (file === undefined) throw new Error("planned gate missing");
    const script = join(makeTree({ "ak-gate.mjs": file.contents }), "ak-gate.mjs");
    const cwd = repo();
    const argv = ["node", script, "unattended", "check", "--phase", "super-align"];

    // Bun otherwise gives the child the launcher's startup environment, before tests/preload.ts cleans process.env.
    const legacy = Bun.spawnSync(argv, { cwd, env: process.env });
    expect(legacy.exitCode).toBe(1);
    expect(legacy.stderr.toString()).toContain("typed command");

    // Under the unattended policy super-align needs a valid supervisor declaration outside the checkout.
    const declaration = join(realpathSync(mkdtempSync(join(tmpdir(), "ak-outside-"))), "declaration.json");
    const obligations = [
      "launch-and-watch",
      "validation-gate",
      "independent-review",
      "seat-separation",
      "head-bound-evidence",
      "disclosure",
    ].map((key): [string, string] => [key, `how the supervisor meets ${key}`]);
    writeFileSync(
      declaration,
      `${JSON.stringify({
        contract: "agent-kit/supervisor-contract@1",
        supervisor: "firstmate",
        obligations: Object.fromEntries(obligations),
      })}\n`,
    );
    const unattended = Bun.spawnSync(argv, {
      cwd,
      env: {
        ...process.env,
        AK_LIFECYCLE_POLICY: "unattended",
        AK_LIFECYCLE_SUPERVISOR: "firstmate",
        AK_LIFECYCLE_SUPERVISOR_DECLARATION: declaration,
      },
    });
    expect(unattended.exitCode, unattended.stderr.toString()).toBe(0);
    expect(JSON.parse(unattended.stdout.toString())).toMatchObject({ policy: "unattended", phase: "super-align" });
  });

  test("a renamed packaged gate still runs as the entry", () => {
    const { catalog } = loadCatalog(REPO);
    if (catalog === null) throw new Error("no catalog");
    const file = planBundle({ root: packagingRoot(), catalog }, "claude-code", {}).files.get(GATE_FILE);
    if (file === undefined) throw new Error("planned gate missing");
    const script = join(makeTree({ "lifecycle-gate.mjs": file.contents }), "lifecycle-gate.mjs");
    const result = Bun.spawnSync(["node", script], { env: process.env });
    expect(result.exitCode, result.stderr.toString()).toBe(2);
    expect(result.stderr.toString()).toContain("ak lifecycle");
  });

  // One test per host and runtime: each pass spawns the gate a dozen times, so together they outran the timeout.
  for (const host of ["claude-code", "codex"] as const)
    for (const [label, runtime] of [
      ["node", "node"],
      ["bun", process.execPath],
    ] as const)
      test(`packaged ${host} gate under ${label} refuses run-id aliases that erase a recorded failure`, () => {
        const { catalog } = loadCatalog(REPO);
        if (catalog === null) throw new Error("no catalog");
        const file = planBundle({ root: packagingRoot(), catalog }, host, {}).files.get(GATE_FILE);
        if (file === undefined) throw new Error("planned gate missing");
        const script = join(makeTree({ "ak-gate.mjs": file.contents }), "ak-gate.mjs");
        const dir = repo();
        expectRunAliasesRefused(dir, (...argv) => {
          const result = Bun.spawnSync([runtime, script, ...argv], { cwd: dir, env: process.env });
          return {
            code: result.exitCode,
            out: result.stdout.toString().trim().split("\n"),
            err: result.stderr.toString(),
          };
        });
      });
  test("the shipped Node gate matches the source across the canonical receipt corruption sweep", () => {
    const { catalog } = loadCatalog(REPO);
    if (catalog === null) throw new Error("no catalog");
    const cases = verificationPopulations().flatMap(({ name, cases: population }) =>
      population.map(({ label, doc }) => ({ label: `${name}: ${label}`, doc })),
    );
    const control = cases[0]?.doc;
    if (!(control instanceof Object) || Array.isArray(control)) throw new Error("Expected receipt control");
    for (const key of Object.getOwnPropertyNames(Object.prototype))
      cases.push({ label: `prototype member ${key}`, doc: Object.fromEntries([...Object.entries(control), [key, 1]]) });
    const expected = cases.map(({ doc }) => lifecycle.verificationShapeReasons(doc).length === 0);
    for (const host of ["claude-code", "codex"] as const) {
      const file = planBundle({ root: packagingRoot(), catalog }, host, {}).files.get(GATE_FILE);
      if (file === undefined) throw new Error("planned gate missing");
      const root = makeTree({
        "ak-gate.mjs": file.contents,
        "cases.json": JSON.stringify(cases),
        "check-cases.mjs": `import { readFileSync } from "node:fs";
import { verificationShapeReasons } from "./ak-gate.mjs";
const cases = JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8"));
console.log(JSON.stringify(cases.map(({ doc }) => verificationShapeReasons(doc).length === 0)));`,
      });
      for (const runtime of ["node", process.execPath]) {
        const result = Bun.spawnSync([runtime, join(root, "check-cases.mjs")], { cwd: root });
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        expect(JSON.parse(result.stdout.toString()), `${host} under ${runtime}`).toEqual(expected);
      }
    }
  });
  test(`every host's bundle ships ${GATE_FILE}, and it runs under node with no checkout`, () => {
    const { catalog } = loadCatalog(REPO);
    if (catalog === null) throw new Error("no catalog");
    const dir = repo();
    for (const host of ["claude-code", "codex"] as const) {
      const file = planBundle({ root: packagingRoot(), catalog }, host, {}).files.get(GATE_FILE);
      expect(file?.contents).toContain("ak lifecycle");
      const script = join(mkdtempSync(join(tmpdir(), "ak-bin-")), "ak-gate.mjs");
      writeFileSync(script, file!.contents);
      const node = (...argv: string[]) => Bun.spawnSync(["node", script, ...argv], { cwd: dir, env: process.env });
      const ticketPath = ticket(dir, `${host}-ticket`);
      const opened = node("open", "--ticket", ticketPath);
      expect(opened.exitCode).toBe(0);
      expect(opened.stdout.toString()).toMatch(/^opened run feature-[0-9a-f]{12}\n$/);
      const run = opened.stdout
        .toString()
        .trim()
        .replace(/^opened run /, "");
      for (const gate of ["build-checks", "review-full", "review-readiness"])
        expect(node("record", "--gate", gate).exitCode).toBe(0);
      const original = receipt(dir, run, ticketPath, {
        id: "verification-original",
        status: "failed",
        exit_status: 1,
      });
      expect(node("record", "--gate", "verify", "--receipt", original).exitCode).toBe(0);
      const intermediate = receipt(dir, run, ticketPath, {
        id: "verification-intermediate",
        status: "failed",
        exit_status: 1,
        supersedes: { id: "verification-original", hash: artifactHash(JSON.parse(readFileSync(original, "utf8"))) },
      });
      expect(node("record", "--gate", "verify", "--receipt", intermediate).exitCode).toBe(0);
      const corrected = receipt(dir, run, ticketPath, {
        id: "verification-corrected",
        supersedes: {
          id: "verification-intermediate",
          hash: artifactHash(JSON.parse(readFileSync(intermediate, "utf8"))),
        },
      });
      expect(node("record", "--gate", "verify", "--receipt", corrected).exitCode).toBe(0);
      const correctedCheck = node("check", "--evidence", "--json");
      expect(correctedCheck.exitCode, correctedCheck.stdout.toString()).toBe(0);
      expect(JSON.parse(correctedCheck.stdout.toString())).toMatchObject({ outcome: "allowed" });
      const identity = ["--class", "green", "--author-kind", "agent"];
      expect(node("record", "--gate", "verify", "--run", host, ...identity, "--host", "sonnet-4").exitCode).toBe(2);
      expect(node("record", "--gate", "verify", "--run", host, ...identity, "--host", host).exitCode).toBe(0);
      const ok = node("check", "--gates", "verify", "--run", host);
      expect(ok.stdout.toString()).toContain(`ok: run ${host} has current evidence for verify`);
      const refused = node("check", "--run", host);
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr.toString()).toContain("refused: gate build-checks has no current evidence");
    }
  });

  test(`every bundle carrying ${GATE_FILE} ships the MIT notices of the ajv code it inlines`, () => {
    const { catalog } = loadCatalog(REPO);
    if (catalog === null) throw new Error("no catalog");
    for (const host of ["claude-code", "codex"] as const) {
      const files = planBundle({ root: packagingRoot(), catalog }, host, {}).files;
      expect(files.has(GATE_FILE)).toBe(true);
      expect([...files.keys()].filter((path) => /(?:ajv|ajv-formats)\.LICENSE$/.test(path)).toSorted()).toEqual([
        "LICENSES/ajv-formats.LICENSE",
        "LICENSES/ajv.LICENSE",
      ]);
      for (const pkg of ["ajv", "ajv-formats"]) {
        const shipped = files.get(`LICENSES/${pkg}.LICENSE`)?.contents;
        expect(shipped).toBe(readFileSync(join(dependencies, pkg, "LICENSE"), "utf8"));
        expect(files.get("NOTICE")?.contents).toContain(`LICENSES/${pkg}.LICENSE`);
      }
    }
  });

  test("both byte-identical packaged gates enforce the strengthened evidence cases", () => {
    const { catalog } = loadCatalog(REPO);
    if (catalog === null) throw new Error("no catalog");
    const contents = (["claude-code", "codex"] as const).map(
      (host) => planBundle({ root: packagingRoot(), catalog }, host, {}).files.get(GATE_FILE)!.contents,
    );
    expect(contents[0]).toBe(contents[1]);

    // Byte equality above makes this one executable contract shared by both host bundles.
    const host = "claude-code";
    const script = join(mkdtempSync(join(tmpdir(), `ak-bin-${host}-`)), "ak-gate.mjs");
    writeFileSync(script, contents[0]!);
    const node = (cwd: string, ...argv: string[]) =>
      Bun.spawnSync(["node", script, ...argv], { cwd, env: process.env });
    const start = (id: string) => {
      const dir = repo();
      const ticketPath = ticket(dir, id);
      const opened = node(dir, "open", "--ticket", ticketPath);
      expect(opened.exitCode).toBe(0);
      const run = opened.stdout
        .toString()
        .trim()
        .replace(/^opened run /, "");
      for (const gate of ["build-checks", "review-full", "review-readiness"])
        expect(node(dir, "record", "--gate", gate).exitCode).toBe(0);
      return { dir, ticketPath, run, node: (...argv: string[]) => node(dir, ...argv) };
    };

    const legacy = repo();
    for (const gate of PRE_SHIP_GATES)
      expect(node(legacy, "record", "--gate", gate, "--run", "legacy").exitCode).toBe(0);
    expect(node(legacy, "check", "--run", "legacy").exitCode).toBe(0);
    expect(node(legacy, "check", "--run", "legacy", "--evidence").stderr.toString()).toContain("evidence unavailable");

    const allowed = start(`${host}-allowed`);
    expect(
      allowed.node("record", "--gate", "verify", "--receipt", receipt(allowed.dir, allowed.run, allowed.ticketPath))
        .exitCode,
    ).toBe(0);
    expect(JSON.parse(allowed.node("check", "--json").stdout.toString()).outcome).toBe("allowed");
    const malformed = start(`${host}-malformed`);
    expect(
      malformed.node(
        "record",
        "--gate",
        "verify",
        "--receipt",
        receipt(malformed.dir, malformed.run, malformed.ticketPath, { project: { id: "demo", repo: null } }),
      ).exitCode,
    ).toBe(0);
    const malformedCheck = malformed.node("check", "--evidence");
    expect(malformedCheck.exitCode).toBe(1);
    expect(malformedCheck.stderr.toString()).toContain("/project/repo must be string");
    const erased = start(`${host}-malformed-failure`);
    const stickyId = "verification-malformed-failure";
    expect(
      erased.node(
        "record",
        "--gate",
        "verify",
        "--receipt",
        receipt(erased.dir, erased.run, erased.ticketPath, {
          id: stickyId,
          status: "failed",
          exit_status: 1,
          project: { id: "demo", repo: null },
        }),
      ).exitCode,
    ).toBe(0);
    expect(
      erased.node(
        "record",
        "--gate",
        "verify",
        "--receipt",
        receipt(erased.dir, erased.run, erased.ticketPath, { id: stickyId }),
      ).exitCode,
    ).toBe(0);
    const stillFailed = erased.node("check", "--evidence");
    expect(stillFailed.exitCode).toBe(1);
    expect(stillFailed.stderr.toString()).toContain("/project/repo must be string");

    const missing = start(`${host}-missing`);
    expect(missing.node("record", "--gate", "verify").exitCode).toBe(0);
    expect(missing.node("check").stderr.toString()).toContain("evidence missing");

    const task = start(`${host}-wrong-task`);
    const otherTask = { ticket: { id: "other", schema: "ticket", hash: `sha256:${"e".repeat(64)}` } };
    expect(
      task.node("record", "--gate", "verify", "--receipt", receipt(task.dir, task.run, task.ticketPath, otherTask))
        .exitCode,
    ).toBe(0);
    expect(task.node("check").stderr.toString()).toContain("evidence wrong-task");

    const revision = start(`${host}-wrong-revision`);
    const snapshot = takeSnapshot(revision.dir) as Exclude<ReturnType<typeof takeSnapshot>, string>;
    const stale = receipt(revision.dir, revision.run, revision.ticketPath, {
      source_revision: { ...snapshot, revision: "e".repeat(40) },
    });
    const skipped = revision.node("record", "--gate", "verify", "--receipt", stale);
    expect(skipped.exitCode).toBe(0);
    expect(skipped.stderr.toString()).toContain("e".repeat(40));
    expect(revision.node("check").stderr.toString()).toContain("evidence missing");
    plant(revision.dir, revision.run, stale);
    expect(revision.node("check").stderr.toString()).toContain("evidence wrong-revision");

    const zero = start(`${host}-zero-exit`);
    const zeroReceipt = receipt(zero.dir, zero.run, zero.ticketPath, {
      status: "failed",
      exit_status: 0,
      exit_disagreement: { verdict_from: "output", output_reports: "2 fail" },
    });
    expect(zero.node("record", "--gate", "verify", "--receipt", zeroReceipt).exitCode).toBe(0);
    expect(zero.node("check").stderr.toString()).toContain("evidence failed: AC-1");

    for (const target of ["receipt", "output"] as const) {
      const scenario = start(`${host}-tamper-${target}`);
      const receiptPath = receipt(scenario.dir, scenario.run, scenario.ticketPath);
      const receiptDoc = JSON.parse(readFileSync(receiptPath, "utf8"));
      expect(scenario.node("record", "--gate", "verify", "--receipt", receiptPath).exitCode).toBe(0);
      const gateDir = join(defaultEvidenceDir(scenario.dir), scenario.run, "verify");
      const gate = JSON.parse(readFileSync(join(gateDir, readdirSync(gateDir)[0]!), "utf8"));
      const hash = target === "receipt" ? gate.evidence[0].hash : receiptDoc.output_digest;
      const stored = join(defaultEvidenceDir(scenario.dir), scenario.run, "artifacts", hash.replace(/^sha256:/, ""));
      writeFileSync(stored, Buffer.concat([readFileSync(stored), Buffer.from("x")]));
      expect(scenario.node("check").stderr.toString()).toContain(
        target === "receipt" ? "digest-mismatch" : "output-missing",
      );
    }

    const unstable = start(`${host}-unstable`);
    expect(
      unstable.node(
        "record",
        "--gate",
        "verify",
        "--receipt",
        receipt(unstable.dir, unstable.run, unstable.ticketPath, { status: "failed", exit_status: 1 }),
      ).exitCode,
    ).toBe(0);
    expect(
      unstable.node("record", "--gate", "verify", "--receipt", receipt(unstable.dir, unstable.run, unstable.ticketPath))
        .exitCode,
    ).toBe(0);
    expect(unstable.node("check").stderr.toString()).toContain("evidence unstable: AC-1");

    const deltaDir = repo();
    const deltaTicket = ticket(deltaDir, `${host}-delta`);
    const deltaRun = node(deltaDir, "open", "--ticket", deltaTicket)
      .stdout.toString()
      .trim()
      .replace(/^opened run /, "");
    expect(node(deltaDir, "record", "--gate", "build-checks").exitCode).toBe(0);
    expect(
      node(deltaDir, "record", "--gate", "verify", "--receipt", receipt(deltaDir, deltaRun, deltaTicket)).exitCode,
    ).toBe(0);
    expect(node(deltaDir, "record", "--gate", "review-full").exitCode).toBe(0);
    git(deltaDir, "add", `${host}-delta.json`);
    git(deltaDir, "commit", "-qam", "first head");
    writeFileSync(join(deltaDir, "src/a.js"), "export const a = 12;\n");
    expect(
      node(deltaDir, "record", "--gate", "verify", "--receipt", receipt(deltaDir, deltaRun, deltaTicket)).exitCode,
    ).toBe(0);
    expect(node(deltaDir, "record", "--gate", "review-delta").exitCode).toBe(0);
    expect(node(deltaDir, "record", "--gate", "review-readiness").exitCode).toBe(0);
    expect(node(deltaDir, "check").exitCode).toBe(0);
    expect(readdirSync(join(defaultEvidenceDir(deltaDir), deltaRun, "review-full"))).toHaveLength(1);
    // Dozens of node gate spawns in one synchronous body: 40.8s in one serial-lane run, 138.6s in another
    // at load average 55-60 on 16 CPUs, past the earlier 120s allowance.
  }, 300_000);
});

/**
 * One defect per row. Every row starts from a receipt the check allows (the `null` row proves it) and
 * changes exactly one member, so the named refusal is the only one that can decide the outcome.
 */
describe("ak lifecycle check, each evidence refusal alone", () => {
  /** The receipt members a row overrides; everything else is the valid receipt receipt() writes. */
  type ReceiptOverride = {
    run_id?: string;
    environment?: { id: string; isolated: boolean; secrets_policy: string };
    invalidation?: { reason: string; at: string };
    schema_version?: number;
    project?: { id: string };
  };
  type Defect = {
    receipt?: ReceiptOverride;
    runEnvironment?: string;
    gateRefId?: string;
    /** Which half of the ticket reference names another ticket. */
    ticket?: "id" | "hash";
  };
  const rows: [string, Defect, string | null][] = [
    ["a valid receipt", {}, null],
    ["another run", { receipt: { run_id: "another-run" } }, "refused: evidence wrong-run: receipt "],
    [
      "another environment",
      { runEnvironment: "ci-env", receipt: { environment: { id: "test", isolated: true, secrets_policy: "none" } } },
      "environment does not match the run",
    ],
    [
      "the run's own environment",
      { runEnvironment: "ci-env", receipt: { environment: { id: "ci-env", isolated: true, secrets_policy: "none" } } },
      null,
    ],
    [
      "an invalidated receipt",
      { receipt: { invalidation: { reason: "code-changed", at: "2026-01-01T00:00:00Z" } } },
      "refused: evidence invalidated",
    ],
    ["schema version 2", { receipt: { schema_version: 2 } }, "refused: evidence unsupported-version"],
    ["a reference naming another id", { gateRefId: "verification-other" }, "contains id"],
    [
      "a malformed project",
      { receipt: { project: { id: "Not Kebab" } } },
      '/project/id must match pattern "^[a-z0-9]+(-[a-z0-9]+)*$"',
    ],
    ["another ticket id at the right hash", { ticket: "id" }, "refused: evidence wrong-task"],
    ["the right ticket id at another hash", { ticket: "hash" }, "refused: evidence wrong-task"],
  ];

  for (const [name, defect, refusal] of rows) {
    test(`${name} is ${refusal === null ? "allowed" : `refused with "${refusal}"`}`, () => {
      const dir = repo();
      const ticketPath = ticket(dir, "one-defect");
      const run = openedRun(dir, ticketPath);
      if (defect.runEnvironment !== undefined) {
        const runFile = join(defaultEvidenceDir(dir), "runs", run, "run.json");
        const environment = JSON.stringify({ id: defect.runEnvironment });
        writeFileSync(runFile, readFileSync(runFile, "utf8").replace(/^\{/, `{"environment":${environment},`));
      }
      record(dir, "build-checks", "review-full", "review-readiness");
      const ref = {
        id: "one-defect",
        schema: "ticket",
        hash: artifactHash(JSON.parse(readFileSync(ticketPath, "utf8"))),
      };
      const ticketRef =
        defect.ticket === "id"
          ? { ...ref, id: "another-task" }
          : defect.ticket === "hash"
            ? { ...ref, hash: `sha256:${"f".repeat(64)}` }
            : ref;
      const extra = { ...defect.receipt, ticket: ticketRef };
      expect(ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticketPath, extra)).code).toBe(0);
      if (defect.gateRefId !== undefined) {
        const gateDir = join(defaultEvidenceDir(dir), run, "verify");
        for (const path of readdirSync(gateDir).map((file) => join(gateDir, file)))
          writeFileSync(
            path,
            readFileSync(path, "utf8").replace(/("evidence":\s*\[\s*\{\s*"id":\s*")[^"]+/, `$1${defect.gateRefId}`),
          );
      }
      const checked = ak(dir, "check");
      if (refusal === null) {
        expect(checked.err).not.toContain("refused");
        expect(checked.code).toBe(0);
        return;
      }
      expect(checked.code).toBe(1);
      expect(checked.err).toContain(refusal);
    });
  }

  test("an incompatible verification schema version is unsupported without falling back to v1", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "schema-v2");
    const run = openedRun(dir, ticketPath);
    record(dir, "build-checks", "review-full", "review-readiness");
    expect(ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticketPath)).code).toBe(0);
    const allowed = ak(dir, "check", "--json");
    expect(allowed.code).toBe(0);
    expect(JSON.parse(allowed.out.join("\n"))).toMatchObject({ outcome: "allowed" });

    const v2Path = receipt(dir, run, ticketPath, { schema_version: 2 });
    expect(JSON.parse(readFileSync(v2Path, "utf8"))).toMatchObject({ schema_version: 2, status: "passed" });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", v2Path).code).toBe(0);
    const checked = ak(dir, "check", "--json");
    expect(checked.code).toBe(1);
    expect(JSON.parse(checked.out.join("\n"))).toMatchObject({ outcome: "refused" });
    expect(checked.out.join("\n")).toContain('"code": "unsupported-version"');
  });

  test("reading a legacy (seat-less) receipt does not fabricate an isolation attestation", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "legacy-isolation");
    const run = openedRun(dir, ticketPath);
    expect(
      ak(
        dir,
        "record",
        "--gate",
        "build-checks",
        "--class",
        "green",
        "--author-kind",
        "agent",
        "--host",
        "codex",
        "--seat-id",
        "build-1",
      ).code,
    ).toBe(0);
    record(dir, "review-full", "review-readiness");
    expect(ak(dir, "record", "--gate", "verify").code).toBe(0);
    const legacyReceipt = receipt(dir, run, ticketPath, { created_by: { role: "verifier" } });
    const receiptBytes = readFileSync(legacyReceipt);
    expect(receiptBytes.toString()).toContain('"schema": "verification"');
    expect(receiptBytes.toString()).toContain('"schema_version": 1');
    expect(receiptBytes.toString()).not.toContain("verifier_seat");
    plant(dir, run, legacyReceipt);
    const outputLog = readFileSync(join(dirname(legacyReceipt), "verification-output.log"));
    writeFileSync(
      join(defaultEvidenceDir(dir), run, "artifacts", createHash("sha256").update(outputLog).digest("hex")),
      outputLog,
    );
    const gateDir = join(defaultEvidenceDir(dir), run, "verify");
    const gateFiles = readdirSync(gateDir);
    expect(gateFiles).toHaveLength(1);
    const gateName = gateFiles[0];
    if (gateName === undefined) throw new Error("expected a verify record");
    const gatePath = join(gateDir, gateName);
    const recordBytes = readFileSync(gatePath);
    const hex = createHash("sha256").update(receiptBytes).digest("hex");
    const storedReceipt = join(defaultEvidenceDir(dir), run, "artifacts", hex);
    const storedReceiptBytes = readFileSync(storedReceipt);
    const before = readRecords(defaultEvidenceDir(dir), run, "verify");
    expect(before).toHaveLength(1);
    const legacy = before[0];
    if (legacy === undefined) throw new Error("expected a verify record");
    expect(legacy.schema_version).toBe(2);
    expect(legacy).not.toHaveProperty("policy");
    const checked = ak(dir, "check", "--json");
    expect(checked.code).toBe(1);
    expect(JSON.parse(checked.out.join("\n"))).toMatchObject({ outcome: "refused" });
    expect(checked.out.join("\n")).toContain("names no verifier seat");
    expect(checked.out.join("\n")).not.toContain('"isolation": "runner-attested"');
    expect(readFileSync(gatePath)).toEqual(recordBytes);
    expect(readFileSync(storedReceipt)).toEqual(storedReceiptBytes);
    expect(readFileSync(legacyReceipt)).toEqual(receiptBytes);
    const after = readRecords(defaultEvidenceDir(dir), run, "verify");
    expect(after).toEqual(before);
    expect(JSON.stringify(after)).not.toContain("isolation");
    expect(JSON.stringify(after)).not.toContain("attestation");
  });

  test("a ship decision that skipped a required gate is refused by name", () => {
    const dir = repo();
    const ticketPath = ticket(dir, "partial-gates");
    const run = openedRun(dir, ticketPath);
    record(dir, "build-checks", "review-full", "review-readiness");
    expect(ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticketPath)).code).toBe(0);
    expect(ak(dir, "check").code).toBe(0);
    const partial = ak(dir, "check", "--gates", "build-checks,verify,review-full");
    expect(partial.code).toBe(1);
    expect(partial.err).toContain("refused: ship decision did not check required gate review-readiness");
  });

  test("a delta review covers only the head it was recorded at", () => {
    const dir = repo();
    open(dir, "stale-delta");
    record(dir, "build-checks", "verify", "review-full");
    git(dir, "commit", "-qam", "build");
    writeFileSync(join(dir, "src/a.js"), "export const a = 4;\n");
    record(dir, "review-delta");
    writeFileSync(join(dir, "src/a.js"), "export const a = 5;\n"); // changed after the delta review
    record(dir, "verify", "review-readiness");
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("refused: gate review-full has no current evidence (the full review is for");
    expect(checked.err).toContain("and no review-delta covers");
  });

  test("a full review that requested changes plus an approved delta at the head passes", () => {
    const dir = repo();
    open(dir, "changes-requested");
    record(dir, "build-checks", "verify");
    expect(ak(dir, "record", "--gate", "review-full", "--verdict", "changes-requested").code).toBe(0);
    git(dir, "commit", "-qam", "build");
    writeFileSync(join(dir, "src/a.js"), "export const a = 4;\n"); // the fix for the requested changes
    record(dir, "verify", "review-readiness");
    const before = ak(dir, "check");
    expect(before.code).toBe(1);
    expect(before.err).toContain(", which requested changes, and no review-delta covers");
    record(dir, "review-delta");
    expect(ak(dir, "check").code).toBe(0);
  });

  test("a full review that requested changes does not count at its own head", () => {
    const dir = repo();
    open(dir, "changes-requested-head");
    record(dir, "build-checks", "verify", "review-readiness");
    expect(ak(dir, "record", "--gate", "review-full", "--verdict", "changes-requested").code).toBe(0);
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("refused: gate review-full has no current evidence (the full review is for");
  });

  test("an approved delta on an older head does not close a full review that requested changes", () => {
    const dir = repo();
    open(dir, "changes-requested-stale");
    record(dir, "build-checks", "verify");
    expect(ak(dir, "record", "--gate", "review-full", "--verdict", "changes-requested").code).toBe(0);
    git(dir, "commit", "-qam", "build");
    writeFileSync(join(dir, "src/a.js"), "export const a = 4;\n");
    record(dir, "review-delta");
    writeFileSync(join(dir, "src/a.js"), "export const a = 5;\n"); // changed after the delta review
    record(dir, "verify", "review-readiness");
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain(", which requested changes, and no review-delta covers");
  });

  test("an approved delta with no full review in the run is refused", () => {
    const dir = repo();
    open(dir, "delta-only");
    record(dir, "build-checks", "verify", "review-delta", "review-readiness");
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("refused: gate review-full has no current evidence (no record for run");
  });

  test("a delta recorded before the full review it would close does not count", () => {
    const dir = repo();
    open(dir, "delta-first");
    git(dir, "commit", "-qam", "build");
    record(dir, "build-checks", "verify", "review-delta", "review-readiness");
    expect(ak(dir, "record", "--gate", "review-full", "--verdict", "changes-requested").code).toBe(0);
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("and no review-delta covers");
  });

  test("--verdict is refused on any gate but review-full", () => {
    const dir = repo();
    const r = ak(dir, "record", "--gate", "review-delta", "--verdict", "changes-requested");
    expect(r.code).toBe(2);
    expect(r.err).toContain("--verdict is only valid with --gate review-full");
    expect(ak(dir, "record", "--gate", "review-full", "--verdict", "maybe").code).toBe(2);
  });

  test("--verdict approved is refused: an approved full review carries no verdict", () => {
    const dir = repo();
    const r = ak(dir, "record", "--gate", "review-full", "--verdict", "approved");
    expect(r.code).toBe(2);
    expect(r.err).toContain("an approved full review is recorded without --verdict");
    expect(ak(dir, "record", "--gate", "review-full").code).toBe(0);
  });
});

describe("readRecords, each stored-record filter alone", () => {
  const variants = [
    ["another run", { run_id: "another-run" }],
    ["another gate", { gate: "verify" }],
    ["an unknown class", { class: "purple" }],
    ["an unknown author kind", { implementer: { author_kind: "robot", host: "codex" } }],
    ["an unknown authority mode", { authority: { mode: "self" } }],
  ] as const;
  for (const [name, change] of variants) {
    test(`a record naming ${name} is not read`, () => {
      const dir = repo();
      expect(ak(dir, "record", "--gate", "build-checks").code).toBe(0);
      const gateDir = join(defaultEvidenceDir(dir), "feature", "build-checks");
      const [written] = readRecords(defaultEvidenceDir(dir), "feature", "build-checks");
      expect(written).toBeDefined();
      for (const path of readdirSync(gateDir).map((file) => join(gateDir, file)))
        writeFileSync(path, JSON.stringify({ ...written, ...change }));
      expect(readRecords(defaultEvidenceDir(dir), "feature", "build-checks")).toEqual([]);
    });
  }
});
