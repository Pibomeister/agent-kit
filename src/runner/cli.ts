import { timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { unknownSelector } from "../util/suggest.ts";
import { sha256Hex } from "../util/hash.ts";
import { taskIdentity, type TaskIdentity, withTask } from "../util/task-identity.ts";
import { Runner } from "./core.ts";
import type { Card, Run } from "./types.ts";
import { sharesLineage } from "./lineage.ts";
import { DEFAULT_TIMEOUT_MS, readCouncilConfig, rosterProblems, type CouncilConfig } from "../council/config.ts";
import { checkOutbound, describeRefusals } from "../council/outbound.ts";
import { workerVeto } from "../council/rule.ts";
import { chainFailures, collectDetached, killGroup, launchSeat, UNSPECIFIED, UNVERIFIED } from "../council/seat.ts";
import { workerControlledPath, workerFreePath } from "./path.ts";
import { protectedStateProblem } from "../lifecycle/protected-command.ts";
import { isolatedEvidenceStore } from "../lifecycle/gate.ts";
import { lifecycleConfigProblems, runLifecycleVerify } from "./lifecycle-verify.ts";
import { readAdminToken } from "./token.ts";
import {
  isArgs,
  isEffectConfig,
  isEventConfig,
  isEventAck,
  isAuditProbeReply,
  isAuditReplacementReply,
  isRequest,
  isResponse,
  isSeatAnswer,
  isSeatConfig,
  isVerifyConfig,
  type Request,
  type EffectAdapter,
  type RunnerArgs,
  type SeatLauncher,
  type VerifyConfig,
} from "./wire.ts";

type Io = { out: (line: string) => void; err: (line: string) => void };
const ADMIN = new Set([
  "start",
  "collect",
  "revision",
  "judge",
  "answer",
  "verify",
  "event",
  "effect",
  "complete",
  "cancel",
  "charge",
  "delegate",
  "progress",
  "finish",
  "verdict",
]);
const WORKER = new Set(["status", "ledger", "packet", "question", "prepare", "decide", "sync", "run-verify"]);
type StringKey =
  | "run"
  | "charter"
  | "implementer"
  | "revision"
  | "id"
  | "source"
  | "kind"
  | "card_id"
  | "seat"
  | "actor"
  | "dispatch"
  | "choice"
  | "rationale"
  | "evidence"
  | "key"
  | "payload"
  | "effect"
  | "target"
  | "input_hash"
  | "limit"
  | "parent"
  | "check";
type ArrayKey = "excluded_actors" | "input_dispatches" | "lineage";

function equal(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function str(args: RunnerArgs, name: StringKey): string {
  const value = args[name];
  if (value === undefined || value.length === 0) throw new Error(`${name} must be a nonempty string`);
  return value;
}

function strings(args: RunnerArgs, name: ArrayKey): string[] {
  const value = args[name];
  if (value === undefined) throw new Error(`${name} must be a string array`);
  return value;
}

function effectCommand(template: string[], target: string, inputHash: string): string[] {
  return template.map((part) => part.replaceAll("{target}", target).replaceAll("{input_hash}", inputHash));
}

function runCommand(argv: string[], runner: Runner, runId: string): string {
  const result = Bun.spawnSync(argv, {
    cwd: runner.stateDir,
    env: privateChildEnv(runner, runId),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(`trusted adapter command failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString().trim();
}

/** The task stamped on the run at start; undefined for a run with none, or one that cannot be read. */
function runTask(runner: Runner, runId: string): TaskIdentity | undefined {
  try {
    return runner.status(runId).task;
  } catch {
    return undefined;
  }
}

/** The service's environment for a child of `runId`, naming that run's task, or none, whatever the service was restarted under. */
function childEnv(runner: Runner, runId: string) {
  const env = { ...withTask(process.env, runTask(runner, runId)) };
  delete env["AK_RUNNER_ADMIN_TOKEN"];
  delete env["AK_RUNNER_WORKER_TOKEN"];
  delete env["AK_RUNNER_TOKEN"];
  delete env["AK_RUNNER_SOCKET"];
  delete env["AK_RUNNER_CLOCK"];
  return env;
}

function privateChildEnv(runner: Runner, runId: string) {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(childEnv(runner, runId))) {
    if (
      !/^(BUN_|NODE_OPTIONS$|NODE_PATH$|NPM_CONFIG_|NPM_LIFECYCLE_|YARN_|PNPM_|COREPACK_|GIT_CONFIG_|PYTHONPATH$|PYTHONHOME$|RUBYOPT$|RUBYLIB$|PERL5LIB$|PERL5OPT$|INIT_CWD$|PWD$|OLDPWD$)/i.test(
        key,
      )
    )
      env[key] = value;
  }
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "TMPDIR", "TMP", "TEMP"]) {
    const value = env[key];
    if (value !== undefined && workerControlledPath(value, runner.workerRoot)) env[key] = runner.stateDir;
  }
  env["PATH"] = workerFreePath(env["PATH"], runner.workerRoot);
  delete env["AK_RUNNER_CLOCK"];
  return env;
}

async function spawnPiped(
  argv: string[],
  cwd: string,
  stdin: string | undefined,
  env: NodeJS.ProcessEnv,
  activeChildren: Set<number>,
  timeoutMs?: number,
) {
  const child = Bun.spawn(argv, {
    cwd,
    env,
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  return collectDetached(child, activeChildren, timeoutMs, "adapter command");
}

async function dispatchSeat(
  runner: Runner,
  runId: string,
  cardId: string,
  launcher: SeatLauncher,
  activeChildren: Set<number>,
): Promise<void> {
  const card = runner.status(runId).cards[cardId];
  if (card === undefined || card.judgments.some((judgment) => judgment.seat === launcher.seat)) return;
  const packet = runner.packet(runId, cardId);
  const child = await spawnPiped(
    launcher.command,
    runner.stateDir,
    JSON.stringify(packet),
    privateChildEnv(runner, runId),
    activeChildren,
  );
  if (child.exitCode !== 0) throw new Error(`launcher exited ${child.exitCode}: ${child.stderr.toString().trim()}`);
  const answerValue: unknown = JSON.parse(child.stdout.toString());
  if (!isSeatAnswer(answerValue)) throw new Error("launcher returned an invalid judgment");
  runner.judge(
    runId,
    cardId,
    launcher.seat,
    launcher.actor,
    `${cardId}-${launcher.seat}`,
    answerValue.choice,
    [],
    launcher.lineage,
    answerValue.rationale,
  );
}

// ADR-0015: after an approving pair and before decide accepts it, the blind veto judges the same packet.
async function dispatchVeto(
  runner: Runner,
  runId: string,
  cardId: string,
  council: CouncilConfig | null,
  activeChildren: Set<number>,
): Promise<void> {
  if (council === null) {
    runner.veto(runId, cardId, { status: "unavailable", seat: "veto", failures: ["no council configuration"] });
    return;
  }
  const packet = JSON.stringify(runner.packet(runId, cardId));
  const refusals = checkOutbound([{ label: "packet", text: packet }]);
  if (refusals.length > 0) {
    runner.veto(runId, cardId, {
      status: "unavailable",
      seat: council.veto.seat,
      failures: describeRefusals(refusals),
    });
    return;
  }
  const card = runner.status(runId).cards[cardId];
  const options = card?.options ?? [];
  const result = await launchSeat(
    council.veto,
    packet,
    options,
    (launcher, stdin) =>
      spawnPiped(
        launcher.command,
        runner.stateDir,
        stdin,
        privateChildEnv(runner, runId),
        activeChildren,
        DEFAULT_TIMEOUT_MS,
      ),
    card?.approve ?? "",
  );
  if (!result.ok) {
    runner.veto(runId, cardId, {
      status: "unavailable",
      seat: council.veto.seat,
      failures: chainFailures(council.veto.seat, result.attempts),
    });
    return;
  }
  runner.veto(runId, cardId, {
    status: "answered",
    seat: council.veto.seat,
    actor: result.launcher.actor,
    lineage: result.launcher.lineage,
    dispatch: `${cardId}-${council.veto.seat}`,
    choice: result.answer.choice,
    rationale: result.answer.rationale,
    model_requested: result.launcher.requested ?? UNSPECIFIED,
    model_served: result.answer.model_served ?? UNVERIFIED,
  });
}

async function decideCard(
  runner: Runner,
  runId: string,
  cardId: string,
  launchers: SeatLauncher[],
  council: CouncilConfig | null,
  activeChildren: Set<number>,
) {
  const early = runner.authorize(runId, cardId);
  if (early !== null) return early;
  const failures: string[] = [];
  for (const launcher of launchers) {
    try {
      await dispatchSeat(runner, runId, cardId, launcher, activeChildren);
    } catch (cause) {
      failures.push(`seat ${launcher.seat}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  if (failures.length === 0 && runner.vetoDue(runId, cardId)) {
    try {
      await dispatchVeto(runner, runId, cardId, council, activeChildren);
    } catch (cause) {
      try {
        runner.veto(runId, cardId, {
          status: "unavailable",
          seat: council?.veto.seat ?? "veto",
          failures: [`veto dispatch failed: ${cause instanceof Error ? cause.message : String(cause)}`.slice(0, 500)],
        });
      } catch {
        // A veto the runner cannot record leaves the card without one, and decide refuses it.
      }
    }
  }
  return runner.decide(runId, cardId, failures);
}

function workerCard({ veto, ...card }: Card) {
  return veto === undefined ? card : { ...card, veto: workerVeto(veto) };
}

function workerRun(run: Run) {
  return {
    ...run,
    cards: Object.fromEntries(Object.entries(run.cards).map(([id, card]) => [id, workerCard(card)])),
    decisions: run.decisions.map((decision) => ({ ...decision, card: workerCard(decision.card) })),
  };
}

async function execute(
  runner: Runner,
  request: Request,
  adminToken: string,
  workerToken: string,
  allowedRun: string,
  launchers: SeatLauncher[],
  council: CouncilConfig | null,
  verifyConfig: VerifyConfig | null,
  effectAdapters: Map<string, EffectAdapter>,
  decisions: Map<string, Promise<unknown>>,
  activeChildren: Set<number>,
  autonomousAvailable: boolean,
  auditRetryOpen: boolean,
  deliveryRetryOpen: boolean,
  protectedEndpoint: boolean,
) {
  const admin = equal(request.token, adminToken);
  if (!admin && !equal(request.token, workerToken)) throw new Error("unauthorized runner request");
  if (!WORKER.has(request.verb) && !(admin && ADMIN.has(request.verb)))
    throw new Error("runner verb unavailable to this token");
  const seen = (run: Run) => (admin ? run : workerRun(run));
  const a = request.args;
  if (a.run !== allowedRun) throw new Error("run is outside this runner endpoint");
  switch (request.verb) {
    case "start":
      if (a.standing_grant === undefined)
        throw new Error("a runner-validated standing grant is required to start autopilot");
      return runner.start(
        str(a, "run"),
        str(a, "charter"),
        str(a, "implementer"),
        str(a, "revision"),
        a.standing_grant,
        a.excluded_actors ?? [],
        taskIdentity(process.env),
      );
    case "collect":
      return runner.collect(str(a, "run"), str(a, "id"), str(a, "source"), str(a, "revision"), str(a, "kind"));
    case "revision":
      return runner.revision(str(a, "run"), str(a, "revision"));
    case "judge":
      return runner.judge(
        str(a, "run"),
        str(a, "card_id"),
        str(a, "seat"),
        str(a, "actor"),
        str(a, "dispatch"),
        str(a, "choice"),
        strings(a, "input_dispatches"),
        strings(a, "lineage"),
        str(a, "rationale"),
      );
    case "answer":
      return runner.answer(str(a, "run"), str(a, "card_id"), str(a, "choice"), str(a, "actor"), str(a, "rationale"));
    case "verify":
      return runner.verify(str(a, "run"), str(a, "evidence"));
    case "event":
      return runner.event(str(a, "run"), str(a, "key"), str(a, "payload"));
    case "delegate":
      if (a.amount === undefined) throw new Error("delegate needs expected runtime in seconds");
      return runner.registerDelegate(str(a, "run"), str(a, "id"), a.amount, a.parent);
    case "progress":
      runner.recordProgress(str(a, "run"), str(a, "id"), str(a, "kind"), str(a, "source"));
      return runner.status(str(a, "run")).delegates?.[str(a, "id")];
    case "finish":
      runner.finishDelegate(str(a, "run"), str(a, "id"));
      return runner.status(str(a, "run")).delegates?.[str(a, "id")];
    case "verdict":
      return runner.bindVerdict(str(a, "run"));
    case "charge": {
      if (a.amount === undefined) throw new Error("amount is required");
      return runner.charge(str(a, "run"), str(a, "limit"), a.amount, a.subject);
    }
    case "effect": {
      const effect = str(a, "effect");
      const target = str(a, "target");
      const inputHash = str(a, "input_hash");
      const adapter = effectAdapters.get(effect);
      if (adapter === undefined) throw new Error(`no supervisor-owned adapter for ${effect}`);
      return runner.effect(
        str(a, "run"),
        effect,
        target,
        inputHash,
        () => runCommand(effectCommand(adapter.read_back, target, inputHash), runner, str(a, "run")) || null,
        () => {
          runCommand(effectCommand(adapter.perform, target, inputHash), runner, str(a, "run"));
        },
      );
    }
    case "complete":
      return runner.complete(str(a, "run"));
    case "cancel":
      return runner.cancel(str(a, "run"), str(a, "actor"), str(a, "rationale"));
    case "status":
      return runner.status(str(a, "run"));
    case "sync":
      return seen(runner.syncRevision(str(a, "run")));
    case "run-verify": {
      if (verifyConfig === null) throw new Error("runner verification command is unconfigured");
      const runId = str(a, "run");
      const protectedStore = isolatedEvidenceStore(join(runner.stateDir, "evidence"));
      if (protectedStore) {
        if (!protectedEndpoint) throw new Error("restart the verifier endpoint inside the protected state");
        if (!admin) throw new Error("protected verification is restricted to the supervisor endpoint");
        const problem = protectedStateProblem(runner.stateDir, runner.workerRoot);
        if (problem !== undefined) throw new Error(problem);
      }
      if ("lifecycle" in verifyConfig)
        return runLifecycleVerify({
          stateDir: runner.stateDir,
          workerRoot: runner.workerRoot,
          runId,
          config: verifyConfig.lifecycle,
          check: str(a, "check"),
          receiptId: a.receipt_id,
          env: privateChildEnv(runner, runId),
          spawn: async (argv, cwd, env, timeoutMs) =>
            await spawnPiped(argv, cwd, undefined, env, activeChildren, timeoutMs),
        });
      const verifyCommand = verifyConfig.command;
      const before = runner.syncRevision(runId);
      if (before.next_permitted_action !== "verify.record")
        throw new Error("verification is not the next permitted action");
      if (protectedStore)
        throw new Error("protected verification requires lifecycle checks executed on isolated exports");
      const result = await spawnPiped(
        verifyCommand,
        runner.workerRoot,
        undefined,
        childEnv(runner, runId),
        activeChildren,
      );
      const after = runner.syncRevision(runId);
      if (before.revision !== after.revision || before.diff_hash !== after.diff_hash)
        throw new Error("verification changed the worker snapshot");
      if (result.exitCode !== 0)
        throw new Error(`verification failed (${result.exitCode}): ${result.stderr.toString().slice(0, 4000)}`);
      const evidenceId = `verify-${after.revision.slice(0, 8)}-${after.diff_hash.slice(7, 15)}`;
      runner.recordOutput(runId, evidenceId, Buffer.concat([result.stdout, result.stderr]), "verify");
      return seen(runner.verify(runId, evidenceId));
    }
    case "ledger":
      return runner.ledger(str(a, "run"));
    case "packet":
      return runner.packet(str(a, "run"), str(a, "card_id"));
    case "question": {
      const answer =
        a.rationale === undefined && a.kind === undefined && a.evidence === undefined
          ? undefined
          : { text: str(a, "rationale"), source: str(a, "kind"), ref: str(a, "evidence") };
      return runner.question(str(a, "run"), str(a, "id"), str(a, "source"), answer);
    }
    case "prepare": {
      if (a.card === undefined) throw new Error("card is required");
      const card = runner.prepare(str(a, "run"), a.card);
      return admin ? card : workerCard(card);
    }
    case "decide": {
      const charter = runner.status(str(a, "run")).charter;
      if (
        charter.audit_cadence_seconds !== undefined &&
        (!autonomousAvailable || !charter.allowed_capabilities.includes("event-delivery"))
      ) {
        if (auditRetryOpen && charter.allowed_capabilities.includes("event-delivery"))
          throw new Error("audit retry in progress; checkpoint not approved; retry decide after the next tick");
        if (deliveryRetryOpen && charter.allowed_capabilities.includes("event-delivery"))
          throw new Error("event delivery retry in progress; checkpoint not approved; retry decide after the next ack");
        throw new Error("guided mode: event delivery or supervisor loop is unavailable; use explicit invocation");
      }
      const cardId = str(a, "card_id");
      const pending =
        decisions.get(cardId) ??
        decideCard(runner, str(a, "run"), cardId, launchers, council, activeChildren).finally(() =>
          decisions.delete(cardId),
        );
      decisions.set(cardId, pending);
      return pending;
    }
    default:
      throw new Error("unknown runner verb");
  }
}

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index < 0 ? undefined : argv[index + 1];
}

function auditFailure(cause: unknown): string {
  return `ak runner: audit tick failed: ${cause instanceof Error ? cause.message : String(cause)}`;
}

const OUTAGE_BACKOFF_INITIAL_MS = 5_000;

function outageWindowMs(seconds: number | undefined): number | undefined {
  if (seconds === undefined || !Number.isSafeInteger(seconds)) return undefined;
  return seconds * 1000;
}

function isRefusedAuditTick(cause: unknown): boolean {
  return (
    cause instanceof Error &&
    (cause.message === "audit loop is not configured for this charter" ||
      cause.message === "recorded bundle procedure changed; audit cannot continue")
  );
}

function isEventIntegrityFailure(cause: unknown): boolean {
  return (
    cause instanceof Error &&
    (cause.message === "event payload is missing or changed" ||
      cause.message.endsWith("cannot be delivered: payload is missing or changed"))
  );
}

function wallNow(): number {
  return Date.now();
}

function monotonicNow(): number {
  return performance.now();
}

function outageRetryDelayMs(attempts: number, elapsedMs: number, windowMs: number): number {
  const remaining = windowMs - elapsedMs;
  if (remaining <= 0) return 0;
  const shift = attempts < 8 ? attempts : 8;
  const delay = OUTAGE_BACKOFF_INITIAL_MS * 2 ** shift;
  return delay < remaining ? delay : remaining;
}

async function serve(argv: readonly string[], io: Io): Promise<number> {
  const socket = flag(argv, "socket");
  const state = flag(argv, "state-dir");
  const worker = flag(argv, "worker-root");
  const runId = flag(argv, "run-id");
  const mode = flag(argv, "socket-mode") ?? "600";
  const seatConfigPath = flag(argv, "seat-config");
  const councilConfigPath = flag(argv, "council-config");
  const verifyConfigPath = flag(argv, "verify-config");
  const effectConfigPath = flag(argv, "effect-config");
  const eventConfigPath = flag(argv, "event-config");
  const loopConfigPath = flag(argv, "loop-config");
  const adminTokenFile = flag(argv, "admin-token-file");
  const kitRootFlag = flag(argv, "kit-root");
  const clockPath = flag(argv, "clock");
  const workerToken = process.env["AK_RUNNER_WORKER_TOKEN"] ?? "";
  if (!socket || !state || !worker || !runId || !adminTokenFile || workerToken.length < 32 || !/^(600|660)$/.test(mode))
    throw new Error(
      "serve needs --socket, --state-dir, --worker-root, --run-id, --admin-token-file, a 32+ character AK_RUNNER_WORKER_TOKEN, and socket mode 600 or 660",
    );
  const workerRoot = realpathSync(worker);
  const socketPath = resolve(socket);
  const relativeSocket = relative(workerRoot, socketPath);
  if (relativeSocket === "" || (!relativeSocket.startsWith("..") && !isAbsolute(relativeSocket)))
    throw new Error("runner socket is inside worker root");
  if (existsSync(socketPath)) {
    const live = await new Promise<boolean>((done, fail) => {
      const probe = createConnection(socketPath);
      probe.once("connect", () => {
        probe.end();
        done(true);
      });
      probe.once("error", (cause: NodeJS.ErrnoException) => {
        if (cause.code === "ECONNREFUSED" || cause.code === "ENOENT") done(false);
        else fail(cause);
      });
    });
    if (live) throw new Error("runner socket already has a live service");
    if (existsSync(socketPath)) unlinkSync(socketPath);
  }
  const socketParent = realpathSync(dirname(socketPath));
  const relativeParent = relative(workerRoot, socketParent);
  if (relativeParent === "" || (!relativeParent.startsWith("..") && !isAbsolute(relativeParent)))
    throw new Error("runner socket parent resolves inside worker root");
  const entry = process.argv[1];
  const kitRoot =
    kitRootFlag ??
    (entry === undefined ? resolve(import.meta.dir, "..", "..") : resolve(realpathSync(entry), "..", ".."));
  const runner = new Runner(state, workerRoot, kitRoot, true);
  runner.assertPrivatePath(socketPath);
  runner.assertPrivatePath(adminTokenFile);
  if (clockPath !== undefined) runner.assertPrivatePath(resolve(clockPath));
  const protectedStore = isolatedEvidenceStore(join(state, "evidence"));
  if (protectedStore) {
    const problem = protectedStateProblem(runner.stateDir, workerRoot);
    if (problem !== undefined) throw new Error(problem);
    for (const path of [
      socketParent,
      realpathSync(adminTokenFile),
      ...[
        verifyConfigPath,
        seatConfigPath,
        councilConfigPath,
        effectConfigPath,
        eventConfigPath,
        loopConfigPath,
        clockPath,
      ].flatMap((configPath) => (configPath === undefined ? [] : [realpathSync(configPath)])),
    ]) {
      const rel = relative(runner.stateDir, path);
      if (isAbsolute(rel) || rel === ".." || rel.startsWith("../"))
        throw new Error("protected adapter configurations, admin token and socket must be inside private runner state");
    }
  }
  const adminToken = readAdminToken(adminTokenFile, workerRoot);
  if (adminToken === workerToken) throw new Error("admin and worker tokens must differ");
  let launchers: SeatLauncher[] = [];
  if (seatConfigPath !== undefined) {
    const configPath = realpathSync(seatConfigPath);
    runner.assertPrivatePath(configPath);
    const configValue: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    if (!isSeatConfig(configValue))
      throw new Error(`invalid seat configuration: ${JSON.stringify(isSeatConfig.errors)}`);
    launchers = configValue.launchers;
    if (
      new Set(launchers.map((launcher) => launcher.seat)).size !== 2 ||
      new Set(launchers.map((launcher) => launcher.actor)).size !== 2
    )
      throw new Error("seat configuration must name two distinct seats and actors");
    if (launchers.some((launcher, i) => launchers.slice(i + 1).some((other) => sharesLineage(launcher, other))))
      throw new Error("seat configuration lineages must be independent");
  }
  let council: CouncilConfig | null = null;
  if (councilConfigPath !== undefined) {
    runner.assertPrivatePath(realpathSync(councilConfigPath));
    council = readCouncilConfig(councilConfigPath);
    if (council.pair !== undefined)
      throw new Error(
        "the runner's supervisor pair comes from --seat-config; a council configuration names the veto only",
      );
    const pairSeats = launchers.map((launcher) => ({ seat: launcher.seat, chain: [launcher] }));
    const problems = rosterProblems([...pairSeats, council.veto]);
    if (problems.length > 0) throw new Error(`invalid council configuration: ${problems.join("; ")}`);
  }
  let verifyConfig: VerifyConfig | null = null;
  if (verifyConfigPath !== undefined) {
    const configPath = realpathSync(verifyConfigPath);
    runner.assertPrivatePath(configPath);
    const configValue: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    if (!isVerifyConfig(configValue))
      throw new Error(`invalid verification configuration: ${JSON.stringify(isVerifyConfig.errors)}`);
    if ("lifecycle" in configValue) {
      const problems = lifecycleConfigProblems(configValue.lifecycle);
      if (problems.length > 0) throw new Error(`invalid verification configuration: ${problems.join("; ")}`);
    }
    verifyConfig = configValue;
  }
  let eventCommand: string[] | null = null;
  let eventTimeoutMs: number | null = null;
  if (eventConfigPath !== undefined) {
    const configPath = realpathSync(eventConfigPath);
    runner.assertPrivatePath(configPath);
    const configValue: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    if (!isEventConfig(configValue))
      throw new Error(`invalid event configuration: ${JSON.stringify(isEventConfig.errors)}`);
    eventCommand = configValue.command;
    eventTimeoutMs = configValue.timeout_ms;
  }
  let loopCommand: string[] | null = null;
  let loopTimeoutMs: number | null = null;
  if (loopConfigPath !== undefined) {
    const configPath = realpathSync(loopConfigPath);
    runner.assertPrivatePath(configPath);
    const configValue: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    if (!isEventConfig(configValue))
      throw new Error(`invalid loop configuration: ${JSON.stringify(isEventConfig.errors)}`);
    loopCommand = configValue.command;
    loopTimeoutMs = configValue.timeout_ms;
  }
  const effectAdapters = new Map<string, EffectAdapter>();
  if (effectConfigPath !== undefined) {
    const configPath = realpathSync(effectConfigPath);
    runner.assertPrivatePath(configPath);
    const configValue: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    if (!isEffectConfig(configValue))
      throw new Error(`invalid effect configuration: ${JSON.stringify(isEffectConfig.errors)}`);
    for (const adapter of configValue.adapters) {
      if (effectAdapters.has(adapter.effect)) throw new Error(`duplicate effect adapter ${adapter.effect}`);
      effectAdapters.set(adapter.effect, adapter);
    }
  }
  const decisions = new Map<string, Promise<unknown>>();
  const activeChildren = new Set<number>();
  let delivering = false;
  let rescanEvents = false;
  let deliveryHealthy = true;
  let open = true;
  let clockBroken = false;
  const readClockFile = (): { now: number } | null => {
    if (clockPath === undefined) return null;
    try {
      const parts = readFileSync(clockPath, "utf8").trim().split(/\s+/);
      const n = Number(parts[0]);
      if (!Number.isFinite(n)) return null;
      return { now: n };
    } catch {
      return null;
    }
  };
  const now = (): number => {
    if (clockPath === undefined) return wallNow();
    const read = readClockFile();
    if (read === null) {
      clockBroken = true;
      return wallNow();
    }
    return read.now;
  };
  const wait = (ms: number): Promise<void> => {
    if (clockPath === undefined) return new Promise((done) => setTimeout(done, ms));
    const fileStart = now();
    const realStart = monotonicNow();
    return new Promise((done) => {
      const poll = () => {
        if (!open) {
          done();
          return;
        }
        const read = readClockFile();
        if (read === null) {
          clockBroken = true;
          done();
          return;
        }
        if (read.now - fileStart >= ms || monotonicNow() - realStart >= ms) {
          done();
          return;
        }
        setTimeout(poll, 5);
      };
      poll();
    });
  };
  type OutageStreak = {
    startedAt: number;
    realStartedAt: number;
    attempts: number;
    retryAt: number;
    elapsedHighWater: number;
  };
  let auditOutage: OutageStreak | null = null;
  let deliveryOutage: OutageStreak | null = null;
  const outageElapsedMs = (streak: OutageStreak): number => {
    const fileElapsed = now() - streak.startedAt;
    const realElapsed = monotonicNow() - streak.realStartedAt;
    const observed = fileElapsed > realElapsed ? fileElapsed : realElapsed;
    const elapsed = observed > streak.elapsedHighWater ? observed : streak.elapsedHighWater;
    streak.elapsedHighWater = elapsed;
    return elapsed;
  };
  const outageDue = (streak: OutageStreak): boolean => {
    const fileDue = now() >= streak.retryAt;
    const realDue = monotonicNow() - streak.realStartedAt >= streak.retryAt - streak.startedAt;
    return fileDue || realDue;
  };
  const outageRemainingMs = (streak: OutageStreak): number => {
    const fileLeft = streak.retryAt - now();
    const realLeft = streak.retryAt - streak.startedAt - (monotonicNow() - streak.realStartedAt);
    return fileLeft < realLeft ? fileLeft : realLeft;
  };
  const startOutage = (): OutageStreak => ({
    startedAt: now(),
    realStartedAt: monotonicNow(),
    attempts: 0,
    retryAt: 0,
    elapsedHighWater: 0,
  });
  const outageWindow = (): number | undefined => {
    try {
      return outageWindowMs(runner.status(runId).charter.limits.outage_backoff_seconds);
    } catch {
      return undefined;
    }
  };
  const deliveryFailedVisible = (): boolean => {
    if (deliveryHealthy) return false;
    if (clockBroken) return true;
    const windowMs = outageWindow();
    if (windowMs === undefined || deliveryOutage === null) return true;
    return outageElapsedMs(deliveryOutage) >= windowMs;
  };
  const wakeEvents = (fromBackoff = false) => {
    if (eventCommand === null) return;
    if (deliveryOutage !== null && !outageDue(deliveryOutage)) {
      if (!fromBackoff) return;
      const left = outageRemainingMs(deliveryOutage);
      if (left > 0) {
        const attempts = deliveryOutage.attempts;
        const startedAt = deliveryOutage.startedAt;
        void wait(left).then(() => {
          if (
            !open ||
            deliveryOutage === null ||
            deliveryOutage.startedAt !== startedAt ||
            deliveryOutage.attempts !== attempts
          )
            return undefined;
          wakeEvents(true);
          return undefined;
        });
        return;
      }
    }
    if (delivering) {
      rescanEvents = true;
      return;
    }
    delivering = true;
    void (async () => {
      do {
        rescanEvents = false;
        let pending: { key: string; payload: string }[];
        try {
          pending = runner.pendingEvents(runId);
        } catch (cause) {
          deliveryHealthy = false;
          deliveryOutage = null;
          io.err(`ak runner: event delivery stopped: ${cause instanceof Error ? cause.message : String(cause)}`);
          return;
        }
        for (const event of pending) {
          try {
            const delivered = await spawnPiped(
              eventCommand,
              runner.stateDir,
              JSON.stringify({ run: runId, ...event }),
              { ...privateChildEnv(runner, runId), AK_RUNNER_SOCKET: socketPath, AK_RUNNER_TOKEN: workerToken },
              activeChildren,
              eventTimeoutMs ?? undefined,
            );
            if (delivered.exitCode !== 0) throw new Error(`consumer exited ${delivered.exitCode}`);
            const answer: unknown = JSON.parse(delivered.stdout.toString());
            if (!isEventAck(answer) || answer.run !== runId || answer.key !== event.key)
              throw new Error("consumer acknowledgement did not match the event");
            runner.ackEvent(runId, event.key);
          } catch (cause) {
            deliveryHealthy = false;
            if (isEventIntegrityFailure(cause)) deliveryOutage = null;
            else if (deliveryOutage === null) deliveryOutage = startOutage();
            io.err(
              `ak runner: event ${event.key} remains pending: ${cause instanceof Error ? cause.message : String(cause)}`,
            );
          }
        }
      } while (rescanEvents && (outageWindow() === undefined || deliveryOutage === null));
      let remaining: { key: string; payload: string }[];
      try {
        remaining = runner.pendingEvents(runId);
      } catch (cause) {
        deliveryHealthy = false;
        deliveryOutage = null;
        io.err(`ak runner: event delivery stopped: ${cause instanceof Error ? cause.message : String(cause)}`);
        return;
      }
      if (remaining.length === 0) {
        deliveryHealthy = true;
        deliveryOutage = null;
      } else if (!deliveryHealthy && deliveryOutage !== null) scheduleDeliveryBackoff();
    })()
      .catch((cause: unknown) => {
        if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return;
        deliveryHealthy = false;
        if (isEventIntegrityFailure(cause)) {
          deliveryOutage = null;
          io.err(`ak runner: event delivery stopped: ${cause instanceof Error ? cause.message : String(cause)}`);
          return;
        }
        if (deliveryOutage === null) deliveryOutage = startOutage();
        io.err(`ak runner: event delivery stopped: ${cause instanceof Error ? cause.message : String(cause)}`);
        scheduleDeliveryBackoff();
      })
      .finally(() => {
        delivering = false;
      });
  };
  const scheduleDeliveryBackoff = () => {
    const windowMs = outageWindow();
    if (windowMs === undefined) return;
    if (deliveryOutage === null) deliveryOutage = startOutage();
    const elapsed = outageElapsedMs(deliveryOutage);
    const delay = outageRetryDelayMs(deliveryOutage.attempts, elapsed, windowMs);
    deliveryOutage.attempts += 1;
    if (delay <= 0) return;
    const attempts = deliveryOutage.attempts;
    const startedAt = deliveryOutage.startedAt;
    deliveryOutage.retryAt = startedAt + elapsed + delay;
    void wait(delay).then(() => {
      if (
        !open ||
        deliveryOutage === null ||
        deliveryOutage.startedAt !== startedAt ||
        deliveryOutage.attempts !== attempts
      )
        return undefined;
      wakeEvents(true);
      return undefined;
    });
  };
  let questionAlarm: ReturnType<typeof setTimeout> | null = null;
  const armQuestionAlarm = () => {
    if (questionAlarm !== null) clearTimeout(questionAlarm);
    questionAlarm = null;
    try {
      const deadline = runner.questionDeadline(runId);
      if (deadline === null) return;
      if (deadline <= Date.now()) {
        runner.emitQuestionBlocker(runId, io.err);
        return;
      }
      questionAlarm = setTimeout(armQuestionAlarm, Math.max(1, deadline - Date.now()));
    } catch (cause) {
      if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT"))
        io.err(`ak runner: priority alarm failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  };
  let auditTimer: ReturnType<typeof setTimeout> | null = null;
  let auditRunning = false;
  let auditHalted = false;
  let auditBlock: "ok" | "retry" | "cap" | "failed" = "ok";
  const auditFailedVisible = (): boolean => {
    if (auditBlock === "cap") return false;
    const windowMs = outageWindow();
    if (windowMs !== undefined && auditOutage !== null && outageElapsedMs(auditOutage) >= windowMs) return true;
    if (auditBlock !== "failed") return false;
    if (auditHalted || clockBroken) return true;
    if (windowMs === undefined || auditOutage === null) return true;
    return outageElapsedMs(auditOutage) >= windowMs;
  };
  const recoveryBudget = () => {
    try {
      const run = runner.status(runId);
      return {
        cap: run.charter.limits.delegate_replacements,
        spent: run.budget_consumption["delegate_replacements"] ?? 0,
      };
    } catch {
      return { cap: undefined, spent: 0 };
    }
  };
  const haltAudit = (block: "cap" | "failed") => {
    auditBlock = block;
    auditHalted = true;
    if (auditTimer !== null) clearTimeout(auditTimer);
    auditTimer = null;
    if (block === "failed" && outageWindow() !== undefined) {
      try {
        runner.recordAuditTickHalt(runId);
      } catch {
        // The run may have been cancelled while the tick was in flight.
      }
    }
  };
  const haltAuditWithoutRecord = (cause: unknown): boolean => {
    if (outageWindow() === undefined) return false;
    haltAudit("failed");
    io.err(auditFailure(cause));
    return true;
  };
  const applyPersistedCap = () => {
    const { cap, spent } = recoveryBudget();
    if (cap !== undefined && spent > 0 && spent >= cap) haltAudit("cap");
  };
  const scheduleAuditBackoff = () => {
    const windowMs = outageWindow();
    if (windowMs === undefined) return;
    if (auditOutage === null) auditOutage = startOutage();
    const elapsed = outageElapsedMs(auditOutage);
    const delay = outageRetryDelayMs(auditOutage.attempts, elapsed, windowMs);
    auditOutage.attempts += 1;
    if (delay <= 0) return;
    const attempts = auditOutage.attempts;
    const startedAt = auditOutage.startedAt;
    auditOutage.retryAt = startedAt + elapsed + delay;
    void wait(delay).then(() => {
      if (!open || auditOutage === null || auditOutage.startedAt !== startedAt || auditOutage.attempts !== attempts)
        return undefined;
      void runAudit(true);
      return undefined;
    });
  };
  const runAudit = async (fromBackoff = false) => {
    if (loopCommand === null || auditRunning || auditHalted || !open) return;
    if (auditOutage !== null && !outageDue(auditOutage)) {
      if (!fromBackoff) return;
      const left = outageRemainingMs(auditOutage);
      if (left > 0) {
        const attempts = auditOutage.attempts;
        const startedAt = auditOutage.startedAt;
        void wait(left).then(() => {
          if (!open || auditOutage === null || auditOutage.startedAt !== startedAt || auditOutage.attempts !== attempts)
            return undefined;
          void runAudit(true);
          return undefined;
        });
        return;
      }
    }
    auditRunning = true;
    try {
      applyPersistedCap();
      if (auditHalted) return;
      let before: ReturnType<Runner["auditTick"]>;
      try {
        before = runner.auditTick(runId);
      } catch (cause) {
        haltAudit("failed");
        io.err(auditFailure(cause));
        return;
      }
      if (before.drained) {
        if (auditTimer !== null) clearTimeout(auditTimer);
        auditTimer = null;
        auditBlock = "ok";
        auditOutage = null;
        try {
          runner.clearAuditAdapterFailure(runId);
        } catch {
          // The run may have been cancelled while the tick was in flight.
        }
        return;
      }
      try {
        const probe = await spawnPiped(
          loopCommand,
          runner.stateDir,
          JSON.stringify({ action: "probe", run: runId, delegates: before.active, procedure: before.procedure }),
          privateChildEnv(runner, runId),
          activeChildren,
          loopTimeoutMs ?? undefined,
        );
        if (probe.exitCode !== 0) throw new Error(`audit probe exited ${probe.exitCode}`);
        const observed: unknown = JSON.parse(probe.stdout.toString());
        if (!isAuditProbeReply(observed) || JSON.stringify(observed.probed) !== JSON.stringify(before.active))
          throw new Error("audit probe did not cover every active delegate");
        runner.recordProgressBatch(runId, observed.progress);
        let tick: ReturnType<Runner["auditTick"]>;
        try {
          tick = runner.auditTick(runId);
        } catch (cause) {
          if (haltAuditWithoutRecord(cause)) return;
          throw cause;
        }
        for (const delegate of tick.replace) {
          const key = sha256Hex(`${runId}\0replace\0${delegate}`);
          const replaced = await spawnPiped(
            loopCommand,
            runner.stateDir,
            JSON.stringify({ action: "stand-down-replace", run: runId, delegate, key }),
            privateChildEnv(runner, runId),
            activeChildren,
            loopTimeoutMs ?? undefined,
          );
          if (replaced.exitCode !== 0) throw new Error(`replacement adapter exited ${replaced.exitCode}`);
          const value: unknown = JSON.parse(replaced.stdout.toString());
          if (!isAuditReplacementReply(value) || value.key !== key)
            throw new Error("replacement lacked matching read-back");
          try {
            runner.replaceDelegate(runId, delegate, value.replacement, value.expected_runtime_seconds);
          } catch (cause) {
            if (isRefusedAuditTick(cause) && haltAuditWithoutRecord(cause)) return;
            throw cause;
          }
        }
        auditBlock = "ok";
        auditOutage = null;
        try {
          runner.clearAuditAdapterFailure(runId);
        } catch {
          // The run may have been cancelled while the tick was in flight.
        }
      } catch (cause) {
        if (isRefusedAuditTick(cause) && haltAuditWithoutRecord(cause)) return;
        if (auditOutage === null) auditOutage = startOutage();
        try {
          const outcome = runner.recordAuditAdapterFailure(runId, {
            startedAt: auditOutage.startedAt,
            realStartedAt: auditOutage.realStartedAt,
          });
          if (outcome.cap !== undefined && !outcome.exhausted) auditBlock = "retry";
          else if (outcome.cap !== undefined) haltAudit("cap");
          else auditBlock = "failed";
        } catch (recordCause) {
          haltAudit("failed");
          io.err(
            `ak runner: audit failure was not recorded: ${recordCause instanceof Error ? recordCause.message : String(recordCause)}`,
          );
        }
        io.err(auditFailure(cause));
        if (!auditHalted) scheduleAuditBackoff();
      }
    } finally {
      auditRunning = false;
    }
  };
  const armAudit = () => {
    if (auditHalted || loopCommand === null || auditTimer !== null || auditRunning) return;
    applyPersistedCap();
    if (auditHalted) return;
    try {
      const run = runner.status(runId);
      const cadenceSeconds = run.charter.audit_cadence_seconds;
      if (
        cadenceSeconds === undefined ||
        !Object.values(run.delegates ?? {}).some((delegate) => delegate.state === "active")
      )
        return;
      const tick = () => {
        auditTimer = null;
        void runAudit().finally(() => {
          if (auditHalted || !open || auditTimer !== null) return;
          try {
            const live = runner.status(runId);
            if (
              live.charter.audit_cadence_seconds === undefined ||
              !Object.values(live.delegates ?? {}).some((delegate) => delegate.state === "active")
            )
              return;
            auditTimer = setTimeout(tick, live.charter.audit_cadence_seconds * 1000);
          } catch (cause) {
            if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT"))
              io.err(`ak runner: cannot arm audit: ${cause instanceof Error ? cause.message : String(cause)}`);
          }
        });
      };
      auditTimer = setTimeout(tick, cadenceSeconds * 1000);
    } catch (cause) {
      if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT"))
        io.err(`ak runner: cannot arm audit: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  };
  const server = createServer((connection) => {
    let body = "";
    let handled = false;
    connection.setEncoding("utf8");
    const respond = async (line: string) => {
      try {
        const requestValue: unknown = JSON.parse(line);
        if (!isRequest(requestValue)) throw new Error(`invalid request: ${JSON.stringify(isRequest.errors)}`);
        const request = requestValue;
        const questionDeadline = request.verb === "question" ? runner.questionDeadline(runId) : null;
        const adaptersPresent = eventCommand !== null && loopCommand !== null;
        const adaptersReady = adaptersPresent && !deliveryFailedVisible();
        const deliveryRetryOpen =
          adaptersPresent &&
          outageWindow() !== undefined &&
          (delivering || !deliveryHealthy) &&
          !deliveryFailedVisible() &&
          !auditFailedVisible();
        const auditRetryOpen =
          adaptersReady &&
          !auditFailedVisible() &&
          (auditBlock === "retry" || (auditBlock === "failed" && !auditHalted));
        const result = await execute(
          runner,
          request,
          adminToken,
          workerToken,
          runId,
          launchers,
          council,
          verifyConfig,
          effectAdapters,
          decisions,
          activeChildren,
          adaptersReady && !deliveryRetryOpen && auditBlock === "ok",
          auditRetryOpen,
          deliveryRetryOpen,
          protectedStore,
        );
        // Only status presents autonomy, and a lifecycle-verify endpoint serves a run with no autopilot state.
        const missing = (
          request.verb !== "status"
            ? []
            : [
                eventCommand === null ? "event-adapter" : null,
                deliveryFailedVisible() ? "event-delivery-failed" : null,
                loopCommand === null ? "loop-adapter" : null,
                !runner.status(runId).charter.allowed_capabilities.includes("event-delivery")
                  ? "charter-event-delivery"
                  : null,
                loopCommand !== null && runner.status(runId).charter.audit_cadence_seconds === undefined
                  ? "charter-cadence"
                  : null,
                auditBlock === "cap" ? "delegate-replacements" : null,
                auditFailedVisible() ? "audit-failed" : null,
              ]
        ).filter((part): part is string => part !== null);
        const visibleStatus = () => {
          const run = runner.status(runId);
          return equal(request.token, adminToken) ? run : workerRun(run);
        };
        const presented =
          request.verb === "status"
            ? { ...visibleStatus(), autonomy: { mode: missing.length === 0 ? "autonomous" : "guided", missing } }
            : result;
        connection.end(`${JSON.stringify({ ok: true, result: presented })}\n`);
        if (request.verb === "event" || request.verb === "start") wakeEvents();
        if (request.verb === "delegate" || request.verb === "start") armAudit();
        if (
          request.verb === "start" ||
          request.verb === "cancel" ||
          request.verb === "complete" ||
          (request.verb === "question" && questionDeadline !== runner.questionDeadline(runId))
        )
          armQuestionAlarm();
      } catch (cause) {
        connection.end(
          `${JSON.stringify({ ok: false, error: cause instanceof Error ? cause.message : String(cause) })}\n`,
        );
      }
    };
    connection.on("data", (chunk: string) => {
      if (handled) return;
      body += chunk;
      if (body.length > 1_000_000) connection.destroy(new Error("runner request too large"));
      const newline = body.indexOf("\n");
      if (newline < 0) return;
      handled = true;
      void respond(body.slice(0, newline));
    });
  });
  const restorePersistedAudit = () => {
    try {
      const run = runner.status(runId);
      if (outageWindow() !== undefined && run.audit_tick_halted === true) {
        haltAudit("failed");
        return;
      }
    } catch {
      // Invalid state fails closed on the first request.
    }
    applyPersistedCap();
    if (auditHalted) return;
    if (outageWindow() === undefined) return;
    try {
      if (runner.status(runId).audit_adapter_failure === undefined) return;
    } catch {
      return;
    }
    if (auditOutage === null) auditOutage = startOutage();
    const { cap } = recoveryBudget();
    if (cap !== undefined) auditBlock = "retry";
    else auditBlock = "failed";
  };
  restorePersistedAudit();
  server.listen(socketPath, () => {
    chmodSync(socketPath, Number.parseInt(mode, 8));
    io.out(`ak runner: listening on ${socketPath}`);
    wakeEvents();
    armAudit();
    armQuestionAlarm();
  });
  const close = () => {
    open = false;
    if (questionAlarm !== null) clearTimeout(questionAlarm);
    if (auditTimer !== null) clearTimeout(auditTimer);
    for (const pid of activeChildren) killGroup(pid);
    if (existsSync(socketPath)) unlinkSync(socketPath);
    process.exit(0);
  };
  process.once("SIGHUP", close);
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  return 0;
}

async function call(argv: readonly string[], io: Io): Promise<number> {
  const socket = flag(argv, "socket") ?? process.env["AK_RUNNER_SOCKET"];
  const token = process.env["AK_RUNNER_TOKEN"];
  const verb = argv[0];
  if (!socket || !token || !verb || verb.startsWith("--"))
    throw new Error("call needs a verb, --socket or AK_RUNNER_SOCKET, and AK_RUNNER_TOKEN");
  // Refused before connecting: the service answers an unknown verb only as one this token may not use.
  if (!WORKER.has(verb) && !ADMIN.has(verb)) {
    io.err(`ak runner: ${unknownSelector("verb", verb, [...WORKER, ...ADMIN])}`);
    return 2;
  }
  const source = flag(argv, "json");
  if (source === undefined) throw new Error("call needs --json <request-file>");
  const argsValue: unknown = await Bun.file(source).json();
  if (!isArgs(argsValue)) throw new Error(`invalid request arguments: ${JSON.stringify(isArgs.errors)}`);
  const args = argsValue;
  return new Promise<number>((resolveCode) => {
    const connection = createConnection(socket);
    let response = "";
    connection.on("connect", () => connection.write(`${JSON.stringify({ token, verb, args })}\n`));
    connection.on("data", (chunk: Buffer) => {
      response += chunk.toString();
    });
    connection.on("end", () => {
      try {
        const resultValue: unknown = JSON.parse(response);
        if (!isResponse(resultValue)) throw new Error("invalid response envelope");
        const result = resultValue;
        if (!result.ok) {
          io.err(`ak runner: ${result.error}`);
          resolveCode(1);
          return;
        }
        io.out(JSON.stringify(result.result, null, 2));
        resolveCode(0);
      } catch {
        io.err("ak runner: invalid service response");
        resolveCode(1);
      }
    });
    connection.on("error", (cause) => {
      io.err(`ak runner: ${cause.message}`);
      resolveCode(1);
    });
  });
}

export async function runRunner(argv: readonly string[], io: Io): Promise<number> {
  try {
    if (argv[0] === "serve") return await serve(argv.slice(1), io);
    if (argv[0] === "call") return call(argv.slice(1), io);
    if (argv[0] !== undefined) io.err(`ak runner: ${unknownSelector("subcommand", argv[0], ["serve", "call"])}`);
    io.err(
      "usage: ak runner serve --socket <path> --state-dir <path> --worker-root <path> --run-id <id> --admin-token-file <path> [--kit-root <bundle>] [--seat-config <path>] [--council-config <path>] [--verify-config <path>] [--effect-config <path>] [--event-config <path>] [--loop-config <path>] [--clock <path>] [--socket-mode 600|660]",
    );
    io.err("       ak runner call <verb> --json <request-file> [--socket <path>]");
    return 2;
  } catch (cause) {
    io.err(`ak runner: ${cause instanceof Error ? cause.message : String(cause)}`);
    return 1;
  }
}
