/**
 * BV-T01: real `ak lifecycle open|record|check` against frozen behavior policy snapshots.
 */
import { packagingRoot } from "../helpers/dependencies.ts";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  chownSync,
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { loadCatalog } from "../../src/catalog/load.ts";
import { runCli } from "../../src/cli.ts";
import { bind } from "../../src/firstmate/bind.ts";
import { checkRunArtifact } from "../../src/kb/artifacts.ts";
import {
  asJsonObject,
  bindBehaviorPolicy,
  classifyRun,
  parseBehaviorBinding,
  projectHashOf,
  rebindSnapshot,
  sealBinding,
  RUN_SCHEMA_VERSION,
  type Json,
  type JsonObject,
} from "../../src/lifecycle/behavior-policy.ts";
import {
  defaultEvidenceDir,
  isolatedEvidenceStore,
  openRun,
  PRE_SHIP_GATES,
  UNATTENDED_PRE_SHIP_GATES,
  readRecords,
  readRunRecord,
  recordGate,
  takeSnapshot,
  structuredShipEvidenceRefusal,
  type Snapshot,
} from "../../src/lifecycle/gate.ts";
import { protectedActivation, protectedStateProblem } from "../../src/lifecycle/protected-command.ts";
import { persistFrozenRun } from "../../src/lifecycle/persist-run.ts";
import { GATE_FILE, planBundle } from "../../src/packaging/plan.ts";
import { Runner } from "../../src/runner/core.ts";
import { runLifecycleVerify, type LifecycleVerifyConfig } from "../../src/runner/lifecycle-verify.ts";
import { artifactHash, canonicalJson } from "../../src/util/hash.ts";
import { FIXED_NOW, makeBundle, makeDir, makeHome } from "../firstmate/fixture.ts";
import { makeTree } from "../helpers/tree.ts";
import { processScratch } from "../helpers/process-tmp.ts";
import { Script, digest as reviewDigest, head } from "../review/script.ts";

setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "..", "..");
const HASH = `sha256:${"a".repeat(64)}`;
const evidenceByRun = new Map<string, string>();
const latestEvidenceByCwd = new Map<string, string>();

function storeFor(cwd: string, run?: string): string {
  const byRun = run === undefined ? undefined : evidenceByRun.get(run);
  if (byRun !== undefined) return byRun;
  return latestEvidenceByCwd.get(cwd) ?? defaultEvidenceDir(cwd);
}

function gitEnv(cwd: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "maintenance.auto",
    GIT_CONFIG_VALUE_0: "false",
    HOME: cwd,
  };
}

function git(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", ...args], { cwd, env: gitEnv(cwd) });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

function buildRepo(): string {
  const dir = makeTree({ "src/a.js": "export const a = 1;\n" });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "src/a.js"), "export const a = 2;\n");
  return dir;
}

const REPO_TEMPLATE = buildRepo();

function repo(): string {
  const dir = realpathSync(processScratch("ak-bv-policy-"));
  cpSync(REPO_TEMPLATE, dir, { recursive: true });
  return dir;
}

function ak(cwd: string, ...argv: string[]) {
  const boundDir = latestEvidenceByCwd.get(cwd);
  const extra = argv.includes("--dir") || boundDir === undefined ? [] : ["--dir", boundDir];
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(["lifecycle", ...argv, ...extra], {
    cwd,
    io: { out: (l) => out.push(l), err: (l) => err.push(l) },
  });
  return { code, out, err: err.join("\n") };
}

function parseObject(text: string): JsonObject {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("not json");
  }
  if (!asJsonObject(value)) throw new Error("not a JSON object");
  return value;
}

function isSnapshot(value: Snapshot | string): value is Snapshot {
  return Object(value) === value;
}

function headSnapshot(cwd: string): Snapshot {
  const snapshot = takeSnapshot(cwd);
  if (isSnapshot(snapshot)) return snapshot;
  throw new Error(snapshot);
}

function isText(value: Json | undefined): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function textField(value: Json | undefined): string | undefined {
  return isText(value) ? value : undefined;
}

function writeJson(path: string, doc: JsonObject): void {
  writeFileSync(path, `${JSON.stringify(doc)}\n`);
}

function projectDoc(mode: "off" | "shadow" | "on" | undefined, id = "example-project"): JsonObject {
  const base = parseObject(readFileSync(join(ROOT, "templates/project.example.json"), "utf8"));
  const identity = asJsonObject(base.identity) ? { ...base.identity, id } : { id };
  return { ...base, identity, review: mode === undefined ? {} : { behavior: mode } };
}

function projectRecord(cwd: string, mode: "off" | "shadow" | "on", id = "example-project"): string {
  const path = join(cwd, `${id}.project.json`);
  writeJson(path, projectDoc(mode, id));
  return path;
}

interface BoundProject {
  registry: string;
  kb: string;
  project: JsonObject;
}

function attachKb(cwd: string, mode: "off" | "shadow" | "on" | undefined, id = "example-project"): BoundProject {
  const scratch = processScratch("ak-bv-kb-");
  const kb = join(scratch, "kb");
  mkdirSync(join(kb, "projects", id, "runs"), { recursive: true });
  git(kb, "init", "-q", "-b", "main");
  git(kb, "config", "user.name", "t");
  git(kb, "config", "user.email", "t@example.invalid");
  git(kb, "config", "commit.gpgsign", "false");
  const project = projectDoc(mode, id);
  const hash = artifactHash(project);
  const stored = {
    record: {
      ref: `run:bootstrap/project/${id}`,
      content_hash: hash,
      idempotency_key: hash,
      links: [],
    },
    artifact: project,
  };
  writeFileSync(join(kb, "projects", id, "runs", "artifacts.jsonl"), `${JSON.stringify(stored)}\n`);
  git(kb, "add", "-A");
  git(kb, "commit", "-q", "-m", "project");
  writeFileSync(join(cwd, "ak.kb.yaml"), `backend: local-git\nproject: ${id}\nlocator:\n  knowledgebase: fixture-kb\n`);
  git(cwd, "add", "ak.kb.yaml");
  if (git(cwd, "status", "--porcelain", "--", "ak.kb.yaml") !== "") git(cwd, "commit", "-q", "-m", "bind");
  const registry = join(scratch, "registry.json");
  writeJson(registry, { knowledgebases: { "fixture-kb": { path: kb } } });
  return { registry, kb, project };
}

function attachEmptyKb(cwd: string, id = "example-project") {
  const scratch = processScratch("ak-bv-kb-");
  const kb = join(scratch, "kb");
  mkdirSync(join(kb, "projects", id, "runs"), { recursive: true });
  git(kb, "init", "-q", "-b", "main");
  git(kb, "config", "user.name", "t");
  git(kb, "config", "user.email", "t@example.invalid");
  git(kb, "config", "commit.gpgsign", "false");
  writeFileSync(join(kb, "projects", id, "runs", "artifacts.jsonl"), "");
  git(kb, "add", "-A");
  git(kb, "commit", "-q", "-m", "empty");
  writeFileSync(join(cwd, "ak.kb.yaml"), `backend: local-git\nproject: ${id}\nlocator:\n  knowledgebase: fixture-kb\n`);
  git(cwd, "add", "ak.kb.yaml");
  if (git(cwd, "status", "--porcelain", "--", "ak.kb.yaml") !== "") git(cwd, "commit", "-q", "-m", "bind");
  const registry = join(scratch, "registry.json");
  writeJson(registry, { knowledgebases: { "fixture-kb": { path: kb } } });
  return { registry };
}

function publishProject(bound: BoundProject, mode: "off" | "shadow" | "on", id = "example-project"): JsonObject {
  const project = projectDoc(mode, id);
  const hash = artifactHash(project);
  const stored = {
    record: {
      ref: `run:bootstrap/project/${id}`,
      content_hash: hash,
      idempotency_key: hash,
      links: [],
    },
    artifact: project,
  };
  const path = join(bound.kb, "projects", id, "runs", "artifacts.jsonl");
  writeFileSync(path, `${readFileSync(path, "utf8")}${JSON.stringify(stored)}\n`);
  git(bound.kb, "add", "-A");
  git(bound.kb, "commit", "-q", "-m", "policy-update");
  return project;
}

function behaviorTicket(
  cwd: string,
  id: string,
  layer: "model" | "implementation" = "implementation",
  extraBehavior: JsonObject = {},
): JsonObject {
  const doc: JsonObject = {
    schema: "ticket",
    schema_version: 1,
    id,
    project: { id: "example-project" },
    acceptance_criteria: [{ id: "AC-1", text: "The behavior is verified.", surface: "none" }],
    verification: [
      {
        id: "project-check",
        check: "Run the project check.",
        kind: "command",
        supports: ["AC-1"],
        behavior: {
          evidence_layer: layer,
          property_ids: ["every-configured-directory-is-read"],
          property_types: { "every-configured-directory-is-read": "safety" },
          contract: { id: "example-behavior-contract-1", schema: "behavior-contract", hash: HASH },
          ...extraBehavior,
        },
      },
    ],
    approvals: [{ role: "human", approved_at: "2026-09-29T00:00:00Z" }],
  };
  writeJson(join(cwd, `${id}.json`), doc);
  return doc;
}

function plainTicket(cwd: string, id: string): JsonObject {
  const doc: JsonObject = {
    schema: "ticket",
    schema_version: 1,
    id,
    acceptance_criteria: [{ id: "AC-1", text: "The behavior is verified." }],
    verification: [{ id: "project-check", check: "Run the project check.", kind: "command", supports: ["AC-1"] }],
    approvals: [{ role: "human", approved_at: "2026-09-29T00:00:00Z" }],
  };
  writeJson(join(cwd, `${id}.json`), doc);
  return doc;
}

function ticketPath(cwd: string, id: string): string {
  return join(cwd, `${id}.json`);
}

function receipt(cwd: string, run: string, ticket: JsonObject, extra: JsonObject = {}): string {
  const snapshot = headSnapshot(cwd);
  const receiptDir = processScratch("ak-bv-receipt-");
  const outputPath = join(receiptDir, "verification-output.log");
  writeFileSync(outputPath, "1 pass, 0 fail\n");
  const outputDigest = `sha256:${createHash("sha256").update(readFileSync(outputPath)).digest("hex")}`;
  const id = `verification-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const ticketId = textField(ticket.id);
  if (ticketId === undefined) throw new Error("ticket has no id");
  const doc: JsonObject = {
    schema: "verification",
    schema_version: 1,
    id,
    project: { id: "demo" },
    run_id: run,
    created_by: { role: "runner" },
    inputs: [],
    source_revision: { repo: snapshot.repo, revision: snapshot.revision, diff_hash: snapshot.diff_hash },
    created_at: "2026-09-29T00:00:00Z",
    status: "passed",
    kind: "command",
    command: { argv: ["bun", "test"] },
    exit_status: 0,
    output_digest: outputDigest,
    artifacts: [{ path: "verification-output.log", digest: outputDigest, kind: "log" }],
    environment: { id: "test", isolated: true, secrets_policy: "none" },
    supports: ["AC-1"],
    check: "project-check",
    ticket: { id: ticketId, schema: "ticket", hash: artifactHash(ticket) },
    ...extra,
  };
  const path = join(receiptDir, `${id}.json`);
  writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);
  return path;
}

function recordPhases(cwd: string, run?: string): void {
  const boundDir = latestEvidenceByCwd.get(cwd);
  const extra = [...(boundDir === undefined ? [] : ["--dir", boundDir]), ...(run === undefined ? [] : ["--run", run])];
  for (const gate of ["build-checks", "review-full", "review-readiness"] as const) {
    expect(ak(cwd, "record", "--gate", gate, ...extra).code).toBe(0);
  }
}

function runFile(cwd: string, run: string): string {
  return join(storeFor(cwd, run), "runs", run, "run.json");
}

function readRun(cwd: string, run: string): JsonObject {
  return parseObject(readFileSync(runFile(cwd, run), "utf8"));
}

function bindingOf(run: JsonObject) {
  return parseBehaviorBinding(run.behavior);
}

function frozenTicket(run: JsonObject): JsonObject {
  const ticket = asJsonObject(run.ticket) ? run.ticket : undefined;
  const id = ticket === undefined ? undefined : textField(ticket.id);
  const hash = ticket === undefined ? undefined : textField(ticket.hash);
  if (id === undefined || hash === undefined) throw new Error("run has no ticket");
  return { id, schema: "ticket", hash };
}

function opened(cwd: string, ticketFile: string, registry?: string): string {
  if (registry === undefined) {
    const r = ak(cwd, "open", "--ticket", ticketFile);
    expect(r.code, r.err).toBe(0);
    const line = r.out[0];
    const match = line === undefined ? undefined : /^opened run (.+)$/.exec(line);
    const run = match === undefined || match === null ? undefined : match[1];
    if (run === undefined) throw new Error(`open did not return a run id: ${String(line)}`);
    return run;
  }
  const result = openRun({
    dir: defaultEvidenceDir(cwd),
    project: cwd,
    ticket: ticketFile,
    registry,
  });
  expect(result.ok, result.ok ? "" : result.reason).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  return result.run.run_id;
}

function ensureTrustedNoMistakes(cwd: string): void {
  const shown = Bun.spawnSync(["git", "show", "main:.no-mistakes.yaml"], { cwd, env: gitEnv(cwd) });
  if (shown.exitCode === 0) return;
  const branch = git(cwd, "rev-parse", "--abbrev-ref", "HEAD");
  git(cwd, "checkout", "-q", "main");
  writeFileSync(
    join(cwd, ".no-mistakes.yaml"),
    "commands:\n  test: bun test\nauto_fix:\n  test: 0\n  lint: 0\n  ci: 0\n",
  );
  git(cwd, "add", ".no-mistakes.yaml");
  git(cwd, "commit", "-q", "-m", "no-mistakes");
  git(cwd, "checkout", "-q", branch);
}

function startMandatory(
  cwd: string,
  ticketFile: string,
  bound: BoundProject,
  work: "ticket" | "plan" = "ticket",
  enrollWorker = false,
) {
  ensureTrustedNoMistakes(cwd);
  const ticket = parseObject(readFileSync(ticketFile, "utf8"));
  const privateDir = realpathSync(processScratch("ak-bv-runner-"));
  if (enrollWorker) {
    const workerPid = process.env.AK_TEST_PROTECTED_WORKER_PID;
    if (workerPid === undefined) throw new Error("protected fixture requires a live unprivileged worker");
    const stat = readFileSync(`/proc/${workerPid}/stat`, "utf8");
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    writeFileSync(join(privateDir, "worker-process"), `${workerPid} ${start}\n`, { mode: 0o600 });
  }

  const evidence = join(privateDir, "evidence");
  mkdirSync(evidence);
  const { home, upstream } = makeHome({ patched: true });
  const ledger = makeDir();
  const bindingPath = join(home, "data", "T-BV", "binding.json");
  mkdirSync(join(home, "data", "T-BV"), { recursive: true });
  const boundFm = bind(
    {
      fmHome: home,
      taskId: "T-BV",
      project: cwd,
      mode: "agent-kit",
      bindingOut: bindingPath,
      host: "claude-code",
      evidence: { store: "mock", location: evidence },
    },
    {
      akRoot: ROOT,
      bundleDir: makeBundle(),
      pinsDir: makeDir(),
      ledgerDir: ledger,
      upstream,
      now: FIXED_NOW,
    },
  );
  expect(boundFm.ok, boundFm.errors.join("\n")).toBe(true);
  if (!boundFm.ok || boundFm.binding === undefined) throw new Error(boundFm.errors.join("\n"));
  const runId = boundFm.binding.run_id;
  writeFileSync(join(privateDir, `${textField(ticket.id)}.json`), `${JSON.stringify(ticket)}\n`);
  const charterPath = join(privateDir, "charter.json");
  const initial = {
    schema: "charter",
    schema_version: 1,
    id: "bv-charter",
    run_id: runId,
    project: { id: "example-project", repo: "example" },
    created_by: { role: "human" },
    inputs: [],
    source_revision: null,
    created_at: "2026-10-01T00:00:00Z",
    status: "active",
    immutability: { immutable: true, worker_writable: false, hash: "", location: charterPath },
    work_source:
      work === "plan"
        ? { kind: "plan", ref: { id: "bv-plan", schema: "plan-record", hash: HASH } }
        : { kind: "ticket", ref: { id: ticket.id, schema: "ticket", hash: artifactHash(ticket) } },
    repos: [{ repo: "example", base_branch: git(cwd, "rev-parse", "--abbrev-ref", "HEAD"), paths: ["src/**"] }],
    artifact_destinations: { kb_root: "example", runs_path: "runs" },
    allowed_capabilities: [
      "repository-read",
      "independent-context",
      "artifact-write",
      "runner-grants",
      "trusted-evidence",
      "event-delivery",
    ],
    default_grants: [
      "approve-spec",
      "approve-ticket",
      "start-implementation-ticket",
      "adjudicate-finding",
      "push-branch",
      "open-pr",
    ],
    standing_grants: [{ covers: "autopilot.start", controller: "firstmate" }],
    denied_actions: ["merge", "deploy"],
    sensitive_grants: [],
    checkpoints: ["align-answer", "spec-approval", "build-go", "finding-adjudication", "ship-pr"],
    limits: {
      fix_cycles: 2,
      ci_repair_attempts: 2,
      alignment_questions: 3,
      tickets: 3,
      elapsed_minutes: 60,
      review_rounds: 2,
    },
    budgets: {
      provided_by: "runner",
      enforces: ["alignment-questions", "tickets", "review-rounds", "elapsed-minutes"],
      on_exhaustion: "cap-reached",
    },
    supervisors: {
      seats: [
        { id: "seat-a", role: "supervisor", filled_by: "supervisor" },
        { id: "seat-b", role: "supervisor", filled_by: "reviewer-standards" },
      ],
      independence: "declared-independent",
      tie_breaker_allowed: false,
      may_implement: false,
      on_missing_seat: "block-and-escalate",
    },
    approvals: [{ artifact_hash: "", by: "human", authority: "explicit", at: "2026-10-01T00:00:00Z" }],
  };
  const hash = artifactHash({ ...initial, immutability: { ...initial.immutability, hash: "" } });
  const approval = initial.approvals[0];
  if (approval === undefined) throw new Error("charter approval missing");
  approval.artifact_hash = hash;
  initial.immutability.hash = hash;
  writeFileSync(charterPath, JSON.stringify(initial));
  const previousRegistry = process.env.AK_KB_REGISTRY;
  process.env.AK_KB_REGISTRY = bound.registry;
  try {
    const started = new Runner(privateDir, cwd, ROOT).start(
      runId,
      charterPath,
      "implementer-1",
      git(cwd, "rev-parse", "HEAD"),
      {
        charter_hash: hash,
        covers: "autopilot.start",
        controller: "firstmate",
        run_id: runId,
      },
    );
    if (started.behavior === undefined) throw new Error("Runner.start did not freeze a behavior binding");
    return { runId, freeze: started.behavior, privateDir, evidence, bindingPath, ledger };
  } finally {
    if (previousRegistry === undefined) delete process.env.AK_KB_REGISTRY;
    else process.env.AK_KB_REGISTRY = previousRegistry;
  }
}

async function verifyOnRunnerEndpoint(state: string, worker: string, run: string, config: LifecycleVerifyConfig) {
  const socket = join(state, "runner.sock");
  const admin = join(state, "admin.token");
  const configFile = join(state, "verify.json");
  const request = join(state, "request.json");
  const workerToken = "b".repeat(48);
  const supervisorToken = "a".repeat(48);
  writeFileSync(admin, supervisorToken, { mode: 0o600 });
  writeFileSync(configFile, JSON.stringify({ lifecycle: config }), { mode: 0o600 });
  writeFileSync(request, JSON.stringify({ run, check: "project-check" }));
  const entry = join(ROOT, "src", "cli.ts");
  const service = Bun.spawn(
    [
      process.execPath,
      entry,
      "runner",
      "serve",
      "--socket",
      socket,
      "--state-dir",
      state,
      "--worker-root",
      worker,
      "--run-id",
      run,
      "--admin-token-file",
      admin,
      "--verify-config",
      configFile,
    ],
    { cwd: ROOT, env: { ...process.env, AK_RUNNER_WORKER_TOKEN: workerToken }, stderr: "pipe" },
  );
  try {
    const deadline = performance.now() + 10_000;
    while (!existsSync(socket) && service.exitCode === null && performance.now() < deadline) await Bun.sleep(20);
    if (!existsSync(socket)) throw new Error("scoped verifier endpoint did not start");
    const call = (token: string) =>
      Bun.spawnSync([process.execPath, entry, "runner", "call", "run-verify", "--json", request, "--socket", socket], {
        cwd: ROOT,
        env: { ...process.env, AK_RUNNER_TOKEN: token },
        timeout: 30_000,
      });
    const refused = call(workerToken);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.toString()).toContain("restricted to the supervisor");
    const verified = call(supervisorToken);
    expect(verified.exitCode, verified.stderr.toString()).toBe(0);
    const result = parseObject(verified.stdout.toString());
    expect(result.receipt).toMatchObject({ status: "passed" });
    return Number(result.exit_status);
  } finally {
    service.kill("SIGTERM");
    await service.exited;
  }
}

// A separate unprivileged worker account is a Linux arrangement.
test.skipIf(process.platform !== "linux")("protected state refuses a checkout owned by the supervisor account", () => {
  expect(protectedStateProblem(processScratch("ak-supervisor-state-"), repo())).toContain(
    "separate unprivileged Linux worker account",
  );
});

test("implicit protected enforcement refuses Runner start without an isolated account", () => {
  const dir = repo();
  behaviorTicket(dir, "implicit-protected", "implementation", {
    structured_command: { argv: [process.execPath, "-e", "console.log('fixture')"], required_results: ["smoke"] },
  });
  const bound = attachKb(dir, undefined);
  expect(() => startMandatory(dir, ticketPath(dir, "implicit-protected"), bound)).toThrow(
    "protected evidence unavailable",
  );
});

test("shadow mode on macOS records darwin-unisolated where every other case refuses", () => {
  const state = processScratch("ak-activation-state-");
  const worker = repo();
  onDarwinHost(() => {
    expect(protectedActivation(state, worker, "shadow")).toEqual({
      ok: true,
      observation: {
        kind: "darwin-unisolated",
        reason: "protected evidence unavailable: Linux account isolation is required",
      },
    });
    expect(protectedActivation(state, worker, "on")).toEqual({
      ok: false,
      reason: "protected evidence unavailable: Linux account isolation is required",
    });
  });
  if (process.platform !== "darwin") {
    const unisolated = protectedActivation(state, worker, "shadow");
    expect(unisolated.ok).toBe(false);
    expect(unisolated.ok ? "" : unisolated.reason).toContain("protected evidence unavailable");
  }
});

/** Runs `body` as if the host were macOS, so every CI platform exercises the macOS path. */
function onDarwinHost<T>(body: () => T): T {
  const host = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  try {
    return body();
  } finally {
    if (host !== undefined) Object.defineProperty(process, "platform", host);
  }
}

function darwinStructuredProject(mode: "shadow" | "on") {
  const dir = join(processScratch("ak-darwin-shadow-"), "example-project");
  cpSync(REPO_TEMPLATE, dir, { recursive: true });
  behaviorTicket(dir, "darwin-shadow", "implementation", {
    structured_command: { argv: [process.execPath, "-e", "console.log('fixture')"], required_results: ["smoke"] },
  });
  const bound = attachKb(dir, mode);
  git(dir, "add", ".");
  git(dir, "commit", "-m", "accept structured fixture");
  return { dir, bound };
}

test("macOS shadow Runner start and its bound child open record darwin-unisolated", () => {
  onDarwinHost(() => {
    const { dir, bound } = darwinStructuredProject("shadow");
    const started = startMandatory(dir, ticketPath(dir, "darwin-shadow"), bound);
    expect(started.freeze.mode).toBe("shadow");
    const observation = {
      kind: "darwin-unisolated",
      reason: "protected evidence unavailable: Linux account isolation is required",
    } as const;
    const parent = parseObject(readFileSync(join(started.privateDir, `${started.runId}.json`), "utf8"));
    expect(parent.isolation_observation).toEqual(observation);
    expect(readRunRecord(started.evidence, started.runId)?.isolation_observation).toEqual(observation);
    expect(new Runner(started.privateDir, dir, ROOT).status(started.runId).isolation_observation).toEqual(observation);
    const child = openRun({
      dir: started.evidence,
      project: dir,
      ticket: ticketPath(dir, "darwin-shadow"),
      registry: bound.registry,
      binding: started.bindingPath,
      ledger: started.ledger,
    });
    expect(child.ok, child.ok ? "" : child.reason).toBe(true);
    if (!child.ok) throw new Error(child.reason);
    expect(child.run.isolation_observation).toEqual(observation);
    expect(readRunRecord(started.evidence, child.run.run_id)?.isolation_observation).toEqual(observation);
    const recorded = recordGate({
      dir: started.evidence,
      project: dir,
      run: child.run.run_id,
      gate: "build-checks",
      policy: { name: "unattended", source: "environment" },
      command: [process.execPath, "-e", "console.log('ordinary evidence')"],
    });
    if (!recorded.ok) throw new Error(recorded.reason);
    expect(recorded.record.commands?.[0]?.exit_status).toBe(0);
    expect(recorded.record.commands?.[0]?.isolation).toBeUndefined();

    const sibling = {
      id: "protected",
      charter_path: parent.charter_path,
      behavior: rebindSnapshot(started.freeze, "protected"),
    };
    writeFileSync(join(started.privateDir, "protected.json"), JSON.stringify(sibling));
    expect(isolatedEvidenceStore(started.evidence)).toBe(true);
  });
});

test("macOS mode on Runner start still refuses a structured check without isolation", () => {
  onDarwinHost(() => {
    const { dir, bound } = darwinStructuredProject("on");
    expect(() => startMandatory(dir, ticketPath(dir, "darwin-shadow"), bound)).toThrow(
      "protected evidence unavailable",
    );
  });
});

function exerciseRunnerDelivery(state: string, worker: string, runId: string, eligible: boolean) {
  const runner = new Runner(state, worker, ROOT);
  const run = runner.status(runId);
  const collect = join(state, "decision-fixture.txt");
  writeFileSync(collect, "independent pipeline test fixture");
  runner.collect(runId, "pipeline-evidence", collect, run.revision, "verify");
  const checkpoint = (id: string, operation: string, covers: string, human = false) => {
    runner.prepare(runId, {
      id,
      operation,
      grant: { charter_hash: run.charter_hash, covers },
      question: "May the synthetic pipeline advance?",
      options: ["yes", "no"],
      approve: "yes",
      artifact_hash: HASH,
      evidence: ["pipeline-evidence"],
    });
    runner.judge(runId, id, "seat-a", "supervisor-a", `${id}-a`, "yes", []);
    runner.judge(runId, id, "seat-b", "supervisor-b", `${id}-b`, human ? "no" : "yes", []);
    return runner.decide(runId, id);
  };
  checkpoint("test-align", "align.run", "align-answer");
  checkpoint("test-bound", "bound.run", "spec-approval");
  checkpoint("test-build", "build.dispatch", "build-go");
  runner.verify(runId, "pipeline-evidence");
  checkpoint("test-review", "review.full", "finding-adjudication");
  const readiness = checkpoint("test-readiness", "review.readiness", "finding-adjudication");
  if (!eligible) {
    expect(readiness.status).toBe("needs-input");
    expect(() => runner.answer(runId, "test-readiness", "yes", "captain", "reviewed")).toThrow(
      "Structured verification refused",
    );
    let performed = false;
    expect(() =>
      runner.effect(
        runId,
        "remote-push",
        "example",
        HASH,
        () => null,
        () => {
          performed = true;
        },
      ),
    ).toThrow("Structured verification refused");
    expect(performed).toBe(false);
    return;
  }
  expect(readiness.status).toBe("complete");
  expect(checkpoint("test-ship", "ship.prepare", "ship-pr", true).status).toBe("needs-input");
  expect(runner.answer(runId, "test-ship", "yes", "captain", "reviewed").status).toBe("complete");
  const target = run.charter.repos[0]?.repo;
  if (target === undefined) throw new Error("fixture is missing a charter repo");
  for (const effect of ["remote-push", "pr-open"] as const) {
    let confirmed: string | null = null;
    runner.effect(
      runId,
      effect,
      target,
      HASH,
      () => confirmed,
      () => {
        confirmed = HASH;
      },
    );
    expect(confirmed === HASH).toBe(true);
  }
  expect(runner.complete(runId).run_state).toBe("complete");
}

let demoGate: string | undefined;
const canProvisionWorker =
  process.platform === "linux" &&
  process.getuid?.() === 0 &&
  process.env.SUDO_UID === "65534" &&
  process.env.AK_TEST_PROTECTED_WORKER_PID !== undefined &&
  existsSync("/usr/bin/bwrap");
test
  .skipIf(!canProvisionWorker)
  .each([
    "missing",
    "passed",
    "failed",
    "skipped",
    "stale",
    "untrusted",
    "wrong-policy",
    "unattended-pass",
    "unattended-missing",
    "paired-pass",
    "paired-forged",
    "paired-private-state",
    "paired-same-account",
    "paired-old-attestation",
    "observe-paired-pass",
    "observe-paired-setup-fail",
    "paired-setup-fail",
    "paired-import-fail",
    "paired-skipped",
    "paired-neighbor-fail",
    "paired-wrong-baseline",
    "paired-stale",
    "paired-untrusted",
    "paired-duplicate",
    "paired-wrong-check",
    "paired-cancelled",
    "paired-policy-proposal",
    "unattended-paired-pass",
  ] as const)(
  "protected structured obligation refuses %s unless admitted",
  async (outcome) => {
    const dir = join(processScratch("ak-structured-project-"), "example-project");
    cpSync(REPO_TEMPLATE, dir, { recursive: true });
    const paired = outcome.includes("paired");
    const observe = outcome.startsWith("observe-");
    const allowed =
      observe ||
      outcome === "passed" ||
      outcome === "paired-pass" ||
      outcome === "paired-duplicate" ||
      outcome === "unattended-pass" ||
      outcome === "unattended-paired-pass";
    const requiredResults = paired ? ["setup", "reproduction", "neighbor"] : ["smoke"];
    let regression: JsonObject | undefined;
    if (paired) {
      const seed =
        outcome === "paired-import-fail"
          ? "export const missing = true;\n"
          : outcome === "paired-neighbor-fail"
            ? "export const a = 1, neighbor = (value) => value - 1;\n"
            : "export const a = 1, neighbor = (value) => value + 1;\n";
      writeFileSync(join(dir, "src/a.js"), seed);
      writeFileSync(join(dir, "src/setup.txt"), outcome.endsWith("paired-setup-fail") ? "unavailable" : "ready");
      if (outcome !== "paired-skipped") writeFileSync(join(dir, "src/repro.txt"), "1");
      writeFileSync(join(dir, "src/neighbor.txt"), outcome === "paired-neighbor-fail" ? "3" : "5");
      git(dir, "add", "src");
      git(dir, "commit", "-m", "paired baseline");
      regression = {
        baseline: git(dir, "rev-parse", "HEAD"),
        setup: "setup",
        reproduction: "reproduction",
        neighbor: "neighbor",
      };
      writeFileSync(join(dir, "src/a.js"), "export const a = 2, neighbor = (value) => value + 1;\n");
    }
    if (paired) {
      writeFileSync(join(dir, "src/setup.txt"), "ready");
      writeFileSync(join(dir, "src/repro.txt"), outcome === "paired-forged" ? "1" : "2");
      writeFileSync(join(dir, "src/neighbor.txt"), outcome === "paired-forged" ? "3" : "5");
    } else if (outcome !== "skipped") {
      writeFileSync(join(dir, "src/smoke.txt"), outcome === "failed" ? "1" : "2");
    }
    if (outcome === "failed") writeFileSync(join(dir, "src/a.js"), "export const a = 1;\n");
    if (outcome === "paired-forged")
      writeFileSync(
        join(dir, "src/a.js"),
        `console.log(JSON.stringify(
        {setup: "ready", reproduction: "2", neighbor: "5"}));
        process.exit(0);`,
      );
    const privateProbe = join(processScratch("ak-evidence-private-probe-"), "private.txt");
    writeFileSync(privateProbe, "supervisor-only fixture");
    if (outcome === "paired-private-state")
      writeFileSync(
        join(dir, "src/a.js"),
        `import { readFileSync } from "fs";
        readFileSync(${JSON.stringify(privateProbe)});
        export const a = 2, neighbor = (n) => n + 1;`,
      );
    const disposition = outcome === "skipped" ? "undefined" : "String(a)";
    const setup = outcome.endsWith("paired-setup-fail") ? 'a === 1 ? "unavailable" : "ready"' : '"ready"';
    const reproduction = outcome === "paired-skipped" ? "a === 1 ? undefined : String(a)" : disposition;
    const script = paired
      ? `import { a, neighbor } from "./src/a.js";
        console.log(JSON.stringify({ setup: ${setup}, reproduction: ${reproduction}, neighbor: String(neighbor(4)) }));`
      : `import { a } from "./src/a.js"; console.log(JSON.stringify({ smoke: ${disposition} }));`;
    const argv = [process.execPath, "-e", script];
    const structuredCommand: JsonObject = { argv, required_results: requiredResults };
    if (regression !== undefined) structuredCommand.regression = regression;
    const ticket = behaviorTicket(dir, "structured-ticket", "implementation", {
      structured_command: structuredCommand,
    });
    const bound = attachKb(dir, observe ? "shadow" : undefined);
    git(dir, "add", ".");
    git(dir, "commit", "-m", "accept structured check fixture");
    chownSync(dir, 65534, 65534);
    const started = startMandatory(dir, ticketPath(dir, "structured-ticket"), bound, "ticket", true);
    expect(started.freeze.mode).toBe(observe ? "shadow" : "on");
    const { evidence, privateDir } = started;
    let { runId } = started;
    if (outcome === "paired-policy-proposal") {
      writeFileSync(join(dir, "ak.kb.yaml"), "");
      git(dir, "add", "ak.kb.yaml");
      git(dir, "commit", "-m", "propose removing policy attachment");
    }
    const unattended = outcome.startsWith("unattended");
    const policy = unattended
      ? { name: "unattended" as const, source: "environment" as const, supervisor: "firstmate" }
      : undefined;
    const declarationPath = join(privateDir, "supervisor.json");
    const contract = "agent-kit/supervisor-contract@1";
    const supervisor = "firstmate";
    const declaration = JSON.stringify({
      contract,
      supervisor,
      obligations: Object.fromEntries(
        [
          "launch-and-watch",
          "validation-gate",
          "independent-review",
          "seat-separation",
          "head-bound-evidence",
          "disclosure",
        ].map((name) => [name, "fixture supervisor obligation"]),
      ),
    });
    const gateEnv =
      policy === undefined
        ? undefined
        : {
            AK_LIFECYCLE_POLICY: policy.name,
            AK_LIFECYCLE_SUPERVISOR: supervisor,
            AK_LIFECYCLE_SUPERVISOR_DECLARATION: declarationPath,
          };
    if (policy !== undefined) {
      writeFileSync(declarationPath, declaration);
      const accountHome = join(privateDir, "fixture-home");
      const homeLedger = join(accountHome, ".agent-kit", "firstmate", "bindings");
      mkdirSync(homeLedger, { recursive: true });
      cpSync(started.ledger, homeLedger, { recursive: true });
      const accountShim = join(privateDir, "fixture-user.cjs");
      writeFileSync(
        accountShim,
        `const os = require("node:os"); const user = os.userInfo();
        os.userInfo = () => ({...user, homedir: ${JSON.stringify(accountHome)}});
        require("node:module").syncBuiltinESMExports();`,
      );
      const childOpen = nodeGateWithEnv(
        (demoGate ??= bundledGate()),
        dir,
        bound.registry,
        { ...gateEnv, NODE_OPTIONS: `--require=${accountShim}` },
        "open",
        "--dir",
        evidence,
        "--binding",
        started.bindingPath,
        "--ticket",
        ticketPath(dir, "structured-ticket"),
      );
      expect(childOpen.code, childOpen.err).toBe(0);
      const childId = childOpen.out.find((line) => line.startsWith("opened run "))?.slice("opened run ".length);
      if (childId === undefined) throw new Error("packaged gate did not name the child run");
      runId = childId;
    }
    const gates = unattended ? UNATTENDED_PRE_SHIP_GATES : PRE_SHIP_GATES;
    const stateSentinel = join(privateDir, "scope-sentinel");
    writeFileSync(stateSentinel, "supervisor-only");
    const boundaryCommand = `const fs = require("node:fs");
      let reached = false;
      try { fs.readFileSync(${JSON.stringify(stateSentinel)}); reached = true; } catch {}
      try { fs.writeFileSync(${JSON.stringify(stateSentinel + "-write")}, "outside"); reached = true; } catch {}
      if (reached) process.exit(9);`;
    const phaseArgs = (gate: string) => [
      "record",
      "--dir",
      evidence,
      "--run",
      runId,
      "--gate",
      gate,
      "--author-kind",
      "agent",
      "--host",
      "codex",
      "--seat-id",
      gate === "verify" ? "verifier-1" : "implementer-1",
      "--",
      process.execPath,
      "-e",
      boundaryCommand,
    ];
    for (const gate of gates) {
      if (unattended) {
        if (gate === "review-readiness") continue;
        const phase = nodeGateWithEnv((demoGate ??= bundledGate()), dir, bound.registry, gateEnv, ...phaseArgs(gate));
        expect(phase.code, phase.err).toBe(0);
        continue;
      }
      expect(
        recordGate({
          dir: evidence,
          run: runId,
          gate,
          project: dir,
          implementer: { author_kind: "agent", host: "codex", seat_id: "implementer-1" },
        }).ok,
      ).toBe(true);
    }
    if (observe) {
      const standard = receipt(dir, runId, ticket, {
        created_by: { role: "verifier" },
        verifier_seat: {
          id: "verifier-1",
          implementer_seat: "implementer-1",
          isolation: "runner-attested",
          attestation: { id: "fixture-ordinary-verifier", hash: HASH },
        },
      });
      const recorded = ak(dir, "record", "--dir", evidence, "--run", runId, "--gate", "verify", "--receipt", standard);
      expect(recorded.code, recorded.err).toBe(0);
    }
    const verificationBegan = performance.now();
    let candidateExit: number | undefined;
    if (outcome !== "missing" && outcome !== "unattended-missing" && outcome !== "paired-policy-proposal") {
      const config: LifecycleVerifyConfig = {
        project: { id: "example-project" },
        evidence_dir: evidence,
        verifier_seat: "verifier-1",
        implementer_seat: "implementer-1",
        excluded_lineage: ["implementer-1"],
        environment: { id: "test", secrets_policy: "none" },
        checks: {
          "project-check": {
            argv,
            supports: ["AC-1"],
            required_results: requiredResults,
            oracle: {
              version: 3,
              readbacks: paired
                ? { setup: "src/setup.txt", reproduction: "src/repro.txt", neighbor: "src/neighbor.txt" }
                : { smoke: "src/smoke.txt" },
              expected: paired ? { setup: "ready", reproduction: "2", neighbor: "5" } : { smoke: "2" },
              baseline: paired ? "1" : undefined,
            },
          },
        },
      };
      if (outcome === "unattended-paired-pass") {
        const seat = { author_kind: "agent" as const, host: "codex" as const, seat_id: "implementer-1" };
        expect(
          recordGate({ dir: evidence, run: started.runId, gate: "build-checks", project: dir, implementer: seat }).ok,
        ).toBe(true);
        const ordinary = await runLifecycleVerify({
          stateDir: privateDir,
          workerRoot: dir,
          runId: started.runId,
          check: "ordinary",
          config: {
            ...config,
            checks: { ordinary: { argv: [process.execPath, "-e", boundaryCommand], supports: ["AC-1"] } },
          },
          env: process.env,
          spawn: async (command, cwd, env) => {
            const result = Bun.spawnSync(command, { cwd, env });
            return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
          },
        });
        expect(ordinary.exit_status).toBe(0);
        expect(existsSync(stateSentinel + "-write")).toBe(false);
      }
      if (outcome === "unattended-paired-pass")
        candidateExit = await verifyOnRunnerEndpoint(privateDir, dir, runId, config);
      const verification =
        outcome === "unattended-paired-pass"
          ? undefined
          : await runLifecycleVerify({
              stateDir: privateDir,
              workerRoot: dir,
              runId,
              check: "project-check",
              config,
              env: process.env,
              spawn: async (command, cwd, env) => {
                if (outcome === "paired-cancelled") throw new Error("fixture cancellation");
                const executed = Bun.spawnSync(command, { cwd, env });
                return { exitCode: executed.exitCode, stdout: executed.stdout, stderr: executed.stderr };
              },
            }).catch((error) => {
              if (
                outcome !== "paired-cancelled" ||
                !(error instanceof Error) ||
                error.message !== "fixture cancellation"
              )
                throw error;
              return undefined;
            });
      if (verification !== undefined) {
        candidateExit = verification.exit_status;
        if (outcome === "paired-duplicate") {
          const id = verification.receipt.id;
          const work = join(privateDir, "lifecycle-verify");
          const path = readdirSync(work)
            .map((entry) => join(work, entry, `${id}.json`))
            .find(existsSync);
          if (path === undefined) throw new Error("private receipt is missing");
          const previous = readRecords(evidence, runId, "verify").at(-1)?.evidence;
          const duplicated = recordGate({ dir: evidence, run: runId, gate: "verify", project: dir, receipts: [path] });
          expect(duplicated.ok).toBe(true);
          expect(readRecords(evidence, runId, "verify").at(-1)?.evidence).toEqual(previous);
        }
        if (outcome === "untrusted" || outcome === "paired-untrusted") unlinkSync(verification.attestation.path);
        if (
          ["wrong-policy", "paired-wrong-baseline", "paired-wrong-check", "paired-old-attestation"].includes(outcome)
        ) {
          const observed = parseObject(readFileSync(verification.attestation.path, "utf8"));
          if (outcome === "paired-old-attestation") {
            observed.schema_version = 2;
            observed.provenance = "supervisor-oracle-bubblewrap-v2";
          } else if (outcome === "wrong-policy") observed.behavior_binding = HASH;
          else if (outcome === "paired-wrong-check") observed.check_definition = HASH;
          else {
            const baseline = asJsonObject(observed.regression_baseline) ? observed.regression_baseline : {};
            observed.regression_baseline = { ...baseline, revision: verification.source_revision.revision };
          }
          const bytes = JSON.stringify(observed);
          const digest = createHash("sha256").update(bytes).digest("hex");
          writeFileSync(join(privateDir, "attestations", `${digest}.json`), bytes);
          const id = verification.receipt.id;
          const work = join(privateDir, "lifecycle-verify");
          const path = readdirSync(work)
            .map((entry) => join(work, entry, `${id}.json`))
            .find(existsSync);
          if (path === undefined) throw new Error("private receipt is missing");
          const doc = parseObject(readFileSync(path, "utf8"));
          const seat = asJsonObject(doc.verifier_seat) ? doc.verifier_seat : {};
          writeJson(path, {
            ...doc,
            verifier_seat: { ...seat, attestation: { id: verification.attestation.id, hash: `sha256:${digest}` } },
          });
          expect(recordGate({ dir: evidence, run: runId, gate: "verify", project: dir, receipts: [path] }).ok).toBe(
            true,
          );
        }
        if (outcome === "stale" || outcome === "paired-stale")
          git(dir, "commit", "--allow-empty", "-m", "move candidate");
      }
    }
    if (unattended) {
      const gate = (demoGate ??= bundledGate());
      const args = ["--dir", evidence, "--run", runId];
      const readiness = nodeGateWithEnv(gate, dir, bound.registry, gateEnv, ...phaseArgs("review-readiness"));
      expect(readiness.code, readiness.err).toBe(allowed ? 0 : 1);
      if (!allowed) expect(readiness.err).toContain("no current verification receipt");
      const checked = nodeGateWithEnv(gate, dir, bound.registry, gateEnv, "check", ...args);
      expect(checked.code, checked.err).toBe(allowed ? 0 : 1);
      const preflight = nodeGateWithEnv(
        gate,
        dir,
        bound.registry,
        gateEnv,
        "record",
        ...args,
        "--gate",
        "ship-preflight",
      );
      expect(preflight.code, preflight.err).toBe(allowed ? 0 : 1);
      if (outcome === "unattended-paired-pass") {
        expect(structuredShipEvidenceRefusal(evidence, started.runId, dir)).toBeUndefined();
        exerciseRunnerDelivery(privateDir, dir, started.runId, true);
        const publish = nodeGateWithEnv(gate, dir, bound.registry, gateEnv, "lanes", "publish", "--dir", evidence);
        expect(publish.code, publish.err).toBe(1);
        expect(publish.err).toContain("Runner authorized delivery");
      }
      if (outcome === "unattended-missing") {
        expect(structuredShipEvidenceRefusal(evidence, started.runId, dir)).toContain(
          "no current verification receipt",
        );
        exerciseRunnerDelivery(privateDir, dir, started.runId, false);
      }
      const replay = process.env.AK_ADMISSION_REPLAY_OUTPUT;
      if (replay !== undefined)
        appendFileSync(
          replay,
          `${JSON.stringify({
            fixture: outcome,
            ship_allowed: checked.code === 0,
            candidate_exit: candidateExit,
            preflight_allowed: preflight.code === 0,
            path: "unattended",
          })}
`,
        );
      return;
    }
    const elapsed = Math.round(performance.now() - verificationBegan);
    if (observe) {
      const output = join(processScratch("ak-observe-report-"), "report");
      const checked = ak(dir, "check", "--dir", evidence, "--run", runId, "--reviewer-evidence", output);
      expect(checked.code, checked.err).toBe(0);
      const report = parseObject(readFileSync(join(output, "evidence.json"), "utf8"));
      const [observation] = Array.isArray(report.observations) ? report.observations : [];
      if (!asJsonObject(observation)) throw new Error("observe report lacks an observation");
      expect(observation.check).toBe("project-check");
      if (outcome.endsWith("setup-fail")) expect(observation.refusal).toContain("setup");
      const wouldAdmit = observation.refusal === undefined;
      expect(wouldAdmit).toBe(outcome === "observe-paired-pass");
      const replay = process.env.AK_ADMISSION_REPLAY_OUTPUT;
      if (replay !== undefined)
        appendFileSync(
          replay,
          `${JSON.stringify({
            fixture: outcome,
            ship_allowed: true,
            observed_eligible: wouldAdmit,
            elapsed_ms: elapsed,
            path: "observe",
          })}
`,
        );
      return;
    }
    if (outcome === "paired-same-account") chownSync(dir, 0, 0);
    const checked = ak(dir, "check", "--dir", evidence, "--run", runId);
    expect(checked.code, checked.err).toBe(allowed ? 0 : 1);
    if (!allowed) expect(checked.err).toContain("structured-obligation");
    if (outcome === "paired-old-attestation") expect(checked.err).toContain("version-3 supervisor readback");
    if (outcome === "paired-same-account") expect(checked.err).toContain("separate unprivileged Linux worker account");
    const replay = process.env.AK_ADMISSION_REPLAY_OUTPUT;
    if (replay !== undefined) {
      let preflightAllowed: boolean | undefined;
      if (outcome === "paired-pass" || outcome === "paired-setup-fail") {
        const preflight = ak(dir, "record", "--dir", evidence, "--run", runId, "--gate", "ship-preflight");
        preflightAllowed = preflight.code === 0;
        expect(preflightAllowed, preflight.err).toBe(allowed);
      }
      appendFileSync(
        replay,
        `${JSON.stringify({ fixture: outcome, ship_allowed: checked.code === 0, candidate_exit: candidateExit, preflight_allowed: preflightAllowed, elapsed_ms: elapsed, path: "interactive" })}\n`,
      );
    }
    if (outcome === "passed" || outcome === "failed" || outcome === "paired-pass" || outcome === "paired-setup-fail") {
      const demoRoot = process.env.AK_REVIEWER_DEMO_OUTPUT;
      const destination = join(demoRoot ?? processScratch("ak-reviewer-evidence-"), outcome);
      const args = ["check", "--dir", evidence, "--run", runId, "--reviewer-evidence", destination];
      const proofPath = process.env.AK_ADMISSION_PROOF;
      if (proofPath !== undefined) args.push("--reviewer-proof", proofPath);
      if (outcome === "paired-pass") {
        const ledger = new Script();
        ledger.open(1).verdict();
        const sourceFinding = ledger.finding();
        const exceptionFinding = ledger.finding({ theme: 2 });
        ledger
          .close()
          .fixed(sourceFinding)
          .open(2)
          .verdict()
          .line({
            kind: "closure",
            id: sourceFinding,
            seat: "a",
            vote: "addressed",
            basis: { kind: "reading", ref: "src/a.js:1", head: head(2), sha256: reviewDigest(71) },
          })
          .close()
          .line({
            kind: "owner",
            id: exceptionFinding,
            order: "demo-owner-order",
            status: "closed",
            exception: { head: head(2), sha256: reviewDigest(72), reason: "Accept the documented fixture risk" },
          });
        const ledgerPath = join(privateDir, "review-ledger.jsonl");
        const revision = git(dir, "rev-parse", "HEAD");
        const lines = ledger.events.map((event) => JSON.stringify(event).replaceAll(head(2), revision));
        writeFileSync(ledgerPath, `${lines.join("\n")}\n`);
        args.push("--reviewer-ledger", ledgerPath);
      }
      const exported =
        demoRoot === undefined ? ak(dir, ...args) : nodeGate((demoGate ??= bundledGate()), dir, undefined, ...args);
      expect(exported.code, exported.err).toBe(allowed ? 0 : 1);
      const bundle = parseObject(readFileSync(join(destination, "evidence.json"), "utf8"));
      if (proofPath !== undefined)
        expect(bundle.formal_pilot).toMatchObject({
          binding: "unbound",
          verification: "unverified",
          bounded_model: {
            scope: "bounded model only",
            reported_complete: true,
            model_only_cases: ["round-cap disposition", "receipt delivery across rounds"],
          },
          fixture_correspondence: { reported_match: true },
        });
      expect(bundle).toMatchObject({
        schema_version: 1,
        outcome: allowed ? "allowed" : "refused",
        executions: [{ state: allowed ? "admitted" : "observed", status: outcome === "failed" ? "failed" : "passed" }],
        criteria: [{ id: "AC-1", text: "The behavior is verified." }],
      });
      const scenario =
        Array.isArray(bundle.scenarios) && asJsonObject(bundle.scenarios[0]) ? bundle.scenarios[0] : undefined;
      const execution =
        Array.isArray(bundle.executions) && asJsonObject(bundle.executions[0]) ? bundle.executions[0] : undefined;
      expect(textField(execution?.id)).toMatch(/^execution-receipt-/);
      expect(scenario).toMatchObject({
        id: `scenario-${textField(execution?.id)}`,
        criteria: ["AC-1"],
        steps: paired
          ? [
              { execution: execution?.id, role: "baseline", revision: regression?.baseline },
              { execution: execution?.id, role: "candidate" },
            ]
          : [{ execution: execution?.id }],
      });
      if (outcome === "paired-pass") {
        expect(bundle.review_ledger).toMatchObject({
          trust: "ledger-attested",
          closures: [{ basis: { kind: "source-rule" } }, { basis: { kind: "authorized-exception" } }],
        });
        const attestation: unknown = Array.isArray(bundle.artifacts)
          ? bundle.artifacts.find((entry) => asJsonObject(entry) && entry.kind === "runner-attestation")
          : undefined;
        const file = asJsonObject(attestation) ? textField(attestation.file) : undefined;
        if (file === undefined) throw new Error("paired report has no runner attestation");
        expect(parseObject(readFileSync(join(destination, file), "utf8"))).toMatchObject({
          regression_baseline: { revision: regression?.baseline, exit_status: 0, outcome: { status: "passed" } },
        });
      }
      expect(readFileSync(join(destination, "index.html"), "utf8")).toContain("Machine-readable evidence");
    }
    if (outcome === "paired-stale") {
      const destination = join(processScratch("ak-stale-pair-"), "report");
      expect(ak(dir, "check", "--dir", evidence, "--run", runId, "--reviewer-evidence", destination).code).toBe(1);
      const report = readFileSync(join(destination, "index.html"), "utf8");
      expect(report).toContain("Stale snapshot");
    }
    if (outcome === "paired-pass" || outcome === "paired-setup-fail") {
      const reduced = ak(dir, "check", "--dir", evidence, "--run", runId, "--gates", "verify");
      expect(reduced.code).toBe(1);
      expect(reduced.err).toContain("ship decision did not check required gate review-readiness");
      const statePath = join(privateDir, `${runId}.json`);
      const state = parseObject(readFileSync(statePath, "utf8"));
      writeJson(statePath, { ...state, run_state: "reviewing", next_permitted_action: "review.readiness" });
      const runner = new Runner(privateDir, dir, ROOT);
      const observation = join(privateDir, "raw-exit-zero.txt");
      writeFileSync(observation, "process exited zero");
      const run = runner.status(runId);
      runner.collect(runId, "raw-exit-zero", observation, run.revision, "verify");
      runner.prepare(runId, {
        id: "structured-readiness",
        operation: "review.readiness",
        grant: { charter_hash: run.charter_hash, covers: "finding-adjudication" },
        question: "Is the structured check current?",
        options: ["yes", "no"],
        approve: "yes",
        evidence: ["raw-exit-zero"],
        artifact_hash: HASH,
      });
      runner.judge(runId, "structured-readiness", "seat-a", "supervisor-a", "dispatch-a", "yes", []);
      runner.judge(runId, "structured-readiness", "seat-b", "supervisor-b", "dispatch-b", "yes", []);
      const decision = runner.decide(runId, "structured-readiness");
      expect(decision.status).toBe(allowed ? "complete" : "needs-input");
      if (!allowed) {
        expect(() => runner.answer(runId, "structured-readiness", "yes", "captain", "reviewed")).toThrow(
          "Structured verification refused",
        );
        let performed = false;
        expect(() =>
          runner.effect(
            runId,
            "remote-push",
            "example",
            HASH,
            () => null,
            () => {
              performed = true;
            },
          ),
        ).toThrow("Structured verification refused");
        expect(performed).toBe(false);
      }
    }
    expect(ticket.id).toBe("structured-ticket");
  },
  180_000,
);

function plantEnabled(cwd: string, ticket: JsonObject, runId: string) {
  const bound = attachKb(cwd, "on");
  const frozen = bindBehaviorPolicy({
    runId,
    ticket,
    ticketHash: artifactHash(ticket),
    project: bound.project,
    projectHash: projectHashOf(bound.project),
    lookup: "resolved",
    capturedAt: "2026-09-29T00:00:00Z",
  });
  if (!frozen.ok) throw new Error(frozen.reason);
  const bytes = new TextEncoder().encode(
    canonicalJson(Object.fromEntries(Object.entries(ticket).filter(([key]) => key !== "approvals"))),
  );
  persistFrozenRun(
    defaultEvidenceDir(cwd),
    {
      run_id: runId,
      ticket: { id: textField(ticket.id) ?? "planted", hash: artifactHash(ticket) },
      opened_at: "2026-09-29T00:00:00Z",
      branch: "feature",
      base: git(cwd, "rev-parse", "HEAD"),
      schema_version: RUN_SCHEMA_VERSION,
      behavior: frozen.binding,
    },
    bytes,
  );
  return { bound, freeze: frozen.binding };
}

function bundledGate(): string {
  const { catalog } = loadCatalog(ROOT);
  if (catalog === null) throw new Error("no catalog");
  const file = planBundle({ root: packagingRoot(), catalog }, "claude-code", {}).files.get(GATE_FILE);
  if (file === undefined) throw new Error("planned gate missing");
  const script = join(processScratch("ak-bv-gate-"), "ak-gate.mjs");
  writeFileSync(script, file.contents);
  return script;
}

function nodeGate(script: string, cwd: string, registry: string | undefined, ...argv: string[]) {
  return nodeGateWithEnv(script, cwd, registry, undefined, ...argv);
}

function nodeGateWithEnv(
  script: string,
  cwd: string,
  registry: string | undefined,
  overrides: Record<string, string> | undefined,
  ...argv: string[]
) {
  const result = Bun.spawnSync(["node", script, ...argv], {
    cwd,
    env: { ...gitEnv(cwd), AK_KB_REGISTRY: registry, ...overrides },
  });
  return {
    code: result.exitCode,
    out: result.stdout.toString().trim().split("\n"),
    err: result.stderr.toString(),
  };
}

function sourceCli(cwd: string, registry: string | undefined, ...argv: string[]) {
  const result = Bun.spawnSync([process.execPath, join(ROOT, "src/cli.ts"), "lifecycle", ...argv], {
    cwd,
    env: registry === undefined ? gitEnv(cwd) : { ...gitEnv(cwd), AK_KB_REGISTRY: registry },
  });
  return {
    code: result.exitCode,
    out: result.stdout.toString().trim().split("\n"),
    err: result.stderr.toString(),
  };
}

function openedLine(out: string[]): string {
  const line = out[0];
  const match = line === undefined ? undefined : /^opened run (.+)$/.exec(line);
  const run = match === undefined || match === null ? undefined : match[1];
  if (run === undefined) throw new Error(`open did not return a run id: ${String(line)}`);
  return run;
}

function checkLayer(ticket: JsonObject): string | undefined {
  const verification = Array.isArray(ticket.verification) ? ticket.verification : [];
  const check = asJsonObject(verification[0]) ? verification[0] : undefined;
  const behavior = check !== undefined && asJsonObject(check.behavior) ? check.behavior : undefined;
  return behavior === undefined ? undefined : textField(behavior.evidence_layer);
}

describe("BV-T01 policy binding at open, resume and check", () => {
  test("legacy-shaped records without schema_version stay unclassified as off-feature", () => {
    expect(
      classifyRun({ run_id: "old", ticket: { id: "t", hash: HASH }, opened_at: "t", branch: "b", base: "c" }, "old"),
    ).toEqual({ kind: "legacy" });
  });

  test("an ordinary off open keeps current completion and records mode off", () => {
    const dir = repo();
    const ticket = plainTicket(dir, "plain-off");
    const run = opened(dir, ticketPath(dir, "plain-off"));
    const record = readRun(dir, run);
    expect(record.schema_version).toBe(RUN_SCHEMA_VERSION);
    expect(record.behavior).toMatchObject({ run_id: run, mode: "off", required_checks: [] });
    recordPhases(dir);
    expect(ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticket)).code).toBe(0);
    expect(ak(dir, "check").code).toBe(0);
  });

  test("a run records the task its environment names, and a retry from a bare shell keeps it", () => {
    const dir = repo();
    plainTicket(dir, "linked");
    plainTicket(dir, "other");
    const id = "agent-os:linear:AK-10";
    process.env.AK_LEARN_TASK_ID = id;
    try {
      expect(readRun(dir, opened(dir, ticketPath(dir, "linked"))).task).toEqual({ id, source: "stable" });
    } finally {
      delete process.env.AK_LEARN_TASK_ID;
    }
    expect(readRun(dir, opened(dir, ticketPath(dir, "linked"))).task).toEqual({ id, source: "stable" });
    expect(readRun(dir, opened(dir, ticketPath(dir, "other"))).task).toBeUndefined();
  });

  test("lifecycle open refuses mandatory checks; only Runner.start freezes them", () => {
    const dir = repo();
    behaviorTicket(dir, "enabled-on");
    const bound = attachKb(dir, "on");
    const started = startMandatory(dir, ticketPath(dir, "enabled-on"), bound);
    expect(started.freeze.mode).toBe("on");
    expect(started.freeze.required_checks).toEqual([
      expect.objectContaining({
        id: "project-check",
        evidence_layer: "implementation",
        property_ids: ["every-configured-directory-is-read"],
        property_types: { "every-configured-directory-is-read": "safety" },
        contract: { id: "example-behavior-contract-1", schema: "behavior-contract", hash: HASH },
        surfaces: { "AC-1": "none" },
      }),
    ]);
    const refused = openRun({
      dir: defaultEvidenceDir(dir),
      project: dir,
      ticket: ticketPath(dir, "enabled-on"),
      registry: bound.registry,
    });
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("expected mandatory open refusal");
    expect(refused.reason).toContain("only the protected runner can freeze them");
  });

  test("resume uses the snapshot after the project file is removed", () => {
    const dir = repo();
    behaviorTicket(dir, "kept-on");
    const bound = attachKb(dir, "on");
    const started = startMandatory(dir, ticketPath(dir, "kept-on"), bound);
    writeFileSync(join(dir, "ak.kb.yaml"), "");
    const resumed = new Runner(started.privateDir, dir, ROOT).status(started.runId);
    expect(resumed.behavior?.mode).toBe("on");
    expect(resumed.behavior?.binding_hash).toBe(started.freeze.binding_hash);
    // Resume loads the frozen runner record. It does not re-read ak.kb.yaml, so
    // emptying the working file cannot change the snapshot. D1 covers a committed
    // deletion after start against the start revision.
  });

  test("moving the ticket onto another project cannot turn a required run off", () => {
    const dir = repo();
    const ticket = behaviorTicket(dir, "stay-on");
    const bound = attachKb(dir, "on");
    const started = startMandatory(dir, ticketPath(dir, "stay-on"), bound);
    writeJson(ticketPath(dir, "stay-on"), { ...ticket, project: { id: "other-project" } });
    publishProject(bound, "off");
    const resumed = new Runner(started.privateDir, dir, ROOT).status(started.runId);
    expect(resumed.behavior?.mode).toBe("on");
    expect(resumed.behavior?.required_checks).toHaveLength(1);
  });

  test("editing a live check's layer while keeping its id cannot weaken the frozen obligation", () => {
    const dir = repo();
    behaviorTicket(dir, "same-id", "implementation");
    const started = startMandatory(dir, ticketPath(dir, "same-id"), attachKb(dir, "on"));
    expect(started.freeze.required_checks[0]?.evidence_layer).toBe("implementation");
    const weaker = behaviorTicket(dir, "same-id", "model");
    expect(checkLayer(weaker)).toBe("model");
    const resumed = new Runner(started.privateDir, dir, ROOT).status(started.runId);
    expect(resumed.behavior?.required_checks[0]?.evidence_layer).toBe("implementation");
  });

  test("substituting a weaker ticket under the same id is incomplete, not a weaker obligation", () => {
    const dir = repo();
    const original = behaviorTicket(dir, "swap-id", "implementation");
    plantEnabled(dir, original, "swap-id");
    const weaker = behaviorTicket(dir, "swap-id", "model");
    const weakerHash = artifactHash(weaker);
    const runDoc = readRun(dir, "swap-id");
    runDoc.ticket = { id: "swap-id", hash: weakerHash };
    writeFileSync(runFile(dir, "swap-id"), `${JSON.stringify(runDoc, null, 2)}\n`);
    const subject = Object.fromEntries(Object.entries(weaker).filter(([key]) => key !== "approvals"));
    writeFileSync(
      join(storeFor(dir, "swap-id"), "swap-id", "artifacts", weakerHash.slice("sha256:".length)),
      canonicalJson(subject),
    );
    expect(classifyRun(readRun(dir, "swap-id"), "swap-id").kind).toBe("incomplete");
    recordPhases(dir, "swap-id");
    expect(
      ak(dir, "record", "--gate", "verify", "--run", "swap-id", "--receipt", receipt(dir, "swap-id", original)).code,
    ).toBe(0);
    const checked = ak(dir, "check", "--run", "swap-id");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("behavior snapshot is for ticket");
  });

  test("mutating a frozen check without resealing the binding hash is incomplete", () => {
    const dir = repo();
    const ticket = behaviorTicket(dir, "tamper-check");
    plantEnabled(dir, ticket, "tamper-check");
    const doc = readRun(dir, "tamper-check");
    const behavior = asJsonObject(doc.behavior) ? doc.behavior : undefined;
    const checks = behavior !== undefined && Array.isArray(behavior.required_checks) ? behavior.required_checks : [];
    const first = asJsonObject(checks[0]) ? checks[0] : undefined;
    if (first === undefined) throw new Error("snapshot has no frozen check");
    first.evidence_layer = "model";
    writeFileSync(runFile(dir, "tamper-check"), `${JSON.stringify(doc, null, 2)}\n`);
    const classified = classifyRun(readRun(dir, "tamper-check"), "tamper-check");
    expect(classified.kind).toBe("incomplete");
    expect(classified.kind === "incomplete" ? classified.reason : "").toContain("no complete behavior policy snapshot");
  });

  test("a snapshot copied from another run is a wrong-run refusal", () => {
    const dir = repo();
    const firstTicket = behaviorTicket(dir, "first-run");
    const secondTicket = behaviorTicket(dir, "second-run");
    const first = plantEnabled(dir, firstTicket, "first-run");
    plantEnabled(dir, secondTicket, "second-run");
    const secondDoc = readRun(dir, "second-run");
    const freeze: unknown = JSON.parse(JSON.stringify(first.freeze));
    if (!asJsonObject(freeze)) throw new Error("freeze is not an object");
    secondDoc.behavior = freeze;
    writeFileSync(runFile(dir, "second-run"), `${JSON.stringify(secondDoc, null, 2)}\n`);
    expect(classifyRun(readRun(dir, "second-run"), "second-run").kind).toBe("incomplete");
    recordPhases(dir, "second-run");
    expect(
      ak(
        dir,
        "record",
        "--gate",
        "verify",
        "--run",
        "second-run",
        "--receipt",
        receipt(dir, "second-run", secondTicket),
      ).code,
    ).toBe(0);
    const checked = ak(dir, "check", "--run", "second-run");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("wrong-run");
    expect(checked.err).toContain("behavior snapshot is for run");
    const shipped = ak(dir, "record", "--gate", "ship-preflight", "--run", "second-run");
    expect(shipped.code).toBe(1);
    expect(shipped.err).toContain("wrong-run");
    expect(shipped.err).toContain("behavior snapshot is for run");
  });

  test("a new enabled run missing its snapshot is incomplete, not legacy", () => {
    const dir = repo();
    const ticket = behaviorTicket(dir, "stripped");
    plantEnabled(dir, ticket, "stripped");
    const doc = readRun(dir, "stripped");
    delete doc.behavior;
    writeFileSync(runFile(dir, "stripped"), `${JSON.stringify(doc, null, 2)}\n`);
    const classified = classifyRun(readRun(dir, "stripped"), "stripped", ticket);
    expect(classified.kind).toBe("incomplete");
    expect(classified.kind === "incomplete" ? classified.reason : "").toContain("no complete behavior policy snapshot");
  });

  test("stripping schema_version and behavior and replacing the ticket is incomplete, not legacy", () => {
    const dir = repo();
    const original = behaviorTicket(dir, "strip-replace");
    plantEnabled(dir, original, "strip-replace");
    const plain = plainTicket(dir, "strip-replace");
    const subject = Object.fromEntries(Object.entries(plain).filter(([key]) => key !== "approvals"));
    const hash = artifactHash(plain);
    writeFileSync(
      join(storeFor(dir, "strip-replace"), "strip-replace", "artifacts", hash.slice("sha256:".length)),
      canonicalJson(subject),
    );
    const doc = readRun(dir, "strip-replace");
    delete doc.behavior;
    delete doc.schema_version;
    doc.ticket = { id: "strip-replace", hash };
    writeFileSync(runFile(dir, "strip-replace"), `${JSON.stringify(doc, null, 2)}\n`);
    const classified = classifyRun(readRun(dir, "strip-replace"), "strip-replace", original);
    expect(classified.kind).toBe("incomplete");
    expect(classified.kind === "incomplete" ? classified.reason : "").toContain("new enabled run");
    recordPhases(dir, "strip-replace");
    expect(
      ak(
        dir,
        "record",
        "--gate",
        "verify",
        "--run",
        "strip-replace",
        "--receipt",
        receipt(dir, "strip-replace", original),
      ).code,
    ).toBe(0);
    const checked = ak(dir, "check", "--run", "strip-replace");
    expect(checked.code).toBe(1);
    expect(checked.err).toMatch(/refused:/);
    expect(checked.err).not.toContain("legacy");
  });

  test("resealing a weakened binding and replacing the ticket is incomplete", () => {
    const dir = repo();
    const original = behaviorTicket(dir, "reseal");
    plantEnabled(dir, original, "reseal");
    const plain = plainTicket(dir, "reseal");
    const hash = artifactHash(plain);
    const weakened = sealBinding({
      run_id: "reseal",
      ticket_hash: hash,
      mode: "off",
      policy_id: null,
      policy_hash: null,
      required_checks: [],
      captured_at: "2026-09-29T00:00:00Z",
    });
    const sealed: unknown = JSON.parse(JSON.stringify(weakened));
    if (!asJsonObject(sealed)) throw new Error("resealed binding is not an object");
    const doc = readRun(dir, "reseal");
    doc.behavior = sealed;
    doc.ticket = { id: "reseal", hash };
    writeFileSync(runFile(dir, "reseal"), `${JSON.stringify(doc, null, 2)}\n`);
    const classified = classifyRun(readRun(dir, "reseal"), "reseal", original);
    expect(classified.kind).toBe("incomplete");
    expect(classified.kind === "incomplete" ? classified.reason : "").toContain("mandatory behavior checks");
  });

  test("stripping schema_version and behavior from a new enabled run is incomplete, not legacy", () => {
    const dir = repo();
    const ticket = behaviorTicket(dir, "strip-both");
    plantEnabled(dir, ticket, "strip-both");
    const doc = readRun(dir, "strip-both");
    delete doc.behavior;
    delete doc.schema_version;
    writeFileSync(runFile(dir, "strip-both"), `${JSON.stringify(doc, null, 2)}\n`);
    const classified = classifyRun(readRun(dir, "strip-both"), "strip-both", ticket);
    expect(classified.kind).toBe("incomplete");
    expect(classified.kind === "incomplete" ? classified.reason : "").toContain("new enabled run");
  });

  test("a worker legacy flag does not downgrade an enabled snapshot", () => {
    const dir = repo();
    const ticket = behaviorTicket(dir, "no-legacy");
    plantEnabled(dir, ticket, "no-legacy");
    const doc = readRun(dir, "no-legacy");
    const behavior = asJsonObject(doc.behavior) ? doc.behavior : undefined;
    if (behavior === undefined) throw new Error("enabled run has no snapshot");
    behavior.legacy = true;
    writeFileSync(runFile(dir, "no-legacy"), `${JSON.stringify(doc, null, 2)}\n`);
    expect(bindingOf(readRun(dir, "no-legacy"))?.mode).toBe("on");
  });

  test("missing project record cannot open an enabled ticket as off", () => {
    const dir = repo();
    behaviorTicket(dir, "need-project");
    const r = ak(dir, "open", "--ticket", ticketPath(dir, "need-project"));
    expect(r.code).toBe(1);
    expect(r.err).toContain("authoritative project record");
    expect(r.err).toContain("cannot turn this run off");
  });

  test("off plus mandatory behavior checks is a configuration conflict", () => {
    const dir = repo();
    behaviorTicket(dir, "conflict-off");
    const bound = attachKb(dir, "off");
    const r = openRun({
      dir: defaultEvidenceDir(dir),
      project: dir,
      ticket: ticketPath(dir, "conflict-off"),
      registry: bound.registry,
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected conflict");
    expect(r.reason).toContain("cannot cancel those checks");
  });

  test("shadow plus mandatory behavior checks is a configuration conflict", () => {
    const dir = repo();
    behaviorTicket(dir, "conflict-shadow");
    const bound = attachKb(dir, "shadow");
    const r = openRun({
      dir: defaultEvidenceDir(dir),
      project: dir,
      ticket: ticketPath(dir, "conflict-shadow"),
      registry: bound.registry,
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected conflict");
    expect(r.reason).toContain("authorized resolution path");
  });

  test("shadow mode retains current completion and a shadow receipt cannot satisfy a missing check", () => {
    const dir = repo();
    const ticket = plainTicket(dir, "shadow-plain");
    const run = opened(dir, ticketPath(dir, "shadow-plain"), attachKb(dir, "shadow").registry);
    expect(bindingOf(readRun(dir, run))?.mode).toBe("shadow");
    recordPhases(dir);
    const shadowOnly = receipt(dir, run, ticket, { behavior: { mode: "shadow", gate_eligible: false } });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", shadowOnly, "--retain-only").code).toBe(0);
    const recorded = readRecords(defaultEvidenceDir(dir), run, "verify");
    expect(recorded.flatMap((row) => row.evidence ?? []).map((ref) => ref.id)).not.toContain(
      parseObject(readFileSync(shadowOnly, "utf8")).id,
    );
    const missing = ak(dir, "check");
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("no passed evidence");
    expect(ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticket)).code).toBe(0);
    const allowed = ak(dir, "check");
    expect(allowed.code).toBe(0);
  });

  test("shadow pass, fail and incomplete stay retained and do not change an allowed gate", () => {
    const dir = repo();
    const ticket = plainTicket(dir, "shadow-keep");
    const run = opened(dir, ticketPath(dir, "shadow-keep"), attachKb(dir, "shadow").registry);
    recordPhases(dir);
    expect(ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticket)).code).toBe(0);
    expect(ak(dir, "check").code).toBe(0);
    const shadowPass = receipt(dir, run, ticket, { behavior: { mode: "shadow", gate_eligible: false } });
    const shadowFail = receipt(dir, run, ticket, {
      status: "failed",
      exit_status: 1,
      behavior: { mode: "shadow", gate_eligible: false },
    });
    const shadowIncomplete = receipt(dir, run, ticket, {
      status: "inconclusive",
      behavior: { mode: "shadow", gate_eligible: false },
    });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", shadowPass, "--retain-only").code).toBe(0);
    expect(ak(dir, "record", "--gate", "verify", "--receipt", shadowFail, "--retain-only").code).toBe(0);
    expect(ak(dir, "record", "--gate", "verify", "--receipt", shadowIncomplete, "--retain-only").code).toBe(0);
    const ids = [shadowPass, shadowFail, shadowIncomplete].map((path) => parseObject(readFileSync(path, "utf8")).id);
    const refs = readRecords(defaultEvidenceDir(dir), run, "verify").flatMap((row) => row.evidence ?? []);
    expect(refs.map((ref) => ref.id).filter((id) => ids.includes(id))).toEqual([]);
    const allowed = ak(dir, "check");
    expect(allowed.code, allowed.err).toBe(0);
  });

  test("a shadow marker cannot hide a failed receipt from gate accounting", () => {
    const dir = repo();
    const ticket = plainTicket(dir, "shadow-fail");
    const run = opened(dir, ticketPath(dir, "shadow-fail"), attachKb(dir, "shadow").registry);
    recordPhases(dir);
    const failed = receipt(dir, run, ticket, { status: "failed", exit_status: 1 });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", failed).code).toBe(0);
    const failedId = textField(parseObject(readFileSync(failed, "utf8")).id);
    if (failedId === undefined) throw new Error("failed receipt has no id");
    expect(
      readRecords(defaultEvidenceDir(dir), run, "verify")
        .flatMap((row) => row.evidence ?? [])
        .map((ref) => ref.id),
    ).toContain(failedId);
    const before = ak(dir, "check");
    expect(before.code).toBe(1);
    expect(before.err).toContain("failed evidence");
    const shadowPass = receipt(dir, run, ticket, { behavior: { mode: "shadow", gate_eligible: false } });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", shadowPass, "--retain-only").code).toBe(0);
    const after = ak(dir, "check");
    expect(after.code).toBe(1);
    expect(after.err).toContain("failed evidence");
    expect(
      readRecords(defaultEvidenceDir(dir), run, "verify")
        .flatMap((row) => row.evidence ?? [])
        .map((ref) => ref.id),
    ).toContain(failedId);
  });

  test("an authorized new run freezes a distinct snapshot and does not reopen the first", () => {
    const dir = repo();
    behaviorTicket(dir, "policy-v1");
    const bound = attachKb(dir, "on");
    const first = startMandatory(dir, ticketPath(dir, "policy-v1"), bound);
    const firstHash = first.freeze.binding_hash;
    git(dir, "checkout", "-q", "-b", "policy-update");
    publishProject(bound, "on");
    behaviorTicket(dir, "policy-v2", "model");
    const second = startMandatory(dir, ticketPath(dir, "policy-v2"), bound);
    expect(first.freeze.mode).toBe("on");
    expect(first.freeze.binding_hash).toBe(firstHash);
    expect(second.freeze.required_checks[0]?.evidence_layer).toBe("model");
    expect(second.freeze.binding_hash).not.toBe(firstHash);
    const resumed = new Runner(first.privateDir, dir, ROOT).status(first.runId);
    expect(resumed.behavior?.binding_hash).toBe(firstHash);
  });

  test("an unreadable project record named at open fails closed", () => {
    const dir = repo();
    plainTicket(dir, "bad-project");
    const r = ak(
      dir,
      "open",
      "--ticket",
      ticketPath(dir, "bad-project"),
      "--project-record",
      join(dir, "missing.json"),
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("cannot read project record");
  });

  test("a caller-supplied project file is not authority on an unbound checkout", () => {
    const dir = repo();
    behaviorTicket(dir, "caller-file");
    const r = ak(dir, "open", "--ticket", ticketPath(dir, "caller-file"), "--project-record", projectRecord(dir, "on"));
    expect(r.code).toBe(1);
    expect(r.err).toContain("not the authoritative KB or runner binding");
  });

  test("a substitute project file with a matching identity is refused", () => {
    const dir = repo();
    behaviorTicket(dir, "substitute");
    const bound = attachKb(dir, "on");
    const substitute = projectRecord(dir, "off");
    const r = openRun({
      dir: defaultEvidenceDir(dir),
      project: dir,
      ticket: ticketPath(dir, "substitute"),
      registry: bound.registry,
      projectRecord: substitute,
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected substitute refusal");
    expect(r.reason).toContain("does not match the authoritative binding");
  });

  test("an ordinary ticket on an enabled bound project freezes on without mandatory checks", () => {
    const dir = repo();
    const ticket = plainTicket(dir, "plain-on");
    const run = opened(dir, ticketPath(dir, "plain-on"), attachKb(dir, "on").registry);
    expect(bindingOf(readRun(dir, run))?.mode).toBe("on");
    expect(bindingOf(readRun(dir, run))?.required_checks).toEqual([]);
    recordPhases(dir);
    expect(ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticket)).code).toBe(0);
    expect(ak(dir, "check").code).toBe(0);
  });

  test("source CLI and bundled gate share the freeze matrix", () => {
    const script = bundledGate();
    const dir = repo();
    const bound = attachKb(dir, "on");
    behaviorTicket(dir, "src-on");
    const sourceOpen = sourceCli(dir, bound.registry, "open", "--ticket", ticketPath(dir, "src-on"));
    expect(sourceOpen.code).toBe(1);
    expect(sourceOpen.err).toContain("only the protected runner can freeze them");
    plainTicket(dir, "src-on-plain");
    const sourcePlain = sourceCli(dir, bound.registry, "open", "--ticket", ticketPath(dir, "src-on-plain"));
    expect(sourcePlain.code, sourcePlain.err).toBe(0);
    const sourceRun = openedLine(sourcePlain.out);
    expect(bindingOf(readRun(dir, sourceRun))?.mode).toBe("on");
    recordPhases(dir);
    const srcReceipt = receipt(dir, sourceRun, parseObject(readFileSync(ticketPath(dir, "src-on-plain"), "utf8")));
    expect(sourceCli(dir, bound.registry, "record", "--gate", "verify", "--receipt", srcReceipt).code).toBe(0);
    expect(sourceCli(dir, bound.registry, "check").code).toBe(0);

    git(dir, "checkout", "-q", "-b", "bundled-on");
    behaviorTicket(dir, "bundled-on");
    const bundledOpen = nodeGate(script, dir, bound.registry, "open", "--ticket", ticketPath(dir, "bundled-on"));
    expect(bundledOpen.code).toBe(1);
    expect(bundledOpen.err).toContain("only the protected runner can freeze them");
    plainTicket(dir, "bundled-on-plain");
    const bundledPlain = nodeGate(script, dir, bound.registry, "open", "--ticket", ticketPath(dir, "bundled-on-plain"));
    expect(bundledPlain.code, bundledPlain.err).toBe(0);
    const bundledRun = openedLine(bundledPlain.out);
    expect(bindingOf(readRun(dir, bundledRun))?.mode).toBe("on");

    const missing = repo();
    behaviorTicket(missing, "need-project");
    const sourceMissing = sourceCli(missing, undefined, "open", "--ticket", ticketPath(missing, "need-project"));
    expect(sourceMissing.code).toBe(1);
    expect(sourceMissing.err).toContain("authoritative project record");
    const bundledMissing = nodeGate(
      script,
      missing,
      undefined,
      "open",
      "--ticket",
      ticketPath(missing, "need-project"),
    );
    expect(bundledMissing.code).toBe(1);
    expect(bundledMissing.err).toContain("authoritative project record");

    const offDir = repo();
    plainTicket(offDir, "src-off");
    const sourceOff = sourceCli(offDir, undefined, "open", "--ticket", ticketPath(offDir, "src-off"));
    expect(sourceOff.code, sourceOff.err).toBe(0);
    expect(bindingOf(readRun(offDir, openedLine(sourceOff.out)))?.mode).toBe("off");
    const bundledOffDir = repo();
    plainTicket(bundledOffDir, "bundled-off");
    const bundledOff = nodeGate(
      script,
      bundledOffDir,
      undefined,
      "open",
      "--ticket",
      ticketPath(bundledOffDir, "bundled-off"),
    );
    expect(bundledOff.code, bundledOff.err).toBe(0);
    expect(bindingOf(readRun(bundledOffDir, openedLine(bundledOff.out)))?.mode).toBe("off");

    const conflict = repo();
    behaviorTicket(conflict, "conflict-off");
    const conflictKb = attachKb(conflict, "off");
    const sourceConflict = sourceCli(
      conflict,
      conflictKb.registry,
      "open",
      "--ticket",
      ticketPath(conflict, "conflict-off"),
    );
    expect(sourceConflict.code).toBe(1);
    expect(sourceConflict.err).toContain("cannot cancel those checks");
    const bundledConflict = nodeGate(
      script,
      conflict,
      conflictKb.registry,
      "open",
      "--ticket",
      ticketPath(conflict, "conflict-off"),
    );
    expect(bundledConflict.code).toBe(1);
    expect(bundledConflict.err).toContain("cannot cancel those checks");
  });

  test("a runner-persisted enabled run missing its snapshot is incomplete, not legacy", () => {
    const dir = repo();
    const ticket = behaviorTicket(dir, "runner-strip");
    const bound = attachKb(dir, "on");
    const frozen = bindBehaviorPolicy({
      runId: "toy-run",
      ticket,
      ticketHash: artifactHash(ticket),
      project: bound.project,
      projectHash: projectHashOf(bound.project),
      lookup: "resolved",
      capturedAt: "2026-09-29T00:00:00Z",
    });
    if (!frozen.ok) throw new Error(frozen.reason);
    const bytes = new TextEncoder().encode(
      canonicalJson(Object.fromEntries(Object.entries(ticket).filter(([key]) => key !== "approvals"))),
    );
    persistFrozenRun(
      defaultEvidenceDir(dir),
      {
        run_id: "toy-run",
        ticket: { id: "runner-strip", hash: artifactHash(ticket) },
        opened_at: "2026-09-29T00:00:00Z",
        branch: "feature",
        base: "c",
        schema_version: RUN_SCHEMA_VERSION,
        behavior: frozen.binding,
      },
      bytes,
    );
    const doc = readRun(dir, "toy-run");
    delete doc.behavior;
    delete doc.schema_version;
    writeFileSync(runFile(dir, "toy-run"), `${JSON.stringify(doc, null, 2)}\n`);
    for (const gate of ["build-checks", "review-full", "review-readiness"] as const) {
      expect(ak(dir, "record", "--gate", gate, "--run", "toy-run").code).toBe(0);
    }
    expect(
      ak(dir, "record", "--gate", "verify", "--run", "toy-run", "--receipt", receipt(dir, "toy-run", ticket)).code,
    ).toBe(0);
    const checked = ak(dir, "check", "--run", "toy-run");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("new enabled run");
    expect(checked.err).not.toContain("legacy");
  });

  test("standalone mandatory open refuses without a protected runner creation record", () => {
    const dir = repo();
    behaviorTicket(dir, "standalone-on");
    const bound = attachKb(dir, "on");
    const r = openRun({
      dir: defaultEvidenceDir(dir),
      project: dir,
      ticket: ticketPath(dir, "standalone-on"),
      registry: bound.registry,
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected standalone refusal");
    expect(r.reason).toContain("only the protected runner can freeze them");
  });

  test("deleting the original ticket and substituting a plain one is incomplete, not legacy", () => {
    const dir = repo();
    const original = behaviorTicket(dir, "strip-delete");
    plantEnabled(dir, original, "strip-delete");
    const originalHash = textField(frozenTicket(readRun(dir, "strip-delete")).hash);
    if (originalHash === undefined) throw new Error("ticket hash missing");
    const originalPath = join(
      storeFor(dir, "strip-delete"),
      "strip-delete",
      "artifacts",
      originalHash.slice("sha256:".length),
    );
    if (existsSync(originalPath)) unlinkSync(originalPath);
    const plain = plainTicket(dir, "strip-delete");
    const hash = artifactHash(plain);
    const doc = readRun(dir, "strip-delete");
    delete doc.behavior;
    delete doc.schema_version;
    doc.ticket = { id: "strip-delete", hash };
    writeFileSync(runFile(dir, "strip-delete"), `${JSON.stringify(doc, null, 2)}\n`);
    const classified = classifyRun(readRun(dir, "strip-delete"), "strip-delete", original);
    expect(classified.kind).toBe("incomplete");
    expect(classified.kind === "incomplete" ? classified.reason : "").toContain("new enabled run");
  });

  test("a forged shadow marker on the first ordinary failure stays in gate refs", () => {
    const dir = repo();
    const ticket = plainTicket(dir, "shadow-forge");
    const run = opened(dir, ticketPath(dir, "shadow-forge"), attachKb(dir, "shadow").registry);
    recordPhases(dir);
    const failed = receipt(dir, run, ticket, {
      status: "failed",
      exit_status: 1,
      behavior: { mode: "shadow", gate_eligible: false },
    });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", failed).code).toBe(0);
    const failedId = textField(parseObject(readFileSync(failed, "utf8")).id);
    if (failedId === undefined) throw new Error("failed receipt has no id");
    expect(
      readRecords(defaultEvidenceDir(dir), run, "verify")
        .flatMap((row) => row.evidence ?? [])
        .map((ref) => ref.id),
    ).toContain(failedId);
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("failed evidence");
  });

  test("opening from a nested cwd resolves the root project binding", () => {
    const dir = repo();
    const nested = join(dir, "src");
    mkdirSync(nested, { recursive: true });
    plainTicket(dir, "nested-open");
    const bound = attachKb(dir, "on");
    const nestedOpen = openRun({
      dir: defaultEvidenceDir(dir),
      project: nested,
      ticket: ticketPath(dir, "nested-open"),
      registry: bound.registry,
    });
    expect(nestedOpen.ok, nestedOpen.ok ? "" : nestedOpen.reason).toBe(true);
    if (!nestedOpen.ok) throw new Error(nestedOpen.reason);
    expect(nestedOpen.run.behavior?.mode).toBe("on");
  });

  test("checkRunArtifact refuses proposed-only and unknown-requirement contracts", () => {
    const example = parseObject(readFileSync(join(ROOT, "templates/behavior-contract.example.json"), "utf8"));
    const ticket = parseObject(readFileSync(join(ROOT, "templates/ticket.example.json"), "utf8"));
    const lookup = (id: string) =>
      id === "example-ticket-1" ? { schema: "ticket" as const, id, doc: ticket } : undefined;
    expect(checkRunArtifact(JSON.stringify(example)).problem).toContain("not resolved at admission");
    expect(checkRunArtifact(JSON.stringify(example), lookup).problem).toBe("");
    const proposed = {
      ...example,
      properties: [
        {
          id: "retry-is-required",
          statement: "Retries twice.",
          kind: "safety",
          requirement_ids: ["retry-twice"],
        },
      ],
    };
    expect(checkRunArtifact(JSON.stringify(proposed), lookup).problem).toContain(
      "behavior-contract.proposed-intent-cannot-discharge-accepted",
    );
    const missing = {
      ...example,
      properties: [
        {
          id: "ghost-property",
          statement: "Cites a requirement this contract does not carry.",
          kind: "safety",
          requirement_ids: ["not-a-requirement"],
        },
      ],
    };
    expect(checkRunArtifact(JSON.stringify(missing), lookup).problem).toContain("not on this contract");
  });

  test("a forged parent with only id and behavior is not a runner creation record", () => {
    const dir = repo();
    behaviorTicket(dir, "forged-parent");
    const bound = attachKb(dir, "on");
    const parentDir = processScratch("ak-bv-forged-");
    const evidence = join(parentDir, "evidence");
    mkdirSync(evidence);
    const frozen = bindBehaviorPolicy({
      runId: "parent-run",
      ticket: parseObject(readFileSync(ticketPath(dir, "forged-parent"), "utf8")),
      ticketHash: HASH,
      project: bound.project,
      projectHash: projectHashOf(bound.project),
      lookup: "resolved",
      capturedAt: "2026-09-29T00:00:00Z",
    });
    if (!frozen.ok) throw new Error(frozen.reason);
    writeFileSync(
      join(parentDir, "parent-run.json"),
      `${JSON.stringify({
        id: "parent-run",
        charter_path: join(parentDir, "missing-charter.json"),
        behavior: frozen.binding,
      })}\n`,
    );
    const bindingPath = join(parentDir, "binding.json");
    writeJson(bindingPath, { schema: "firstmate-binding", run_id: "parent-run", evidence: { location: evidence } });
    const ledger = processScratch("ak-bv-ledger-");
    const at = realpathSync(bindingPath);
    const sha = `sha256:${createHash("sha256").update(readFileSync(bindingPath)).digest("hex")}`;
    writeJson(join(ledger, "parent-run.json"), { binding_path: at, binding_sha256: sha });
    const r = openRun({
      dir: evidence,
      project: dir,
      ticket: ticketPath(dir, "forged-parent"),
      registry: bound.registry,
      binding: bindingPath,
      ledger,
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected forged parent refusal");
    expect(r.reason).toContain("only the protected runner can freeze them");
  });

  test("CLI open of a /tmp forged parent without a home ledger refuses", () => {
    const dir = repo();
    behaviorTicket(dir, "tmp-forge");
    const parentDir = processScratch("ak-bv-tmp-forge-");
    const evidence = join(parentDir, "evidence");
    mkdirSync(evidence);
    writeFileSync(
      join(parentDir, "parent-run.json"),
      `${JSON.stringify({
        id: "parent-run",
        charter_path: join(parentDir, "charter.json"),
        charter_hash: HASH,
        charter: { run_id: "parent-run" },
        start_authority: { covers: "autopilot.start" },
        implementer: "forged",
        excluded_actors: [],
        revision: "deadbeef",
        diff_hash: HASH,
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
    writeJson(join(parentDir, "charter.json"), { schema: "charter", run_id: "parent-run" });
    const bindingPath = join(parentDir, "binding.json");
    writeJson(bindingPath, { schema: "firstmate-binding", run_id: "parent-run", evidence: { location: evidence } });
    const ledger = processScratch("ak-bv-tmp-forge-ledger-");
    const forgedOpen = openRun({
      dir: evidence,
      project: dir,
      ticket: ticketPath(dir, "tmp-forge"),
      binding: bindingPath,
      ledger,
    });
    expect(forgedOpen.ok).toBe(false);
    if (forgedOpen.ok) throw new Error("expected forged parent refusal");
    expect(forgedOpen.reason).toContain("never registered");
    const withLedger = ak(
      dir,
      "open",
      "--ticket",
      ticketPath(dir, "tmp-forge"),
      "--binding",
      bindingPath,
      "--ledger",
      parentDir,
      "--dir",
      evidence,
    );
    expect(withLedger.code).toBe(2);
    expect(withLedger.err).toContain("unexpected --ledger");
  });

  test("an unregistered Firstmate binding cannot open", () => {
    const dir = repo();
    behaviorTicket(dir, "unregistered");
    const bound = attachKb(dir, "on");
    const parentDir = processScratch("ak-bv-unreg-");
    const evidence = join(parentDir, "evidence");
    mkdirSync(evidence);
    const bindingPath = join(parentDir, "binding.json");
    writeJson(bindingPath, { schema: "firstmate-binding", run_id: "ghost-run", evidence: { location: evidence } });
    const r = openRun({
      dir: evidence,
      project: dir,
      ticket: ticketPath(dir, "unregistered"),
      registry: bound.registry,
      binding: bindingPath,
      ledger: processScratch("ak-bv-empty-ledger-"),
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected unregistered binding refusal");
    expect(r.reason).toContain("never registered");
  });

  test("a ticket cannot pick a missing project to freeze ordinary work off", () => {
    const dir = repo();
    const ticket = plainTicket(dir, "ghost-project");
    writeJson(ticketPath(dir, "ghost-project"), { ...ticket, project: { id: "ghost-project" } });
    const bound = attachKb(dir, "on");
    const r = openRun({
      dir: defaultEvidenceDir(dir),
      project: dir,
      ticket: ticketPath(dir, "ghost-project"),
      registry: bound.registry,
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected project mismatch refusal");
    expect(r.reason).toContain("does not match the bound project");
  });

  test("dropping pointers and resealing off on a planted enabled run stays incomplete", () => {
    const dir = repo();
    const original = behaviorTicket(dir, "drop-pointers");
    plantEnabled(dir, original, "drop-pointers");
    const plain = plainTicket(dir, "drop-pointers");
    const hash = artifactHash(plain);
    const doc = readRun(dir, "drop-pointers");
    delete doc.binding_run_id;
    delete doc.binding_evidence_location;
    delete doc.behavior;
    delete doc.schema_version;
    doc.ticket = { id: "drop-pointers", hash };
    writeFileSync(runFile(dir, "drop-pointers"), `${JSON.stringify(doc, null, 2)}\n`);
    const classified = classifyRun(readRun(dir, "drop-pointers"), "drop-pointers", original);
    expect(classified.kind).toBe("incomplete");
    expect(classified.kind === "incomplete" ? classified.reason : "").toContain("new enabled run");
  });

  test("a pre-feature run without schema_version stays legacy at check", () => {
    const dir = repo();
    const ticket = plainTicket(dir, "pre-feature");
    const run = opened(dir, ticketPath(dir, "pre-feature"));
    const doc = readRun(dir, run);
    delete doc.behavior;
    delete doc.schema_version;
    writeFileSync(runFile(dir, run), `${JSON.stringify(doc, null, 2)}\n`);
    expect(classifyRun(readRun(dir, run), run, ticket).kind).toBe("legacy");
    recordPhases(dir);
    expect(ak(dir, "record", "--gate", "verify", "--receipt", receipt(dir, run, ticket)).code).toBe(0);
    const checked = ak(dir, "check");
    expect(checked.code, checked.err).toBe(0);
    expect(checked.err).not.toContain("new enabled run");
  });

  test("retain-only cannot hide a named failed project-check", () => {
    const dir = repo();
    const ticket = plainTicket(dir, "retain-named");
    const run = opened(dir, ticketPath(dir, "retain-named"), attachKb(dir, "shadow").registry);
    recordPhases(dir);
    const failed = receipt(dir, run, ticket, { status: "failed", exit_status: 1 });
    expect(ak(dir, "record", "--gate", "verify", "--receipt", failed, "--retain-only").code).toBe(0);
    const failedId = textField(parseObject(readFileSync(failed, "utf8")).id);
    if (failedId === undefined) throw new Error("failed receipt has no id");
    expect(
      readRecords(defaultEvidenceDir(dir), run, "verify")
        .flatMap((row) => row.evidence ?? [])
        .map((ref) => ref.id),
    ).toContain(failedId);
    const checked = ak(dir, "check");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("failed evidence");
  });

  test("confirmed absent project config opens ordinary work off", () => {
    const dir = repo();
    plainTicket(dir, "absent-project");
    const empty = attachEmptyKb(dir);
    const r = openRun({
      dir: defaultEvidenceDir(dir),
      project: dir,
      ticket: ticketPath(dir, "absent-project"),
      registry: empty.registry,
    });
    expect(r.ok, r.ok ? "" : r.reason).toBe(true);
    if (!r.ok) throw new Error(r.reason);
    expect(r.run.behavior?.mode).toBe("off");
  });

  test("bindBehaviorPolicy refuses unavailable, unbound-with-checks, and off-with-checks", () => {
    const dir = repo();
    const ticket = behaviorTicket(dir, "bind-refusals");
    const capturedAt = "2026-09-29T00:00:00Z";
    const unavailable = bindBehaviorPolicy({
      runId: "r1",
      ticket,
      ticketHash: artifactHash(ticket),
      lookup: "unavailable",
      capturedAt,
    });
    expect(unavailable.ok).toBe(false);
    if (unavailable.ok) throw new Error("expected unavailable refusal");
    expect(unavailable.reason).toBe(
      "the authoritative project record is unavailable; missing project cannot turn this run off",
    );
    const plain = plainTicket(dir, "bind-unavailable-plain");
    const unavailablePlain = bindBehaviorPolicy({
      runId: "r1-plain",
      ticket: plain,
      ticketHash: artifactHash(plain),
      lookup: "unavailable",
      capturedAt,
    });
    expect(unavailablePlain.ok).toBe(false);
    if (unavailablePlain.ok) throw new Error("expected unavailable refusal for a ticket with no behavior checks");
    expect(unavailablePlain.reason).toBe(
      "the authoritative project record is unavailable; missing project cannot turn this run off",
    );
    const unbound = bindBehaviorPolicy({
      runId: "r2",
      ticket,
      ticketHash: artifactHash(ticket),
      lookup: "unbound",
      capturedAt,
    });
    expect(unbound.ok).toBe(false);
    if (unbound.ok) throw new Error("expected unbound refusal");
    expect(unbound.reason).toBe(
      "enabled behavior checks need an authoritative project record; missing project cannot turn this run off",
    );
    const off = bindBehaviorPolicy({
      runId: "r3",
      ticket,
      ticketHash: artifactHash(ticket),
      project: projectDoc("off"),
      projectHash: projectHashOf(projectDoc("off")),
      lookup: "resolved",
      capturedAt,
    });
    expect(off.ok).toBe(false);
    if (off.ok) throw new Error("expected off-with-checks refusal");
    expect(off.reason).toBe(
      "review.behavior is off while the ticket names mandatory behavior checks; modes cannot cancel those checks",
    );
    const absent = bindBehaviorPolicy({
      runId: "r4",
      ticket,
      ticketHash: artifactHash(ticket),
      lookup: "absent",
      capturedAt,
    });
    expect(absent.ok).toBe(false);
    if (absent.ok) throw new Error("expected absent refusal");
    expect(absent.reason).toBe(
      "enabled behavior checks need an authoritative project record; missing project cannot turn this run off",
    );
    const callerUnbound = bindBehaviorPolicy({
      runId: "r5",
      ticket: {},
      ticketHash: HASH,
      lookup: "unbound",
      callerProjectHash: HASH,
      capturedAt,
    });
    expect(callerUnbound.ok).toBe(false);
    if (callerUnbound.ok) throw new Error("expected caller-unbound refusal");
    expect(callerUnbound.reason).toBe("caller-supplied project record is not the authoritative KB or runner binding");
    const missing = bindBehaviorPolicy({
      runId: "r6",
      ticket: {},
      ticketHash: HASH,
      lookup: "resolved",
      capturedAt,
    });
    expect(missing.ok).toBe(false);
    if (missing.ok) throw new Error("expected missing project refusal");
    expect(missing.reason).toBe(
      "the authoritative project record is missing; missing project cannot turn this run off",
    );
    const mismatch = bindBehaviorPolicy({
      runId: "r7",
      ticket,
      ticketHash: artifactHash(ticket),
      project: projectDoc("on"),
      projectHash: HASH,
      lookup: "resolved",
      callerProjectHash: `sha256:${"0".repeat(64)}`,
      capturedAt,
    });
    expect(mismatch.ok).toBe(false);
    if (mismatch.ok) throw new Error("expected caller mismatch refusal");
    expect(mismatch.reason).toBe("caller-supplied project record does not match the authoritative binding");
    const notProject = bindBehaviorPolicy({
      runId: "r8",
      ticket: {},
      ticketHash: HASH,
      project: { identity: { id: "example-project" } },
      lookup: "resolved",
      capturedAt,
    });
    expect(notProject.ok).toBe(false);
    if (notProject.ok) throw new Error("expected schema refusal");
    expect(notProject.reason).toBe("the project record is not schema project");
    const noIdentity = bindBehaviorPolicy({
      runId: "r9",
      ticket: {},
      ticketHash: HASH,
      project: { schema: "project" },
      lookup: "resolved",
      capturedAt,
    });
    expect(noIdentity.ok).toBe(false);
    if (noIdentity.ok) throw new Error("expected identity refusal");
    expect(noIdentity.reason).toBe("the project record has no identity.id");
    const projectMismatch = bindBehaviorPolicy({
      runId: "r10",
      ticket,
      ticketHash: artifactHash(ticket),
      project: projectDoc("on", "other-project"),
      lookup: "resolved",
      capturedAt,
    });
    expect(projectMismatch.ok).toBe(false);
    if (projectMismatch.ok) throw new Error("expected project id refusal");
    expect(projectMismatch.reason).toBe("ticket project example-project does not match project identity other-project");
    const invalidMode = bindBehaviorPolicy({
      runId: "r11",
      ticket: {},
      ticketHash: HASH,
      project: { schema: "project", identity: { id: "example-project" }, review: { behavior: "maybe" } },
      lookup: "resolved",
      capturedAt,
    });
    expect(invalidMode.ok).toBe(false);
    if (invalidMode.ok) throw new Error("expected invalid mode refusal");
    expect(invalidMode.reason).toBe("review.behavior is not off, shadow or on");
    const shadow = bindBehaviorPolicy({
      runId: "r12",
      ticket,
      ticketHash: artifactHash(ticket),
      project: projectDoc("shadow"),
      projectHash: projectHashOf(projectDoc("shadow")),
      lookup: "resolved",
      capturedAt,
    });
    expect(shadow.ok).toBe(false);
    if (shadow.ok) throw new Error("expected shadow-with-checks refusal");
    expect(shadow.reason).toBe(
      "review.behavior is shadow while the ticket names mandatory behavior checks; that conflict needs the authorized resolution path",
    );
    const badId = bindBehaviorPolicy({
      runId: "r13",
      ticket: {
        verification: [{ id: "NotKebab", check: "x", behavior: { evidence_layer: "model", property_ids: ["p"] } }],
      },
      ticketHash: HASH,
      lookup: "unbound",
      capturedAt,
    });
    expect(badId.ok).toBe(false);
    if (badId.ok) throw new Error("expected kebab id refusal");
    expect(badId.reason).toBe("behavior check is missing a kebab id");
    const noText = bindBehaviorPolicy({
      runId: "r14",
      ticket: {
        verification: [{ id: "project-check", check: "", behavior: { evidence_layer: "model", property_ids: ["p"] } }],
      },
      ticketHash: HASH,
      lookup: "unbound",
      capturedAt,
    });
    expect(noText.ok).toBe(false);
    if (noText.ok) throw new Error("expected check text refusal");
    expect(noText.reason).toBe("behavior check project-check is missing its check text");
    const layer = bindBehaviorPolicy({
      runId: "r15",
      ticket: {
        verification: [
          { id: "project-check", check: "Run it.", behavior: { evidence_layer: "guess", property_ids: ["ok-id"] } },
        ],
      },
      ticketHash: HASH,
      lookup: "unbound",
      capturedAt,
    });
    expect(layer.ok).toBe(false);
    if (layer.ok) throw new Error("expected layer refusal");
    expect(layer.reason).toBe("check project-check evidence_layer is not model or implementation");
    const noProps = bindBehaviorPolicy({
      runId: "r16",
      ticket: {
        verification: [
          { id: "project-check", check: "Run it.", behavior: { evidence_layer: "model", property_ids: [] } },
        ],
      },
      ticketHash: HASH,
      lookup: "unbound",
      capturedAt,
    });
    expect(noProps.ok).toBe(false);
    if (noProps.ok) throw new Error("expected property_ids refusal");
    expect(noProps.reason).toBe("check project-check has no property_ids");
    const propKebab = bindBehaviorPolicy({
      runId: "r17",
      ticket: {
        verification: [
          { id: "project-check", check: "Run it.", behavior: { evidence_layer: "model", property_ids: ["NotKebab"] } },
        ],
      },
      ticketHash: HASH,
      lookup: "unbound",
      capturedAt,
    });
    expect(propKebab.ok).toBe(false);
    if (propKebab.ok) throw new Error("expected property kebab refusal");
    expect(propKebab.reason).toBe("check project-check has a property id that is not kebab-case");
    const propType = bindBehaviorPolicy({
      runId: "r18",
      ticket: {
        verification: [
          {
            id: "project-check",
            check: "Run it.",
            behavior: { evidence_layer: "model", property_ids: ["ok-id"], property_types: { "ok-id": "maybe" } },
          },
        ],
      },
      ticketHash: HASH,
      lookup: "unbound",
      capturedAt,
    });
    expect(propType.ok).toBe(false);
    if (propType.ok) throw new Error("expected property type refusal");
    expect(propType.reason).toBe("check project-check property ok-id has no safety or liveness type");
    const contract = bindBehaviorPolicy({
      runId: "r19",
      ticket: {
        verification: [
          {
            id: "project-check",
            check: "Run it.",
            behavior: {
              evidence_layer: "model",
              property_ids: ["ok-id"],
              property_types: { "ok-id": "safety" },
              contract: { id: "c", schema: "ticket" },
            },
          },
        ],
      },
      ticketHash: HASH,
      lookup: "unbound",
      capturedAt,
    });
    expect(contract.ok).toBe(false);
    if (contract.ok) throw new Error("expected contract refusal");
    expect(contract.reason).toBe("check project-check contract is not a behavior-contract artifact ref");
    const manifest = bindBehaviorPolicy({
      runId: "r20",
      ticket: {
        verification: [
          {
            id: "project-check",
            check: "Run it.",
            behavior: {
              evidence_layer: "model",
              property_ids: ["ok-id"],
              property_types: { "ok-id": "safety" },
              input_manifest: { id: "m" },
            },
          },
        ],
      },
      ticketHash: HASH,
      lookup: "unbound",
      capturedAt,
    });
    expect(manifest.ok).toBe(false);
    if (manifest.ok) throw new Error("expected input_manifest refusal");
    expect(manifest.reason).toBe("check project-check input_manifest is not an artifact ref");
  });

  test("mode on and shadow with an unresolved ticket stay incomplete", () => {
    const dir = repo();
    const later = behaviorTicket(dir, "unresolved-later");
    for (const mode of ["on", "shadow"] as const) {
      const project = projectDoc(mode);
      const frozen = bindBehaviorPolicy({
        runId: `unresolved-${mode}`,
        ticket: {},
        ticketHash: HASH,
        project,
        projectHash: projectHashOf(project),
        lookup: "resolved",
        capturedAt: "2026-09-29T00:00:00Z",
        ticketResolution: "unresolved",
      });
      expect(frozen.ok).toBe(true);
      if (!frozen.ok) throw new Error(frozen.reason);
      expect(frozen.binding.mode).toBe(mode);
      const snapshot: unknown = JSON.parse(JSON.stringify(frozen.binding));
      if (!asJsonObject(snapshot)) throw new Error("snapshot is not an object");
      const classified = classifyRun(
        {
          schema_version: RUN_SCHEMA_VERSION,
          ticket: { id: "unresolved-later", hash: HASH },
          behavior: snapshot,
        },
        `unresolved-${mode}`,
        later,
      );
      expect(classified.kind).toBe("incomplete");
      expect(classified.kind === "incomplete" ? classified.reason : "").toContain("not frozen-clean");
    }
  });

  test("a ticket hash mismatch is incomplete", () => {
    const dir = repo();
    const ticket = behaviorTicket(dir, "hash-mismatch");
    const planted = plantEnabled(dir, ticket, "hash-mismatch");
    const doc = readRun(dir, "hash-mismatch");
    const named = asJsonObject(doc.ticket) ? doc.ticket : undefined;
    if (named === undefined) throw new Error("run has no ticket");
    named.hash = HASH;
    writeFileSync(runFile(dir, "hash-mismatch"), `${JSON.stringify(doc, null, 2)}\n`);
    const classified = classifyRun(readRun(dir, "hash-mismatch"), "hash-mismatch", ticket);
    expect(classified.kind).toBe("incomplete");
    expect(classified.kind === "incomplete" ? classified.reason : "").toContain("behavior snapshot is for ticket");
    expect(planted.freeze.ticket_hash).not.toBe(HASH);
  });

  test("a Firstmate child of a non-ticket parent stays incomplete", () => {
    const dir = repo();
    plainTicket(dir, "plan-child");
    const bound = attachKb(dir, "on");
    const started = startMandatory(dir, ticketPath(dir, "plan-child"), bound, "plan");
    const child = openRun({
      dir: started.evidence,
      project: dir,
      ticket: ticketPath(dir, "plan-child"),
      registry: bound.registry,
      binding: started.bindingPath,
      ledger: started.ledger,
    });
    expect(child.ok, child.ok ? "" : child.reason).toBe(true);
    if (!child.ok) throw new Error(child.reason);
    const checked = ak(dir, "check", "--dir", started.evidence, "--run", child.run.run_id);
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("no protected runner creation record");
    expect(checked.err).toContain("evidence behavior-policy");
    const shipped = ak(dir, "record", "--dir", started.evidence, "--run", child.run.run_id, "--gate", "ship-preflight");
    expect(shipped.code).toBe(1);
    expect(shipped.err).toContain("no protected runner creation record");
    expect(shipped.err).toContain("evidence behavior-policy");
    for (const gate of PRE_SHIP_GATES) {
      expect(shipped.err).toContain(
        `ak lifecycle record: refused: gate ${gate} has no current evidence (no record for run ${child.run.run_id} in ${started.evidence})`,
      );
    }
  });

  test("a child opened before Runner.start does not skip the ship-preflight re-check", () => {
    const dir = repo();
    ensureTrustedNoMistakes(dir);
    plainTicket(dir, "early-child");
    const bound = attachKb(dir, "on");
    const privateDir = realpathSync(processScratch("ak-bv-early-"));
    const evidence = join(privateDir, "evidence");
    mkdirSync(evidence);
    const { home, upstream } = makeHome({ patched: true });
    const ledger = makeDir();
    const bindingPath = join(home, "data", "T-BV", "binding.json");
    mkdirSync(join(home, "data", "T-BV"), { recursive: true });
    const boundFm = bind(
      {
        fmHome: home,
        taskId: "T-BV",
        project: dir,
        mode: "agent-kit",
        bindingOut: bindingPath,
        host: "claude-code",
        evidence: { store: "mock", location: evidence },
      },
      {
        akRoot: ROOT,
        bundleDir: makeBundle(),
        pinsDir: makeDir(),
        ledgerDir: ledger,
        upstream,
        now: FIXED_NOW,
      },
    );
    expect(boundFm.ok, boundFm.errors.join("\n")).toBe(true);
    if (!boundFm.ok || boundFm.binding === undefined) throw new Error(boundFm.errors.join("\n"));
    const child = openRun({
      dir: evidence,
      project: dir,
      ticket: ticketPath(dir, "early-child"),
      registry: bound.registry,
      binding: bindingPath,
      ledger,
    });
    expect(child.ok, child.ok ? "" : child.reason).toBe(true);
    if (!child.ok) throw new Error(child.reason);
    const shipped = ak(dir, "record", "--dir", evidence, "--run", child.run.run_id, "--gate", "ship-preflight");
    expect(shipped.code).toBe(1);
    for (const gate of PRE_SHIP_GATES) {
      expect(shipped.err).toContain(
        `ak lifecycle record: refused: gate ${gate} has no current evidence (no record for run ${child.run.run_id} in ${evidence})`,
      );
    }
    expect(readRecords(evidence, child.run.run_id, "ship-preflight")).toEqual([]);
  });

  test("a child under a different ticket does not skip the ship-preflight re-check", () => {
    const dir = repo();
    behaviorTicket(dir, "parent-a");
    const started = startMandatory(dir, ticketPath(dir, "parent-a"), attachKb(dir, "on"));
    const childTicket = plainTicket(dir, "child-b");
    const childHash = artifactHash(childTicket);
    const bytes = new TextEncoder().encode(
      canonicalJson(Object.fromEntries(Object.entries(childTicket).filter(([key]) => key !== "approvals"))),
    );
    persistFrozenRun(
      started.evidence,
      {
        run_id: "child-b",
        ticket: { id: "child-b", hash: childHash },
        opened_at: "2026-09-29T00:00:00Z",
        branch: "feature",
        base: git(dir, "rev-parse", "HEAD"),
        schema_version: RUN_SCHEMA_VERSION,
        behavior: rebindSnapshot(started.freeze, "child-b"),
      },
      bytes,
    );
    const childPath = join(started.evidence, "runs", "child-b", "run.json");
    const childDoc = parseObject(readFileSync(childPath, "utf8"));
    childDoc.binding_run_id = started.runId;
    childDoc.binding_evidence_location = started.evidence;
    writeFileSync(childPath, `${JSON.stringify(childDoc, null, 2)}\n`);
    const shipped = ak(dir, "record", "--dir", started.evidence, "--run", "child-b", "--gate", "ship-preflight");
    expect(shipped.code).toBe(1);
    for (const gate of PRE_SHIP_GATES) {
      expect(shipped.err).toContain(
        `ak lifecycle record: refused: gate ${gate} has no current evidence (no record for run child-b in ${started.evidence})`,
      );
    }
    expect(readRecords(started.evidence, "child-b", "ship-preflight")).toEqual([]);
  });

  test("a role-only parent approval does not skip the ship-preflight re-check", () => {
    const dir = repo();
    const ticket = behaviorTicket(dir, "role-parent");
    const started = startMandatory(dir, ticketPath(dir, "role-parent"), attachKb(dir, "on"));
    const charterPath = join(started.privateDir, "charter.json");
    const charter = parseObject(readFileSync(charterPath, "utf8"));
    const declared = asJsonObject(charter.immutability) ? textField(charter.immutability.hash) : undefined;
    if (declared === undefined) throw new Error("charter hash missing");
    charter.approvals = [{ role: "human", artifact_hash: declared, at: "2026-10-01T00:00:00Z" }];
    writeFileSync(charterPath, JSON.stringify(charter));
    plantBoundChild(started, ticket, "child-role");
    const shipped = ak(dir, "record", "--dir", started.evidence, "--run", "child-role", "--gate", "ship-preflight");
    expect(shipped.code).toBe(1);
    for (const gate of PRE_SHIP_GATES) {
      expect(shipped.err).toContain(
        `ak lifecycle record: refused: gate ${gate} has no current evidence (no record for run child-role in ${started.evidence})`,
      );
    }
    expect(readRecords(started.evidence, "child-role", "ship-preflight")).toEqual([]);
  });

  test("an inactive charter parent does not skip the ship-preflight re-check", () => {
    const dir = repo();
    const ticket = behaviorTicket(dir, "inactive-parent");
    const started = startMandatory(dir, ticketPath(dir, "inactive-parent"), attachKb(dir, "on"));
    const charterPath = join(started.privateDir, "charter.json");
    const charter = parseObject(readFileSync(charterPath, "utf8"));
    charter.status = "retired";
    if (!asJsonObject(charter.immutability)) throw new Error("charter immutability missing");
    const hash = artifactHash({ ...charter, immutability: { ...charter.immutability, hash: "" } });
    charter.immutability = { ...charter.immutability, hash };
    const approval = Array.isArray(charter.approvals) ? charter.approvals[0] : undefined;
    if (!asJsonObject(approval)) throw new Error("charter approval missing");
    charter.approvals = [{ ...approval, artifact_hash: hash }];
    writeFileSync(charterPath, JSON.stringify(charter));
    const runnerPath = join(started.privateDir, `${started.runId}.json`);
    const runnerDoc = parseObject(readFileSync(runnerPath, "utf8"));
    runnerDoc.charter_hash = hash;
    runnerDoc.charter = charter;
    const authority = asJsonObject(runnerDoc.start_authority) ? runnerDoc.start_authority : undefined;
    const grant = authority !== undefined && asJsonObject(authority.grant) ? authority.grant : undefined;
    if (grant === undefined) throw new Error("runner start_authority grant missing");
    grant.charter_hash = hash;
    writeFileSync(runnerPath, JSON.stringify(runnerDoc));
    plantBoundChild(started, ticket, "child-inactive");
    const shipped = ak(dir, "record", "--dir", started.evidence, "--run", "child-inactive", "--gate", "ship-preflight");
    expect(shipped.code).toBe(1);
    for (const gate of PRE_SHIP_GATES) {
      expect(shipped.err).toContain(
        `ak lifecycle record: refused: gate ${gate} has no current evidence (no record for run child-inactive in ${started.evidence})`,
      );
    }
    expect(readRecords(started.evidence, "child-inactive", "ship-preflight")).toEqual([]);
  });

  test("a parent whose start_authority is not a standing grant does not skip the ship-preflight re-check", () => {
    const dir = repo();
    const ticket = behaviorTicket(dir, "no-grant-parent");
    const started = startMandatory(dir, ticketPath(dir, "no-grant-parent"), attachKb(dir, "on"));
    const runnerPath = join(started.privateDir, `${started.runId}.json`);
    const runnerDoc = parseObject(readFileSync(runnerPath, "utf8"));
    runnerDoc.start_authority = { kind: "human" };
    writeFileSync(runnerPath, JSON.stringify(runnerDoc));
    plantBoundChild(started, ticket, "child-no-grant");
    const shipped = ak(dir, "record", "--dir", started.evidence, "--run", "child-no-grant", "--gate", "ship-preflight");
    expect(shipped.code).toBe(1);
    for (const gate of PRE_SHIP_GATES) {
      expect(shipped.err).toContain(
        `ak lifecycle record: refused: gate ${gate} has no current evidence (no record for run child-no-grant in ${started.evidence})`,
      );
    }
    expect(readRecords(started.evidence, "child-no-grant", "ship-preflight")).toEqual([]);
  });

  test("a parent whose start_authority kind is wrong still refuses even with a grant", () => {
    const dir = repo();
    const ticket = behaviorTicket(dir, "wrong-kind-parent");
    const started = startMandatory(dir, ticketPath(dir, "wrong-kind-parent"), attachKb(dir, "on"));
    const runnerPath = join(started.privateDir, `${started.runId}.json`);
    const runnerDoc = parseObject(readFileSync(runnerPath, "utf8"));
    const authority = asJsonObject(runnerDoc.start_authority) ? runnerDoc.start_authority : undefined;
    const grant = authority !== undefined && asJsonObject(authority.grant) ? authority.grant : undefined;
    if (grant === undefined) throw new Error("runner start_authority grant missing");
    runnerDoc.start_authority = { kind: "human", grant };
    writeFileSync(runnerPath, JSON.stringify(runnerDoc));
    plantBoundChild(started, ticket, "child-wrong-kind");
    const shipped = ak(
      dir,
      "record",
      "--dir",
      started.evidence,
      "--run",
      "child-wrong-kind",
      "--gate",
      "ship-preflight",
    );
    expect(shipped.code).toBe(1);
    for (const gate of PRE_SHIP_GATES) {
      expect(shipped.err).toContain(
        `ak lifecycle record: refused: gate ${gate} has no current evidence (no record for run child-wrong-kind in ${started.evidence})`,
      );
    }
    expect(readRecords(started.evidence, "child-wrong-kind", "ship-preflight")).toEqual([]);
  });

  test("a parent standing grant with no grant record does not skip the ship-preflight re-check", () => {
    const dir = repo();
    const ticket = behaviorTicket(dir, "empty-grant-parent");
    const started = startMandatory(dir, ticketPath(dir, "empty-grant-parent"), attachKb(dir, "on"));
    const runnerPath = join(started.privateDir, `${started.runId}.json`);
    const runnerDoc = parseObject(readFileSync(runnerPath, "utf8"));
    runnerDoc.start_authority = { kind: "standing-grant" };
    writeFileSync(runnerPath, JSON.stringify(runnerDoc));
    plantBoundChild(started, ticket, "child-empty-grant");
    const shipped = ak(
      dir,
      "record",
      "--dir",
      started.evidence,
      "--run",
      "child-empty-grant",
      "--gate",
      "ship-preflight",
    );
    expect(shipped.code).toBe(1);
    for (const gate of PRE_SHIP_GATES) {
      expect(shipped.err).toContain(
        `ak lifecycle record: refused: gate ${gate} has no current evidence (no record for run child-empty-grant in ${started.evidence})`,
      );
    }
    expect(readRecords(started.evidence, "child-empty-grant", "ship-preflight")).toEqual([]);
  });

  test("a cancelled, failed or cap-reached parent does not skip the ship-preflight re-check", () => {
    for (const state of ["cancelled", "failed", "cap-reached"] as const) {
      const dir = repo();
      const ticket = behaviorTicket(dir, `${state}-parent`);
      const started = startMandatory(dir, ticketPath(dir, `${state}-parent`), attachKb(dir, "on"));
      const runnerPath = join(started.privateDir, `${started.runId}.json`);
      const runnerDoc = parseObject(readFileSync(runnerPath, "utf8"));
      runnerDoc.run_state = state;
      writeFileSync(runnerPath, JSON.stringify(runnerDoc));
      const childId = `child-${state}`;
      plantBoundChild(started, ticket, childId);
      const shipped = ak(dir, "record", "--dir", started.evidence, "--run", childId, "--gate", "ship-preflight");
      expect(shipped.code).toBe(1);
      for (const gate of PRE_SHIP_GATES) {
        expect(shipped.err).toContain(
          `ak lifecycle record: refused: gate ${gate} has no current evidence (no record for run ${childId} in ${started.evidence})`,
        );
      }
      expect(readRecords(started.evidence, childId, "ship-preflight")).toEqual([]);
    }
  });

  test("a valid Runner-started parent with a matching bound child skips the ship-preflight re-check", () => {
    const dir = repo();
    const ticket = behaviorTicket(dir, "skip-parent");
    const started = startMandatory(dir, ticketPath(dir, "skip-parent"), attachKb(dir, "on"));
    plantBoundChild(started, ticket, "child-skip");
    const shipped = ak(dir, "record", "--dir", started.evidence, "--run", "child-skip", "--gate", "ship-preflight");
    expect(shipped.code).toBe(0);
    expect(readRecords(started.evidence, "child-skip", "ship-preflight")).toHaveLength(1);
  });

  test("a protected structured child and unknown selector cannot ship without current evidence", () => {
    const dir = repo();
    const ticket = behaviorTicket(dir, "structured-child", "implementation", {
      structured_command: { argv: ["bun", "test"], required_results: ["smoke"] },
    });
    const bound = attachKb(dir, undefined);
    if (!canProvisionWorker) {
      expect(() => startMandatory(dir, ticketPath(dir, "structured-child"), bound)).toThrow(
        "protected evidence unavailable",
      );
      return;
    }
    chownSync(dir, 65534, 65534);
    const started = startMandatory(dir, ticketPath(dir, "structured-child"), bound, "ticket", true);
    plantBoundChild(started, ticket, "child-structured");
    for (const run of ["child-structured", "unknown-run"]) {
      const args = ["--dir", started.evidence, "--run", run];
      const shipped = ak(dir, "record", ...args, "--gate", "ship-preflight");
      expect(shipped.code, shipped.err).toBe(1);
      expect(readRecords(started.evidence, run, "ship-preflight")).toEqual([]);
      expect(ak(dir, "record", ...args, "--gate", "review-readiness").code).toBe(1);
      expect(ak(dir, "check", ...args, "--gates", "verify").code).toBe(1);
    }
  });
});

function plantBoundChild(started: ReturnType<typeof startMandatory>, ticket: JsonObject, childId: string): void {
  const ticketId = textField(ticket.id);
  if (ticketId === undefined) throw new Error("ticket has no id");
  const bytes = new TextEncoder().encode(
    canonicalJson(Object.fromEntries(Object.entries(ticket).filter(([key]) => key !== "approvals"))),
  );
  persistFrozenRun(
    started.evidence,
    {
      run_id: childId,
      ticket: { id: ticketId, hash: artifactHash(ticket) },
      opened_at: "2026-09-29T00:00:00Z",
      branch: "feature",
      base: started.freeze.captured_at,
      schema_version: RUN_SCHEMA_VERSION,
      behavior: rebindSnapshot(started.freeze, childId),
    },
    bytes,
  );
  const childPath = join(started.evidence, "runs", childId, "run.json");
  const childDoc = parseObject(readFileSync(childPath, "utf8"));
  childDoc.binding_run_id = started.runId;
  childDoc.binding_evidence_location = started.evidence;
  writeFileSync(childPath, `${JSON.stringify(childDoc, null, 2)}\n`);
}

describe("worker-writable trust boundary at open", () => {
  for (const silent of ["rev-parse --git-common-dir", "worktree list --porcelain"]) {
    test(`a silent ${silent} cannot authorize a parent in the shared git directory`, () => {
      const dir = repo();
      const ticket = behaviorTicket(dir, "discovery-parent");
      const started = startMandatory(dir, ticketPath(dir, "discovery-parent"), attachKb(dir, "on"));
      const linked = join(processScratch("ak-bv-linked-"), "peer");
      git(dir, "worktree", "add", "-b", "discovery-feature", linked, "HEAD");
      plantBoundChild(started, ticket, "protected-child");
      const control = sourceCli(
        linked,
        undefined,
        "record",
        "--dir",
        started.evidence,
        "--run",
        "protected-child",
        "--gate",
        "ship-preflight",
      );
      expect(control.code, control.err).toBe(0);

      const privateDir = join(dir, ".git", "worker-authority");
      cpSync(started.privateDir, privateDir, { recursive: true });
      const evidence = join(privateDir, "evidence");
      plantBoundChild({ ...started, privateDir, evidence }, ticket, "worker-child");
      const realGit = Bun.which("git");
      if (realGit === null) throw new Error("git is not on PATH");
      const shim = processScratch("ak-bv-silent-git-");
      writeFileSync(
        join(shim, "git"),
        `#!/bin/sh\nif [ "$*" = '${silent}' ]; then exit 0; fi\nexec '${realGit.replaceAll("'", "'\\''")}' "$@"\n`,
      );
      chmodSync(join(shim, "git"), 0o755);
      const result = Bun.spawnSync(
        [
          process.execPath,
          join(ROOT, "src/cli.ts"),
          "lifecycle",
          "record",
          "--dir",
          evidence,
          "--run",
          "worker-child",
          "--gate",
          "ship-preflight",
        ],
        { cwd: linked, env: { ...gitEnv(linked), PATH: `${shim}:${process.env.PATH ?? ""}` } },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(1);
      for (const gate of PRE_SHIP_GATES) {
        expect(result.stderr.toString()).toContain(`gate ${gate} has no current evidence`);
      }
      expect(readRecords(evidence, "worker-child", "ship-preflight")).toEqual([]);
    });
  }

  for (const placement of ["project", "linked worktree"] as const) {
    for (const site of ["binding", "runner record", "charter", "evidence store", "output directory"] as const) {
      test(`refuses ${site} authority in the ${placement}`, () => {
        const dir = repo();
        plainTicket(dir, "worker-location");
        const bound = attachKb(dir, "off");
        const started = startMandatory(dir, ticketPath(dir, "worker-location"), bound);
        const args = {
          dir: started.evidence,
          project: dir,
          ticket: ticketPath(dir, "worker-location"),
          registry: bound.registry,
          binding: started.bindingPath,
          ledger: started.ledger,
        };
        const control = openRun(args);
        expect(control.ok, control.ok ? "" : control.reason).toBe(true);
        if (!control.ok) throw new Error(control.reason);
        const trusted = ak(dir, "check", "--dir", args.dir, "--run", control.run.run_id);
        expect(trusted.err).not.toContain("no protected runner creation record");

        let writableRoot = dir;
        if (placement === "linked worktree") {
          // This repository and linked tree are private fixtures, separate from the task checkout.
          writableRoot = join(processScratch("ak-bv-linked-"), "peer");
          git(dir, "worktree", "add", "--detach", writableRoot, "HEAD");
        }
        const hostile = join(writableRoot, "worker-authority");
        const binding = parseObject(readFileSync(started.bindingPath, "utf8"));
        if (site === "binding") args.binding = hostile;
        else if (site === "evidence store") {
          mkdirSync(hostile);
          if (!asJsonObject(binding.evidence)) throw new Error("binding evidence missing");
          binding.evidence.location = hostile;
          args.dir = hostile;
        } else if (site === "output directory") {
          mkdirSync(hostile);
          args.dir = hostile;
        } else {
          const runnerPath = join(started.privateDir, `${started.runId}.json`);
          const runner = parseObject(readFileSync(runnerPath, "utf8"));
          if (site === "runner record") {
            writeJson(hostile, runner);
            unlinkSync(runnerPath);
            symlinkSync(hostile, runnerPath);
          } else {
            const charter = parseObject(readFileSync(join(started.privateDir, "charter.json"), "utf8"));
            if (!asJsonObject(charter.immutability)) throw new Error("charter immutability missing");
            charter.immutability.location = hostile;
            const hash = artifactHash({ ...charter, immutability: { ...charter.immutability, hash: "" } });
            charter.immutability.hash = hash;
            const approval = Array.isArray(charter.approvals) ? charter.approvals[0] : undefined;
            if (!asJsonObject(approval)) throw new Error("charter approval missing");
            charter.approvals = [{ ...approval, artifact_hash: hash }];
            writeJson(hostile, charter);
            runner.charter_path = hostile;
            runner.charter_hash = hash;
            runner.charter = charter;
            if (!asJsonObject(runner.start_authority) || !asJsonObject(runner.start_authority.grant))
              throw new Error("standing grant missing");
            runner.start_authority.grant.charter_hash = hash;
            writeJson(runnerPath, runner);
          }
        }
        writeJson(args.binding, binding);
        const ledgerPath = join(started.ledger, `${started.runId}.json`);
        const registered = parseObject(readFileSync(ledgerPath, "utf8"));
        registered.binding_path = realpathSync(args.binding);
        registered.binding_sha256 = `sha256:${createHash("sha256").update(readFileSync(args.binding)).digest("hex")}`;
        writeJson(ledgerPath, registered);

        const child = openRun(args);
        if (site === "runner record" || site === "charter") {
          // An off child can open, but its worker-owned parent cannot authorize subsequent checks.
          expect(child.ok, child.ok ? "" : child.reason).toBe(true);
          if (!child.ok) throw new Error(child.reason);
          const checked = ak(dir, "check", "--dir", args.dir, "--run", child.run.run_id);
          expect(checked.code).toBe(1);
          expect(checked.err).toContain("no protected runner creation record");
        } else {
          expect(child.ok).toBe(false);
          if (child.ok) throw new Error("worker-writable authority was accepted");
          expect(child.reason).toContain("in a worker-writable location");
          expect(child.reason).toContain(site === "binding" ? `binding ${args.binding}` : "evidence store");
        }
      });
    }
  }
});
