/**
 * The unattended lifecycle policy (docs/decisions/0014-unattended-lifecycle-policy.md and its amendment of
 * 2026-11-11): opt-in selection, the declared run supervisor, the phase start check, command evidence, the
 * pre-ticket import, the pre-ship check, and the attested final ship.
 *
 * One seam. The command runs through `runCli` in temporary git repositories that have no remote at all. A
 * `gh` shim on the search path logs every call, and every test fails if it was ever called: nothing on the
 * unattended path reads a forge. Declarations, attestations and bodies live in temporary directories outside
 * the repository, as the contract requires.
 */
import { packagingRoot } from "../helpers/dependencies.ts";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as childProcess from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { loadCatalog } from "../../src/catalog/load.ts";
import { runCli } from "../../src/cli.ts";
import {
  defaultEvidenceDir,
  EMPTY_DIFF,
  git as lifecycleGit,
  loadDeclaration,
  readRecords,
  takeSnapshot,
  type Gate,
  type Snapshot,
} from "../../src/lifecycle/gate.ts";
import { unfilteredTrackedDirt } from "../../src/lifecycle/git-isolation.ts";
import * as unattended from "../../src/lifecycle/unattended.ts";
import {
  bodyCarriesDisclosure,
  type Json,
  type JsonObject,
  parseJson,
  resolvePolicy,
  SUPERVISOR_PATTERN,
} from "../../src/lifecycle/unattended.ts";
import { GATE_FILE, planBundle } from "../../src/packaging/plan.ts";
import { artifactHash } from "../../src/util/hash.ts";
import { processScratch } from "../helpers/process-tmp.ts";
import { makeTree } from "../helpers/tree.ts";

setDefaultTimeout(180_000);

const ROOT = join(import.meta.dir, "../..");
const CONTRACT = "agent-kit/supervisor-contract@1";
/** ADR-0014's disclosure sentence: it names the supervisor and states that agent-kit does not merge. */
const disclosureSentence = (supervisor: string): string =>
  `Unattended lifecycle policy (supervisor: ${supervisor}, in place of a human): no human approved the align or bound artifacts, phase evidence is worker-attested and kept in the runner's evidence store, the supervisor attests its validation gate and independent review at the head, which agent-kit checks but cannot authenticate, and agent-kit does not merge: whoever the human authorized merges.`;
const OBLIGATION_KEYS = [
  "launch-and-watch",
  "validation-gate",
  "independent-review",
  "seat-separation",
  "head-bound-evidence",
  "disclosure",
] as const;
const RECOVERY =
  "recovery: open a new run with open --ticket under the declaration in force and record the gates again";
const sha = (text: string | Uint8Array) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

// ── the command seam ─────────────────────────────────────────────────────────

function git(cwd: string, ...args: string[]): string {
  const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr ?? ""}`);
  return (run.stdout ?? "").trim();
}

/** Git's stdout for a command that reads `input` from standard input when given as a pair [args, input]. */
function execGit(cwd: string, spec: [string[], string] | [string[]]): string {
  const [args, input] = spec;
  const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    stdin: input === undefined ? undefined : new TextEncoder().encode(input),
  });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

/** A repository with one commit on main and a feature branch checked out. It has no remote. */
function repo(): string {
  const dir = realpathSync(makeTree({ "src/a.js": "export const a = 1;\n" }));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "checkout", "-q", "-b", "feature");
  return dir;
}

const CRLF_CMD = "@echo off\r\nnode %~dp0run.js %*\r\n";

/** A repository whose `tools/run.cmd` blob is committed with CRLF line endings, then `attributes` if given. */
function crlfRepo(attributes?: string): string {
  const cwd = repo();
  mkdirSync(join(cwd, "tools"));
  writeFileSync(join(cwd, "tools", "run.cmd"), CRLF_CMD);
  git(cwd, "-c", "core.autocrlf=false", "add", "tools/run.cmd");
  git(cwd, "commit", "-q", "-m", "crlf cmd");
  if (attributes !== undefined) {
    writeFileSync(join(cwd, ".gitattributes"), attributes);
    git(cwd, "add", ".gitattributes");
    git(cwd, "commit", "-q", "-m", "attributes");
  }
  expect(git(cwd, "cat-file", "-p", "HEAD:tools/run.cmd")).toContain("\r\n");
  return cwd;
}
/** Deletes and re-checks-out `rel`, which leaves its index entry racily clean, so git re-reads the bytes. */
function recheckout(cwd: string, rel: string) {
  unlinkSync(join(cwd, rel));
  git(cwd, "checkout", "--", rel);
}

/** `crlfRepo()` with `*.cmd text eol=crlf` in `.git/info/attributes`, which `attr.tree` does not cover. */
function infoAttributesCrlfRepo(): string {
  const cwd = crlfRepo();
  const info = join(git(cwd, "rev-parse", "--absolute-git-dir"), "info");
  mkdirSync(info, { recursive: true });
  writeFileSync(join(info, "attributes"), "*.cmd text eol=crlf\n");
  return cwd;
}

function ak(cwd: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(["lifecycle", ...argv], { cwd, io: { out: (l) => out.push(l), err: (l) => err.push(l) } });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const saved = new Map<string, string | undefined>();
function setEnv(vars: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(vars)) {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
}

/** The log of the `gh` shim of the running test. */
let ghLog = "";
beforeEach(() => {
  setEnv({
    AK_LIFECYCLE_POLICY: undefined,
    AK_LIFECYCLE_SUPERVISOR: undefined,
    AK_LIFECYCLE_SUPERVISOR_DECLARATION: undefined,
  });
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ak-shim-")));
  ghLog = join(dir, "calls.log");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$@" >> '${ghLog}'\nexit 1\n`);
  chmodSync(join(dir, "gh"), 0o755);
  setEnv({ PATH: `${dir}:${process.env.PATH ?? ""}` });
});
afterEach(() => {
  const calls = existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "";
  for (const [key, value] of saved) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  saved.clear();
  expect(calls).toBe("");
});

const outsideDir = () => realpathSync(mkdtempSync(join(tmpdir(), "ak-outside-")));
const obligationsOf = (): Record<string, string> =>
  Object.fromEntries(OBLIGATION_KEYS.map((key) => [key, `how the supervisor meets ${key}`]));
const declarationOf = (name: string, over: JsonObject = {}): JsonObject => ({
  contract: CONTRACT,
  supervisor: name,
  obligations: obligationsOf(),
  ...over,
});

/**
 * Writes a declaration for `name` outside every checkout and names it in the environment. `value` replaces the
 * declaration object and `text` replaces its bytes, for the cases that need an invalid one.
 */
function declareSupervisor(name = "firstmate", value?: Json, text?: string): string {
  const file = join(outsideDir(), "declaration.json");
  writeFileSync(file, text ?? `${JSON.stringify(value ?? declarationOf(name), null, 2)}\n`);
  setEnv({ AK_LIFECYCLE_SUPERVISOR: name, AK_LIFECYCLE_SUPERVISOR_DECLARATION: file });
  return file;
}

/** The ticket lives outside the checkout: an untracked file in it counts as a change, which ship-preflight refuses. */
function ticketFile(): string {
  const path = join(realpathSync(mkdtempSync(join(tmpdir(), "ak-ticket-"))), "ticket.json");
  const ticket = {
    schema: "ticket",
    schema_version: 1,
    id: "demo-ticket",
    acceptance_criteria: [{ id: "AC-1", text: "The behavior is verified." }],
    verification: [{ id: "project-check", check: "Run the project check.", kind: "command", supports: ["AC-1"] }],
  };
  writeFileSync(path, `${JSON.stringify(ticket)}\n`);
  return path;
}

const isSnapshot = (s: Snapshot | string): s is Snapshot => Object(s) === s;
function snapshotOf(cwd: string): Snapshot {
  const s = takeSnapshot(cwd);
  if (!isSnapshot(s)) throw new Error(s);
  return s;
}

function receiptFile(cwd: string, run: string, ticketPath: string, extra: JsonObject = {}): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ak-receipt-")));
  writeFileSync(join(dir, "out.log"), "1 pass\n");
  const digest = sha("1 pass\n");
  const ticket: unknown = JSON.parse(readFileSync(ticketPath, "utf8"));
  const doc = {
    schema: "verification",
    schema_version: 1,
    id: `verification-${Math.random().toString(16).slice(2)}`,
    project: { id: "demo" },
    run_id: run,
    created_by: { role: "runner" },
    inputs: [],
    source_revision: snapshotOf(cwd),
    created_at: "2026-10-29T00:00:00Z",
    status: "passed",
    kind: "command",
    command: { argv: ["bun", "test"] },
    exit_status: 0,
    output_digest: digest,
    artifacts: [{ path: "out.log", digest, kind: "log" }],
    environment: { id: "test", isolated: true, secrets_policy: "none" },
    supports: ["AC-1"],
    check: "project-check",
    ticket: { id: "demo-ticket", schema: "ticket", hash: artifactHash(ticket) },
    ...extra,
  };
  const path = join(dir, "receipt.json");
  writeFileSync(path, JSON.stringify(doc));
  return path;
}

const ok = ["sh", "-c", "echo ok"];
const store = (cwd: string) => defaultEvidenceDir(cwd);
const recordsOf = (cwd: string, run: string, gate: Gate) => readRecords(store(cwd), run, gate);
function runId(out: string): string {
  const id = /opened run (\S+)/.exec(out)?.[1];
  if (id === undefined) throw new Error(`open printed no run: ${out}`);
  return id;
}

/** An opened unattended run with every phase gate before ship recorded with a passing command. */
function fullRun(cwd: string): string {
  for (const g of ["align", "bound", "scout"]) expect(ak(cwd, "record", "--gate", g, "--", ...ok).code).toBe(0);
  const ticketPath = ticketFile();
  const opened = ak(cwd, "open", "--ticket", ticketPath);
  expect(opened.code).toBe(0);
  const run = runId(opened.out);
  for (const g of ["build-checks", "review-full", "review-readiness"])
    expect(ak(cwd, "record", "--gate", g, "--", ...ok).code).toBe(0);
  expect(ak(cwd, "record", "--gate", "verify", "--receipt", receiptFile(cwd, run, ticketPath), "--", ...ok).code).toBe(
    0,
  );
  return run;
}

/** An opened unattended run whose full review requested changes, current through a review-delta running `delta`. */
function deltaRun(cwd: string, delta: string[]) {
  const ticketPath = ticketFile();
  for (const g of ["align", "bound", "scout"]) expect(ak(cwd, "record", "--gate", g, "--", ...ok).code).toBe(0);
  const run = runId(ak(cwd, "open", "--ticket", ticketPath).out);
  expect(ak(cwd, "record", "--gate", "build-checks", "--", ...ok).code).toBe(0);
  expect(ak(cwd, "record", "--gate", "review-full", "--verdict", "changes-requested", "--", ...ok).code).toBe(0);
  const code = ak(cwd, "record", "--gate", "review-delta", "--", ...delta).code;
  expect(ak(cwd, "record", "--gate", "review-readiness", "--", ...ok).code).toBe(0);
  expect(ak(cwd, "record", "--gate", "verify", "--receipt", receiptFile(cwd, run, ticketPath), "--", ...ok).code).toBe(
    0,
  );
  return { run, code };
}

/** The one record file of a gate in a run. */
function recordFile(cwd: string, run: string, gate: Gate): string {
  const dir = join(store(cwd), run, gate);
  const [name] = readdirSync(dir).filter((file) => file.endsWith(".json"));
  if (name === undefined) throw new Error(`no ${gate} record in ${dir}`);
  return join(dir, name);
}

describe("selection and start (command seam)", () => {
  test("legacy by default: a human-started phase needs its typed command, a model-started one starts, nothing names the opt-in", () => {
    const cwd = repo();
    const align = ak(cwd, "unattended", "check", "--phase", "super-align");
    expect(align.code).toBe(1);
    expect(align.err).toContain("typed command");
    expect(align.err).not.toContain("AK_LIFECYCLE_POLICY");
    expect(align.err).not.toContain("ak.lifecycle.json");
    expect(ak(cwd, "unattended", "check", "--phase", "super-scout").code).toBe(0);
    expect(ak(cwd, "unattended", "check", "--phase", "super-merge").code).toBe(2);
  });

  test("the environment selects it; another value is refused with exit 2", () => {
    const cwd = repo();
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const r = ak(cwd, "unattended", "check", "--phase", "super-ship");
    expect(r.code).toBe(0);
    const printed: unknown = JSON.parse(r.out);
    expect(printed).toMatchObject({ policy: "unattended", source: "environment", phase: "super-ship" });
    setEnv({ AK_LIFECYCLE_POLICY: "unatended" });
    expect(ak(cwd, "unattended", "check", "--phase", "super-ship").code).toBe(2);
  });

  test("the default-branch configuration selects it; the same file only on the task branch does not", () => {
    const cwd = repo();
    writeFileSync(join(cwd, "ak.lifecycle.json"), JSON.stringify({ policy: "unattended" }));
    expect(ak(cwd, "unattended", "check", "--phase", "super-align").code).toBe(1);
    git(cwd, "checkout", "-q", "main");
    git(cwd, "add", "ak.lifecycle.json");
    git(cwd, "commit", "-q", "-m", "opt in");
    const tip = git(cwd, "rev-parse", "HEAD");
    git(cwd, "update-ref", "refs/remotes/origin/main", tip);
    git(cwd, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git(cwd, "checkout", "-q", "feature");
    declareSupervisor();
    const r = ak(cwd, "unattended", "check", "--phase", "super-align");
    expect(r.code).toBe(0);
    const printed: unknown = JSON.parse(r.out);
    expect(printed).toMatchObject({ source: `default-branch:${tip}` });
    // The bypass check reads this policy too, so a policy that cannot be read has to stop it.
    const bypass = ak(cwd, "bypass", "check", "--grant", join(cwd, "g.json"), "--task", "t", "--phase", "super-align");
    expect(bypass.code).toBe(1);
    expect(bypass.err).toContain("a bypass grant does not apply under the unattended policy");
  });

  test("a git that does not start is a refusal with its reason, not the legacy policy", () => {
    const cwd = repo();
    const resolved = resolvePolicy(cwd, {}, [], { PATH: join(cwd, "nowhere") });
    expect(resolved).toMatchObject({ ok: false });
    expect(JSON.stringify(resolved)).toContain(`cannot run git in ${cwd}`);
    expect(resolvePolicy(cwd, {})).toEqual({ ok: true });
  });

  test("a bypass grant is refused under the policy", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const r = ak(cwd, "bypass", "check", "--grant", join(cwd, "g.json"), "--task", "t", "--phase", "super-align");
    expect(r.code).toBe(1);
    expect(r.err).toContain("unattended");
    const recorded = ak(cwd, "record", "--gate", "align", "--bypass", join(cwd, "g.json"), "--task", "t", "--", ...ok);
    expect(recorded.code).toBe(1);
    expect(recorded.err).toContain("a bypass grant does not apply under the unattended policy");
    expect(recordsOf(cwd, "feature", "align")).toEqual([]);
  });

  test("a supervised unattended check evaluates human-step stalls through the phase entry point", () => {
    const cwd = repo();
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const held = ["--kind", "otp", "--started-at", "1700000000000", "--now", "1700000600000"];
    for (const phase of [
      "super-align",
      "super-bound",
      "super-scout",
      "super-build",
      "super-verify",
      "super-review",
      "super-ship",
    ]) {
      const check = (...args: string[]) => ak(cwd, "unattended", "check", "--phase", phase, ...args);
      const stalled = check(...held);
      expect(stalled.code, phase).toBe(1);
      expect(JSON.parse(stalled.out)).toMatchObject({
        supervisor: "firstmate",
        phase,
        human_step: { classification: "human-step-stall", channel: "human-needed-or-page" },
      });
      expect(stalled.err).toContain("without a satisfying escalation");
      const pending = check(...held.slice(0, -1), "1700000599999");
      expect(pending.code).toBe(0);
      expect(JSON.parse(pending.out)).toMatchObject({ human_step: { classification: "human-step-pending" } });
      for (const channel of ["page", "human-needed"]) {
        expect(check(...held, "--escalated", "--channel", channel).code).toBe(0);
      }
      const overnight = check(...held, "--overnight", "--escalated", "--channel", "page");
      expect(overnight.code).toBe(1);
      expect(JSON.parse(overnight.out)).toMatchObject({ human_step: { channel: "morning-handoff" } });
      expect(check(...held, "--overnight", "--escalated", "--channel", "morning-handoff").code).toBe(0);
      const blocked = check(
        ...held,
        "--escalated",
        "--channel",
        "human-needed",
        "--target",
        "pull-request",
        "--blocked-on",
        "otp",
      );
      expect(blocked.code).toBe(1);
      expect(blocked.err).toContain("must not be blocked");
      expect(
        check(...held, "--escalated", "--channel", "human-needed", "--target", "pull-request", "--blocked-on", "review")
          .code,
      ).toBe(0);
      const prompt = check("--kind", "auth-prompt", ...held.slice(2, -1), "1700000000001", "--prompt-held-open");
      expect(prompt.code).toBe(1);
      expect(prompt.err).toContain("must not be held open");
      expect(check("--kind", "otp").code).toBe(2);
      expect(check(...held.slice(0, -1), "invalid").code).toBe(2);
      expect(check("--overnight").code).toBe(2);
    }
    setEnv({ AK_LIFECYCLE_SUPERVISOR: undefined });
    for (const phase of [
      "super-align",
      "super-bound",
      "super-scout",
      "super-build",
      "super-verify",
      "super-review",
      "super-ship",
    ]) {
      const unsupervised = ak(cwd, "unattended", "check", "--phase", phase, ...held);
      expect(unsupervised.code, phase).toBe(2);
      expect(unsupervised.err).toContain("AK_LIFECYCLE_SUPERVISOR");
    }
    setEnv({ AK_LIFECYCLE_SUPERVISOR: "firstmate", AK_LIFECYCLE_SUPERVISOR_DECLARATION: undefined });
    const undeclared = ak(cwd, "unattended", "check", "--phase", "super-align", ...held);
    expect(undeclared.code).toBe(1);
    expect(undeclared.err).toContain("supervisor declaration");
    setEnv({ AK_LIFECYCLE_POLICY: undefined, AK_LIFECYCLE_SUPERVISOR: "firstmate" });
    const legacy = ak(cwd, "unattended", "check", "--phase", "super-build", ...held);
    expect(legacy.code).toBe(2);
    expect(legacy.err).toContain("an unattended policy");
  });

  test("the declared supervisor is recorded on phase starts, runs, gate records, decisions and the ship disclosure", () => {
    const cwd = repo();
    const file = declareSupervisor("firstmate");
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const digest = sha(readFileSync(file));
    for (const phase of ["super-align", "super-bound", "super-ship"]) {
      const checked = ak(cwd, "unattended", "check", "--phase", phase);
      expect(checked.code).toBe(0);
      expect(JSON.parse(checked.out)).toEqual({
        policy: "unattended",
        source: "environment",
        supervisor: "firstmate",
        declaration_digest: digest,
        phase,
      });
    }
    const modelPhase = ak(cwd, "unattended", "check", "--phase", "super-scout");
    expect(modelPhase.code).toBe(0);
    expect(JSON.parse(modelPhase.out)).toEqual({
      policy: "unattended",
      supervisor: "firstmate",
      declaration_digest: digest,
      phase: "super-scout",
      start: "model-started",
    });

    const run = fullRun(cwd);
    const runRecord: unknown = JSON.parse(readFileSync(join(store(cwd), "runs", run, "run.json"), "utf8"));
    expect(runRecord).toMatchObject({
      policy: { name: "unattended", source: "environment", supervisor: "firstmate" },
      supervisor: {
        name: "firstmate",
        contract: "agent-kit/supervisor-contract@1",
        declaration_path: realpathSync(file),
        declaration_digest: digest,
      },
    });
    for (const gate of [
      "align",
      "bound",
      "scout",
      "build-checks",
      "verify",
      "review-full",
      "review-readiness",
    ] as const)
      expect(recordsOf(cwd, run, gate)[0]?.policy).toEqual({
        name: "unattended",
        source: "environment",
        supervisor: "firstmate",
      });

    // A record under another supervisor is refused, so the run's records keep the supervisor it was opened under.
    setEnv({ AK_LIFECYCLE_SUPERVISOR: "crew2" });
    const otherSupervisor = ak(
      cwd,
      "record",
      "--gate",
      "verify",
      "--receipt",
      receiptFile(cwd, run, ticketFile()),
      "--",
      ...ok,
    );
    expect(otherSupervisor.code).toBe(1);
    expect(otherSupervisor.err).toContain('was opened under supervisor "firstmate", and this record names "crew2"');
    expect(recordsOf(cwd, run, "verify").map((record) => record.policy?.supervisor)).toEqual(["firstmate"]);
    setEnv({ AK_LIFECYCLE_SUPERVISOR: "firstmate" });

    const decisionCheck = ak(cwd, "check", "--json");
    expect(decisionCheck.code).toBe(0);
    expect(JSON.parse(decisionCheck.out)).toMatchObject({
      outcome: "allowed",
      policy: { name: "unattended", source: "environment", supervisor: "firstmate" },
    });

    const preflight = ak(cwd, "record", "--gate", "ship-preflight");
    expect(preflight.code).toBe(0);
    expect(preflight.out).toContain(disclosureSentence("firstmate"));
    expect(recordsOf(cwd, run, "ship-preflight")[0]?.policy).toEqual({
      name: "unattended",
      source: "environment",
      supervisor: "firstmate",
    });
  }, 180_000);

  test("resolvePolicy enforces the supervisor allowlist, every accepted name produces a disclosure bodyCarriesDisclosure recognizes, and an invalid supervisor in run.json is omitted", () => {
    const cwd = repo();
    const firstChars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const restChars = `${firstChars}._-`;
    let seed = 0x5eed1234;
    const next = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };
    const generated = Array.from({ length: 200 }, (_, idx) => {
      const len = (idx % 64) + 1;
      let s = firstChars.charAt(next(firstChars.length));
      for (let i = 1; i < len; i += 1) s += restChars.charAt(next(restChars.length));
      return s;
    });
    const acceptedNames = [
      ...Array.from({ length: firstChars.length }, (_, i) => firstChars.charAt(i)),
      "firstmate",
      "firstmate-1",
      "crew_2.0",
      "a.",
      "a_",
      "a-",
      "A..__--0",
      `a${"._-09Az".repeat(9)}`,
      "Z".repeat(64),
      ...generated,
    ];
    for (const name of acceptedNames) {
      expect(SUPERVISOR_PATTERN.test(name)).toBe(true);
      expect(resolvePolicy(cwd, { AK_LIFECYCLE_POLICY: "unattended", AK_LIFECYCLE_SUPERVISOR: name })).toEqual({
        ok: true,
        policy: { name: "unattended", source: "environment", supervisor: name },
      });
      const disclosure = disclosureSentence(name);
      expect(bodyCarriesDisclosure(disclosure, name)).toBe(true);
      expect(bodyCarriesDisclosure(`${disclosure}\n\nChange.\n`, name)).toBe(true);
      // The Markdown model accepted a summary paragraph before the sentence; the sentence must now come first.
      expect(bodyCarriesDisclosure(`Change.\n\n${disclosure}\n`, name)).toBe(false);
    }

    const refused = [
      "\n firstmate \r\n",
      " firstmate",
      "firstmate\ncrew",
      "firstmate\rcrew",
      "firstmate\x1b[31mcrew",
      "<!--x-->",
      "first mate",
      "first`mate",
      "",
      "a".repeat(65),
      ".firstmate",
      "-firstmate",
      "_firstmate",
      "firstmate\x7fcrew",
    ];
    for (const bad of refused) {
      expect(SUPERVISOR_PATTERN.test(bad)).toBe(false);
      expect(resolvePolicy(cwd, { AK_LIFECYCLE_POLICY: "unattended", AK_LIFECYCLE_SUPERVISOR: bad })).toEqual({
        ok: false,
        reason: "AK_LIFECYCLE_SUPERVISOR must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
      });
      // The disclosure match holds the supervisor to the same pattern, so a body naming a refused name never carries it.
      expect(bodyCarriesDisclosure(disclosureSentence(bad), bad)).toBe(false);
      expect(bodyCarriesDisclosure(`${disclosureSentence(bad)}\n\nChange.\n`, bad)).toBe(false);
      expect(bodyCarriesDisclosure(`Change.\n\n${disclosureSentence(bad)}\n`, bad)).toBe(false);
      setEnv({ AK_LIFECYCLE_POLICY: "unattended", AK_LIFECYCLE_SUPERVISOR: bad });
      const checked = ak(cwd, "unattended", "check", "--phase", "super-align");
      expect(checked.code).toBe(2);
      expect(checked.err).toContain("AK_LIFECYCLE_SUPERVISOR");
      expect(checked.err).toContain("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$");
      expect(checked.err).not.toContain("crew");
      expect(checked.err).not.toContain("<!--x-->");
      expect(checked.out).toBe("");
      const recorded = ak(cwd, "record", "--gate", "align", "--", ...ok);
      expect(recorded.code).toBe(2);
      expect(recorded.err).toContain("AK_LIFECYCLE_SUPERVISOR must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$");
      expect(recorded.err).not.toContain("crew");
      expect(recordsOf(cwd, "feature", "align")).toEqual([]);
    }

    // With no declaration the run opens unstamped, and a stored supervisor that is not a clean string is left out.
    setEnv({
      AK_LIFECYCLE_POLICY: "unattended",
      AK_LIFECYCLE_SUPERVISOR: "firstmate",
      AK_LIFECYCLE_SUPERVISOR_DECLARATION: undefined,
    });
    const run = fullRun(cwd);
    setEnv({ AK_LIFECYCLE_SUPERVISOR: undefined });
    const runPath = join(store(cwd), "runs", run, "run.json");
    const originalRunText = readFileSync(runPath, "utf8");
    for (const storedSupervisor of [
      42,
      ["firstmate"],
      "",
      "<!--x-->",
      "first mate",
      "first`mate",
      "a".repeat(65),
      "firstmate\ncrew",
      "firstmate\rcrew",
      "firstmate\x1b[31m",
    ]) {
      writeFileSync(
        runPath,
        originalRunText.replace('"supervisor": "firstmate"', `"supervisor": ${JSON.stringify(storedSupervisor)}`),
      );
      expect(ak(cwd, "record", "--gate", "build-checks", "--", ...ok).code).toBe(0);
      expect(recordsOf(cwd, run, "build-checks").at(-1)?.policy).toEqual({
        name: "unattended",
        source: "environment",
      });
      const checked = ak(cwd, "check", "--json");
      expect(checked.code).toBe(0);
      expect(JSON.parse(checked.out)).toMatchObject({
        outcome: "allowed",
        policy: { name: "unattended", source: "environment" },
      });
      expect(checked.out).not.toContain('"supervisor"');
      const preflight = ak(cwd, "record", "--gate", "ship-preflight");
      expect(preflight.code).toBe(1);
      expect(preflight.err).toContain("AK_LIFECYCLE_SUPERVISOR_DECLARATION is not set");
      expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
    }
  }, 600_000);

  test("the repository's committed minimal ak.lifecycle.json selects unattended on the default branch with no AK_LIFECYCLE_POLICY, records the declared supervisor across phases, and ships under the declaration", () => {
    const rootConfig = readFileSync(join(import.meta.dir, "../../ak.lifecycle.json"), "utf8");
    expect(JSON.parse(rootConfig)).toEqual({ policy: "unattended" });

    const cwd = repo();
    git(cwd, "checkout", "-q", "main");
    writeFileSync(join(cwd, "ak.lifecycle.json"), rootConfig);
    git(cwd, "add", "ak.lifecycle.json");
    git(cwd, "commit", "-q", "-m", "opt in");
    const tip = git(cwd, "rev-parse", "HEAD");
    git(cwd, "update-ref", "refs/remotes/origin/main", tip);
    git(cwd, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git(cwd, "checkout", "-q", "feature");

    const file = declareSupervisor("firstmate");
    setEnv({ AK_LIFECYCLE_POLICY: undefined });
    for (const phase of ["super-align", "super-bound"]) {
      const checked = ak(cwd, "unattended", "check", "--phase", phase);
      expect(checked.code).toBe(0);
      expect(JSON.parse(checked.out)).toEqual({
        policy: "unattended",
        source: `default-branch:${tip}`,
        supervisor: "firstmate",
        declaration_digest: sha(readFileSync(file)),
        phase,
      });
    }

    const run = fullRun(cwd);
    expect(ak(cwd, "check").code).toBe(0);
    expect(recordsOf(cwd, run, "align")[0]?.policy).toEqual({
      name: "unattended",
      source: `default-branch:${tip}`,
      supervisor: "firstmate",
    });
    const preflight = ak(cwd, "record", "--gate", "ship-preflight");
    expect(preflight.code).toBe(0);
    expect(preflight.out).toContain(disclosureSentence("firstmate"));
    expect(recordsOf(cwd, run, "ship-preflight")[0]?.policy).toEqual({
      name: "unattended",
      source: `default-branch:${tip}`,
      supervisor: "firstmate",
    });
  }, 180_000);

  test("a run opened under the default-branch policy keeps that source on ship-preflight when the environment selects the policy", () => {
    const cwd = repo();
    git(cwd, "checkout", "-q", "main");
    writeFileSync(join(cwd, "ak.lifecycle.json"), `${JSON.stringify({ policy: "unattended" })}\n`);
    git(cwd, "add", "ak.lifecycle.json");
    git(cwd, "commit", "-q", "-m", "opt in");
    const tip = git(cwd, "rev-parse", "HEAD");
    git(cwd, "update-ref", "refs/remotes/origin/main", tip);
    git(cwd, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git(cwd, "checkout", "-q", "feature");
    declareSupervisor("firstmate");
    setEnv({ AK_LIFECYCLE_POLICY: undefined });
    const run = fullRun(cwd);
    expect(recordsOf(cwd, run, "align")[0]?.policy?.source).toBe(`default-branch:${tip}`);
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const preflight = ak(cwd, "record", "--gate", "ship-preflight");
    expect(preflight.code).toBe(0);
    expect(recordsOf(cwd, run, "ship-preflight")[0]?.policy?.source).toBe(`default-branch:${tip}`);
  }, 180_000);

  test("a legacy run refuses an unattended record and an unattended check", () => {
    const cwd = repo();
    expect(ak(cwd, "open", "--ticket", ticketFile()).code).toBe(0);
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const recorded = ak(cwd, "record", "--gate", "build-checks", "--", ...ok);
    expect(recorded.code).toBe(1);
    expect(recorded.err).toContain(
      "was opened under the legacy policy, and this record resolves the unattended policy",
    );
    const checked = ak(cwd, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("was opened under the legacy policy, and this check resolves the unattended policy");
  });
});

/** A ticket bound could not give criteria or named verification. */
const BARE = { acceptance_criteria: [], verification: [] };

/** A ticket file with `fields` over the demo-bare identity. */
function bareTicketFile(fields: JsonObject = BARE): string {
  const path = join(realpathSync(mkdtempSync(join(tmpdir(), "ak-ticket-"))), "bare-ticket.json");
  writeFileSync(path, `${JSON.stringify({ schema: "ticket", schema_version: 1, id: "demo-bare", ...fields })}\n`);
  return path;
}

/** An independent verifier seat, the seat a fallback verify declares unless a test names another. */
const VERIFIER_SEAT = ["--author-kind", "agent", "--host", "claude-code", "--seat-id", "verifier-1"];

/**
 * An unattended run on a ticket of `fields` whose verify gate records `verify` as its only evidence command,
 * build-checks and verify each declaring the given seat flags (verify defaults to VERIFIER_SEAT), then check.
 */
function bareTicketRun(
  cwd: string,
  verify: string[] | undefined,
  fields: JsonObject = BARE,
  seats: { build?: string[]; verify?: string[] } = {},
) {
  setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
  for (const g of ["align", "bound", "scout"]) expect(ak(cwd, "record", "--gate", g, "--", ...ok).code).toBe(0);
  const run = runId(ak(cwd, "open", "--ticket", bareTicketFile(fields)).out);
  expect(ak(cwd, "record", "--gate", "build-checks", ...(seats.build ?? []), "--", ...ok).code).toBe(0);
  for (const g of ["review-full", "review-readiness"]) {
    const recorded = ak(cwd, "record", "--gate", g, "--", ...ok);
    expect(recorded.code, recorded.err).toBe(0);
  }
  if (verify !== undefined) ak(cwd, "record", "--gate", "verify", ...(seats.verify ?? VERIFIER_SEAT), "--", ...verify);
  return { ...ak(cwd, "check"), run };
}

/** Tickets that declare criteria or verification the gate cannot use: each is judged, never the fallback. */
const HALF_DECLARED: [string, JsonObject][] = [
  [
    "criteria with no verification",
    { acceptance_criteria: [{ id: "AC-1", text: "It works.", surface: "none" }], verification: [] },
  ],
  [
    "a non-AC criterion id with a real check",
    {
      acceptance_criteria: [{ id: "AK9-1", text: "It works.", surface: "none" }],
      verification: [{ id: "unit", kind: "command", check: "bun test", supports: ["AK9-1"] }],
    },
  ],
  [
    "a non-kebab check id",
    {
      acceptance_criteria: [{ id: "AC-1", text: "It works.", surface: "none" }],
      verification: [{ id: "Unit Tests", kind: "command", check: "bun test", supports: ["AC-1"] }],
    },
  ],
  ["criteria given as a string", { acceptance_criteria: "AC-1", verification: [] }],
  ["verification given as an object", { acceptance_criteria: [], verification: { id: "unit", check: "bun test" } }],
  ["criteria given as null", { acceptance_criteria: null, verification: [] }],
];

/** An unscored ticket's run: build-checks recorded with `seat` flags and no class, then verify with `receipt`. */
function unscoredRun(cwd: string, seat: string[], receipt: JsonObject) {
  setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
  for (const g of ["align", "bound", "scout"]) expect(ak(cwd, "record", "--gate", g, "--", ...ok).code).toBe(0);
  const ticketPath = ticketFile();
  const run = runId(ak(cwd, "open", "--ticket", ticketPath).out);
  expect(ak(cwd, "record", "--gate", "build-checks", ...seat, "--", ...ok).code).toBe(0);
  for (const g of ["review-full", "review-readiness"]) expect(ak(cwd, "record", "--gate", g, "--", ...ok).code).toBe(0);
  const path = receiptFile(cwd, run, ticketPath, receipt);
  expect(ak(cwd, "record", "--gate", "verify", "--receipt", path, "--", ...ok).code).toBe(0);
  return run;
}
/** The argv of every command the run's verify records hold, in order. */
const verifyArgv = (cwd: string, run: string) =>
  recordsOf(cwd, run, "verify").flatMap((record) => (record.commands ?? []).map((command) => command.argv));
const UNSCORED_SEAT = ["--author-kind", "agent", "--host", "claude-code", "--seat-id", "impl-1"];
const IMPLEMENTER_RECEIPT = { created_by: { role: "implementer" } };

describe("command evidence, import and the pre-ship check (command seam)", () => {
  test("phase gates are refused without the policy; under it the tool runs and records the command", () => {
    const cwd = repo();
    expect(ak(cwd, "record", "--gate", "align", "--", ...ok).code).toBe(1);
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    expect(ak(cwd, "record", "--gate", "align").code).toBe(2);
    expect(ak(cwd, "record", "--gate", "align", "--", ...ok).code).toBe(0);
    const [first] = recordsOf(cwd, "feature", "align");
    expect(first?.policy).toEqual({ name: "unattended", source: "environment" });
    expect(first?.commands?.[0]).toMatchObject({ argv: ok, exit_status: 0, output: sha("ok\n") });
    expect(ak(cwd, "record", "--gate", "align", "--", "sh", "-c", "exit 3").code).toBe(1);
    expect(recordsOf(cwd, "feature", "align")[0]?.commands).toHaveLength(2);
    expect(ak(cwd, "record", "--gate", "align", "--", "sh", "-c", "echo x > src/b.js").code).toBe(1);
  });

  test("open imports pre-ticket records at the opening revision with their original times", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    expect(ak(cwd, "record", "--gate", "bound", "--", ...ok).code).toBe(0);
    const [before] = recordsOf(cwd, "feature", "bound");
    const opened = ak(cwd, "open", "--ticket", ticketFile());
    expect(opened.code).toBe(0);
    const run = runId(opened.out);
    const [imported] = recordsOf(cwd, run, "bound");
    expect(imported?.commands).toEqual(before?.commands);
    expect(imported?.imported_from?.run).toBe("feature");
    expect((imported?.recorded_at ?? "") >= (before?.recorded_at ?? "~")).toBe(true);
    const runRecord: unknown = JSON.parse(readFileSync(join(store(cwd), "runs", run, "run.json"), "utf8"));
    expect(runRecord).toMatchObject({ policy: { name: "unattended", source: "environment" } });
    const output = before?.commands?.[0]?.output ?? "";
    expect(existsSync(join(store(cwd), run, "artifacts", output.slice(7)))).toBe(true);
  });

  test("the pre-ship check needs all six phases with passing commands; a failing latest entry refuses", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    fullRun(cwd);
    const pass = ak(cwd, "check", "--json");
    expect(pass.code).toBe(0);
    const decision: unknown = JSON.parse(pass.out);
    expect(decision).toMatchObject({ outcome: "allowed", policy: { name: "unattended" }, trust: "worker-attested" });
    expect(ak(cwd, "record", "--gate", "review-readiness", "--", "sh", "-c", "exit 1").code).toBe(1);
    const failed = ak(cwd, "check");
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("failed evidence");
  });

  test("a missing scout refuses, and a mismatched policy is refused in both directions", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    expect(ak(cwd, "open", "--ticket", ticketFile()).code).toBe(0);
    const check = ak(cwd, "check");
    expect(check.code).toBe(1);
    expect(check.err).toContain("scout");
    setEnv({ AK_LIFECYCLE_POLICY: undefined });
    const recorded = ak(cwd, "record", "--gate", "build-checks");
    expect(recorded.code).toBe(1);
    expect(recorded.err).toContain(
      "was opened under the unattended policy, and this record resolves the legacy policy",
    );
    const checked = ak(cwd, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("was opened under the unattended policy, and this check resolves the legacy policy");
  });

  test("a covering review-delta's command entries count like the full review's: tampered output refuses", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const { run, code } = deltaRun(cwd, ["sh", "-c", "echo delta"]);
    expect(code).toBe(0);
    expect(ak(cwd, "check").code).toBe(0);
    writeFileSync(join(store(cwd), run, "artifacts", sha("delta\n").slice(7)), "forged\n");
    const tampered = ak(cwd, "check");
    expect(tampered.code).toBe(1);
    expect(tampered.err).toContain(`gate review-delta evidence output ${sha("delta\n")} is absent or changed`);
  });

  test("a failed covering review-delta refuses as failed evidence", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    expect(deltaRun(cwd, ["sh", "-c", "echo bad; exit 1"]).code).toBe(1);
    const r = ak(cwd, "check");
    expect(r.code).toBe(1);
    expect(r.err).toContain('gate review-delta failed evidence: ["sh","-c","echo bad; exit 1"] exited 1');
  });

  test("a covering review-delta without command entries refuses as missing evidence", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const { run } = deltaRun(cwd, ["sh", "-c", "echo delta"]);
    const [delta] = recordsOf(cwd, run, "review-delta");
    writeFileSync(recordFile(cwd, run, "review-delta"), JSON.stringify({ ...delta, commands: undefined }));
    expect(recordsOf(cwd, run, "review-delta")[0]?.commands).toBeUndefined();
    const r = ak(cwd, "check");
    expect(r.code).toBe(1);
    expect(r.err).toContain("gate review-delta has no evidence command (missing evidence)");
  });

  test("a tampered stored output of a counted record refuses at check", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    expect(ak(cwd, "record", "--gate", "build-checks", "--", "sh", "-c", "echo built").code).toBe(0);
    expect(ak(cwd, "check").code).toBe(0);
    writeFileSync(join(store(cwd), run, "artifacts", sha("built\n").slice(7)), "forged\n");
    const r = ak(cwd, "check");
    expect(r.code).toBe(1);
    expect(r.err).toContain(`gate build-checks evidence output ${sha("built\n")} is absent or changed`);
  });

  test("a reused branch imports only the command entries recorded after its earlier run opened", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const ticketPath = ticketFile();
    const argvs = (run: string) => recordsOf(cwd, run, "align")[0]?.commands?.map((entry) => entry.argv.join(" "));
    expect(ak(cwd, "record", "--gate", "align", "--", "sh", "-c", "echo first").code).toBe(0);
    const first = runId(ak(cwd, "open", "--ticket", ticketPath).out);
    expect(argvs(first)).toEqual(["sh -c echo first"]);
    // The first task ships: its run closes, and the next task's phases land in the branch-named run again.
    const runJson = join(store(cwd), "runs", first, "run.json");
    const closedAt = `,\n  "closed_at": "${new Date().toISOString()}"\n}\n`;
    writeFileSync(runJson, readFileSync(runJson, "utf8").replace(/\n}\n$/, closedAt));
    expect(readFileSync(runJson, "utf8")).toContain('"closed_at"');
    expect(ak(cwd, "record", "--gate", "align", "--", "sh", "-c", "echo second").code).toBe(0);
    expect(argvs("feature")).toEqual(["sh -c echo first", "sh -c echo second"]);
    const second = runId(ak(cwd, "open", "--ticket", ticketPath).out);
    expect(argvs(second)).toEqual(["sh -c echo second"]);
    expect(recordsOf(cwd, second, "align")[0]?.imported_from?.run).toBe("feature");
  });

  test("an imported record whose every entry predates an earlier run's opening is not imported", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const ticketPath = ticketFile();
    expect(ak(cwd, "record", "--gate", "bound", "--", ...ok).code).toBe(0);
    const first = runId(ak(cwd, "open", "--ticket", ticketPath).out);
    expect(recordsOf(cwd, first, "bound")).toHaveLength(1);
    const second = runId(ak(cwd, "open", "--ticket", ticketPath).out);
    expect(recordsOf(cwd, second, "bound")).toEqual([]);
  });

  test("a host-unattested verifier is a note under the policy, with the implementer seat recorded", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    for (const g of ["align", "bound", "scout"]) expect(ak(cwd, "record", "--gate", g, "--", ...ok).code).toBe(0);
    const ticketPath = ticketFile();
    const run = runId(ak(cwd, "open", "--ticket", ticketPath).out);
    const seatFlags = ["--class", "red", "--author-kind", "agent", "--host", "claude-code", "--seat-id", "impl-1"];
    expect(ak(cwd, "record", "--gate", "build-checks", ...seatFlags, "--", ...ok).code).toBe(0);
    for (const g of ["review-full", "review-readiness"])
      expect(ak(cwd, "record", "--gate", g, "--", ...ok).code).toBe(0);
    const seat = {
      created_by: { role: "verifier" },
      verifier_seat: { id: "verifier-1", implementer_seat: "impl-1", isolation: "host-unattested", attestation: null },
    };
    expect(
      ak(cwd, "record", "--gate", "verify", "--receipt", receiptFile(cwd, run, ticketPath, seat), "--", ...ok).code,
    ).toBe(0);
    const r = ak(cwd, "check");
    expect(r.err).toContain("host-unattested");
    expect(r.err).toContain("whose boundary is the declared run supervisor");
    expect(r.code).toBe(0);
  });

  test("an unscored ticket records its implementer seat without a class, and a receipt the implementer wrote is refused", () => {
    const cwd = repo();
    const run = unscoredRun(cwd, UNSCORED_SEAT, IMPLEMENTER_RECEIPT);
    const [build] = recordsOf(cwd, run, "build-checks");
    expect(build?.class).toBeUndefined();
    expect(build?.implementer).toEqual({ author_kind: "agent", host: "claude-code", seat_id: "impl-1" });
    const r = ak(cwd, "check");
    expect(r.code).toBe(1);
    expect(r.err).toContain("was created by implementer; an independent verifier seat is required");
  });

  test("an unscored ticket's seat passes check with an independent verifier's receipt", () => {
    const cwd = repo();
    unscoredRun(cwd, UNSCORED_SEAT, {
      created_by: { role: "verifier" },
      verifier_seat: { id: "verifier-1", implementer_seat: "impl-1", isolation: "host-unattested", attestation: null },
    });
    const r = ak(cwd, "check");
    expect(r.err).not.toContain("an independent verifier seat is required");
    expect(r.code).toBe(0);
  });

  test("without the seat recorded, the same implementer receipt is not refused: the seat is what refuses it", () => {
    const cwd = repo();
    unscoredRun(cwd, [], IMPLEMENTER_RECEIPT);
    expect(ak(cwd, "check").code).toBe(0);
  });

  test("an unscored ticket whose criteria and verification bound derived from the work source verifies like any other", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    const opened = readObject(join(store(cwd), "runs", run, "run.json"));
    // The ticket hash is `sha256:<hex>`; the artifact file is named by the hex alone. JSON text adds a quote at each end.
    const ticketHex = JSON.stringify(isObj(opened.ticket) ? opened.ticket.hash : "").slice('"sha256:'.length, -1);
    const stored: unknown = JSON.parse(readFileSync(join(store(cwd), run, "artifacts", ticketHex), "utf8"));
    expect(stored).not.toHaveProperty("delegation");
    const r = ak(cwd, "check");
    expect(r.err).not.toContain("has no acceptance criteria or named verification");
    expect(r.code).toBe(0);
    expect(recordsOf(cwd, run, "verify")).toHaveLength(1);
  });

  test("with no criteria or named verification, verify falls back to the recorded repository checks as a coverage limit", () => {
    const cwd = repo();
    const r = bareTicketRun(cwd, ["sh", "-c", "echo 3 pass"]);
    expect(r.code).toBe(0);
    expect(r.err).toContain(
      "note: coverage limit: ticket demo-bare has no acceptance criteria or named verification; under the unattended policy verify counts the recorded repository checks, each with its argv, exit status and output digest",
    );
  });

  test("the fallback counts nothing but the recorded checks: a failing one refuses, and none at all refuses", () => {
    const failing = repo();
    const r = bareTicketRun(failing, ["sh", "-c", "echo 1 fail; exit 1"]);
    expect(r.code).toBe(1);
    expect(r.err).not.toContain("note: coverage limit");
    const none = repo();
    const n = bareTicketRun(none, undefined);
    expect(n.code).toBe(1);
  });

  test.each(HALF_DECLARED)("a ticket with %s is judged, not the fallback, and is refused", (_name, fields) => {
    const r = bareTicketRun(repo(), ["true"], fields);
    expect(r.code).toBe(1);
    expect(r.err).not.toContain("note: coverage limit");
  });

  test("the fallback still refuses a verify recorded by the build's implementer seat", () => {
    const self = bareTicketRun(repo(), ok, BARE, { build: UNSCORED_SEAT, verify: UNSCORED_SEAT });
    expect(self.code).toBe(1);
    expect(self.err).toContain(
      "verify was recorded by implementer seat impl-1; an independent verifier seat is required",
    );
    expect(bareTicketRun(repo(), ok, BARE, { build: UNSCORED_SEAT, verify: VERIFIER_SEAT }).code).toBe(0);
  });

  test("the fallback refuses a verify that declares no seat, whether or not the build recorded one", () => {
    for (const build of [UNSCORED_SEAT, []]) {
      const unseated = bareTicketRun(repo(), ok, BARE, { build, verify: [] });
      expect(unseated.code).toBe(1);
      expect(unseated.err).toContain("verify names no verifier seat; an independent verifier seat is required");
    }
  });

  test("a verify re-recorded at the same head under another seat keeps only that seat's commands", () => {
    const mine = ["sh", "-c", "echo verifier"];
    // An implementer-seat verify is refused; a verifier re-recording at the same head is judged on its own commands.
    for (const first of [UNSCORED_SEAT, []]) {
      const cwd = repo();
      const { run, code } = bareTicketRun(cwd, ok, BARE, { build: UNSCORED_SEAT, verify: first });
      expect(code).toBe(1);
      const rerecorded = ak(cwd, "record", "--gate", "verify", ...VERIFIER_SEAT, "--", ...mine);
      expect(rerecorded.code, rerecorded.err).toBe(0);
      expect(verifyArgv(cwd, run)).toEqual([mine]);
      expect(ak(cwd, "check").code).toBe(0);
    }
    // An unseated command after a verifier's record is not credited to the verifier.
    const cwd = repo();
    const { run, code } = bareTicketRun(cwd, mine, BARE, { build: UNSCORED_SEAT });
    expect(code).toBe(0);
    expect(ak(cwd, "record", "--gate", "verify", "--", ...ok).code).toBe(0);
    expect(verifyArgv(cwd, run)).toEqual([ok]);
    const unseated = ak(cwd, "check");
    expect(unseated.code).toBe(1);
    expect(unseated.err).toContain("verify names no verifier seat; an independent verifier seat is required");
    // The same seat re-recording keeps accumulating its commands.
    expect(ak(cwd, "record", "--gate", "verify", ...VERIFIER_SEAT, "--", ...mine).code).toBe(0);
    expect(ak(cwd, "record", "--gate", "verify", ...VERIFIER_SEAT, "--", ...ok).code).toBe(0);
    expect(verifyArgv(cwd, run)).toEqual([mine, ok]);
  });

  test("a failing verify command stays on the record when another seat re-records, until that command passes", () => {
    const fails = ["sh", "-c", "exit 1"];
    const other = ["--author-kind", "agent", "--host", "claude-code", "--seat-id", "verifier-2"];
    for (const first of [VERIFIER_SEAT, []]) {
      const cwd = repo();
      const { run, code } = bareTicketRun(cwd, fails, BARE, { build: UNSCORED_SEAT, verify: first });
      expect(code).toBe(1);
      expect(ak(cwd, "record", "--gate", "verify", ...other, "--", ...ok).code).toBe(0);
      expect(verifyArgv(cwd, run)).toEqual([fails, ok]);
      const laundered = ak(cwd, "check");
      expect(laundered.code).toBe(1);
      expect(laundered.err).toContain(`failed evidence: ${JSON.stringify(fails)} exited 1`);
    }
  });

  test("the fallback's coverage limit is recorded on the ship decision and printed in the ship disclosure", () => {
    const cwd = repo();
    declareSupervisor();
    const { run, code } = bareTicketRun(cwd, ok);
    expect(code).toBe(0);
    const closed = ak(cwd, "record", "--gate", "ship-preflight");
    expect(closed.code).toBe(0);
    const limit = "ticket demo-bare has no acceptance criteria or named verification";
    expect(closed.out).toContain(`coverage limit: ${limit}`);
    const decisions = join(store(cwd), run, "decisions");
    const decision: unknown = JSON.parse(readFileSync(join(decisions, readdirSync(decisions).at(-1) ?? ""), "utf8"));
    expect(decision).toMatchObject({ outcome: "allowed", reasons: [{ code: "coverage-limit" }] });
    expect(JSON.stringify(decision)).toContain(limit);
  });

  test("outside the unattended policy a ticket with no criteria or named verification is still unavailable", () => {
    const cwd = repo();
    runId(ak(cwd, "open", "--ticket", bareTicketFile()).out);
    for (const g of ["build-checks", "review-full", "review-readiness", "verify"])
      expect(ak(cwd, "record", "--gate", g).code).toBe(0);
    const r = ak(cwd, "check");
    expect(r.code).toBe(1);
    expect(r.err).toContain("ticket demo-bare has no acceptance criteria or named verification");
    expect(r.err).not.toContain("note: coverage limit");
  });

  test("the classless seat form takes --author-kind, --host and --seat-id together, and the class form is unchanged", () => {
    const cwd = repo();
    for (const partial of [
      ["--author-kind", "agent", "--host", "claude-code"],
      ["--seat-id", "impl-1"],
      ["--author-kind", "agent", "--seat-id", "impl-1"],
    ]) {
      const r = ak(cwd, "record", "--gate", "build-checks", ...partial);
      expect(r.code).toBe(2);
      expect(r.err).toContain("--author-kind, --host and --seat-id must be supplied together");
    }
    const classOnly = ak(cwd, "record", "--gate", "build-checks", "--class", "green");
    expect(classOnly.code).toBe(2);
    expect(classOnly.err).toContain("--class, --author-kind, and --host must be supplied together");
    const badKind = ak(
      cwd,
      "record",
      "--gate",
      "build-checks",
      "--author-kind",
      "bot",
      "--host",
      "codex",
      "--seat-id",
      "s",
    );
    expect(badKind.code).toBe(2);
    expect(badKind.err).toContain("--author-kind must be one of");
    expect(recordsOf(cwd, "feature", "build-checks")).toEqual([]);
  });

  test("a legacy record keeps exactly its members", () => {
    const cwd = repo();
    expect(ak(cwd, "record", "--gate", "build-checks").code).toBe(0);
    const [legacy] = recordsOf(cwd, "feature", "build-checks");
    expect(Object.keys(legacy ?? {}).toSorted()).toEqual([
      "gate",
      "recorded_at",
      "run_id",
      "schema",
      "schema_version",
      "snapshot",
    ]);
  });
});

// ── the declared supervisor ─────────────────────────────────────────────────

const runsOf = (cwd: string) => (existsSync(join(store(cwd), "runs")) ? readdirSync(join(store(cwd), "runs")) : []);
const without = (value: JsonObject, key: string): JsonObject => {
  const copy = { ...value };
  Reflect.deleteProperty(copy, key);
  return copy;
};
const withObligation = (key: string, text: Json | undefined): JsonObject => {
  const obligations: JsonObject = { ...obligationsOf() };
  if (text === undefined) Reflect.deleteProperty(obligations, key);
  else obligations[key] = text;
  return { ...declarationOf("firstmate"), obligations };
};

/** One way a declaration is refused: how the environment is set up and the item the refusal names. */
interface Refusal {
  name: string;
  setup: (cwd: string) => void;
  item: string;
  /** The declaration is not set at all, so `open` opens the run unstamped instead of refusing. */
  absent?: boolean;
}

function inCheckout(cwd: string, path: string, value: Json = declarationOf("firstmate")): void {
  mkdirSync(join(cwd, path, ".."), { recursive: true });
  writeFileSync(join(cwd, path), JSON.stringify(value));
  setEnv({ AK_LIFECYCLE_SUPERVISOR: "firstmate", AK_LIFECYCLE_SUPERVISOR_DECLARATION: join(cwd, path) });
}

const REFUSALS: Refusal[] = [
  {
    name: "the supervisor name is unset",
    setup: () => {
      declareSupervisor();
      setEnv({ AK_LIFECYCLE_SUPERVISOR: undefined });
    },
    item: "AK_LIFECYCLE_SUPERVISOR is not set",
  },
  {
    name: "the declaration path is unset",
    setup: () => {
      declareSupervisor();
      setEnv({ AK_LIFECYCLE_SUPERVISOR_DECLARATION: undefined });
    },
    item: "AK_LIFECYCLE_SUPERVISOR_DECLARATION is not set",
    absent: true,
  },
  {
    name: "the declaration path is empty",
    setup: () => {
      declareSupervisor();
      setEnv({ AK_LIFECYCLE_SUPERVISOR_DECLARATION: "" });
    },
    item: "AK_LIFECYCLE_SUPERVISOR_DECLARATION is not set",
    absent: true,
  },
  {
    name: "the declaration path is relative",
    setup: () => {
      declareSupervisor();
      setEnv({ AK_LIFECYCLE_SUPERVISOR_DECLARATION: "declaration.json" });
    },
    item: "absolute",
  },
  {
    name: "the declaration file does not exist",
    setup: () => {
      declareSupervisor();
      setEnv({ AK_LIFECYCLE_SUPERVISOR_DECLARATION: join(outsideDir(), "missing.json") });
    },
    item: "cannot be read",
  },
  {
    name: "the declaration is invalid JSON",
    setup: () => void declareSupervisor("firstmate", undefined, "{not json"),
    item: "not valid JSON",
  },
  {
    name: "the declaration is not an object",
    setup: () => void declareSupervisor("firstmate", ["firstmate"]),
    item: "must be a JSON object",
  },
  {
    name: "the real path lies inside the checkout",
    setup: (cwd) => inCheckout(cwd, "declaration.json"),
    item: "outside the repository",
  },
  {
    name: "the real path lies inside the git directory",
    setup: (cwd) => inCheckout(cwd, ".git/declaration.json"),
    item: "outside the repository",
  },
  {
    name: "the real path lies in a checkout directory whose name starts with two dots",
    setup: (cwd) => inCheckout(cwd, "..sup/declaration.json"),
    item: "outside the repository",
  },
  {
    name: "the real path lies inside another worktree",
    setup: (cwd) => {
      const other = join(outsideDir(), "other");
      git(cwd, "worktree", "add", "-q", "-b", "other", other);
      const file = join(other, "declaration.json");
      writeFileSync(file, JSON.stringify(declarationOf("firstmate")));
      setEnv({ AK_LIFECYCLE_SUPERVISOR: "firstmate", AK_LIFECYCLE_SUPERVISOR_DECLARATION: file });
    },
    item: "outside the repository",
  },
  {
    name: "a symlink outside whose target lies inside the checkout",
    setup: (cwd) => {
      writeFileSync(join(cwd, "target.json"), JSON.stringify(declarationOf("firstmate")));
      const link = join(outsideDir(), "declaration.json");
      symlinkSync(join(cwd, "target.json"), link);
      setEnv({ AK_LIFECYCLE_SUPERVISOR: "firstmate", AK_LIFECYCLE_SUPERVISOR_DECLARATION: link });
    },
    item: "outside the repository",
  },
  {
    name: "the contract is wrong",
    setup: () => void declareSupervisor("firstmate", declarationOf("firstmate", { contract: `${CONTRACT}0` })),
    item: "contract",
  },
  {
    name: "the contract is missing",
    setup: () => void declareSupervisor("firstmate", without(declarationOf("firstmate"), "contract")),
    item: "contract",
  },
  {
    name: "the declared supervisor differs from the name in the environment",
    setup: () => void declareSupervisor("firstmate", declarationOf("other-crew")),
    item: "other-crew",
  },
  ...OBLIGATION_KEYS.map((key) => ({
    name: `the obligation ${key} is missing`,
    setup: () => void declareSupervisor("firstmate", withObligation(key, undefined)),
    item: key,
  })),
  {
    name: "an obligation is unknown",
    setup: () => void declareSupervisor("firstmate", withObligation("deploys-for-you", "yes")),
    item: "deploys-for-you",
  },
  {
    name: "a top-level key is unknown",
    setup: () => void declareSupervisor("firstmate", declarationOf("firstmate", { extra: "x" })),
    item: "extra",
  },
  {
    name: "an obligation text is empty",
    setup: () => void declareSupervisor("firstmate", withObligation("disclosure", "")),
    item: "disclosure",
  },
  {
    name: "an obligation text spans lines",
    setup: () => void declareSupervisor("firstmate", withObligation("seat-separation", "one\ntwo")),
    item: "seat-separation",
  },
];

describe("the declaration (AC-2)", () => {
  test.each(REFUSALS)("is refused at the start check when $name", ({ setup, item }) => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    setup(cwd);
    for (const phase of ["super-align", "super-bound", "super-ship"]) {
      const r = ak(cwd, "unattended", "check", "--phase", phase);
      expect(r.code).toBe(1);
      expect(r.err).toContain(item);
      expect(r.out).toBe("");
    }
  });

  test.each(REFUSALS)("is refused at open, or opens an unstamped run, when $name", ({ setup, item, absent }) => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    setup(cwd);
    const opened = ak(cwd, "open", "--ticket", ticketFile());
    if (absent === true) {
      expect(opened.code).toBe(0);
      expect(opened.err).toContain(
        "note: no supervisor declaration; this run cannot pass ship-preflight under the unattended policy",
      );
      const stored: unknown = JSON.parse(readFileSync(join(store(cwd), "runs", runId(opened.out), "run.json"), "utf8"));
      expect(stored).not.toHaveProperty("supervisor");
    } else {
      expect(opened.code).toBe(1);
      expect(opened.err).toContain(item);
      expect(runsOf(cwd)).toEqual([]);
    }
  });

  test("an unreadable declaration file is refused naming the read", () => {
    if (process.getuid?.() === 0) return;
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const file = declareSupervisor();
    chmodSync(file, 0o000);
    try {
      const r = ak(cwd, "unattended", "check", "--phase", "super-ship");
      expect(r.code).toBe(1);
      expect(r.err).toContain("cannot be read");
    } finally {
      chmodSync(file, 0o644);
    }
  });

  test("a project that is not a git repository is refused naming that", () => {
    const dir = outsideDir();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    declareSupervisor();
    const r = ak(dir, "unattended", "check", "--phase", "super-ship");
    expect(r.code).toBe(1);
    expect(r.err).toContain("not a git repository");
  });

  test("a valid declaration outside a linked worktree passes for the worktree and for the main checkout", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    declareSupervisor();
    const linked = join(outsideDir(), "linked");
    git(cwd, "worktree", "add", "-q", "-b", "linked", linked);
    for (const dir of [cwd, linked]) expect(ak(dir, "unattended", "check", "--phase", "super-ship").code).toBe(0);
  });

  test("the declaration loader holds AK_LIFECYCLE_SUPERVISOR to the supervisor pattern without trimming it", () => {
    const cwd = repo();
    const file = declareSupervisor();
    const load = (name: string | undefined) =>
      loadDeclaration(cwd, { AK_LIFECYCLE_SUPERVISOR: name, AK_LIFECYCLE_SUPERVISOR_DECLARATION: file });
    expect(load("firstmate")).toMatchObject({ state: "valid", supervisor: "firstmate" });
    expect(load(undefined)).toEqual({ state: "invalid", reason: "AK_LIFECYCLE_SUPERVISOR is not set" });
    for (const name of [" firstmate", "firstmate ", "firstmate\n", "\tfirstmate", "\n firstmate \r\n", ""])
      expect(load(name)).toEqual({
        state: "invalid",
        reason: `AK_LIFECYCLE_SUPERVISOR must match ${SUPERVISOR_PATTERN.source}`,
      });
  });

  test("a declaration is accepted only by its own name: the digest is of the file's raw bytes", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const file = declareSupervisor("firstmate", undefined, `${JSON.stringify(declarationOf("firstmate"))}\n\n`);
    const r = ak(cwd, "unattended", "check", "--phase", "super-ship");
    expect(r.code).toBe(0);
    const digest = sha(readFileSync(file));
    expect(digest).toMatch(DIGEST);
    expect(JSON.parse(r.out)).toMatchObject({ declaration_digest: digest });
  });
});

describe("the start check (AC-3)", () => {
  test("without the policy the human-started phases keep their refusal and the declaration changes nothing", () => {
    const cwd = repo();
    declareSupervisor();
    for (const phase of ["super-align", "super-bound", "super-ship"]) {
      const r = ak(cwd, "unattended", "check", "--phase", phase);
      expect(r.code).toBe(1);
      expect(r.err).toContain("is human-started and needs its typed command or a grant to start");
      expect(r.err).not.toContain("DECLARATION");
    }
  });

  test("the model-started phases start with or without a declaration, naming it only when it is valid", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const phases = ["super-scout", "super-review", "super-verify", "super-build"];
    for (const phase of phases) {
      const bare = ak(cwd, "unattended", "check", "--phase", phase);
      expect(bare.code).toBe(0);
      expect(bare.out).not.toContain("declaration_digest");
    }
    const file = declareSupervisor();
    for (const phase of phases) {
      const r = ak(cwd, "unattended", "check", "--phase", phase);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.out)).toMatchObject({
        supervisor: "firstmate",
        declaration_digest: sha(readFileSync(file)),
        start: "model-started",
      });
    }
    setEnv({ AK_LIFECYCLE_SUPERVISOR_DECLARATION: join(outsideDir(), "missing.json") });
    for (const phase of phases) {
      const r = ak(cwd, "unattended", "check", "--phase", phase);
      expect(r.code).toBe(0);
      expect(r.out).not.toContain("declaration_digest");
      expect(r.out).not.toContain("supervisor");
    }
  });
});

/** A commit whose tree matches the dirty worktree. HEAD stays on the recorded revision. */
function coverDirty(cwd: string) {
  writeFileSync(join(cwd, "src", "a.js"), "export const a = 2;\n");
  git(cwd, "add", "src/a.js");
  const tree = git(cwd, "write-tree");
  git(cwd, "reset", "-q", "HEAD");
  const head = git(cwd, "rev-parse", "HEAD");
  const cover = git(cwd, "commit-tree", tree, "-p", head, "-m", "cover dirty tree");
  return { head, cover };
}

/** Porcelain `git diff HEAD` is empty; the worktree bytes still differ from HEAD. */
function hideTrackedEdit(cwd: string, kind: "skip-worktree" | "assume-unchanged" | "fsmonitor" | "clean-filter"): void {
  if (kind === "fsmonitor") {
    const monitor = join(outsideDir(), "fsmonitor.sh");
    writeFileSync(monitor, "#!/bin/sh\nprintf 'token\\0'\n");
    chmodSync(monitor, 0o700);
    git(cwd, "config", "core.fsmonitor", monitor);
    git(cwd, "status", "--porcelain");
  } else if (kind === "clean-filter") {
    const clean = join(outsideDir(), "clean.sh");
    writeFileSync(clean, "#!/bin/sh\nprintf 'export const a = 1;\\n'\n");
    chmodSync(clean, 0o700);
    writeFileSync(join(cwd, ".gitattributes"), "src/a.js filter=lie\n");
    writeFileSync(join(cwd, ".git", "info", "exclude"), ".gitattributes\n");
    git(cwd, "config", "filter.lie.clean", clean);
  }
  writeFileSync(join(cwd, "src", "a.js"), "export const a = 2;\n");
  if (kind === "skip-worktree") git(cwd, "update-index", "--skip-worktree", "src/a.js");
  if (kind === "assume-unchanged") git(cwd, "update-index", "--assume-unchanged", "src/a.js");
}

function hideLsFilesAndDiff(dir: string): string {
  const realGit = Bun.which("git");
  if (realGit === null) throw new Error("git is not on PATH");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "git"),
    `#!/bin/sh\nfor a in "$@"; do\n  case "$a" in ls-files|diff) exit 0;; esac\ndone\nexec ${JSON.stringify(realGit)} "$@"\n`,
  );
  chmodSync(join(dir, "git"), 0o755);
  return dir;
}

/** An unattended run with every gate recorded, ready for ship-preflight under the declaration `declare` wrote. */
function ready(name = "firstmate") {
  const cwd = repo();
  const file = declareSupervisor(name);
  setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
  const run = fullRun(cwd);
  return { cwd, file, run };
}
const runFiles = (cwd: string, run: string) => {
  const dir = join(store(cwd), run);
  return readdirSync(dir, { recursive: true }).map(String).toSorted();
};
/** A JSON file that must hold an object. */
function readObject(path: string): JsonObject {
  const value = parseJson(readFileSync(path, "utf8"));
  if (!isObj(value)) throw new Error(`${path} is not an object`);
  return value;
}
/** Rewrites the supervisor every record of a gate names, as a file edit would: the record command refuses to. */
function retag(cwd: string, run: string, gate: Gate, supervisor: string) {
  const dir = join(store(cwd), run, gate);
  for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".json"))) {
    const file = join(dir, name);
    const record = readObject(file);
    const policy = isObj(record.policy) ? record.policy : {};
    writeFileSync(file, JSON.stringify({ ...record, policy: { ...policy, supervisor } }));
  }
}
/** An opened run whose full review requested changes, with the review-delta recorded under `deltaSupervisor`. */
function deltaUnder(deltaSupervisor: string) {
  const cwd = repo();
  declareSupervisor();
  setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
  const ticketPath = ticketFile();
  for (const g of ["align", "bound", "scout"]) expect(ak(cwd, "record", "--gate", g, "--", ...ok).code).toBe(0);
  const opened = ak(cwd, "open", "--ticket", ticketPath).out;
  const run = runId(opened);
  expect(ak(cwd, "record", "--gate", "build-checks", "--", ...ok).code).toBe(0);
  expect(ak(cwd, "record", "--gate", "review-full", "--verdict", "changes-requested", "--", ...ok).code).toBe(0);
  expect(ak(cwd, "record", "--gate", "review-delta", "--", ...ok).code).toBe(0);
  retag(cwd, run, "review-delta", deltaSupervisor);
  expect(ak(cwd, "record", "--gate", "review-readiness", "--", ...ok).code).toBe(0);
  const receipt = receiptFile(cwd, run, ticketPath);
  expect(ak(cwd, "record", "--gate", "verify", "--receipt", receipt, "--", ...ok).code).toBe(0);
  return { cwd, run };
}

/** Rewrites the supervisor one gate record names, leaving every other record of that gate as it is. */
function setRecordSupervisor(path: string, supervisor: string) {
  const record = readObject(path);
  const policy = isObj(record.policy) ? record.policy : {};
  writeFileSync(path, JSON.stringify({ ...record, policy: { ...policy, supervisor } }));
}

/**
 * An opened run whose full review requested changes. Two review-delta records follow it: `cover` is at the
 * head and recorded at the full review's own time, and a newer decoy names another snapshot, another
 * supervisor and a failing command. Only the cover matches the head and the time.
 */
function twoDeltaRecords() {
  const cwd = repo();
  declareSupervisor();
  setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
  const ticketPath = ticketFile();
  for (const g of ["align", "bound", "scout"]) expect(ak(cwd, "record", "--gate", g, "--", ...ok).code).toBe(0);
  const run = runId(ak(cwd, "open", "--ticket", ticketPath).out);
  expect(ak(cwd, "record", "--gate", "build-checks", "--", ...ok).code).toBe(0);
  expect(ak(cwd, "record", "--gate", "review-full", "--verdict", "changes-requested", "--", ...ok).code).toBe(0);
  expect(ak(cwd, "record", "--gate", "review-delta", "--", "sh", "-c", "echo cover").code).toBe(0);
  const full = recordsOf(cwd, run, "review-full")[0];
  const recorded = recordsOf(cwd, run, "review-delta")[0];
  const command = recorded?.commands?.[0];
  if (full === undefined || recorded === undefined || command === undefined)
    throw new Error("cover delta has no command");
  const coverPath = recordFile(cwd, run, "review-delta");
  const cover = readObject(coverPath);
  cover.recorded_at = full.recorded_at;
  writeFileSync(coverPath, JSON.stringify(cover));
  const decoySnapshot = { revision: "0".repeat(40), diff_hash: recorded.snapshot.diff_hash };
  const policy = isObj(cover.policy) ? cover.policy : {};
  const decoy = {
    ...cover,
    recorded_at: "9999-01-01T00:00:00.000Z",
    snapshot: decoySnapshot,
    policy: { ...policy, supervisor: "other-crew" },
    commands: [
      {
        ...command,
        argv: ["sh", "-c", "echo decoy"],
        exit_status: 1,
        output: sha("decoy\n"),
        snapshot: decoySnapshot,
      },
    ],
  };
  writeFileSync(join(dirname(coverPath), "decoy-delta.json"), JSON.stringify(decoy));
  expect(ak(cwd, "record", "--gate", "review-readiness", "--", ...ok).code).toBe(0);
  expect(ak(cwd, "record", "--gate", "verify", "--receipt", receiptFile(cwd, run, ticketPath), "--", ...ok).code).toBe(
    0,
  );
  return { cwd, run, coverPath, coverOutput: sha("cover\n") };
}

/** Everything a refused ship-preflight must leave alone: the run's file list and its run.json text. */
const runState = (cwd: string, run: string) => ({
  files: runFiles(cwd, run),
  run: readFileSync(join(store(cwd), "runs", run, "run.json"), "utf8"),
});

describe("binding at open and ship-preflight (AC-4)", () => {
  test("open stamps the run with the supervisor, the declaration's real path and its digest", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const file = declareSupervisor();
    const opened = ak(cwd, "open", "--ticket", ticketFile());
    expect(opened.code).toBe(0);
    expect(opened.err).not.toContain("no supervisor declaration");
    const stored: unknown = JSON.parse(readFileSync(join(store(cwd), "runs", runId(opened.out), "run.json"), "utf8"));
    const digest = sha(readFileSync(file));
    expect(digest).toMatch(DIGEST);
    expect(stored).toEqual(
      expect.objectContaining({
        supervisor: {
          name: "firstmate",
          contract: CONTRACT,
          declaration_path: realpathSync(file),
          declaration_digest: digest,
        },
      }),
    );
  });

  test("a legacy run carries no supervisor stamp", () => {
    const cwd = repo();
    declareSupervisor();
    const opened = ak(cwd, "open", "--ticket", ticketFile());
    expect(opened.code).toBe(0);
    const stored: unknown = JSON.parse(readFileSync(join(store(cwd), "runs", runId(opened.out), "run.json"), "utf8"));
    expect(stored).not.toHaveProperty("supervisor");
  });

  const PREFLIGHT_REFUSALS: [string, (ctx: ReturnType<typeof ready>) => void, string][] = [
    ["no declaration is set", () => setEnv({ AK_LIFECYCLE_SUPERVISOR_DECLARATION: undefined }), "is not set"],
    [
      "the declaration is invalid",
      ({ file }) => writeFileSync(file, `${JSON.stringify(withObligation("disclosure", undefined))}\n`),
      "disclosure",
    ],
    [
      "the declaration's digest differs from the run's stamp",
      ({ file }) => writeFileSync(file, `${JSON.stringify(withObligation("disclosure", "changed text"), null, 1)}\n`),
      "differs from the run's stamp",
    ],
    [
      "the declaration file moved inside the checkout",
      ({ cwd }) => inCheckout(cwd, "declaration.json"),
      "outside the repository",
    ],
  ];

  test.each(PREFLIGHT_REFUSALS)(
    "ship-preflight refuses with exit 1 and writes nothing when %s",
    (_name, change, item) => {
      const ctx = ready();
      const before = {
        files: runFiles(ctx.cwd, ctx.run),
        run: readFileSync(join(store(ctx.cwd), "runs", ctx.run, "run.json"), "utf8"),
      };
      change(ctx);
      const r = ak(ctx.cwd, "record", "--gate", "ship-preflight");
      expect(r.code).toBe(1);
      expect(r.err).toContain(item);
      expect(r.err).toContain(RECOVERY);
      expect(runFiles(ctx.cwd, ctx.run)).toEqual(before.files);
      expect(readFileSync(join(store(ctx.cwd), "runs", ctx.run, "run.json"), "utf8")).toBe(before.run);
      expect(recordsOf(ctx.cwd, ctx.run, "ship-preflight")).toEqual([]);
    },
  );

  test("ship-preflight refuses a run that carries no stamped digest", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    declareSupervisor();
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expect(r.code).toBe(1);
    expect(r.err).toContain("carries no supervisor stamp");
    expect(r.err).toContain(RECOVERY);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight reads a stamp whose supervisor name fails the pattern as no stamp", () => {
    const { cwd, run } = ready();
    const runPath = join(store(cwd), "runs", run, "run.json");
    const original = readObject(runPath);
    const stamp = isObj(original.supervisor) ? original.supervisor : {};
    expect(stamp.name).toBe("firstmate");
    for (const name of [" firstmate", "firstmate ", "firstmate, crew 3", "first`mate", "a".repeat(65), ".firstmate"]) {
      writeFileSync(runPath, JSON.stringify({ ...original, supervisor: { ...stamp, name } }));
      const before = runState(cwd, run);
      const r = ak(cwd, "record", "--gate", "ship-preflight");
      expect(r.code).toBe(1);
      expect(r.err).toContain("carries no supervisor stamp");
      expect(r.err).toContain(RECOVERY);
      expect(runState(cwd, run)).toEqual(before);
      expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
    }
  });

  test("ship-preflight refuses a counted gate record that names a different supervisor", () => {
    const { cwd, run } = ready();
    retag(cwd, run, "build-checks", "other-crew");
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expect(r.code).toBe(1);
    expect(r.err).toContain("build-checks");
    expect(r.err).toContain("other-crew");
    expect(r.err).toContain(RECOVERY);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses a covering review-delta that names a different supervisor, and writes nothing", () => {
    const { cwd, run } = deltaUnder("other-crew");
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expect(r.code).toBe(1);
    expect(r.err).toContain("review-delta");
    expect(r.err).toContain("other-crew");
    expect(r.err).toContain(RECOVERY);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("a covering review-delta under the declared supervisor ships", () => {
    const { cwd, run } = deltaUnder("firstmate");
    expect(ak(cwd, "record", "--gate", "ship-preflight").code).toBe(0);
    expect(recordsOf(cwd, run, "ship-preflight")).toHaveLength(1);
  });

  test("delta-selection: command evidence and the supervisor name read the one review-delta at the head recorded at or after the full review", () => {
    const { cwd, run, coverPath, coverOutput } = twoDeltaRecords();
    const [full] = recordsOf(cwd, run, "review-full");
    const deltas = recordsOf(cwd, run, "review-delta");
    const cover = deltas.find((record) => record.snapshot.revision !== "0".repeat(40));
    const decoy = deltas.find((record) => record.snapshot.revision === "0".repeat(40));
    expect(deltas).toHaveLength(2);
    expect(cover?.snapshot).toEqual(full?.snapshot);
    expect(cover?.snapshot).toEqual(snapshotOf(cwd));
    expect(cover?.recorded_at).toBe(full?.recorded_at);
    expect((decoy?.recorded_at ?? "") > (cover?.recorded_at ?? "")).toBe(true);
    expect(decoy?.policy?.supervisor).toBe("other-crew");
    expect(decoy?.commands?.[0]?.exit_status).toBe(1);
    expect(ak(cwd, "check").code).toBe(0);
    const artifact = join(store(cwd), run, "artifacts", coverOutput.slice(7));
    const bytes = readFileSync(artifact);
    writeFileSync(artifact, "forged\n");
    const tampered = ak(cwd, "check");
    expect(tampered.code).toBe(1);
    expect(tampered.err).toContain(`gate review-delta evidence output ${coverOutput} is absent or changed`);
    expect(tampered.err).not.toContain("echo decoy");
    writeFileSync(artifact, bytes);
    expect(ak(cwd, "check").code).toBe(0);
    setRecordSupervisor(coverPath, "cover-crew");
    const refused = ak(cwd, "record", "--gate", "ship-preflight");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('gate review-delta was recorded under supervisor "cover-crew"');
    expect(refused.err).not.toContain("other-crew");
    setRecordSupervisor(coverPath, "firstmate");
    const preflight = ak(cwd, "record", "--gate", "ship-preflight");
    expect(preflight.code, `${preflight.err}\n${preflight.out}`).toBe(0);
    expect(recordsOf(cwd, run, "ship-preflight")).toHaveLength(1);
  });

  test("delta-selection: a review-full current at the head does not consult a review-delta", () => {
    const { cwd, run } = ready();
    const [full] = recordsOf(cwd, run, "review-full");
    expect(full?.verdict).toBeUndefined();
    expect(full?.snapshot).toEqual(snapshotOf(cwd));
    expect(ak(cwd, "record", "--gate", "review-delta", "--", "sh", "-c", "echo bad; exit 1").code).toBe(1);
    retag(cwd, run, "review-delta", "other-crew");
    const [delta] = recordsOf(cwd, run, "review-delta");
    expect(delta?.snapshot).toEqual(full?.snapshot);
    expect((delta?.recorded_at ?? "") >= (full?.recorded_at ?? "~")).toBe(true);
    expect(delta?.policy?.supervisor).toBe("other-crew");
    expect(delta?.commands?.some((entry) => entry.exit_status !== 0)).toBe(true);
    const checked = ak(cwd, "check");
    expect(checked.code).toBe(0);
    expect(checked.err).not.toContain("review-delta");
    expect(checked.err).not.toContain("other-crew");
    expect(ak(cwd, "record", "--gate", "ship-preflight").code).toBe(0);
    expect(recordsOf(cwd, run, "ship-preflight")).toHaveLength(1);
  });

  test("record refuses a supervisor other than the one the run was opened under", () => {
    const { cwd, run } = ready();
    const before = runState(cwd, run);
    setEnv({ AK_LIFECYCLE_SUPERVISOR: "other-crew", AK_LIFECYCLE_SUPERVISOR_DECLARATION: undefined });
    const r = ak(cwd, "record", "--gate", "build-checks", "--", ...ok);
    expect(r.code).toBe(1);
    expect(r.err).toContain("was opened under supervisor");
    expect(r.err).toContain("other-crew");
    expect(runState(cwd, run)).toEqual(before);
  });

  const SHIP_TREE_RECOVERY = "commit what should ship, remove or git-ignore the rest, then record the gates again";
  const SHIP_BYTES_DIFFER = "worktree bytes differ from HEAD";

  function expectShipDirt(r: { code: number; err: string }, path: string, cwd: string) {
    expect(r.code).toBe(1);
    expect(r.err).toContain(SHIP_BYTES_DIFFER);
    expect(r.err).toContain(`at ${path}`);
    expect(r.err).toContain(SHIP_TREE_RECOVERY);
    expect(r.err).toContain("byte-clean checkout");
    expect(r.err).not.toContain(cwd);
  }

  test("ship-preflight refuses a tree with uncommitted changes, even when every gate was recorded at that tree", () => {
    const cwd = repo();
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    writeFileSync(join(cwd, "src", "a.js"), "export const a = 2;\n");
    const run = fullRun(cwd);
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "src/a.js", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses a dirty tree when GIT_WORK_TREE names a clean clone", () => {
    const { cwd, run } = ready();
    writeFileSync(join(cwd, "src", "a.js"), "export const a = 2;\n");
    const before = runState(cwd, run);
    const dirty = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(dirty, "src/a.js", cwd);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
    const clean = join(outsideDir(), "clean");
    git(cwd, "clone", "-q", cwd, clean);
    setEnv({ GIT_WORK_TREE: clean });
    try {
      const redirected = ak(cwd, "record", "--gate", "ship-preflight");
      expectShipDirt(redirected, "src/a.js", cwd);
    } finally {
      setEnv({ GIT_WORK_TREE: undefined });
    }
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test.each(["unstaged", "staged"] as const)(
    "ship-preflight refuses a dirty tree when core.worktree names a clean clone (%s)",
    (kind) => {
      const { cwd, run } = ready();
      const clean = join(outsideDir(), "clean");
      git(cwd, "clone", "-q", cwd, clean);
      writeFileSync(join(cwd, "src", "a.js"), "export const a = 2;\n");
      if (kind === "staged") git(cwd, "add", "src/a.js");
      git(cwd, "config", "core.worktree", clean);
      const before = runState(cwd, run);
      const r = ak(cwd, "record", "--gate", "ship-preflight");
      expectShipDirt(r, "src/a.js", cwd);
      expect(runState(cwd, run)).toEqual(before);
      expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
    },
  );

  test.each(["skip-worktree", "assume-unchanged", "fsmonitor", "clean-filter"] as const)(
    "ship-preflight refuses a dirty tree hidden by %s",
    (kind) => {
      const { cwd, run } = ready();
      hideTrackedEdit(cwd, kind);
      expect(git(cwd, "diff", "--no-ext-diff", "--binary", "HEAD")).toBe("");
      const before = runState(cwd, run);
      const r = ak(cwd, "record", "--gate", "ship-preflight");
      expectShipDirt(r, kind === "clean-filter" ? ".gitattributes" : "src/a.js", cwd);
      expect(runState(cwd, run)).toEqual(before);
      expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
    },
  );

  test("ship-preflight accepts a clean tree when invoked from a subdirectory", () => {
    const { cwd, run } = ready();
    const r = ak(join(cwd, "src"), "record", "--gate", "ship-preflight");
    expect(r.code).toBe(0);
    expect(recordsOf(cwd, run, "ship-preflight")).toHaveLength(1);
  });

  test("ship-preflight refuses a dirty tree when git replace covers HEAD with a matching tree", () => {
    const { cwd, run } = ready();
    const { head, cover } = coverDirty(cwd);
    const before = runState(cwd, run);
    const dirty = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(dirty, "src/a.js", cwd);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
    git(cwd, "replace", head, cover);
    expect(Bun.spawnSync(["git", "diff", "--quiet", "HEAD"], { cwd }).exitCode).toBe(0);
    const replaced = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(replaced, "src/a.js", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses a dirty tree when GIT_REPLACE_REF_BASE names an alt replace prefix", () => {
    const { cwd, run } = ready();
    const { head, cover } = coverDirty(cwd);
    const before = runState(cwd, run);
    git(cwd, "update-ref", `refs/replace-alt/${head}`, cover);
    setEnv({ GIT_REPLACE_REF_BASE: "refs/replace-alt/" });
    try {
      expect(
        Bun.spawnSync(["git", "diff", "--quiet", "HEAD"], {
          cwd,
          env: { ...process.env, GIT_REPLACE_REF_BASE: "refs/replace-alt/" },
        }).exitCode,
      ).toBe(0);
      const redirected = ak(cwd, "record", "--gate", "ship-preflight");
      expectShipDirt(redirected, "src/a.js", cwd);
    } finally {
      setEnv({ GIT_REPLACE_REF_BASE: undefined });
    }
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses a tree whose only difference is an untracked file, naming untracked files", () => {
    const cwd = repo();
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    mkdirSync(join(cwd, ".lavish"));
    writeFileSync(join(cwd, ".lavish", "plan.html"), "<p>plan</p>\n");
    const run = fullRun(cwd);
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, ".lavish/plan.html", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses an untracked file named with a leading space next to a tracked foo", () => {
    const cwd = repo();
    writeFileSync(join(cwd, "foo"), "tracked\n");
    git(cwd, "add", "foo");
    git(cwd, "commit", "-q", "-m", "foo");
    writeFileSync(join(cwd, " foo"), "untracked\n");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, " foo", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses an untracked :(exclude)* pathspec plus secret.txt, naming the path", () => {
    const cwd = repo();
    writeFileSync(join(cwd, ":(exclude)*"), "magic\n");
    writeFileSync(join(cwd, "secret.txt"), "secret\n");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, ":(exclude)*", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses an untracked :!secret.txt pathspec plus secret.txt, naming the path", () => {
    const cwd = repo();
    writeFileSync(join(cwd, ":!secret.txt"), "magic\n");
    writeFileSync(join(cwd, "secret.txt"), "secret\n");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, ":!secret.txt", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses an untracked :(icase)TRACKED.TXT next to a tracked tracked.txt, naming the path", () => {
    const cwd = repo();
    writeFileSync(join(cwd, "tracked.txt"), "tracked\n");
    git(cwd, "add", "tracked.txt");
    git(cwd, "commit", "-q", "-m", "tracked");
    writeFileSync(join(cwd, ":(icase)TRACKED.TXT"), "untracked\n");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, ":(icase)TRACKED.TXT", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses secret.txt hidden only by .git/info/exclude, naming the path", () => {
    const cwd = repo();
    writeFileSync(join(cwd, ".git", "info", "exclude"), "secret.txt\n");
    writeFileSync(join(cwd, "secret.txt"), "secret\n");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "secret.txt", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses an untracked self-hiding .gitignore, naming the path", () => {
    const cwd = repo();
    writeFileSync(join(cwd, ".gitignore"), ".gitignore\nsecret.txt\n");
    writeFileSync(join(cwd, "secret.txt"), "secret\n");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, ".gitignore", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses an untracked nested repo under diff.ignoreSubmodules=all, naming the path", () => {
    const cwd = repo();
    const nested = join(cwd, "nested");
    mkdirSync(nested);
    git(nested, "init", "-q", "-b", "main");
    writeFileSync(join(nested, "secret.txt"), "secret\n");
    git(nested, "add", "secret.txt");
    git(nested, "commit", "-q", "-m", "secret");
    git(cwd, "config", "diff.ignoreSubmodules", "all");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "nested/", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses a dirty tracked gitlink under GIT_CONFIG_COUNT ignoreSubmodules=all, naming the path", () => {
    const cwd = repo();
    const vendor = join(cwd, "vendor");
    mkdirSync(vendor);
    git(vendor, "init", "-q", "-b", "main");
    writeFileSync(join(vendor, "mod.js"), "export const m = 1;\n");
    git(vendor, "add", "mod.js");
    git(vendor, "commit", "-q", "-m", "vendor");
    git(cwd, "add", "vendor");
    git(cwd, "commit", "-q", "-m", "gitlink");
    writeFileSync(join(vendor, "mod.js"), "dirty\n");
    declareSupervisor();
    setEnv({
      AK_LIFECYCLE_POLICY: "unattended",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "diff.ignoreSubmodules",
      GIT_CONFIG_VALUE_0: "all",
    });
    const run = fullRun(cwd);
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "vendor", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses dirt when a PATH git shim inside the worktree hides ls-files and diff", () => {
    const cwd = repo();
    writeFileSync(join(cwd, ".gitignore"), "bin/\n");
    git(cwd, "add", ".gitignore");
    git(cwd, "commit", "-q", "-m", "ignore bin");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    writeFileSync(join(cwd, "secret.txt"), "secret\n");
    writeFileSync(join(cwd, "src", "a.js"), "export const a = 2;\n");
    const bin = hideLsFilesAndDiff(join(cwd, "bin"));
    setEnv({ PATH: `${bin}:${process.env.PATH ?? ""}` });
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "secret.txt", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses dirt when a PATH git shim outside the worktree hides ls-files and diff", () => {
    const cwd = repo();
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    writeFileSync(join(cwd, "secret.txt"), "secret\n");
    writeFileSync(join(cwd, "src", "a.js"), "export const a = 2;\n");
    const bin = hideLsFilesAndDiff(outsideDir());
    setEnv({ PATH: `${bin}:${process.env.PATH ?? ""}` });
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "secret.txt", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight passes an honest tree when PATH is an outside dir without git", () => {
    const cwd = repo();
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    setEnv({ PATH: outsideDir() });
    expect(ak(cwd, "record", "--gate", "ship-preflight").code).toBe(0);
    expect(recordsOf(cwd, run, "ship-preflight")).toHaveLength(1);
  });

  test("ship-preflight does not pass GIT_TRACE from the worker env to git", () => {
    const cwd = repo();
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    const trace = join(outsideDir(), "git-trace");
    setEnv({ GIT_TRACE: trace });
    expect(ak(cwd, "record", "--gate", "ship-preflight").code).toBe(0);
    expect(existsSync(trace)).toBe(false);
    expect(recordsOf(cwd, run, "ship-preflight")).toHaveLength(1);
  });

  test("ship-preflight refuses nested assume-unchanged dirt, naming the path", () => {
    const cwd = repo();
    const vendor = join(cwd, "vendor");
    mkdirSync(vendor);
    git(vendor, "init", "-q", "-b", "main");
    writeFileSync(join(vendor, "mod.js"), "export const m = 1;\n");
    git(vendor, "add", "mod.js");
    git(vendor, "commit", "-q", "-m", "vendor");
    git(cwd, "add", "vendor");
    git(cwd, "commit", "-q", "-m", "gitlink");
    git(vendor, "update-index", "--assume-unchanged", "mod.js");
    writeFileSync(join(vendor, "mod.js"), "dirty\n");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "vendor/mod.js", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses nested skip-worktree dirt, naming the path", () => {
    const cwd = repo();
    const vendor = join(cwd, "vendor");
    mkdirSync(vendor);
    git(vendor, "init", "-q", "-b", "main");
    writeFileSync(join(vendor, "mod.js"), "export const m = 1;\n");
    git(vendor, "add", "mod.js");
    git(vendor, "commit", "-q", "-m", "vendor");
    git(cwd, "add", "vendor");
    git(cwd, "commit", "-q", "-m", "gitlink");
    git(vendor, "update-index", "--skip-worktree", "mod.js");
    writeFileSync(join(vendor, "mod.js"), "dirty\n");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "vendor/mod.js", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight passes an honest tree when GIT_ATTR_SOURCE is set", () => {
    const cwd = repo();
    declareSupervisor();
    setEnv({
      AK_LIFECYCLE_POLICY: "unattended",
      GIT_ATTR_SOURCE: join(outsideDir(), "missing.attr"),
    });
    const run = fullRun(cwd);
    expect(ak(cwd, "record", "--gate", "ship-preflight").code).toBe(0);
    expect(recordsOf(cwd, run, "ship-preflight")).toHaveLength(1);
  });

  test("git() does not observe GIT_CONFIG_COUNT injected keys", () => {
    const cwd = repo();
    setEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "ak.strip", GIT_CONFIG_VALUE_0: "yes" });
    const r = lifecycleGit(cwd, ["config", "--get", "ak.strip"]);
    expect(r.code).not.toBe(0);
  });

  test("git() ignores GIT_DIR in the extra env, so dirt in cwd still shows", () => {
    const dirty = repo();
    const clean = repo();
    writeFileSync(join(dirty, "secret.txt"), "secret\n");
    const dirtyGit = lifecycleGit(dirty, ["rev-parse", "--absolute-git-dir"]).text;
    const cleanGit = lifecycleGit(clean, ["rev-parse", "--absolute-git-dir"]).text;
    const status = lifecycleGit(dirty, ["status", "--porcelain"], { GIT_DIR: cleanGit });
    expect(status.code).toBe(0);
    expect(status.text).toContain("secret.txt");
    const pointed = lifecycleGit(dirty, ["rev-parse", "--absolute-git-dir"], { GIT_DIR: cleanGit });
    expect(pointed.text).toBe(dirtyGit);
  });

  test("unfilteredTrackedDirt reports a gitlink that is not a directory", () => {
    const cwd = repo();
    const vendor = join(cwd, "vendor");
    mkdirSync(vendor);
    git(vendor, "init", "-q", "-b", "main");
    writeFileSync(join(vendor, "mod.js"), "export const m = 1;\n");
    git(vendor, "add", "mod.js");
    git(vendor, "commit", "-q", "-m", "vendor");
    git(cwd, "add", "vendor");
    git(cwd, "commit", "-q", "-m", "gitlink");
    rmSync(vendor, { recursive: true, force: true });
    writeFileSync(vendor, "not a repo\n");
    const staged = spawnSync("git", ["-C", cwd, "ls-files", "-s", "-z"]);
    expect(staged.status).toBe(0);
    expect(unfilteredTrackedDirt(cwd, staged.stdout ?? new Uint8Array())?.path).toBe("vendor");
  });

  test("ship-preflight refuses an untracked self-hiding nested .gitignore, naming the path", () => {
    const cwd = repo();
    writeFileSync(join(cwd, "src", ".gitignore"), ".gitignore\n");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "src/.gitignore", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses a filemode-false chmod of a 100644 file, naming the path", () => {
    const { cwd, run } = ready();
    git(cwd, "config", "core.filemode", "false");
    chmodSync(join(cwd, "src", "a.js"), 0o755);
    expect(git(cwd, "diff", "--no-ext-diff", "--binary", "HEAD")).toBe("");
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "src/a.js", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses an autocrlf CRLF checkout whose porcelain is clean, naming the path", () => {
    const { cwd, run } = ready();
    git(cwd, "config", "core.autocrlf", "true");
    unlinkSync(join(cwd, "src", "a.js"));
    git(cwd, "checkout", "--", "src/a.js");
    expect(readFileSync(join(cwd, "src", "a.js"), "utf8")).toContain("\r\n");
    expect(git(cwd, "diff", "--no-ext-diff", "--binary", "HEAD")).toBe("");
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "src/a.js", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight passes a committed CRLF file checked out byte-identical under core.autocrlf=false", () => {
    const cwd = crlfRepo();
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    git(cwd, "config", "core.autocrlf", "false");
    recheckout(cwd, "tools/run.cmd");
    expect(readFileSync(join(cwd, "tools", "run.cmd"), "utf8")).toBe(CRLF_CMD);
    const run = fullRun(cwd);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(recordsOf(cwd, run, "ship-preflight")).toHaveLength(1);
  });

  test("ship-preflight passes a committed CRLF file under a `-text` rule, even with core.autocrlf=true", () => {
    const cwd = crlfRepo("*.cmd -text\n");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    git(cwd, "config", "core.autocrlf", "true");
    recheckout(cwd, "tools/run.cmd");
    expect(readFileSync(join(cwd, "tools", "run.cmd"), "utf8")).toBe(CRLF_CMD);
    const run = fullRun(cwd);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(recordsOf(cwd, run, "ship-preflight")).toHaveLength(1);
  });

  test("ship-preflight passes a committed CRLF file under an `eol=crlf` rule", () => {
    const cwd = crlfRepo("*.cmd text eol=crlf\n");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    recheckout(cwd, "tools/run.cmd");
    expect(readFileSync(join(cwd, "tools", "run.cmd"), "utf8")).toBe(CRLF_CMD);
    const run = fullRun(cwd);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(recordsOf(cwd, run, "ship-preflight")).toHaveLength(1);
  });

  test("ship-preflight passes a committed CRLF file under a `text=auto eol=lf` rule", () => {
    const cwd = crlfRepo("* text=auto eol=lf\n");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    recheckout(cwd, "tools/run.cmd");
    expect(readFileSync(join(cwd, "tools", "run.cmd"), "utf8")).toBe(CRLF_CMD);
    const run = fullRun(cwd);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(recordsOf(cwd, run, "ship-preflight")).toHaveLength(1);
  });

  test("ship-preflight passes a committed CRLF file under an `eol=crlf` rule in .git/info/attributes", () => {
    const cwd = infoAttributesCrlfRepo();
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    recheckout(cwd, "tools/run.cmd");
    expect(readFileSync(join(cwd, "tools", "run.cmd"), "utf8")).toBe(CRLF_CMD);
    expect(git(cwd, "status", "--porcelain")).toContain("tools/run.cmd");
    const run = fullRun(cwd);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(recordsOf(cwd, run, "ship-preflight")).toHaveLength(1);
  });

  test("ship-preflight passes a committed CRLF file under a repository core.attributesFile `text` rule", () => {
    const cwd = crlfRepo();
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const file = join(git(cwd, "rev-parse", "--absolute-git-dir"), "crlf-attributes");
    writeFileSync(file, "*.cmd text\n");
    git(cwd, "config", "core.attributesFile", file);
    recheckout(cwd, "tools/run.cmd");
    expect(readFileSync(join(cwd, "tools", "run.cmd"), "utf8")).toBe(CRLF_CMD);
    const run = fullRun(cwd);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(recordsOf(cwd, run, "ship-preflight")).toHaveLength(1);
  });

  test("ship-preflight refuses a real edit beside a byte-identical CRLF file, naming the edited path", () => {
    const cwd = infoAttributesCrlfRepo();
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    recheckout(cwd, "tools/run.cmd");
    writeFileSync(join(cwd, "src", "a.js"), "export const a = 2;\n");
    const run = fullRun(cwd);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "src/a.js", cwd);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses a real edit to a CRLF file under an info/attributes eol rule", () => {
    const cwd = infoAttributesCrlfRepo();
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    writeFileSync(join(cwd, "tools", "run.cmd"), "@echo off\r\nnode %~dp0other.js %*\r\n");
    const run = fullRun(cwd);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "tools/run.cmd", cwd);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("a byte-identical CRLF file under an info/attributes eol rule snapshots as an empty diff", () => {
    const cwd = infoAttributesCrlfRepo();
    recheckout(cwd, "tools/run.cmd");
    expect(snapshotOf(cwd).diff_hash).toBe(EMPTY_DIFF);
    expect(git(cwd, "status", "--porcelain")).toContain("tools/run.cmd");
  });

  test("ship-preflight refuses an `eol=crlf` checkout of an LF blob, naming the path", () => {
    const cwd = repo();
    writeFileSync(join(cwd, ".gitattributes"), "*.cmd text eol=crlf\n");
    mkdirSync(join(cwd, "tools"));
    writeFileSync(join(cwd, "tools", "run.cmd"), "@echo off\n");
    git(cwd, "add", ".gitattributes", "tools/run.cmd");
    git(cwd, "commit", "-q", "-m", "lf cmd");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    recheckout(cwd, "tools/run.cmd");
    expect(readFileSync(join(cwd, "tools", "run.cmd"), "utf8")).toBe("@echo off\r\n");
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "tools/run.cmd", cwd);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses a real edit to a committed CRLF file, naming the path", () => {
    const cwd = crlfRepo("*.cmd -text\n");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    writeFileSync(join(cwd, "tools", "run.cmd"), "@echo off\r\nnode %~dp0other.js %*\r\n");
    const run = fullRun(cwd);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "tools/run.cmd", cwd);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses a committed CRLF file rewritten to LF, naming the path", () => {
    const cwd = crlfRepo();
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    writeFileSync(join(cwd, "tools", "run.cmd"), CRLF_CMD.replaceAll("\r\n", "\n"));
    const run = fullRun(cwd);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "tools/run.cmd", cwd);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses ident expansion whose porcelain is clean, naming the path", () => {
    const cwd = repo();
    writeFileSync(join(cwd, "src", "id.txt"), "$Id$\n");
    writeFileSync(join(cwd, ".gitattributes"), "src/id.txt ident\n");
    git(cwd, "add", "src/id.txt", ".gitattributes");
    git(cwd, "commit", "-q", "-m", "ident");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    unlinkSync(join(cwd, "src", "id.txt"));
    git(cwd, "checkout", "--", "src/id.txt");
    expect(readFileSync(join(cwd, "src", "id.txt"), "utf8")).toContain("$Id:");
    expect(git(cwd, "diff", "--no-ext-diff", "--binary", "HEAD")).toBe("");
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "src/id.txt", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight refuses a sparse cone whose skip-worktree path is missing, naming the path", () => {
    const cwd = repo();
    mkdirSync(join(cwd, "extra"));
    writeFileSync(join(cwd, "extra", "b.js"), "export const b = 1;\n");
    git(cwd, "add", "extra/b.js");
    git(cwd, "commit", "-q", "-m", "extra");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    git(cwd, "sparse-checkout", "init", "--cone");
    git(cwd, "sparse-checkout", "set", "src");
    expect(existsSync(join(cwd, "extra", "b.js"))).toBe(false);
    expect(git(cwd, "diff", "--no-ext-diff", "--binary", "HEAD")).toBe("");
    const before = runState(cwd, run);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expectShipDirt(r, "extra/b.js", cwd);
    expect(runState(cwd, run)).toEqual(before);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual([]);
  });

  test("ship-preflight passes with an untracked file that the repository ignores", () => {
    const cwd = repo();
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    writeFileSync(join(cwd, ".gitignore"), ".lavish/\n");
    git(cwd, "add", ".gitignore");
    git(cwd, "commit", "-q", "-m", "ignore scratch");
    mkdirSync(join(cwd, ".lavish"));
    writeFileSync(join(cwd, ".lavish", "plan.html"), "<p>plan</p>\n");
    const run = fullRun(cwd);
    expect(ak(cwd, "record", "--gate", "ship-preflight").code).toBe(0);
    expect(recordsOf(cwd, run, "ship-preflight")).toHaveLength(1);
  });

  test("ship-preflight passes with an untracked dist/.gitignore already excluded by a committed rule", () => {
    const cwd = repo();
    writeFileSync(join(cwd, ".gitignore"), "dist/\n");
    git(cwd, "add", ".gitignore");
    git(cwd, "commit", "-q", "-m", "ignore dist");
    mkdirSync(join(cwd, "dist"));
    writeFileSync(join(cwd, "dist", ".gitignore"), "node_modules/\n");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    expect(ak(cwd, "record", "--gate", "ship-preflight").code).toBe(0);
    expect(recordsOf(cwd, run, "ship-preflight")).toHaveLength(1);
  });

  test("ship-preflight passes with an untracked .lavish/.gitignore already excluded by a committed rule", () => {
    const cwd = repo();
    writeFileSync(join(cwd, ".gitignore"), ".lavish/\n");
    git(cwd, "add", ".gitignore");
    git(cwd, "commit", "-q", "-m", "ignore lavish");
    mkdirSync(join(cwd, ".lavish"));
    writeFileSync(join(cwd, ".lavish", ".gitignore"), "*\n");
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const run = fullRun(cwd);
    expect(ak(cwd, "record", "--gate", "ship-preflight").code).toBe(0);
    expect(recordsOf(cwd, run, "ship-preflight")).toHaveLength(1);
  });

  test("a record made under a mistyped supervisor and re-recorded correctly at a later revision does not block ship-preflight", () => {
    const cwd = repo();
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const ticketPath = ticketFile();
    for (const g of ["align", "bound", "scout"]) expect(ak(cwd, "record", "--gate", g, "--", ...ok).code).toBe(0);
    const run = runId(ak(cwd, "open", "--ticket", ticketPath).out);
    expect(ak(cwd, "record", "--gate", "build-checks", "--", ...ok).code).toBe(0);
    retag(cwd, run, "build-checks", "firstmte");
    git(cwd, "commit", "--allow-empty", "-q", "-m", "second");
    for (const g of ["align", "bound", "scout", "build-checks", "review-full", "review-readiness"])
      expect(ak(cwd, "record", "--gate", g, "--", ...ok).code).toBe(0);
    expect(
      ak(cwd, "record", "--gate", "verify", "--receipt", receiptFile(cwd, run, ticketPath), "--", ...ok).code,
    ).toBe(0);
    expect(ak(cwd, "check").code).toBe(0);
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
  });

  test("a valid matching declaration records the supervisor entry, closes the run and prints the evidence", () => {
    const { cwd, run, file } = ready();
    const r = ak(cwd, "record", "--gate", "ship-preflight");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`recorded ship-preflight for run ${run} at ${snapshotOf(cwd).revision.slice(0, 12)}`);
    expect(r.out).toContain(disclosureSentence("firstmate"));
    expect(r.out).toContain("phase evidence (worker-attested, gate: command -> exit):");
    expect(r.out).toContain("align: sh -c echo ok -> exit 0");
    expect(readdirSync(join(store(cwd), run, "decisions"))).toHaveLength(1);
    expect(readFileSync(join(store(cwd), "runs", run, "run.json"), "utf8")).toContain('"closed_at"');
    const [entry] = recordsOf(cwd, run, "ship-preflight")[0]?.commands ?? [];
    expect(entry?.builtin).toBe("supervisor");
    const stored: unknown = JSON.parse(
      readFileSync(join(store(cwd), run, "artifacts", (entry?.output ?? "").slice(7)), "utf8"),
    );
    expect(stored).toEqual({
      supervisor: "firstmate",
      contract: CONTRACT,
      declaration_path: realpathSync(file),
      declaration_digest: sha(readFileSync(file)),
    });
  });

  test("a run the preflight closed refuses a fresh ship-preflight and keeps its record as it was", () => {
    const { cwd, run } = ready();
    expect(ak(cwd, "record", "--gate", "ship-preflight").code).toBe(0);
    const runJson = join(store(cwd), "runs", run, "run.json");
    const before = { run: readFileSync(runJson, "utf8"), records: recordsOf(cwd, run, "ship-preflight") };
    const again = ak(cwd, "record", "--gate", "ship-preflight");
    expect(again.code).toBe(1);
    expect(again.err).toContain("run closed; open a new run");
    expect(readFileSync(runJson, "utf8")).toBe(before.run);
    expect(recordsOf(cwd, run, "ship-preflight")).toEqual(before.records);
  }, 180_000);
});

interface Shipped {
  cwd: string;
  run: string;
  file: string;
  head: string;
}
/** A run shipped by its preflight on a feature branch with a second commit, so ancestry can fail either way. */
function shipped(): Shipped {
  const cwd = repo();
  git(cwd, "commit", "--allow-empty", "-q", "-m", "second");
  const file = declareSupervisor();
  setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
  const run = fullRun(cwd);
  expect(ak(cwd, "record", "--gate", "ship-preflight").code).toBe(0);
  return { cwd, run, file, head: git(cwd, "rev-parse", "HEAD") };
}
const isObj = (v: Json | undefined): v is JsonObject => Object.prototype.toString.call(v) === "[object Object]";
const REVIEW: JsonObject = {
  result: "approve",
  reviewer: "vendor-b/model-x",
  authors: ["vendor-a/model-y"],
  ref: "review report 12 in the supervisor's store",
};
const attestationOf = (head: string, over: JsonObject = {}): JsonObject => ({
  contract: CONTRACT,
  supervisor: "firstmate",
  head,
  pull_request: "https://example.invalid/acme/widget/pull/7",
  validation: { result: "pass", ref: "validation run 41 on the supervisor's runner" },
  review: REVIEW,
  ...over,
});
const reviewOf = (head: string, over: JsonObject): JsonObject =>
  attestationOf(head, { review: { ...REVIEW, ...over } });
/** A body whose first paragraph is the disclosure, as final ship requires. */
const bodyOf = (name = "firstmate") => `${disclosureSentence(name)}\n\nChange.\n`;
/** Writes an attestation and a body outside the repository and returns the two flags. */
function files(value: Json, body: string = bodyOf(), text?: string) {
  const dir = outsideDir();
  const attestation = join(dir, "attestation.json");
  const bodyFile = join(dir, "body.md");
  writeFileSync(attestation, text ?? `${JSON.stringify(value, null, 2)}\n`);
  writeFileSync(bodyFile, body);
  return { attestation, bodyFile, flags: ["--attestation", attestation, "--body-file", bodyFile] };
}
const finalShip = (cwd: string, flags: string[]) => ak(cwd, "record", "--gate", "ship-preflight", ...flags);
/** True when spawnSync's second argument is an argv list rather than an options object. */
const isArgv = (value: readonly string[] | childProcess.SpawnSyncOptions | undefined): value is readonly string[] =>
  Array.isArray(value);

/**
 * Runs `body` while named git commands in `cwd` return a fixed spawn result.
 * Final ship resolves git from `/usr/bin` or `/bin`, so a PATH shim cannot make `git log` print nothing.
 * The stand-in ignores every other repository, so a parallel test keeps its own git.
 * It lists spawnSync's overloads: a three-argument function is not assignable to the one-argument call.
 */
function withFinalShipGit<T>(
  cwd: string,
  forced: readonly { command: string; code: number; stdout?: string; stderr?: string }[],
  body: () => T,
): T {
  const root = realpathSync(cwd);
  const real = childProcess.spawnSync;
  function standIn(command: string): childProcess.SpawnSyncReturns<NonSharedBuffer>;
  function standIn(
    command: string,
    options: childProcess.SpawnSyncOptionsWithStringEncoding,
  ): childProcess.SpawnSyncReturns<string>;
  function standIn(
    command: string,
    options: childProcess.SpawnSyncOptionsWithBufferEncoding,
  ): childProcess.SpawnSyncReturns<NonSharedBuffer>;
  function standIn(
    command: string,
    options?: childProcess.SpawnSyncOptions,
  ): childProcess.SpawnSyncReturns<string | NonSharedBuffer>;
  function standIn(command: string, args: readonly string[]): childProcess.SpawnSyncReturns<NonSharedBuffer>;
  function standIn(
    command: string,
    args: readonly string[],
    options: childProcess.SpawnSyncOptionsWithStringEncoding,
  ): childProcess.SpawnSyncReturns<string>;
  function standIn(
    command: string,
    args: readonly string[],
    options: childProcess.SpawnSyncOptionsWithBufferEncoding,
  ): childProcess.SpawnSyncReturns<NonSharedBuffer>;
  function standIn(
    command: string,
    args?: readonly string[],
    options?: childProcess.SpawnSyncOptions,
  ): childProcess.SpawnSyncReturns<string | NonSharedBuffer>;
  function standIn(
    file: string,
    args?: readonly string[] | childProcess.SpawnSyncOptions,
    options?: childProcess.SpawnSyncOptions,
  ): childProcess.SpawnSyncReturns<string | NonSharedBuffer> {
    const at = options?.cwd === undefined ? "" : String(options.cwd);
    let here = at === root;
    if (!here && at !== "") {
      try {
        here = realpathSync(at) === root;
      } catch {
        here = false;
      }
    }
    const list = here && isArgv(args) ? args : [];
    const hit = here ? forced.find((item) => list.includes(item.command)) : undefined;
    if (hit === undefined) {
      if (isArgv(args)) return real(file, args, options);
      return args === undefined ? real(file, options) : real(file, args);
    }
    const stdout = Buffer.from(hit.stdout ?? "");
    const stderr = Buffer.from(hit.stderr ?? "");
    return { pid: 0, output: [null, stdout, stderr], stdout, stderr, status: hit.code, signal: null };
  }
  const spy = spyOn(childProcess, "spawnSync").mockImplementation(standIn);
  try {
    return body();
  } finally {
    spy.mockRestore();
  }
}
const entriesOf = (s: Shipped) =>
  (recordsOf(s.cwd, s.run, "ship-preflight")[0]?.commands ?? []).map((entry) => entry.builtin);
const outputOf = (s: Shipped, index: number): JsonObject => {
  const entry = recordsOf(s.cwd, s.run, "ship-preflight")[0]?.commands?.[index];
  const parsed = parseJson(
    readFileSync(join(store(s.cwd), s.run, "artifacts", (entry?.output ?? "").slice(7)), "utf8"),
  );
  return isObj(parsed) ? parsed : {};
};
/**
 * Makes `cwd` a partial clone whose promisor remote runs a marker program on a fetch, as a worker can through its
 * repository's configuration. Returns the marker file, which exists once the program has run.
 */
function promisorMarker(cwd: string): string {
  const dir = outsideDir();
  const marker = join(dir, "marker");
  const program = join(dir, "upload-pack-marker");
  writeFileSync(program, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`);
  chmodSync(program, 0o755);
  git(dir, "init", "-q", "--bare", "upstream.git");
  git(cwd, "config", "core.repositoryformatversion", "1");
  git(cwd, "config", "extensions.partialClone", "origin");
  git(cwd, "config", "remote.origin.url", join(dir, "upstream.git"));
  git(cwd, "config", "remote.origin.promisor", "true");
  git(cwd, "config", "remote.origin.uploadpack", program);
  return marker;
}
/** A commit object hashed and never written, so the repository does not have it. */
const missingCommit = (cwd: string, parent: string, message: string): string =>
  execGit(cwd, [
    ["hash-object", "-t", "commit", "--stdin"],
    [
      `tree ${git(cwd, "rev-parse", `${parent}^{tree}`)}`,
      `parent ${parent}`,
      "author t <t@example.invalid> 1700000000 +0000",
      "committer t <t@example.invalid> 1700000000 +0000",
      "",
      message,
      "",
    ].join("\n"),
  ]);

describe("final ship (AC-5)", () => {
  test("appends a final-ship entry naming the head, the pull request, both digests and the commits after", () => {
    const s = shipped();
    const record = recordsOf(s.cwd, s.run, "ship-preflight")[0];
    const runJson = join(store(s.cwd), "runs", s.run, "run.json");
    const runBefore = readFileSync(runJson, "utf8");
    git(s.cwd, "commit", "--allow-empty", "-q", "-m", "third commit");
    const head = git(s.cwd, "rev-parse", "HEAD");
    const f = files(attestationOf(head), bodyOf());
    const r = finalShip(s.cwd, f.flags);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain(head);
    expect(r.out).toContain(`  ${head.slice(0, 12)} third commit`);
    expect(entriesOf(s)).toEqual(["supervisor", "final-ship"]);
    const after = recordsOf(s.cwd, s.run, "ship-preflight")[0];
    expect(after?.snapshot).toEqual(record?.snapshot);
    expect(after?.commands?.[0]).toEqual(record?.commands?.[0]);
    expect(readFileSync(runJson, "utf8")).toBe(runBefore);
    const output = outputOf(s, 1);
    expect(output).toEqual({
      head,
      pull_request: "https://example.invalid/acme/widget/pull/7",
      attestation_path: realpathSync(f.attestation),
      attestation_digest: sha(readFileSync(f.attestation)),
      body_digest: sha(readFileSync(f.bodyFile)),
      commits_after: [{ sha: head, subject: "third commit" }],
    });
    expect(output.attestation_digest).toMatch(DIGEST);
    expect(output.body_digest).toMatch(DIGEST);
  });

  test("a head equal to the shipped revision passes with no commits after, and the pull request is optional", () => {
    const s = shipped();
    const f = files(without(attestationOf(s.head), "pull_request"));
    const r = finalShip(s.cwd, f.flags);
    expect(r.code).toBe(0);
    expect(r.out).toContain("0 commit(s) after the shipped revision");
    const output = outputOf(s, 1);
    expect(output).not.toHaveProperty("pull_request");
    expect(output.commits_after).toEqual([]);
  });

  test("final ship refuses a commits-after list when git log exits non-zero and names the log command", () => {
    const s = shipped();
    git(s.cwd, "commit", "--allow-empty", "-q", "-m", "hidden by a failed log");
    const head = git(s.cwd, "rev-parse", "HEAD");
    git(s.cwd, "config", "log.date", "not-a-date");
    const r = finalShip(s.cwd, files(attestationOf(head)).flags);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`git log --no-show-signature --format=%H%x09%s ${s.head}..${head}`);
    expect(r.out).not.toContain("final ship:");
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test.serial(
    "final ship refuses a commits-after list when git log prints nothing and rev-list --count is above 0",
    () => {
      const s = shipped();
      git(s.cwd, "commit", "--allow-empty", "-q", "-m", "hidden by a silent log");
      const head = git(s.cwd, "rev-parse", "HEAD");
      const range = `${s.head}..${head}`;
      const r = withFinalShipGit(s.cwd, [{ command: "log", code: 0 }], () =>
        finalShip(s.cwd, files(attestationOf(head)).flags),
      );
      expect(r.code).toBe(1);
      expect(r.err).toContain(`git log --no-show-signature --format=%H%x09%s ${range}`);
      expect(r.err).toContain(`git rev-list --count ${range}`);
      expect(r.err).toContain("printed 1");
      expect(r.out).not.toContain("final ship:");
      expect(entriesOf(s)).toEqual(["supervisor"]);
    },
  );

  test.serial("final ship refuses a commits-after list when git log prints nothing and rev-list --count fails", () => {
    const s = shipped();
    git(s.cwd, "commit", "--allow-empty", "-q", "-m", "hidden by a failed count");
    const head = git(s.cwd, "rev-parse", "HEAD");
    const range = `${s.head}..${head}`;
    const r = withFinalShipGit(
      s.cwd,
      [
        { command: "log", code: 0 },
        { command: "rev-list", code: 128, stderr: "fatal: count failed" },
      ],
      () => finalShip(s.cwd, files(attestationOf(head)).flags),
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain(`git rev-list --count ${range}`);
    expect(r.err).toContain("exited 128");
    expect(r.out).not.toContain("final ship:");
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test.serial("final ship records commits-after [] when git log prints nothing and rev-list --count prints 0", () => {
    const s = shipped();
    const r = withFinalShipGit(s.cwd, [{ command: "log", code: 0 }], () =>
      finalShip(s.cwd, files(attestationOf(s.head)).flags),
    );
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("0 commit(s) after the shipped revision");
    expect(entriesOf(s)).toEqual(["supervisor", "final-ship"]);
    expect(outputOf(s, 1).commits_after).toEqual([]);
  });

  test("a later valid attestation for a descendant head appends a further entry", () => {
    const s = shipped();
    expect(finalShip(s.cwd, files(attestationOf(s.head)).flags).code).toBe(0);
    git(s.cwd, "commit", "--allow-empty", "-q", "-m", "after review");
    const next = git(s.cwd, "rev-parse", "HEAD");
    const r = finalShip(s.cwd, files(attestationOf(next)).flags);
    expect(r.code).toBe(0);
    expect(entriesOf(s)).toEqual(["supervisor", "final-ship", "final-ship"]);
    expect(outputOf(s, 2).head).toBe(next);
    expect(recordsOf(s.cwd, s.run, "ship-preflight")).toHaveLength(1);
  });

  test("a run with no ship-preflight record refuses, and so does a run whose declaration changed", () => {
    const cwd = repo();
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const open = fullRun(cwd);
    const head = git(cwd, "rev-parse", "HEAD");
    const none = finalShip(cwd, files(attestationOf(head)).flags);
    expect(none.code).toBe(1);
    expect(none.err).toContain("ship-preflight");
    expect(recordsOf(cwd, open, "ship-preflight")).toEqual([]);

    const s = shipped();
    writeFileSync(s.file, `${JSON.stringify(withObligation("disclosure", "changed text"), null, 1)}\n`);
    const moved = finalShip(s.cwd, files(attestationOf(s.head)).flags);
    expect(moved.code).toBe(1);
    expect(moved.err).toContain("differs from the run's stamp");
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  const MALFORMED_REFUSALS: [string, (head: string) => JsonObject, string][] = [
    ["a wrong contract", (h) => attestationOf(h, { contract: `${CONTRACT}0` }), "contract"],
    ["a supervisor other than the run's", (h) => attestationOf(h, { supervisor: "other-crew" }), "other-crew"],
    ["a head that is not 40 lower-case hex", (h) => attestationOf(h, { head: h.toUpperCase() }), "head"],
    ["a failed validation", (h) => attestationOf(h, { validation: { result: "fail", ref: "r" } }), "validation.result"],
    ["a rejected review", (h) => reviewOf(h, { result: "reject" }), "review.result"],
    ["an unknown top-level key", (h) => attestationOf(h, { merged: true }), "merged"],
    ["an unknown review key", (h) => reviewOf(h, { model: "x" }), "model"],
    ["an empty pull request reference", (h) => attestationOf(h, { pull_request: "" }), "pull_request"],
    ["a multi-line review ref", (h) => reviewOf(h, { ref: "a\nb" }), "review.ref"],
    ["a non-canonical reviewer", (h) => reviewOf(h, { reviewer: " Vendor-B/Model-X" }), " Vendor-B/Model-X"],
    ["a non-canonical author", (h) => reviewOf(h, { authors: ["Vendor-A/Model-Y"] }), "Vendor-A/Model-Y"],
    ["no authors", (h) => reviewOf(h, { authors: [] }), "review.authors"],
    [
      "a reviewer that is also an author",
      (h) => reviewOf(h, { authors: ["vendor-a/model-y", "vendor-b/model-x"] }),
      "vendor-b/model-x",
    ],
  ];

  test.each(MALFORMED_REFUSALS)("refuses %s, naming it, and appends nothing", (_name, make, item) => {
    const s = shipped();
    const r = finalShip(s.cwd, files(make(s.head)).flags);
    expect(r.code).toBe(1);
    expect(r.err).toContain(item);
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test("refuses an attestation that is not JSON or does not exist, naming the file", () => {
    const s = shipped();
    const bad = files(null, bodyOf(), "{not json");
    const notJson = finalShip(s.cwd, bad.flags);
    expect(notJson.code).toBe(1);
    expect(notJson.err).toContain("not valid JSON");
    const gone = finalShip(s.cwd, ["--attestation", join(outsideDir(), "none.json"), "--body-file", bad.bodyFile]);
    expect(gone.code).toBe(1);
    expect(gone.err).toContain("cannot be read");
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test("refuses an attestation inside the checkout, inside the git directory, inside another worktree or behind a symlink", () => {
    const s = shipped();
    const body = files(null).bodyFile;
    const text = `${JSON.stringify(attestationOf(s.head))}\n`;
    const place = (path: string) => {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, text);
      return path;
    };
    const other = join(outsideDir(), "other");
    git(s.cwd, "worktree", "add", "-q", "-b", "other", other);
    const link = join(outsideDir(), "attestation.json");
    symlinkSync(place(join(s.cwd, "attestation.json")), link);
    for (const path of [
      place(join(s.cwd, "attestation.json")),
      place(join(s.cwd, "..att", "attestation.json")),
      place(join(s.cwd, ".git", "attestation.json")),
      place(join(other, "attestation.json")),
      link,
    ]) {
      const r = finalShip(s.cwd, ["--attestation", path, "--body-file", body]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("outside the repository");
    }
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test("refuses a head the local repository does not have, naming the commit to fetch", () => {
    const s = shipped();
    const missing = "c".repeat(40);
    const r = finalShip(s.cwd, files(attestationOf(missing)).flags);
    expect(r.code).toBe(1);
    expect(r.err).toContain(missing);
    expect(r.err).toContain("fetch");
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test("final ship missing-commit refusal does not carry GIT_TRACE2 paths", () => {
    const s = shipped();
    const missing = "c".repeat(40);
    setEnv({ GIT_TRACE2: "1" });
    try {
      const r = finalShip(s.cwd, files(attestationOf(missing)).flags);
      expect(r.code).toBe(1);
      expect(r.err).toContain("is not in this repository");
      expect(r.err).not.toContain(s.cwd);
      expect(r.out).not.toContain(s.cwd);
    } finally {
      setEnv({ GIT_TRACE2: undefined });
    }
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test("refuses a head that does not descend from the shipped revision", () => {
    const s = shipped();
    const older = git(s.cwd, "rev-parse", "HEAD~1");
    const sibling = git(s.cwd, "commit-tree", `${s.head}^{tree}`, "-p", older, "-m", "elsewhere");
    for (const head of [older, sibling]) {
      const r = finalShip(s.cwd, files(attestationOf(head)).flags);
      expect(r.code).toBe(1);
      expect(r.err).toContain("does not descend from the shipped revision");
      expect(r.err).toContain(head);
      expect(r.err).toContain(RECOVERY);
    }
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test("final ship on a run with no supervisor stamp refuses and prints the new-run recovery", () => {
    const s = shipped();
    const runPath = join(store(s.cwd), "runs", s.run, "run.json");
    const stored = readObject(runPath);
    Reflect.deleteProperty(stored, "supervisor");
    writeFileSync(runPath, JSON.stringify(stored));
    const r = finalShip(s.cwd, files(attestationOf(s.head)).flags);
    expect(r.code).toBe(1);
    expect(r.err).toContain("carries no supervisor stamp");
    expect(r.err).toContain(RECOVERY);
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test("the record usage line lists --attestation and --body-file", () => {
    const r = ak(ROOT);
    expect(r.code).toBe(2);
    const record = r.err.split("\n").find((line) => line.includes("ak lifecycle record --gate"));
    expect(record).toContain("--attestation <absolute-path> --body-file <file>");
  });

  test("final ship refuses a relative attestation path and names it", () => {
    const s = shipped();
    const f = files(attestationOf(s.head));
    const r = finalShip(s.cwd, ["--attestation", relative(s.cwd, f.attestation), "--body-file", f.bodyFile]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("must be an absolute path");
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test("final ship refuses a supervisor other than the run's, in the environment or the attestation, and a retry with the run's records", () => {
    const s = shipped();
    const f = files(attestationOf(s.head));
    setEnv({ AK_LIFECYCLE_SUPERVISOR: "other-crew" });
    const environment = finalShip(s.cwd, f.flags);
    expect(environment.code).toBe(1);
    expect(environment.err).toContain("was opened under supervisor");
    expect(environment.err).toContain("other-crew");
    setEnv({ AK_LIFECYCLE_SUPERVISOR: "firstmate" });
    const attested = finalShip(s.cwd, files(attestationOf(s.head, { supervisor: "other-crew" })).flags);
    expect(attested.code).toBe(1);
    expect(attested.err).toContain("differs from the run's supervisor");
    expect(entriesOf(s)).toEqual(["supervisor"]);
    const retry = finalShip(s.cwd, f.flags);
    expect(retry.err).toBe("");
    expect(retry.code).toBe(0);
    expect(entriesOf(s)).toEqual(["supervisor", "final-ship"]);
  });

  test("final ship runs no program the worker configured: a signature program named in the repository's config stays unrun", () => {
    const s = shipped();
    const tree = git(s.cwd, "rev-parse", `${s.head}^{tree}`);
    const signed = execGit(s.cwd, [
      ["hash-object", "-t", "commit", "-w", "--stdin"],
      [
        `tree ${tree}`,
        `parent ${s.head}`,
        "author t <t@example.invalid> 1700000000 +0000",
        "committer t <t@example.invalid> 1700000000 +0000",
        "gpgsig -----BEGIN PGP SIGNATURE-----",
        " ",
        " AAAA",
        " -----END PGP SIGNATURE-----",
        "",
        "signed by the worker",
        "",
      ].join("\n"),
    ]);
    const marker = join(outsideDir(), "marker");
    const program = join(outsideDir(), "gpg-marker");
    writeFileSync(program, `#!/bin/sh\necho ran > '${marker}'\nexit 0\n`);
    chmodSync(program, 0o755);
    git(s.cwd, "config", "log.showSignature", "true");
    git(s.cwd, "config", "gpg.program", program);
    const probe = Bun.spawnSync(["git", "log", "--format=%H", `${s.head}..${signed}`], { cwd: s.cwd });
    expect(probe.exitCode).toBe(0);
    expect(existsSync(marker)).toBe(true); // the repository's configuration does run it when asked
    Bun.spawnSync(["rm", "-f", marker]);
    const r = finalShip(s.cwd, files(attestationOf(signed)).flags);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("signed by the worker");
    expect(existsSync(marker)).toBe(false);
  });

  test("final ship reads the history the forge has: a replace graft cannot make an unrelated head descend", () => {
    const s = shipped();
    const tree = git(s.cwd, "rev-parse", `${s.head}^{tree}`);
    const unrelated = execGit(s.cwd, [["commit-tree", tree, "-m", "unrelated root"]]);
    git(s.cwd, "replace", "--graft", unrelated, s.head);
    expect(Bun.spawnSync(["git", "merge-base", "--is-ancestor", s.head, unrelated], { cwd: s.cwd }).exitCode).toBe(0);
    const r = finalShip(s.cwd, files(attestationOf(unrelated)).flags);
    expect(r.code).toBe(1);
    expect(r.err).toContain("does not descend from the shipped revision");
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test("final ship refuses a GIT_GRAFT_FILE graft when info/grafts is empty", () => {
    const s = shipped();
    const tree = git(s.cwd, "rev-parse", `${s.head}^{tree}`);
    const unrelated = execGit(s.cwd, [["commit-tree", tree, "-m", "unrelated graft file"]]);
    const located = git(s.cwd, "rev-parse", "--git-path", "info/grafts");
    const graftPath = join(s.cwd, located);
    mkdirSync(dirname(graftPath), { recursive: true });
    writeFileSync(graftPath, "");
    const graftFile = join(outsideDir(), "grafts");
    writeFileSync(graftFile, `${unrelated} ${s.head}\n`);
    setEnv({ GIT_GRAFT_FILE: graftFile });
    expect(
      Bun.spawnSync(["git", "--no-replace-objects", "merge-base", "--is-ancestor", s.head, unrelated], {
        cwd: s.cwd,
        env: { ...process.env, GIT_GRAFT_FILE: graftFile },
      }).exitCode,
    ).toBe(0);
    const r = finalShip(s.cwd, files(attestationOf(unrelated)).flags);
    expect(r.code).toBe(1);
    expect(r.err).toContain("does not descend from the shipped revision");
    expect(r.err).not.toContain("final ship:");
    expect(entriesOf(s)).toEqual(["supervisor"]);
    expect(JSON.stringify(recordsOf(s.cwd, s.run, "ship-preflight")[0])).not.toContain(unrelated);
  });

  test("final ship refuses a head whose descent exists only in a non-empty info/grafts file", () => {
    const s = shipped();
    const tree = git(s.cwd, "rev-parse", `${s.head}^{tree}`);
    const unrelated = execGit(s.cwd, [["commit-tree", tree, "-m", "unrelated root"]]);
    const located = git(s.cwd, "rev-parse", "--git-path", "info/grafts");
    const graftPath = join(s.cwd, located);
    mkdirSync(dirname(graftPath), { recursive: true });
    writeFileSync(graftPath, "");
    const empty = finalShip(s.cwd, files(attestationOf(s.head)).flags);
    expect(empty.err).toBe("");
    expect(empty.code).toBe(0);
    expect(outputOf(s, 1).commits_after).toEqual([]);

    writeFileSync(graftPath, `${unrelated} ${s.head}\n`);
    expect(
      Bun.spawnSync(["git", "--no-replace-objects", "merge-base", "--is-ancestor", s.head, unrelated], { cwd: s.cwd })
        .exitCode,
    ).toBe(0);
    const r = finalShip(s.cwd, files(attestationOf(unrelated)).flags);
    expect(r.code).toBe(1);
    expect(r.err).toContain("info/grafts");
    expect(r.err).not.toContain("final ship:");
    const wt = join(outsideDir(), "wt");
    git(s.cwd, "worktree", "add", "-q", wt, s.head);
    const fromWt = ak(
      wt,
      "record",
      "--gate",
      "ship-preflight",
      "--run",
      s.run,
      ...files(attestationOf(unrelated)).flags,
    );
    expect(fromWt.code).toBe(1);
    expect(fromWt.err).toContain("info/grafts");
    expect(entriesOf(s)).toEqual(["supervisor", "final-ship"]);
    expect(outputOf(s, 1).commits_after).toEqual([]);
    expect(JSON.stringify(outputOf(s, 1))).not.toContain(unrelated);
  });

  test("final ship fetches nothing for a head the repository lacks: the worker's promisor remote program stays unrun", () => {
    const s = shipped();
    const marker = promisorMarker(s.cwd);
    const ghost = missingCommit(s.cwd, s.head, "never written");
    const probe = Bun.spawnSync(["git", "cat-file", "-e", `${ghost}^{commit}`], { cwd: s.cwd });
    expect(probe.exitCode).not.toBe(0);
    expect(existsSync(marker)).toBe(true); // the repository's configuration does run it on a lazy fetch
    Bun.spawnSync(["rm", "-f", marker]);
    const r = finalShip(s.cwd, files(attestationOf(ghost)).flags);
    expect(r.code).toBe(1);
    expect(r.err).toContain("is not in this repository");
    expect(existsSync(marker)).toBe(false);
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test("final ship refuses a head over a commit missing between the shipped revision and the head", () => {
    const s = shipped();
    // A partial clone, where a commit can be missing. git 2.50.1 does not lazy-fetch on this walk even without
    // GIT_NO_LAZY_FETCH=1, so this test holds the refusal only; the missing-head and policy-read tests hold the switch.
    promisorMarker(s.cwd);
    const middle = missingCommit(s.cwd, s.head, "middle, never written");
    const tree = git(s.cwd, "rev-parse", `${s.head}^{tree}`);
    const head = execGit(s.cwd, [
      ["hash-object", "-t", "commit", "-w", "--stdin"],
      [
        `tree ${tree}`,
        `parent ${middle}`,
        "author t <t@example.invalid> 1700000001 +0000",
        "committer t <t@example.invalid> 1700000001 +0000",
        "",
        "head over a missing parent",
        "",
      ].join("\n"),
    ]);
    const r = finalShip(s.cwd, files(attestationOf(head)).flags);
    expect(r.code).toBe(1);
    expect(r.err).toContain("does not descend from the shipped revision");
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test("final ship reads the default-branch policy without fetching: a policy file missing from a partial clone runs no program", () => {
    const s = shipped();
    const marker = promisorMarker(s.cwd);
    const blob = execGit(s.cwd, [["hash-object", "--stdin"], `${JSON.stringify({ policy: "unattended" })}\n`]);
    const tree = execGit(s.cwd, [["mktree", "--missing"], `100644 blob ${blob}\tak.lifecycle.json\n`]);
    const tip = git(s.cwd, "commit-tree", tree, "-m", "opt in");
    git(s.cwd, "update-ref", "refs/remotes/origin/HEAD", tip);
    const probe = Bun.spawnSync(["git", "show", `${tip}:ak.lifecycle.json`], { cwd: s.cwd });
    expect(probe.exitCode).not.toBe(0);
    expect(existsSync(marker)).toBe(true); // the policy read without the guard runs it
    Bun.spawnSync(["rm", "-f", marker]);
    setEnv({ AK_LIFECYCLE_POLICY: undefined });
    const r = finalShip(s.cwd, files(attestationOf(s.head)).flags);
    expect(r.code).toBe(2);
    expect(r.err).toContain("apply only under the unattended policy");
    expect(existsSync(marker)).toBe(false);
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  const SENTENCE = disclosureSentence("firstmate");
  const BODY_REFUSALS: [string, string][] = [
    ["the sentence is absent", "Change."],
    ["the sentence is only inside an HTML comment", `<!--\n${SENTENCE}\n-->\n`],
    ["the sentence is only inside a backtick fence", `\`\`\`\n${SENTENCE}\n\`\`\`\n`],
    ["the sentence is only inside a tilde fence", `~~~\n${SENTENCE}\n~~~\n`],
    ["the sentence names a longer supervisor", `Change.\n\n${disclosureSentence("firstmate-two")}\n`],
    ["the sentence names another supervisor", `Change.\n\n${disclosureSentence("other-crew")}\n`],
    ["the sentence is wrapped across lines", SENTENCE.replace("in place of", "in place\nof")],
    ["the sentence has its spacing changed", SENTENCE.replace("no human", "no  human")],
    [
      "the sentence drops that agent-kit does not merge",
      SENTENCE.replace(
        "agent-kit does not merge: whoever the human authorized merges.",
        "whoever the human authorized merges.",
      ),
    ],
    [
      "a comment holds it after a fence line indented four columns, which is indented code",
      `Summary.\n\n    \`\`\`\n<!--\n    \`\`\`\n${SENTENCE}\n-->\n`,
    ],
    [
      "a comment holds it after a block-quote fence that the unquoted comment opener ends",
      `Summary.\n\n> \`\`\`\n<!--\n> \`\`\`\n${SENTENCE}\n-->\n`,
    ],
    [
      "a comment holds it after a list-item fence that the unindented comment opener ends",
      `Summary.\n\n- \`\`\`\n<!--\n- \`\`\`\n${SENTENCE}\n-->\n`,
    ],
    ["a top-level fence holds it past a quoted fence line", `Summary.\n\n\`\`\`\n> \`\`\`\n${SENTENCE}\n\`\`\`\n`],
    // A backtick that an escape, a tag, an autolink or a link title takes opens no code span, so the comment hides it.
    ["a comment holds it after an escaped backtick", `Summary \\\`<!--\n${SENTENCE}\n\` -->\n`],
    [
      "a comment holds it after a backtick in a tag attribute",
      `Summary <span title="\`"></span><!--\n${SENTENCE}\n\` -->\n`,
    ],
    ["a one-line comment holds it after an escaped backtick", `Summary \\\`<!-- ${SENTENCE} \` -->\n`],
    [
      "a one-line comment holds it after a backtick in a tag attribute",
      `Summary <span title="\`"></span><!-- ${SENTENCE} \` -->\n`,
    ],
    [
      "a comment holds it after a backtick in an autolink",
      `Summary <https://example.invalid/\`><!--\n${SENTENCE}\n\` -->\n`,
    ],
    [
      "a comment holds it after a backtick in a link title",
      `Summary [x](https://example.invalid "\`")<!--\n${SENTENCE}\n\` -->\n`,
    ],
    // The Markdown model accepted these four; the sentence is not the whole first paragraph in any of them.
    ["a summary paragraph comes before it", `Change.\n\n${SENTENCE}\n`],
    [
      "it follows a closed fence and a comment, inside a longer paragraph",
      `<!-- note -->\n\`\`\`\ncode\n\`\`\`\nChange. ${SENTENCE} More text.\n`,
    ],
    ["it follows a paragraph whose code span crosses a line", `Summary \`a\nb\` done.\n\n${SENTENCE}\n`],
    ["a line follows it with no blank line between", `${SENTENCE}\nChange.\n`],
  ];

  test.each(BODY_REFUSALS)("refuses the body when %s", (_name, body) => {
    const s = shipped();
    const r = finalShip(s.cwd, files(attestationOf(s.head), body).flags);
    expect(r.code).toBe(1);
    expect(r.err).toContain("disclosure");
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test("a body that does not open with the sentence is refused saying so and printing the sentence", () => {
    const s = shipped();
    const r = finalShip(s.cwd, files(attestationOf(s.head), `Change.\n\n${SENTENCE}\n`).flags);
    expect(r.code).toBe(1);
    expect(r.err).toContain("the body does not open with the disclosure sentence");
    expect(r.err).toContain(SENTENCE);
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test("a body whose sentence a blank line or the end does not follow is refused saying that", () => {
    const s = shipped();
    const r = finalShip(s.cwd, files(attestationOf(s.head), `${SENTENCE}\nChange.\n`).flags);
    expect(r.code).toBe(1);
    expect(r.err).toContain("a blank line or the end of the body does not follow it");
    expect(r.err).not.toContain("does not open with");
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test("accepts a body that opens with the sentence and a blank line after a byte order mark, in CRLF", () => {
    const s = shipped();
    const body = `\ufeff${SENTENCE}\r\n\r\nChange.\r\n`;
    expect(finalShip(s.cwd, files(attestationOf(s.head), body).flags).code).toBe(0);
    expect(entriesOf(s)).toEqual(["supervisor", "final-ship"]);
  });

  test("a body file that cannot be read refuses naming it", () => {
    const s = shipped();
    const f = files(attestationOf(s.head));
    const r = finalShip(s.cwd, ["--attestation", f.attestation, "--body-file", join(outsideDir(), "none.md")]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("body");
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test("a relative body file is resolved against the working directory of the command", () => {
    const s = shipped();
    const f = files(attestationOf(s.head));
    writeFileSync(join(s.cwd, "body.md"), bodyOf());
    expect(finalShip(s.cwd, ["--attestation", f.attestation, "--body-file", "body.md"]).code).toBe(0);
  });

  test("the flags are a usage error alone, without the policy, on another gate, and --pr is unknown", () => {
    const s = shipped();
    const f = files(attestationOf(s.head));
    const ship = ["--gate", "ship-preflight"];
    expect(ak(s.cwd, "record", ...ship, "--attestation", f.attestation).code).toBe(2);
    expect(ak(s.cwd, "record", ...ship, "--body-file", f.bodyFile).code).toBe(2);
    const other = ak(s.cwd, "record", "--gate", "build-checks", ...f.flags, "--", ...ok);
    expect(other.code).toBe(2);
    const pr = ak(s.cwd, "record", ...ship, "--pr", "7");
    expect(pr.code).toBe(2);
    expect(pr.err).toContain("--pr");
    setEnv({ AK_LIFECYCLE_POLICY: undefined });
    const legacy = finalShip(s.cwd, f.flags);
    expect(legacy.code).toBe(2);
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });
});

// ── where the supervisor files may live: environment, nesting and letter case (review fix cycle 1) ─────────

/** The bundled gate for the claude-code host, planned from this tree, written once outside every checkout. */
let bundledGate: string | undefined;
function gateScript(): string {
  if (bundledGate !== undefined) return bundledGate;
  const { catalog } = loadCatalog(ROOT);
  if (catalog === null) throw new Error("no catalog");
  const planned = planBundle({ root: packagingRoot(), catalog }, "claude-code", {}).files.get(GATE_FILE);
  if (planned === undefined) throw new Error(`no ${GATE_FILE} in the bundle`);
  const script = join(outsideDir(), "ak-gate.mjs");
  writeFileSync(script, planned.contents);
  bundledGate = script;
  return script;
}
/** The documented production form: the bundled gate under node. */
function nodeGate(cwd: string, ...argv: string[]) {
  const r = Bun.spawnSync(["node", gateScript(), ...argv], { cwd, env: { ...process.env } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
/** `path` with the case of every letter in its last segment swapped. */
const swapLastCase = (path: string): string => {
  const at = path.lastIndexOf("/") + 1;
  const name = path.slice(at);
  return (
    path.slice(0, at) + Array.from(name, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join("")
  );
};

/** Whether the volume that holds the test checkouts tells `A` from `a`. There a case-variant spelling names no file. */
const caseSensitiveTmp = (() => {
  const probe = processScratch("ak-case-");
  writeFileSync(join(probe, "a"), "");
  return !existsSync(join(probe, "A"));
})();

describe("supervisor-file containment: letter case under node, GIT_* variables and a nested project", () => {
  // On a case-sensitive volume the variant spelling is another path, so the two case tests are skipped there.
  test.skipIf(caseSensitiveTmp)(
    "a case-variant spelling of an in-checkout declaration is refused by the gate under node",
    () => {
      const cwd = repo();
      const variant = swapLastCase(cwd);
      expect(realpathSync.native(variant)).toBe(cwd);
      setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
      inCheckout(cwd, "declaration.json");
      const named = join(variant, "declaration.json");
      setEnv({ AK_LIFECYCLE_SUPERVISOR_DECLARATION: named });
      const r = nodeGate(cwd, "unattended", "check", "--phase", "super-align");
      expect(r.code).toBe(1);
      expect(r.err).toContain("outside the repository");
      expect(r.out).toBe("");
    },
  );

  test.skipIf(caseSensitiveTmp)(
    "a case-variant spelling of an in-checkout attestation is refused by the gate under node",
    () => {
      const s = shipped();
      const variant = swapLastCase(s.cwd);
      expect(realpathSync.native(variant)).toBe(s.cwd);
      const inside = join(s.cwd, "attestation.json");
      writeFileSync(inside, `${JSON.stringify(attestationOf(s.head))}\n`);
      const r = nodeGate(
        s.cwd,
        "record",
        "--gate",
        "ship-preflight",
        "--attestation",
        join(variant, "attestation.json"),
        "--body-file",
        files(null).bodyFile,
      );
      expect(r.code).toBe(1);
      expect(r.err).toContain("outside the repository");
      expect(entriesOf(s)).toEqual(["supervisor"]);
    },
  );

  test("an exported GIT_DIR does not move the repository the declaration is judged against", () => {
    const cwd = repo();
    const elsewhere = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    inCheckout(cwd, "declaration.json");
    setEnv({ GIT_DIR: join(elsewhere, ".git") });
    try {
      const r = ak(cwd, "unattended", "check", "--phase", "super-align");
      expect(r.code).toBe(1);
      expect(r.err).toContain("outside the repository");
    } finally {
      setEnv({ GIT_DIR: undefined });
    }
  });

  test.each(["GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_CEILING_DIRECTORIES"])(
    "an exported %s does not move the repository the declaration is judged against",
    (name) => {
      const cwd = repo();
      const elsewhere = repo();
      setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
      inCheckout(cwd, "declaration.json");
      const value = name === "GIT_CEILING_DIRECTORIES" ? dirname(cwd) : join(elsewhere, ".git");
      setEnv({ [name]: value });
      try {
        const r = ak(cwd, "unattended", "check", "--phase", "super-align");
        expect(r.code).toBe(1);
        expect(r.err).toContain("outside the repository");
      } finally {
        setEnv({ [name]: undefined });
      }
    },
  );

  test("a repository initialised inside the worktree and passed as --project does not hide a declaration inside the worktree", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    inCheckout(cwd, "declaration.json");
    const nest = join(cwd, "nest");
    mkdirSync(nest);
    git(nest, "init", "-q", "-b", "main");
    const r = ak(cwd, "unattended", "check", "--phase", "super-align", "--project", nest);
    expect(r.code).toBe(1);
    expect(r.err).toContain("outside the repository");
  });

  test("the same nested --project does not hide an attestation inside the worktree at final ship", () => {
    const s = shipped();
    const nest = join(s.cwd, "nest");
    mkdirSync(nest);
    git(nest, "init", "-q", "-b", "main");
    const inside = join(s.cwd, "attestation.json");
    writeFileSync(inside, `${JSON.stringify(attestationOf(s.head))}\n`);
    const r = ak(
      s.cwd,
      "record",
      "--gate",
      "ship-preflight",
      "--project",
      nest,
      "--dir",
      store(s.cwd),
      "--run",
      s.run,
      "--attestation",
      inside,
      "--body-file",
      files(null).bodyFile,
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("outside the repository");
    expect(entriesOf(s)).toEqual(["supervisor"]);
  });

  test("the project's own directory is in the writable set when git reports nothing for it", () => {
    const cwd = repo();
    const sub = join(cwd, "pkg", "deep");
    mkdirSync(sub, { recursive: true });
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    inCheckout(cwd, "pkg/deep/declaration.json");
    const r = ak(sub, "unattended", "check", "--phase", "super-align");
    expect(r.code).toBe(1);
    expect(r.err).toContain("outside the repository");
  });

  test("a declaration outside every enclosing checkout still passes from a nested repository", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    declareSupervisor();
    const nest = join(cwd, "nest");
    mkdirSync(nest);
    git(nest, "init", "-q", "-b", "main");
    expect(ak(cwd, "unattended", "check", "--phase", "super-align", "--project", nest).code).toBe(0);
  });

  test("a declaration in the work tree of a repository that encloses the project is refused naming that repository", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    const nest = join(cwd, "nest");
    mkdirSync(nest);
    git(nest, "init", "-q", "-b", "main");
    inCheckout(cwd, "declaration.json");
    const enclosing = ak(nest, "unattended", "check", "--phase", "super-align");
    expect(enclosing.code).toBe(1);
    expect(enclosing.err).toContain(`is inside ${cwd}, a repository that encloses the project`);
    expect(enclosing.err).toContain("outside the repository and every repository that encloses it");
    inCheckout(cwd, "nest/declaration.json");
    const own = ak(nest, "unattended", "check", "--phase", "super-align");
    expect(own.code).toBe(1);
    expect(own.err).toContain("is inside the repository; it must be outside the repository");
    expect(own.err).not.toContain("encloses");
  });

  /** Repository layouts nested in a worktree whose git reports no work tree, or no enclosing step, to walk up from. */
  const NESTS: [string, (cwd: string) => string][] = [
    [
      "a bare repository",
      (cwd) => {
        git(cwd, "init", "-q", "--bare", "nest");
        return join(cwd, "nest");
      },
    ],
    [
      "a repository whose core.worktree names a missing directory",
      (cwd) => {
        git(cwd, "init", "-q", "-b", "main", "nest");
        git(join(cwd, "nest"), "config", "core.worktree", join(outsideDir(), "missing"));
        return join(cwd, "nest");
      },
    ],
    [
      "a repository whose config sets core.bare",
      (cwd) => {
        git(cwd, "init", "-q", "-b", "main", "nest");
        git(join(cwd, "nest"), "config", "core.bare", "true");
        return join(cwd, "nest");
      },
    ],
    [
      "a repository under a directory that holds an invalid .git file",
      (cwd) => {
        mkdirSync(join(cwd, "a"));
        writeFileSync(join(cwd, "a", ".git"), "not a gitfile\n");
        git(join(cwd, "a"), "init", "-q", "-b", "main", "nest");
        return join(cwd, "a", "nest");
      },
    ],
  ];

  test.each(NESTS)(
    "%s nested in the worktree and passed as --project does not hide a declaration in the worktree",
    (_name, nestIn) => {
      const cwd = repo();
      setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
      inCheckout(cwd, "declaration.json");
      const nest = nestIn(cwd);
      const r = ak(cwd, "unattended", "check", "--phase", "super-align", "--project", nest);
      expect(r.code).toBe(1);
      expect(r.err).toContain("outside the repository");
      expect(r.out).toBe("");
    },
  );

  test.each([
    ["an invalid .git file", (at: string) => writeFileSync(at, "not a gitfile\n")],
    ["an empty .git directory", (at: string) => mkdirSync(at)],
  ])("%s on the way up from the project refuses the declaration rather than being skipped", (_name, make) => {
    const above = outsideDir();
    make(join(above, ".git"));
    git(above, "init", "-q", "-b", "main", "nest");
    const file = join(above, "declaration.json");
    writeFileSync(file, JSON.stringify(declarationOf("firstmate")));
    setEnv({
      AK_LIFECYCLE_POLICY: "unattended",
      AK_LIFECYCLE_SUPERVISOR: "firstmate",
      AK_LIFECYCLE_SUPERVISOR_DECLARATION: file,
    });
    const r = ak(join(above, "nest"), "unattended", "check", "--phase", "super-align");
    expect(r.code).toBe(1);
    expect(r.err).toContain(`${join(above, ".git")} is not a repository git can read`);
    expect(r.out).toBe("");
  });
});

// ── the forge-free path and the rules the gate keeps (AC-1, AC-6) ───────────

describe("the forge-free path (AC-1)", () => {
  test("a repository with no remote ships end to end with no forge client run", () => {
    const cwd = repo();
    expect(git(cwd, "remote")).toBe("");
    const file = declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    for (const phase of ["super-align", "super-bound", "super-ship"]) {
      const r = ak(cwd, "unattended", "check", "--phase", phase);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.out)).toMatchObject({
        phase,
        supervisor: "firstmate",
        declaration_digest: sha(readFileSync(file)),
      });
    }
    const run = fullRun(cwd);
    const pre = ak(cwd, "record", "--gate", "ship-preflight");
    expect(pre.code).toBe(0);
    const head = git(cwd, "rev-parse", "HEAD");
    const dir = outsideDir();
    writeFileSync(
      join(dir, "attestation.json"),
      JSON.stringify({
        contract: CONTRACT,
        supervisor: "firstmate",
        head,
        validation: { result: "pass", ref: "validation run 41" },
        review: { result: "approve", reviewer: "vendor-b/model-x", authors: ["vendor-a/model-y"], ref: "review 12" },
      }),
    );
    writeFileSync(join(dir, "body.md"), `${disclosureSentence("firstmate")}\n\nChange.\n`);
    const final = ak(
      cwd,
      "record",
      "--gate",
      "ship-preflight",
      "--attestation",
      join(dir, "attestation.json"),
      "--body-file",
      join(dir, "body.md"),
    );
    expect(final.code).toBe(0);
    expect(recordsOf(cwd, run, "ship-preflight")[0]?.commands?.map((entry) => entry.builtin)).toEqual([
      "supervisor",
      "final-ship",
    ]);
    expect(existsSync(ghLog)).toBe(false);
  }, 180_000);

  test("the forge-side surfaces no longer exist", () => {
    const removed = [
      "READ_TOKEN_ENV",
      "ACTIONS_APP_ID",
      "ghForge",
      "ghAccounts",
      "resolveRepo",
      "checkMergeGate",
      "checkReviewStatus",
      "compareShipped",
      "visibleText",
      "carriesDisclosure",
      "canonicalModel",
      "DISCLOSURE",
      "DISCLOSURE_TAIL",
      "RESIDUAL_ASSUMPTIONS",
    ];
    for (const name of removed) expect(unattended).not.toHaveProperty(name);
    const cwd = repo();
    const gone = ak(cwd, "unattended", "review-status", "--pr", "7");
    expect(gone.code).toBe(2);
    expect(existsSync(join(ROOT, "skills/super-ship/assets/independent-review.yml"))).toBe(false);
    expect(existsSync(ghLog)).toBe(false);
  });
});

describe("the rules the gate keeps (AC-6)", () => {
  test("evidence binds to the revision and diff it ran at: a change after the gates refuses the check", () => {
    const cwd = repo();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    fullRun(cwd);
    expect(ak(cwd, "check").code).toBe(0);
    writeFileSync(join(cwd, "src/a.js"), "export const a = 2;\n");
    expect(ak(cwd, "check").code).toBe(1);
  });

  test("the reviewer-author comparison is string distinctness only: a similar identity passes, the same one does not", () => {
    const cwd = repo();
    declareSupervisor();
    setEnv({ AK_LIFECYCLE_POLICY: "unattended" });
    fullRun(cwd);
    expect(ak(cwd, "record", "--gate", "ship-preflight").code).toBe(0);
    const head = git(cwd, "rev-parse", "HEAD");
    const make = (authors: string[]) => {
      const dir = outsideDir();
      writeFileSync(
        join(dir, "a.json"),
        JSON.stringify({
          contract: CONTRACT,
          supervisor: "firstmate",
          head,
          validation: { result: "pass", ref: "v" },
          review: { result: "approve", reviewer: "vendor-b/model-x", authors, ref: "r" },
        }),
      );
      writeFileSync(join(dir, "b.md"), `${disclosureSentence("firstmate")}\n\nChange.\n`);
      return ["--attestation", join(dir, "a.json"), "--body-file", join(dir, "b.md")];
    };
    const same = ak(cwd, "record", "--gate", "ship-preflight", ...make(["vendor-b/model-x"]));
    expect(same.code).toBe(1);
    const similar = ak(cwd, "record", "--gate", "ship-preflight", ...make(["vendor-b/model-x-latest"]));
    expect(similar.code).toBe(0);
  });
});
