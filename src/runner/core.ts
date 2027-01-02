/** Runner-owned state. Only the service process imports this module for mutations. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { ValidateFunction } from "ajv";

import { artifactHash, canonicalJson, sha256Hex } from "../util/hash.ts";
import { unknownSelector } from "../util/suggest.ts";
import type { TaskIdentity } from "../util/task-identity.ts";
import { isDesignReport } from "../lifecycle/design-report.ts";
import { structuredShipEvidenceRefusal, type Snapshot } from "../lifecycle/gate.ts";
import { protectedActivation } from "../lifecycle/protected-command.ts";
import { persistFrozenRun } from "../lifecycle/persist-run.ts";
import { findKbProjectRoot, loadKbBinding, registryPath, resolveKnowledgebase } from "../kb/binding.ts";
import type { GitFn } from "../kb/git.ts";
import { lookupCommittedArtifact, lookupPublishedProject } from "../kb/local-git.ts";
import {
  asJson,
  asJsonObject,
  bindBehaviorPolicy,
  parseBehaviorBinding,
  projectHashOf,
  reviewMode,
  RUN_SCHEMA_VERSION,
  type FrozenBehaviorCheck,
  type JsonObject,
} from "../lifecycle/behavior-policy.ts";
import { charterAllowsProtectedStart } from "../lifecycle/protected-start.ts";
import { compileSchemas } from "../validation/schemas.ts";
import type { Issue } from "../validation/types.ts";
import { PrivateFileEvidenceStore } from "./evidence.ts";
import { sharesLineage } from "./lineage.ts";
import { relativeInsideRoot } from "./path.ts";
import { vetoRefusal, type VetoRecord } from "../council/rule.ts";
import { isVersionManifest } from "./wire.ts";
import {
  ciConfigDrift,
  cleanCommittedTree,
  mergeTreeClean,
  patchIdentity,
  resolveRunnerGit,
  runnerGit,
  takeRunnerSnapshot,
  type RunnerGitContext,
} from "./snapshot.ts";
import type {
  Card,
  CardInput,
  Charter,
  Decision,
  Delegate,
  Effect,
  Evidence,
  InvocationPolicy,
  OperationResult,
  PatchVerdict,
  ProcedureIdentity,
  Run,
  RunLedger,
  StandingGrant,
  VerdictInvalidation,
} from "./types.ts";

interface StageStep {
  from: string[];
  to: string;
  next: string | null;
  budget?: string;
}
const STAGE = new Map<string, StageStep>([
  [
    "align.run",
    { from: ["created", "grounding", "alignment"], to: "alignment", next: "bound.run", budget: "alignment_questions" },
  ],
  ["bound.run", { from: ["alignment", "planning"], to: "planning", next: "build.dispatch", budget: "tickets" }],
  ["build.dispatch", { from: ["planning"], to: "building", next: "verify.record" }],
  [
    "review.full",
    { from: ["verifying", "repairing"], to: "reviewing", next: "review.readiness", budget: "review_rounds" },
  ],
  ["review.readiness", { from: ["reviewing"], to: "ready-to-ship", next: "ship.prepare" }],
  ["ship.prepare", { from: ["ready-to-ship"], to: "ready-to-ship", next: "pr-open" }],
]);
const LIMIT_NAME = new Map([
  ["alignment_questions", "alignment-questions"],
  ["tickets", "tickets"],
  ["review_rounds", "review-rounds"],
]);
/** The charter, decision and run-ledger schemas the runner validates against, with the one they reference. */
const RUNNER_SCHEMA_IDS = ["common", "charter", "decision", "run-ledger"] as const;
const HASH = /^sha256:[a-f0-9]{64}$/;
const REVISION = /^[a-f0-9]{40}([a-f0-9]{24})?$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const EVENT_KEY = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const PRIORITY_QUESTION_MS = 600_000;
const HUMAN_REFUSAL = "no";
const HUMAN_RETRY = "retry";

function noGitReason(issues: readonly Issue[]): string | undefined {
  return issues.find((issue) => issue.rule === "kb.git-unavailable")?.message;
}

function unavailableRecord(reason: string | undefined): string {
  return `the authoritative project record is unavailable; missing project cannot turn this run off${reason === undefined ? "" : `: ${reason}`}`;
}

function isJsonText(value: unknown): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function isDesignReportBytes(bytes: Buffer): boolean {
  try {
    return isDesignReport(JSON.parse(bytes.toString()));
  } catch {
    return false;
  }
}
const EFFECTS = new Set([
  "remote-push",
  "pr-open",
  "pr-comment",
  "pr-thread-resolve",
  "kb-publish",
  "tracker-write",
  "local-commit",
  "branch-create",
]);
const EFFECT_ACTION = new Map([
  ["remote-push", "push-branch"],
  ["pr-open", "open-pr"],
  ["pr-comment", "reply-pr-comment"],
  ["pr-thread-resolve", "resolve-pr-thread"],
  ["kb-publish", "publish-lesson"],
  ["tracker-write", "approve-ticket"],
  ["local-commit", "local-commit"],
  ["branch-create", "local-commit"],
]);
const STOPPED = new Set(["needs-input", "cap-reached", "failed", "cancelled", "complete"]);
const TERMINAL = new Set(["cap-reached", "failed", "cancelled", "complete"]);
function isProgressKind(kind: string): kind is Delegate["progress"][number]["kind"] {
  return kind === "commit" || kind === "push" || kind === "pr" || kind === "check" || kind === "store-report";
}
const RUNTIME_SCRATCH_DIRS = [".omc", ".omx"] as const;
const ACTION_FOR = new Map([
  ["spec-approval", "approve-spec"],
  ["ticket-approval", "approve-ticket"],
  ["build-go", "start-implementation-ticket"],
  ["finding-adjudication", "adjudicate-finding"],
  ["ship-pr", "open-pr"],
]);
type DecisionDocument = { schema: string; id: string; checkpoint: string };

function inside(path: string, root: string): boolean {
  return relativeInsideRoot(relative(root, path));
}

function canonicalFuturePath(path: string): string {
  let existing = resolve(path);
  const missing: string[] = [];
  while (!existsSync(existing)) {
    missing.unshift(basename(existing));
    existing = dirname(existing);
  }
  return join(realpathSync(existing), ...missing);
}

function digest(bytes: Buffer): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** A card as `prepare` freezes it: judgments and the veto arrive only through their own operations. */
function unjudged(card: CardInput): Card {
  const frozen: Card = { ...card, judgments: [] };
  delete frozen.veto;
  return frozen;
}

function approved(decision: Decision): boolean {
  const choice = decision.answer?.choice ?? decision.card.judgments[0]?.choice;
  return (
    decision.result.status === "complete" &&
    choice === decision.card.approve &&
    choice !== HUMAN_REFUSAL &&
    choice !== HUMAN_RETRY
  );
}

function optionsFor(card: Card) {
  const options = card.options.map((option) => ({
    id: option,
    summary:
      option === HUMAN_REFUSAL
        ? `${option} (refuses ${card.operation})`
        : option === card.approve
          ? `${option} (approves ${card.operation})`
          : option === HUMAN_RETRY
            ? `${option} (reopens ${card.operation})`
            : `${option} (does not approve ${card.operation})`,
  }));
  if (!card.options.includes(HUMAN_REFUSAL))
    options.push({ id: HUMAN_REFUSAL, summary: `${HUMAN_REFUSAL} (refuses ${card.operation})` });
  return options;
}

/** The refusal for a card id the run does not have, naming the cards it does. */
function unknownCard(run: Run, cardId: string): string {
  return unknownSelector("checkpoint card", cardId, Object.keys(run.cards));
}

function charterDigest(charter: Charter): string {
  const blanked = structuredClone(charter);
  blanked.immutability.hash = "";
  return artifactHash(blanked);
}

export class Runner {
  readonly stateDir: string;
  readonly workerRoot: string;
  private readonly kitRoot: string;
  private readonly covers: Map<string, { authority: string; covers: string }>;
  private readonly decisionSchema: ValidateFunction<object>;
  private readonly ledgerSchema: ValidateFunction<RunLedger>;
  private readonly runSchema: ValidateFunction<Run>;
  private readonly validateCharter: ValidateFunction<Charter>;
  private readonly enforceSnapshot: boolean;
  private readonly sharedGitDir: string | null;
  private readonly gitContext: RunnerGitContext;
  private readonly evidenceStore: PrivateFileEvidenceStore;

  constructor(stateDir: string, workerRoot: string, kitRoot: string, enforceSnapshot = false) {
    const requestedStateDir = canonicalFuturePath(stateDir);
    this.workerRoot = realpathSync(workerRoot);
    this.kitRoot = realpathSync(kitRoot);
    if (inside(this.kitRoot, this.workerRoot)) throw new Error("runner bundle is worker-writable");
    this.enforceSnapshot = enforceSnapshot;
    if (inside(requestedStateDir, this.workerRoot)) throw new Error("runner state is worker-writable");
    const gitContext = resolveRunnerGit(this.workerRoot);
    const commonDir = runnerGit(gitContext, this.workerRoot, ["rev-parse", "--git-common-dir"]);
    this.sharedGitDir =
      commonDir.code === 0
        ? realpathSync(isAbsolute(commonDir.text) ? commonDir.text : join(this.workerRoot, commonDir.text))
        : null;
    if (this.sharedGitDir !== null && inside(this.kitRoot, this.sharedGitDir))
      throw new Error("runner bundle cannot use the shared git common directory");
    if (this.sharedGitDir !== null && inside(requestedStateDir, this.sharedGitDir))
      throw new Error("runner state cannot use the shared git common directory");
    mkdirSync(requestedStateDir, { recursive: true, mode: 0o700 });
    this.stateDir = realpathSync(requestedStateDir);
    if (inside(this.stateDir, this.workerRoot)) throw new Error("runner state resolves into worker root");
    if (this.sharedGitDir !== null && inside(this.stateDir, this.sharedGitDir))
      throw new Error("runner state resolves into the shared git common directory");
    this.gitContext = { ...gitContext, home: this.stateDir };
    this.evidenceStore = new PrivateFileEvidenceStore(this.stateDir);
    // Only the runner's schemas and what they reference: the whole tree cost the service most of its startup.
    const schemas = compileSchemas(kitRoot, RUNNER_SCHEMA_IDS);
    if (schemas.issues.some((issue) => issue.severity === "error"))
      throw new Error("runner cannot compile charter schema");
    const charterSchema = schemas.ajv.getSchema<Charter>("https://agent-kit.local/schemas/charter.schema.json");
    const decisionSchema = schemas.ajv.getSchema<object>("https://agent-kit.local/schemas/decision.schema.json");
    const ledgerSchema = schemas.ajv.getSchema<RunLedger>("https://agent-kit.local/schemas/run-ledger.schema.json");
    if (charterSchema === undefined || decisionSchema === undefined || ledgerSchema === undefined)
      throw new Error("runner cannot compile ledger schemas");
    this.validateCharter = charterSchema;
    this.decisionSchema = decisionSchema;
    this.ledgerSchema = ledgerSchema;
    this.runSchema = schemas.ajv.compile<Run>({
      type: "object",
      required: [
        "id",
        "charter_path",
        "charter_hash",
        "charter",
        "start_authority",
        "implementer",
        "excluded_actors",
        "revision",
        "diff_hash",
        "created_at",
        "run_state",
        "next_permitted_action",
        "cards",
        "evidence",
        "decisions",
        "budget_consumption",
        "effects",
        "events",
        "open_escalation",
      ],
      properties: {
        id: { type: "string" },
        charter_path: { type: "string" },
        charter_hash: { type: "string" },
        charter: { $ref: "https://agent-kit.local/schemas/charter.schema.json" },
        start_authority: { type: "object", required: ["kind", "grant"] },
        implementer: { type: "string" },
        excluded_actors: { type: "array", items: { type: "string" } },
        task: {
          type: "object",
          required: ["id", "source"],
          properties: { id: { type: "string", minLength: 1 }, source: { enum: ["stable", "legacy"] } },
        },
        revision: { type: "string" },
        diff_hash: { type: "string" },
        created_at: { type: "string" },
        run_state: { type: "string" },
        next_permitted_action: { type: ["string", "null"] },
        cards: { type: "object" },
        evidence: { type: "object" },
        decisions: { type: "array" },
        budget_consumption: { type: "object" },
        effects: { type: "object" },
        events: { type: "object" },
        delegates: { type: "object" },
        procedure: { type: "object", required: ["bundle_version", "hash"] },
        verified_base_revision: { type: "string" },
        verdict: { type: "object", required: ["head_revision", "patch_id", "verified_base_revision"] },
        open_escalation: { type: ["object", "null"] },
        cancellation: {
          type: "object",
          required: ["by", "rationale", "at"],
          properties: { by: { type: "string" }, rationale: { type: "string" }, at: { type: "string" } },
        },
        behavior: { type: "object" },
        isolation_observation: {
          type: "object",
          required: ["kind", "reason"],
          properties: { kind: { const: "darwin-unisolated" }, reason: { type: "string" } },
        },
        audit_adapter_failure: {
          type: "object",
          required: ["started_at", "real_started_at"],
          properties: { started_at: { type: "number" }, real_started_at: { type: "number" } },
        },
        audit_tick_halted: { const: true },
      },
    });
    const policySchema = schemas.ajv.compile<InvocationPolicy>({
      type: "object",
      required: ["operations"],
      properties: {
        operations: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "authority"],
            properties: {
              id: { type: "string" },
              authority: { type: "string" },
              grant: { type: "object", required: ["covers"], properties: { covers: { type: "string" } } },
            },
          },
        },
      },
    });
    const policyValue: unknown = parseYaml(readFileSync(join(kitRoot, "policies", "invocation.yaml"), "utf8"));
    if (!policySchema(policyValue)) throw new Error("runner cannot parse invocation policy");
    this.covers = new Map();
    for (const operation of policyValue.operations) {
      if (operation.grant === undefined) continue;
      this.covers.set(operation.id, { authority: operation.authority, covers: operation.grant.covers });
    }
    this.covers.set("build.dispatch", { authority: "delegated-grant", covers: "build-go" });
  }

  private path(id: string): string {
    if (!ID.test(id)) throw new Error("invalid run id");
    return join(this.stateDir, `${id}.json`);
  }

  assertPrivatePath(path: string): void {
    const canonical = canonicalFuturePath(path);
    if (inside(canonical, this.workerRoot)) throw new Error("path is inside the worker root");
    if (this.sharedGitDir !== null && inside(canonical, this.sharedGitDir))
      throw new Error("path is inside the shared git common directory");
  }

  private observedSnapshot(): Snapshot | null {
    if (!this.enforceSnapshot) return null;
    const snapshot = takeRunnerSnapshot(this.gitContext, this.workerRoot, RUNTIME_SCRATCH_DIRS);
    if (snapshot instanceof Object) return snapshot;
    throw new Error(`runner cannot observe worker revision: ${snapshot}`);
  }

  private current(run: Run): boolean {
    const observed = this.observedSnapshot();
    return observed === null || (observed.revision === run.revision && observed.diff_hash === run.diff_hash);
  }

  private governingProcedure(): ProcedureIdentity {
    // Cursor's bundle keeps bin/ak, skills and policies under `.cursor/`, the kit root, and ships its
    // manifest beside that directory (`relocateForHost`), so only there is the manifest a sibling.
    const cursorManifest =
      basename(this.kitRoot) === ".cursor" ? [join(this.kitRoot, "..", ".cursor-plugin/plugin.json")] : [];
    const manifestPath = [
      "package.json",
      ".codex-plugin/plugin.json",
      ".claude-plugin/plugin.json",
      ".kimi-plugin/plugin.json",
      ".factory-plugin/plugin.json",
    ]
      .map((path) => join(this.kitRoot, path))
      .concat(cursorManifest)
      .find((path) => existsSync(path));
    if (manifestPath === undefined) throw new Error("recorded bundle version is unavailable");
    // The Cursor manifest is read at the canonical path its check approved, so nothing resolves it twice.
    const readPath = cursorManifest.includes(manifestPath) ? this.trustInstalledManifest(manifestPath) : manifestPath;
    const manifest: unknown = JSON.parse(readFileSync(readPath, "utf8"));
    if (!isVersionManifest(manifest)) throw new Error("recorded bundle version is invalid");
    const files = ["skills/autopilot/SKILL.md", "skills/autopilot/references/checkpoints.md"];
    const bytes = files.map((file) => `${file}\0${readFileSync(join(this.kitRoot, file), "utf8")}`).join("\0");
    return { bundle_version: manifest.version, hash: `sha256:${sha256Hex(bytes)}` };
  }

  /**
   * The Cursor manifest is the one version source outside the kit root, so it gets the kit root's
   * checks: its canonical path is not worker-writable, not in the shared git directory, and inside the
   * installation that holds the kit root. It returns that canonical path, which is the one to read.
   */
  private trustInstalledManifest(path: string): string {
    const real = realpathSync(path);
    if (inside(real, this.workerRoot)) throw new Error("runner bundle manifest is worker-writable");
    if (this.sharedGitDir !== null && inside(real, this.sharedGitDir))
      throw new Error("runner bundle manifest cannot use the shared git common directory");
    if (!inside(real, dirname(this.kitRoot)))
      throw new Error("runner bundle manifest is outside the bundle installation");
    return real;
  }

  private load(id: string): Run {
    const runValue: unknown = JSON.parse(readFileSync(this.path(id), "utf8"));
    if (!this.runSchema(runValue)) throw new Error(`runner state is invalid: ${JSON.stringify(this.runSchema.errors)}`);
    const run = runValue;
    if (run.behavior !== undefined) {
      const raw: unknown = run.behavior;
      const binding = asJson(raw) ? parseBehaviorBinding(raw) : undefined;
      if (binding === undefined) throw new Error("behavior policy snapshot is incomplete");
      if (binding.run_id !== run.id) throw new Error("behavior policy snapshot is for a different run");
    }
    if (run.run_state === "cancelled") return run;
    const charterValue: unknown = JSON.parse(readFileSync(run.charter_path, "utf8"));
    if (!this.validateCharter(charterValue)) throw new Error("charter no longer validates");
    const charter = charterValue;
    if (charterDigest(charter) !== run.charter_hash || JSON.stringify(charter) !== JSON.stringify(run.charter))
      throw new Error("charter changed; this run cannot resume");
    return run;
  }

  private save(run: Run): void {
    const entries = run.decisions.map((decision) => {
      const doc = this.decisionArtifact(run, decision);
      if (!this.decisionSchema(doc))
        throw new Error(`runner decision artifact invalid: ${JSON.stringify(this.decisionSchema.errors)}`);
      this.atomic(join(this.stateDir, `${run.id}-${decision.card.id}.decision.json`), doc);
      const outcome: "ruling" | "escalation" =
        (decision.answer?.refusal ?? decision.result).status === "complete" ? "ruling" : "escalation";
      const entry = {
        checkpoint: this.covers.get(decision.card.operation)?.covers ?? "align-answer",
        decision: { id: decision.card.id, schema: "decision", hash: artifactHash(doc) },
        outcome,
        ruling: {
          what: decision.card.judgments[0]?.choice ?? "unavailable",
          why: "Independent seats agreed under a validated grant",
          cost_if_wrong: "The approved artifact would need correction",
        },
        answered: decision.answer !== undefined,
      };
      if (outcome === "ruling")
        return { checkpoint: entry.checkpoint, decision: entry.decision, outcome: entry.outcome, ruling: entry.ruling };
      const answer = decision.answer;
      const escalation: Omit<typeof entry, "ruling"> & {
        answer?: Pick<NonNullable<typeof answer>, "choice" | "by" | "rationale" | "at">;
      } = {
        checkpoint: entry.checkpoint,
        decision: entry.decision,
        outcome: entry.outcome,
        answered: entry.answered,
      };
      if (answer !== undefined)
        escalation.answer = { choice: answer.choice, by: answer.by, rationale: answer.rationale, at: answer.at };
      return escalation;
    });
    const ledger = {
      schema: "run-ledger" as const,
      schema_version: 1,
      id: `${run.id}-ledger`,
      project: run.charter.project,
      run_id: run.id,
      created_by: { role: "runner" },
      inputs: [{ id: run.charter.id, hash: run.charter_hash }],
      source_revision: {
        repo: run.charter.repos[0]?.repo ?? "unavailable",
        revision: run.revision,
        diff_hash: run.diff_hash,
      },
      created_at: run.created_at,
      status: run.run_state,
      cancellation: run.cancellation ?? null,
      charter: { hash: run.charter_hash },
      entries,
    };
    if (!this.ledgerSchema(ledger))
      throw new Error(`runner ledger invalid: ${JSON.stringify(this.ledgerSchema.errors)}`);
    this.atomic(join(this.stateDir, `${run.id}.ledger.json`), ledger);
    const target = this.path(run.id);
    this.atomic(target, run);
  }

  private atomic(target: string, value: Run | RunLedger | DecisionDocument): void {
    const partial = `${target}.partial-${process.pid}`;
    writeFileSync(partial, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(partial, target);
  }

  private seatsIndependent(run: Run, card: Card): boolean {
    const seats = run.charter.supervisors.seats.map((s) => s.id);
    return (
      card.judgments.length === 2 &&
      new Set(card.judgments.map((j) => j.seat)).size === 2 &&
      new Set(card.judgments.map((j) => j.dispatch)).size === 2 &&
      !card.judgments.some((j, i) => card.judgments.slice(i + 1).some((k) => sharesLineage(j, k))) &&
      card.judgments.every(
        (j) =>
          seats.includes(j.seat) &&
          ID.test(j.dispatch) &&
          j.lineage.includes(j.actor) &&
          !run.excluded_actors.some((excluded) => j.actor === excluded || j.lineage.includes(excluded)) &&
          j.input_dispatches.length === 0,
      )
    );
  }

  private decisionArtifact(run: Run, decision: Decision) {
    const { card, at } = decision;
    const result = decision.answer?.refusal ?? decision.result;
    const charterSeats = run.charter.supervisors.seats;
    const evidence = card.evidence.flatMap((id) => {
      const found = run.evidence[id];
      return found === undefined ? [] : [{ ref: id, kind: "receipt", hash: found.hash }];
    });
    const charterPermits =
      this.covers.get(card.operation)?.covers === card.grant.covers && card.grant.charter_hash === run.charter_hash;
    const declaredCheckpoint = this.covers.get(card.operation)?.covers ?? "align-answer";
    const checkpointInCharter = run.charter.checkpoints.includes(declaredCheckpoint);
    const evidencePresent = evidence.length === card.evidence.length && card.evidence.length > 0;
    const seatsIndependent =
      this.seatsIndependent(run, card) && result.escalation?.charter_rule !== "runner:seat-independence";
    const checks = {
      charter_permits: charterPermits,
      required_evidence_present: evidencePresent,
      seats_independent: seatsIndependent,
      checkpoint_in_charter: checkpointInCharter,
    };
    const failedChecks = Object.entries(checks)
      .filter(([, value]) => !value)
      .map(([key]) => key);
    const decided = result.status === "complete";
    const escalation = result.escalation ?? {
      need: "Runner cap was reached",
      options: optionsFor(card),
      tried: [{ ref: card.evidence[0] ?? run.charter_hash, kind: "receipt" as const }],
      default: HUMAN_REFUSAL,
      charter_rule: `runner:budget/${result.cap?.limit ?? "unknown"}`,
      blocked: [card.id],
      operation: card.operation,
      approve: card.approve,
    };
    const document = {
      schema: "decision",
      schema_version: 1,
      id: card.id,
      project: run.charter.project,
      run_id: run.id,
      created_by: { role: "runner" },
      inputs: [{ id: run.charter.id, hash: run.charter_hash }],
      source_revision: {
        repo: run.charter.repos[0]?.repo ?? "unavailable",
        revision: decision.revision,
        diff_hash: decision.diff_hash,
      },
      created_at: at,
      status: decided ? "ruled" : "blocked",
      checkpoint: declaredCheckpoint,
      question: card.question,
      options: card.options.map((option) => ({ id: option, summary: option })),
      evidence,
      required_evidence: card.evidence,
      affected_artifacts: [{ id: `${card.id}-subject`, hash: card.artifact_hash }],
      charter: { hash: run.charter_hash, rule: `charter:checkpoints/${declaredCheckpoint}`, grant: card.grant },
      seats: charterSeats.map((seat) => ({
        id: seat.id,
        filled_by: seat.filled_by,
        independent: true,
        may_implement: false,
      })),
      judgments:
        card.judgments.length === 0
          ? undefined
          : card.judgments.map((j) => ({
              seat: j.seat,
              by: j.actor,
              choice: j.choice,
              rationale: j.rationale,
              unresolved_assumptions: [],
              escalate: false,
              saw_other_judgment: false,
            })),
      agreement: card.judgments.length === 2 && card.judgments[0]?.choice === card.judgments[1]?.choice,
      authority_check: {
        deterministic: true,
        ...checks,
        both_judgments_returned: card.judgments.length === 2,
        result: failedChecks.length === 0 ? "pass" : "fail",
        failed_checks: failedChecks.length === 0 ? undefined : failedChecks,
      },
      ruling: {
        outcome: decided ? "decided" : "blocked",
        chosen_option: decided ? card.judgments[0]?.choice : null,
        at,
        recorded_by: "runner",
        note: result.status,
      },
      grants_issued: decided && card.judgments[0]?.choice === card.approve ? [card.grant] : [],
      escalation: decided ? undefined : escalation,
      result,
    };
    return document;
  }

  ledger(id: string): RunLedger {
    // The restart record is authoritative if a crash interrupted a multi-file artifact write.
    this.save(this.load(id));
    const value: unknown = JSON.parse(readFileSync(join(this.stateDir, `${id}.ledger.json`), "utf8"));
    if (!this.ledgerSchema(value)) throw new Error("runner ledger no longer validates");
    return value;
  }

  packet(id: string, cardId: string) {
    const run = this.load(id);
    const card = run.cards[cardId];
    if (card === undefined) throw new Error(unknownCard(run, cardId));
    return {
      run: run.id,
      charter_hash: run.charter_hash,
      revision: run.revision,
      diff_hash: run.diff_hash,
      card: {
        id: card.id,
        operation: card.operation,
        question: card.question,
        options: card.options,
        approve: card.approve,
        artifact_hash: card.artifact_hash,
        evidence: card.evidence.map((evidenceId) => ({ id: evidenceId, hash: run.evidence[evidenceId]?.hash ?? null })),
      },
    };
  }

  start(
    id: string,
    charterPath: string,
    implementer: string,
    revision: string,
    standingGrant: StandingGrant,
    excludedActors: string[] = [],
    task?: TaskIdentity,
  ): Run {
    if (!REVISION.test(revision)) throw new Error("revision must be a full version-control object id");
    const observed = this.observedSnapshot();
    if (observed !== null && observed.revision !== revision)
      throw new Error("start revision differs from worker checkout");
    const source = realpathSync(charterPath);
    this.assertPrivatePath(source);
    const charterValue: unknown = JSON.parse(readFileSync(source, "utf8"));
    if (!this.validateCharter(charterValue))
      throw new Error(`invalid charter: ${JSON.stringify(this.validateCharter.errors)}`);
    const charter = charterValue;
    const hash = charterDigest(charter);
    if (!asJsonObject(charter)) throw new Error("charter is not an object");
    const allowed = charterAllowsProtectedStart(charter, hash, {
      charterPath: source,
      runId: id,
      standingGrant,
    });
    if (!allowed.ok) throw new Error(allowed.reason);
    try {
      this.load(id);
      throw new Error("run already exists");
    } catch (cause) {
      if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) throw cause;
    }
    const createdAt = new Date().toISOString();
    const gitFn = this.kbGit();
    const bindingRevision = this.bindingBaseRevision(charter, revision);
    const ticketSource = asJsonObject(charter) && asJsonObject(charter.work_source) ? charter.work_source : undefined;
    const ticketCharter = ticketSource !== undefined && ticketSource.kind === "ticket";
    if (ticketSource !== undefined && ticketSource.kind === "ticket" && bindingRevision !== null) {
      const tip = this.charterBaseCommit(charter);
      if (tip !== undefined) {
        if (this.hasCommittedBinding(tip, gitFn) && !this.hasCommittedBinding(bindingRevision, gitFn))
          throw new Error("the charter base tip has a knowledgebase binding the merge-base does not");
        const ref = asJsonObject(ticketSource.ref) ? ticketSource.ref : undefined;
        const ticketId = ref !== undefined && isJsonText(ref.id) ? ref.id : undefined;
        if (ticketId !== undefined && this.tipRecordsDiverge(charter.project.id, ticketId, tip, bindingRevision, gitFn))
          throw new Error("the charter base tip has a knowledgebase record the merge-base does not");
      }
    }
    const work = bindingRevision === null ? undefined : this.tryWorkTicket(charter, bindingRevision, gitFn);
    const looked =
      bindingRevision === null
        ? { lookup: "unbound" as const }
        : this.projectLookup(charter.project.id, bindingRevision, gitFn, !ticketCharter);
    const behavior = this.bindBehavior(id, charter, hash, createdAt, work, looked);
    const run: Run = {
      id,
      charter_path: source,
      charter_hash: hash,
      charter,
      start_authority: { kind: "standing-grant", grant: standingGrant },
      implementer,
      excluded_actors: [...new Set([implementer, ...excludedActors])],
      revision,
      diff_hash: observed?.diff_hash ?? `sha256:${sha256Hex("")}`,
      created_at: createdAt,
      run_state: "created",
      next_permitted_action: "align.run",
      cards: {},
      evidence: {},
      decisions: [],
      budget_consumption: {},
      effects: {},
      events: {},
      delegates: {},
      procedure: this.governingProcedure(),
      open_escalation: null,
      behavior: behavior.binding,
    };
    if (behavior.observation !== undefined) run.isolation_observation = behavior.observation;
    if (task !== undefined) run.task = task;
    this.save(run);
    this.persistBehaviorEvidence(run, work);
    return run;
  }

  /** Isolated git for start-time reads at an explicit revision. Ignores refs/replace and grafts. */
  private kbGit(): GitFn {
    return (root, args, input) => {
      const result = runnerGit(this.gitContext, root, args, input === undefined ? undefined : Buffer.from(input));
      return {
        status: result.code,
        stdout: new TextDecoder().decode(result.stdout),
        stderr: result.stderr,
      };
    };
  }

  /**
   * Charter base commit for start, verify and verdict checks, resolved as
   * `refs/remotes/origin/<branch>` then `refs/heads/<branch>`.
   * The merge-base trusts the base ref, so it rests on host write isolation of
   * `.git`. A worker that can move those refs can make the merge-base equal the
   * start revision. Pinning a base SHA is a captain follow-up.
   * An uncomputable merge-base, a missing base branch, or an unresolvable base
   * ref is refused when the charter cites a ticket. Otherwise start is allowed
   * as unbound and the working `ak.kb.yaml` is not read.
   */
  private charterBaseCommit(charter: Charter): string | undefined {
    const branch = charter.repos[0]?.base_branch;
    if (branch === undefined || branch === "") return undefined;
    const origin = runnerGit(this.gitContext, this.workerRoot, [
      "rev-parse",
      "--verify",
      `refs/remotes/origin/${branch}^{commit}`,
    ]);
    if (origin.code === 0 && origin.text !== "") return origin.text;
    const local = runnerGit(this.gitContext, this.workerRoot, [
      "rev-parse",
      "--verify",
      `refs/heads/${branch}^{commit}`,
    ]);
    if (local.code === 0 && local.text !== "") return local.text;
    return undefined;
  }

  private verdictBase(run: Run): string {
    const base = this.charterBaseCommit(run.charter);
    if (base === undefined) throw new Error("cannot resolve charter verdict base branch");
    return base;
  }

  private hasCommittedBinding(revision: string, gitFn: GitFn): boolean {
    const projectRoot = findKbProjectRoot(this.workerRoot, revision, gitFn);
    const loaded = loadKbBinding(projectRoot, revision, gitFn, false);
    const bindingError = loaded.issues.find((issue) => issue.severity === "error");
    if (bindingError !== undefined) throw new Error(bindingError.message);
    return loaded.binding !== null;
  }

  /** Committed project and ticket at `revision`. Missing KB, project or ticket is absent, not a throw. */
  private committedKbView(projectId: string, ticketId: string, revision: string, gitFn: GitFn) {
    const none: FrozenBehaviorCheck[] = [];
    const projectRoot = findKbProjectRoot(this.workerRoot, revision, gitFn);
    const resolved = resolveKnowledgebase(projectRoot, registryPath(), revision, gitFn);
    const noGit = noGitReason(resolved.issues);
    if (noGit !== undefined) throw new Error(unavailableRecord(noGit));
    if (resolved.resolved === null) return { mode: "absent", project: false, ticket: false, required_checks: none };
    const published = lookupPublishedProject(resolved.resolved, projectId, { revision, git: gitFn });
    const project = published.status === "found";
    const reviewed = project ? reviewMode(published.project) : "absent";
    const mode = reviewed === "on" || reviewed === "shadow" || reviewed === "off" ? reviewed : "absent";
    const looked = lookupCommittedArtifact(resolved.resolved, ticketId, {
      schema: "ticket",
      revision,
      git: gitFn,
    });
    const ticket = looked.status === "found";
    return {
      mode,
      project,
      ticket,
      required_checks: ticket
        ? this.frozenRequiredChecks(looked.artifact, project ? published.project : undefined)
        : none,
    };
  }

  /**
   * Checks bindBehaviorPolicy would freeze for this ticket at the committed
   * project. A bind failure at mode `on` is unknown, not an empty freeze.
   * Off and shadow still map a bind failure to an empty list.
   */
  private frozenRequiredChecks(ticket: JsonObject, project: JsonObject | undefined): FrozenBehaviorCheck[] | "unknown" {
    const bound = bindBehaviorPolicy({
      runId: "floor",
      ticket,
      ticketHash: `sha256:${"0".repeat(64)}`,
      project,
      lookup: project === undefined ? "absent" : "resolved",
      capturedAt: "1970-01-01T00:00:00Z",
      defaultStructured: true,
    });
    if (bound.ok) return bound.binding.required_checks;
    return reviewMode(project) === "on" ? "unknown" : [];
  }

  /**
   * True when the charter base tip's committed project mode is `on` and the
   * merge-base's is not, or when the tip has the project or ticket and the
   * merge-base does not, or when a required check frozen from the tip ticket
   * is absent from the merge-base freeze, or when the tip freeze is unknown.
   */
  private tipRecordsDiverge(
    projectId: string,
    ticketId: string,
    tip: string,
    mergeBase: string,
    gitFn: GitFn,
  ): boolean {
    const atTip = this.committedKbView(projectId, ticketId, tip, gitFn);
    const atBase = this.committedKbView(projectId, ticketId, mergeBase, gitFn);
    if (atTip.required_checks === "unknown") return true;
    const baseList = atBase.required_checks === "unknown" ? [] : atBase.required_checks;
    const baseChecks = new Set(baseList.map((check) => canonicalJson(check)));
    return (
      (atTip.mode === "on" && atBase.mode !== "on") ||
      (atTip.project && !atBase.project) ||
      (atTip.ticket && !atBase.ticket) ||
      atTip.required_checks.some((check) => !baseChecks.has(canonicalJson(check)))
    );
  }

  private bindingBaseRevision(charter: Charter, revision: string): string | null {
    const raw: unknown = charter;
    const source = asJsonObject(raw) && asJsonObject(raw.work_source) ? raw.work_source : undefined;
    const needed = source !== undefined && source.kind === "ticket";
    const branch = charter.repos[0]?.base_branch;
    if (branch === undefined || branch === "") {
      if (needed) throw new Error("charter names no base branch for the knowledgebase binding");
      return null;
    }
    const base = this.charterBaseCommit(charter);
    if (base === undefined) {
      if (needed) throw new Error(`cannot resolve charter base branch ${branch}`);
      return null;
    }
    const mergeBase = runnerGit(this.gitContext, this.workerRoot, ["merge-base", revision, base]);
    if (mergeBase.code !== 0 || mergeBase.text.trim() === "") {
      if (needed) throw new Error("cannot compute merge-base of the start revision and the charter base branch");
      return null;
    }
    return mergeBase.text.trim();
  }

  private persistBehaviorEvidence(run: Run, work: ReturnType<Runner["tryWorkTicket"]>): void {
    if (run.behavior === undefined) return;
    if (work === undefined) return;
    const ticketId = isJsonText(work.ticket.id) ? work.ticket.id : undefined;
    if (ticketId === undefined) throw new Error("approved ticket is unnamed");
    const ticketBytes = new TextEncoder().encode(
      canonicalJson(Object.fromEntries(Object.entries(work.ticket).filter(([key]) => key !== "approvals"))),
    );
    persistFrozenRun(
      join(this.stateDir, "evidence"),
      {
        run_id: run.id,
        ticket: { id: ticketId, hash: work.hash },
        opened_at: run.created_at,
        branch: run.id,
        base: run.revision,
        task: run.task,
        schema_version: RUN_SCHEMA_VERSION,
        behavior: run.behavior,
        isolation_observation: run.isolation_observation,
      },
      ticketBytes,
    );
  }

  private tryWorkTicket(charter: Charter, revision: string | undefined, gitFn: GitFn) {
    if (!asJsonObject(charter)) throw new Error("charter is not an object");
    const source = charter.work_source;
    if (!asJsonObject(source) || source.kind !== "ticket") return undefined;
    return this.loadTicket(charter, revision, gitFn);
  }

  private loadTicket(charter: Charter, revision: string | undefined, gitFn: GitFn) {
    if (!asJsonObject(charter)) throw new Error("charter is not an object");
    const source = charter.work_source;
    if (!asJsonObject(source) || source.kind !== "ticket") throw new Error("run work source is not an approved ticket");
    const ref = source.ref;
    if (!asJsonObject(ref)) throw new Error("approved ticket is unnamed");
    const ticketId = isJsonText(ref.id) ? ref.id : undefined;
    const expected = isJsonText(ref.hash) ? ref.hash : undefined;
    if (ticketId === undefined) throw new Error("approved ticket is unnamed");
    const path = join(this.stateDir, `${ticketId}.json`);
    if (existsSync(path)) {
      this.assertPrivatePath(path);
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        throw new Error("approved ticket is malformed");
      }
      if (!asJsonObject(parsed) || parsed.schema !== "ticket" || parsed.id !== ticketId)
        throw new Error("approved ticket is malformed");
      const hash = artifactHash(parsed);
      if (expected !== undefined && expected !== hash)
        throw new Error("approved ticket does not match the charter work source");
      return { ticket: parsed, hash };
    }
    return this.loadCommittedTicket(ticketId, expected, revision, gitFn);
  }

  private loadCommittedTicket(
    ticketId: string,
    expected: string | undefined,
    revision: string | undefined,
    gitFn: GitFn,
  ) {
    const projectRoot = findKbProjectRoot(this.workerRoot, revision, gitFn);
    const loaded = loadKbBinding(projectRoot, revision, gitFn, false);
    if (loaded.binding === null) return undefined;
    const resolved = resolveKnowledgebase(projectRoot, registryPath(), revision, gitFn);
    if (resolved.resolved === null || resolved.state !== "available")
      throw new Error(unavailableRecord(noGitReason(resolved.issues)));
    const looked =
      expected === undefined
        ? lookupCommittedArtifact(resolved.resolved, ticketId, { schema: "ticket", revision, git: gitFn })
        : lookupCommittedArtifact(resolved.resolved, ticketId, {
            schema: "ticket",
            hash: expected,
            revision,
            git: gitFn,
          });
    if (looked.status === "unavailable") throw new Error(looked.reason);
    if (looked.status === "absent") return undefined;
    if (looked.artifact.schema !== "ticket" || looked.artifact.id !== ticketId)
      throw new Error("approved ticket is malformed");
    const hash = artifactHash(looked.artifact);
    if (expected !== undefined && expected !== hash)
      throw new Error("approved ticket does not match the charter work source");
    return { ticket: looked.artifact, hash };
  }

  private projectLookup(projectId: string, revision: string | undefined, gitFn: GitFn, workingFile = true) {
    const projectRoot = findKbProjectRoot(this.workerRoot, revision, gitFn);
    const loaded = loadKbBinding(projectRoot, revision, gitFn, workingFile);
    const bindingError = loaded.issues.find((issue) => issue.severity === "error");
    if (bindingError !== undefined) throw new Error(bindingError.message);
    if (loaded.binding === null) {
      const unbound = loaded.issues.length === 0 || loaded.issues.every((issue) => issue.rule === "kb.unbound");
      if (unbound) return { lookup: "unbound" as const };
      const first = loaded.issues[0];
      throw new Error(first === undefined ? "the knowledgebase binding is unusable" : first.message);
    }
    const resolved = resolveKnowledgebase(projectRoot, registryPath(), revision, gitFn);
    if (resolved.resolved === null || resolved.state !== "available")
      return { lookup: "unavailable" as const, reason: noGitReason(resolved.issues) };
    const published = lookupPublishedProject(resolved.resolved, projectId, { revision, git: gitFn });
    if (published.status === "unavailable") return { lookup: "unavailable" as const, reason: published.reason };
    if (published.status === "absent") return { lookup: "absent" as const };
    return {
      lookup: "resolved" as const,
      project: published.project,
      projectHash: projectHashOf(published.project),
    };
  }

  private bindBehavior(
    id: string,
    charter: Charter,
    charterHash: string,
    createdAt: string,
    work: ReturnType<Runner["tryWorkTicket"]>,
    looked: ReturnType<Runner["projectLookup"]>,
  ) {
    const raw: unknown = charter;
    const source = asJsonObject(raw) && asJsonObject(raw.work_source) ? raw.work_source : undefined;
    if (looked.lookup === "unavailable" && source !== undefined && source.kind === "ticket")
      throw new Error(unavailableRecord(looked.reason));
    let ticketResolution: "unresolved" | undefined;
    if (work === undefined && source !== undefined && source.kind === "ticket") {
      if (looked.lookup === "resolved" && reviewMode(looked.project) !== "off")
        throw new Error("approved ticket is absent from the runner store");
      const ref = asJsonObject(source.ref) ? source.ref : undefined;
      const ticketId = ref !== undefined && isJsonText(ref.id) ? ref.id : "unnamed";
      process.stderr.write(`Runner.start: ticket ${ticketId} is unresolved\n`);
      ticketResolution = "unresolved";
    }
    const bound = bindBehaviorPolicy({
      runId: id,
      ticket: work?.ticket ?? {},
      ticketHash: work?.hash ?? charterHash,
      project: looked.project,
      projectHash: looked.projectHash,
      lookup: looked.lookup,
      capturedAt: createdAt,
      ticketResolution,
      defaultStructured: true,
    });
    if (!bound.ok) throw new Error(bound.reason);
    const structured = bound.binding.required_checks.some((check) => check.structured_command !== undefined);
    const activation = structured ? protectedActivation(this.stateDir, this.workerRoot, bound.binding.mode) : undefined;
    if (activation?.ok === false) throw new Error(activation.reason);
    return { binding: bound.binding, observation: activation?.ok === true ? activation.observation : undefined };
  }

  status(id: string): Run {
    return this.load(id);
  }

  question(
    id: string,
    questionId: string,
    need: string,
    answer?: { text: string; source: string; ref: string },
    now = Date.now(),
  ) {
    const run = this.load(id);
    if ((STOPPED.has(run.run_state) && run.run_state !== "needs-input") || !ID.test(questionId) || !need.trim())
      throw new Error("priority question needs an active run, id and blocker text");
    const previous = run.priority_question;
    if (previous !== undefined && previous.id !== questionId && previous.answer === undefined)
      throw new Error("resolve the open priority question before replacing it");
    if (previous?.id === questionId && previous.need !== need) throw new Error("priority question changed");
    const question: NonNullable<Run["priority_question"]> =
      previous?.id === questionId ? previous : { id: questionId, need, started_at: new Date(now).toISOString() };
    const resolution = answer ?? question.answer;
    if (resolution !== undefined) {
      if (
        !["order", "code", "evidence"].includes(resolution.source) ||
        !resolution.text.trim() ||
        !resolution.ref.trim()
      )
        throw new Error("priority answer needs text and a reference to the order, code or authorized evidence");
      question.answer = resolution;
      run.priority_question = question;
      this.save(run);
      return { action: "continue", answer: resolution.text, evidence: resolution.ref };
    }
    run.priority_question = question;
    this.save(run);
    const deadline = Date.parse(question.started_at) + PRIORITY_QUESTION_MS;
    return { action: now >= deadline ? "blocked" : "investigate", need, deadline_at: new Date(deadline).toISOString() };
  }

  questionDeadline(id: string): number | null {
    const run = this.load(id);
    const question = run.priority_question;
    return run.run_state === "complete" ||
      run.run_state === "cancelled" ||
      question === undefined ||
      question.answer !== undefined
      ? null
      : Date.parse(question.started_at) + PRIORITY_QUESTION_MS;
  }

  emitQuestionBlocker(id: string, emit: (text: string) => void, now = Date.now()): void {
    const deadline = this.questionDeadline(id);
    const question = this.load(id).priority_question;
    if (deadline !== null && now >= deadline && question !== undefined) emit(question.need);
  }

  collect(id: string, evidenceId: string, sourcePath: string, revision: string, kind: string): Evidence {
    const run = this.load(id);
    if (STOPPED.has(run.run_state)) throw new Error("run is stopped; no new gate evidence can be collected");
    if (!ID.test(evidenceId)) throw new Error("invalid evidence id");
    const source = realpathSync(sourcePath);
    try {
      this.assertPrivatePath(source);
    } catch {
      throw new Error("worker-written evidence is not trusted");
    }
    if (revision !== run.revision || !this.current(run)) throw new Error("evidence is stale for current revision");
    const bytes = readFileSync(source);
    const ref = this.evidenceStore.put(id, evidenceId, bytes);
    const hash = digest(bytes);
    if (digest(this.evidenceStore.read(ref)) !== hash) throw new Error("evidence store read-back did not match");
    const evidence = { id: evidenceId, hash, revision, diff_hash: run.diff_hash, kind, ref };
    run.evidence[evidenceId] = evidence;
    this.save(run);
    return evidence;
  }

  revision(id: string, revision: string): Run {
    if (!REVISION.test(revision)) throw new Error("revision must be a full version-control object id");
    const run = this.load(id);
    if (STOPPED.has(run.run_state)) throw new Error("run is stopped; revision cannot advance");
    if (run.verdict !== undefined) cleanCommittedTree(this.gitContext, this.workerRoot);
    const observed = this.observedSnapshot();
    if (observed !== null && observed.revision !== revision) throw new Error("revision differs from worker checkout");
    const diffHash = observed?.diff_hash ?? run.diff_hash;
    const changed = run.revision !== revision || run.diff_hash !== diffHash;
    let reuse = false;
    const verdict = run.verdict;
    if (
      changed &&
      verdict !== undefined &&
      verdict.invalidated_by === undefined &&
      verdict.head_revision === run.revision &&
      run.run_state === "ready-to-ship"
    ) {
      const reason = this.verdictInvalidation(run, verdict, revision);
      if (reason === null || reason === "merge-conflict") {
        reuse = true;
        const oldRevision = run.revision;
        const oldDiff = run.diff_hash;
        for (const evidence of Object.values(run.evidence)) {
          if (evidence.revision === oldRevision && evidence.diff_hash === oldDiff) {
            evidence.revision = revision;
            evidence.diff_hash = diffHash;
          }
        }
        for (const decision of run.decisions) {
          if (decision.revision === oldRevision && decision.diff_hash === oldDiff) {
            decision.revision = revision;
            decision.diff_hash = diffHash;
          }
        }
        verdict.reused_from = oldRevision;
        verdict.head_revision = revision;
      }
      if (reason !== null) this.invalidate(run, verdict, reason);
    }
    run.revision = revision;
    run.diff_hash = diffHash;
    if (changed && !reuse && ["verifying", "reviewing", "ready-to-ship", "pr-open"].includes(run.run_state)) {
      run.run_state = "repairing";
      run.next_permitted_action = "verify.record";
    }
    this.save(run);
    return run;
  }

  bindVerdict(id: string) {
    const run = this.load(id);
    if (
      run.run_state !== "ready-to-ship" ||
      !this.current(run) ||
      !run.decisions.some((decision) => decision.card.operation === "review.full" && approved(decision)) ||
      !run.decisions.some((decision) => decision.card.operation === "review.readiness" && approved(decision))
    )
      throw new Error("a completed review round and current head are required before verdict binding");
    const baseRef = this.verdictBase(run);
    const verifiedBase = run.verified_base_revision;
    if (verifiedBase === undefined) throw new Error("verification recorded no trunk base");
    if (!cleanCommittedTree(this.gitContext, this.workerRoot))
      throw new Error("verdict needs a clean committed worktree");
    if (!mergeTreeClean(this.gitContext, this.workerRoot, baseRef, run.revision))
      throw new Error("merge-tree reports a conflict");
    const patchId = patchIdentity(this.gitContext, this.workerRoot, baseRef, run.revision);
    if (patchId === null) throw new Error("verdict needs a nonempty committed patch");
    run.verdict = { head_revision: run.revision, patch_id: patchId, verified_base_revision: verifiedBase };
    this.save(run);
    return run.verdict;
  }

  /** The one classification of a bound verdict against a head; revision() and ship both use it. */
  private verdictInvalidation(run: Run, verdict: PatchVerdict, head: string): VerdictInvalidation | null {
    const baseRef = this.verdictBase(run);
    const clean = cleanCommittedTree(this.gitContext, this.workerRoot);
    if ((clean ? patchIdentity(this.gitContext, this.workerRoot, baseRef, head) : null) !== verdict.patch_id)
      return "patch-changed";
    if (ciConfigDrift(this.gitContext, this.workerRoot, verdict.verified_base_revision, baseRef))
      return "ci-config-drift";
    return mergeTreeClean(this.gitContext, this.workerRoot, baseRef, head) ? null : "merge-conflict";
  }

  private invalidate(run: Run, verdict: PatchVerdict, reason: VerdictInvalidation): void {
    verdict.invalidated_by = reason;
    if (reason === "merge-conflict") return;
    run.run_state = "repairing";
    run.next_permitted_action = "verify.record";
  }

  private requireCurrentVerdict(run: Run): void {
    const verdict = run.verdict;
    if (verdict === undefined) {
      if (run.charter.audit_cadence_seconds === undefined) return;
      throw new Error("current patch verdict required before unattended ship");
    }
    if (verdict.invalidated_by === undefined && verdict.head_revision === run.revision) {
      const reason = this.verdictInvalidation(run, verdict, run.revision);
      if (reason === null) return;
      this.invalidate(run, verdict, reason);
      this.save(run);
      if (reason !== "merge-conflict") throw new Error(`verdict invalidated by ${reason}; verification is required`);
    }
    if (verdict.invalidated_by === "merge-conflict")
      throw new Error(
        `verdict invalidated by merge-conflict; rebase onto ${run.charter.repos[0]?.base_branch} is required`,
      );
    throw new Error("current patch verdict required before unattended ship");
  }

  private structuredCheckpointRefusal(run: Run): string | undefined {
    if (
      run.behavior?.mode !== "on" ||
      !run.behavior.required_checks.some((check) => check.structured_command !== undefined)
    )
      return undefined;
    return structuredShipEvidenceRefusal(join(this.stateDir, "evidence"), run.id, this.workerRoot);
  }

  syncRevision(id: string): Run {
    const observed = this.observedSnapshot();
    if (observed === null) throw new Error("runner checkout observation is unavailable");
    return this.revision(id, observed.revision);
  }

  recordOutput(id: string, evidenceId: string, output: Buffer, kind: string): Evidence {
    const run = this.load(id);
    if (STOPPED.has(run.run_state)) throw new Error("run is stopped; no new gate evidence can be recorded");
    if (!ID.test(evidenceId) || !this.current(run))
      throw new Error("runner output cannot be recorded for a stale snapshot");
    const hash = digest(output);
    const existing = run.evidence[evidenceId];
    if (existing !== undefined) {
      if (existing.hash !== hash || existing.revision !== run.revision || existing.diff_hash !== run.diff_hash)
        throw new Error("evidence id was reused for different output");
      return existing;
    }
    const ref = this.evidenceStore.put(id, evidenceId, output);
    if (digest(this.evidenceStore.read(ref)) !== hash) throw new Error("evidence store read-back did not match");
    const evidence = { id: evidenceId, hash, revision: run.revision, diff_hash: run.diff_hash, kind, ref };
    run.evidence[evidenceId] = evidence;
    this.save(run);
    return evidence;
  }

  prepare(id: string, card: CardInput): Card {
    const run = this.load(id);
    if (STOPPED.has(run.run_state)) throw new Error("run is stopped; no new checkpoint can be prepared");
    if (card.operation === "ship.prepare") this.requireCurrentVerdict(run);
    if (
      !ID.test(card.id) ||
      !HASH.test(card.artifact_hash) ||
      !card.question ||
      card.options.length < 2 ||
      card.options.length > 6 ||
      (card.options.length === 6 && !card.options.includes(HUMAN_REFUSAL)) ||
      card.options.some((option) => !ID.test(option)) ||
      new Set(card.options).size !== card.options.length ||
      !card.options.includes(card.approve) ||
      card.approve === HUMAN_REFUSAL ||
      card.approve === HUMAN_RETRY
    )
      throw new Error(
        "invalid checkpoint card: options must leave room for refusal and name a non-reserved approving option",
      );
    const existing = run.cards[card.id];
    if (existing !== undefined) {
      if (JSON.stringify(unjudged(existing)) !== JSON.stringify(unjudged(card)))
        throw new Error("checkpoint card changed");
      return existing;
    }
    if (
      run.decisions.some(
        (d) =>
          d.result.status === "complete" &&
          !approved(d) &&
          d.answer?.choice !== "retry" &&
          d.card.operation === card.operation &&
          d.card.artifact_hash === card.artifact_hash &&
          d.revision === run.revision &&
          d.diff_hash === run.diff_hash,
      )
    )
      throw new Error(
        "a non-approving ruling settled this artifact at this revision; revise it before preparing another",
      );
    const prepared = unjudged(card);
    run.cards[card.id] = prepared;
    this.save(run);
    return prepared;
  }

  judge(
    id: string,
    cardId: string,
    seat: string,
    actor: string,
    dispatch: string,
    choice: string,
    inputDispatches: string[],
    lineage: string[] = [actor],
    rationale = "Independent supervisor judgment",
  ): Card {
    const run = this.load(id);
    const card = run.cards[cardId];
    if (card === undefined) throw new Error(unknownCard(run, cardId));
    const prior = card.judgments.find((judgment) => judgment.seat === seat);
    if (prior !== undefined) {
      if (
        prior.actor === actor &&
        prior.dispatch === dispatch &&
        prior.choice === choice &&
        prior.rationale === rationale &&
        JSON.stringify(prior.lineage) === JSON.stringify(lineage) &&
        JSON.stringify(prior.input_dispatches) === JSON.stringify(inputDispatches)
      )
        return card;
      throw new Error("seat judgment changed after first submission");
    }
    if (STOPPED.has(run.run_state)) throw new Error("run is stopped; no new judgment can be submitted");
    const seats = run.charter.supervisors.seats.map((s) => s.id);
    if (
      !seats.includes(seat) ||
      !card.options.includes(choice) ||
      run.excluded_actors.some((excluded) => actor === excluded || lineage.includes(excluded)) ||
      !ID.test(dispatch) ||
      !lineage.includes(actor)
    )
      throw new Error("invalid or excluded seat");
    if (
      card.judgments.some(
        (j) => j.seat === seat || j.actor === actor || j.dispatch === dispatch || inputDispatches.includes(j.dispatch),
      )
    )
      throw new Error("seat is not independently dispatched");
    if (card.judgments.some((j) => sharesLineage(j, { actor, lineage }))) throw new Error("invalid or excluded seat");
    if (card.veto?.status === "answered" && sharesLineage(card.veto, { actor, lineage }))
      throw new Error("seat shares a lineage with the blind veto seat");
    if (inputDispatches.length > 0) throw new Error("seat input includes another dispatch");
    card.judgments.push({ seat, actor, dispatch, choice, rationale, input_dispatches: inputDispatches, lineage });
    this.save(run);
    return card;
  }

  /** True when the charter requires a blind veto and this card's pair agreed to approve without one recorded. */
  vetoDue(id: string, cardId: string): boolean {
    const run = this.load(id);
    const card = run.cards[cardId];
    if (card === undefined) throw new Error(unknownCard(run, cardId));
    return (
      run.charter.council?.blind_veto === "required" &&
      card.veto === undefined &&
      !run.decisions.some((d) => d.card.id === cardId) &&
      card.judgments.length === 2 &&
      card.judgments.every((j) => j.choice === card.approve)
    );
  }

  /**
   * Records the blind veto seat's answer, or its unavailability, for one card
   * (ADR-0015). The veto judges the same packet as the pair with no other
   * judgment in its input, and is stored on the card apart from the two
   * judgments, so the decision record keeps exactly two. Like a judgment, a
   * record is fixed once submitted.
   */
  veto(id: string, cardId: string, record: VetoRecord): Card {
    const run = this.load(id);
    const card = run.cards[cardId];
    if (card === undefined) throw new Error(unknownCard(run, cardId));
    if (card.veto !== undefined) {
      if (JSON.stringify(card.veto) === JSON.stringify(record)) return card;
      throw new Error("blind veto changed after first submission");
    }
    if (STOPPED.has(run.run_state)) throw new Error("run is stopped; no new veto can be submitted");
    if (run.charter.council?.blind_veto !== "required") throw new Error("charter does not seat a blind veto");
    if (run.decisions.some((d) => d.card.id === cardId)) throw new Error("card is already decided");
    if (!ID.test(record.seat) || run.charter.supervisors.seats.some((seat) => seat.id === record.seat))
      throw new Error("blind veto seat must not be a supervisor seat");
    if (record.status === "answered") {
      if (
        !card.options.includes(record.choice) ||
        !ID.test(record.dispatch) ||
        !record.lineage.includes(record.actor) ||
        run.excluded_actors.some((excluded) => record.actor === excluded || record.lineage.includes(excluded))
      )
        throw new Error("invalid or excluded veto seat");
      if (card.judgments.some((j) => j.dispatch === record.dispatch || sharesLineage(j, record)))
        throw new Error("blind veto seat is not independent of the supervisor pair");
    }
    card.veto = record;
    this.save(run);
    return card;
  }

  private refuse(run: Run, card: Card, rule: string, reason: string): OperationResult {
    const escalation = {
      need: reason,
      options: optionsFor(card),
      tried: [{ ref: card.evidence[0] ?? run.charter_hash, kind: "receipt" as const }],
      default: HUMAN_REFUSAL,
      charter_rule: rule,
      blocked: [card.id],
      operation: card.operation,
      approve: card.approve,
    };
    const result: OperationResult = {
      operation: card.operation,
      status: "needs-input",
      next_permitted_action: null,
      escalation,
    };
    run.resume = { run_state: run.run_state, next_permitted_action: run.next_permitted_action };
    run.run_state = "needs-input";
    run.next_permitted_action = null;
    run.open_escalation = escalation;
    run.decisions.push({
      card,
      result,
      at: new Date().toISOString(),
      revision: run.revision,
      diff_hash: run.diff_hash,
    });
    this.save(run);
    return result;
  }

  authorize(id: string, cardId: string): OperationResult | null {
    const run = this.load(id);
    const prior = run.decisions.find((d) => d.card.id === cardId);
    if (prior !== undefined) {
      if (approved(prior) && ["review.readiness", "ship.prepare"].includes(prior.card.operation)) {
        const refusal = this.structuredCheckpointRefusal(run);
        if (refusal !== undefined) throw new Error(`Structured verification refused: ${refusal}`);
      }
      return prior.result;
    }
    const card = run.cards[cardId];
    if (card === undefined) throw new Error(unknownCard(run, cardId));
    if (card.operation === "ship.prepare") this.requireCurrentVerdict(run);
    if (STOPPED.has(run.run_state)) throw new Error("run is stopped; no new checkpoint can be decided");
    const step = STAGE.get(card.operation);
    if (step === undefined || !step.from.includes(run.run_state) || run.next_permitted_action !== card.operation)
      throw new Error(`${card.operation} is not the next permitted action; next is ${run.next_permitted_action}`);
    const policy = this.covers.get(card.operation);
    if (
      policy === undefined ||
      policy.authority === "explicit" ||
      policy.authority === "model" ||
      policy.covers !== card.grant.covers ||
      card.grant.charter_hash !== run.charter_hash ||
      (card.grant.decision !== undefined && card.grant.decision !== card.id)
    )
      return this.refuse(run, card, "runner:grant", "Grant does not cover this delegated operation or charter");
    const charter = run.charter;
    if (
      !charter.allowed_capabilities.includes("runner-grants") ||
      !charter.allowed_capabilities.includes("trusted-evidence")
    )
      return this.refuse(
        run,
        card,
        "charter:allowed_capabilities",
        "Charter does not allow runner grants and trusted evidence",
      );
    if (charter.audit_cadence_seconds !== undefined && !charter.allowed_capabilities.includes("event-delivery"))
      return this.refuse(run, card, "charter:allowed_capabilities", "Charter does not allow unattended event delivery");
    const checkpoints = charter.checkpoints;
    const action = ACTION_FOR.get(card.grant.covers);
    if (
      !checkpoints.includes(card.grant.covers) ||
      charter.denied_actions.includes(card.grant.covers) ||
      (action !== undefined && !charter.default_grants.includes(action))
    )
      return this.refuse(run, card, "charter:checkpoints", "Checkpoint is outside the approved charter");
    if (
      card.operation === "bound.run" &&
      card.emits_tickets &&
      (!checkpoints.includes("ticket-approval") ||
        !charter.default_grants.includes("approve-ticket") ||
        !card.additional_grants?.some(
          (grant) => grant.charter_hash === run.charter_hash && grant.covers === "ticket-approval",
        ))
    )
      return this.refuse(
        run,
        card,
        "policy:invocation/bound.run",
        "Emitting tickets requires a separate ticket-approval grant",
      );
    if (card.human_experience)
      return this.refuse(
        run,
        card,
        "policy:prototype-human-experience-needs-human",
        "A named human must judge the experience",
      );
    if (!this.current(run))
      return this.refuse(
        run,
        card,
        "runner:evidence-freshness",
        "Worker revision or diff changed; sync and collect new evidence",
      );
    if (card.operation === "review.readiness" || card.operation === "ship.prepare") {
      const refusal = this.structuredCheckpointRefusal(run);
      if (refusal !== undefined) return this.refuse(run, card, "runner:structured-verification", refusal);
    }
    if (
      card.evidence.length === 0 ||
      card.evidence.some((e) => {
        const found = run.evidence[e];
        return (
          found === undefined ||
          found.revision !== run.revision ||
          found.diff_hash !== run.diff_hash ||
          digest(this.evidenceStore.read(found.ref)) !== found.hash
        );
      })
    )
      return this.refuse(run, card, "runner:trusted-evidence", "Required trusted evidence is missing or stale");
    if (card.operation === "ship.prepare") {
      const verifyEvidence = card.evidence.flatMap((evidenceId) => {
        const found = run.evidence[evidenceId];
        return found?.kind === "verify" ? [found] : [];
      });
      if (verifyEvidence.length === 0)
        return this.refuse(
          run,
          card,
          "runner:trusted-evidence",
          "Ship requires runner-collected verification evidence",
        );
      if (verifyEvidence.every((found) => isDesignReportBytes(this.evidenceStore.read(found.ref))))
        return this.refuse(run, card, "runner:design-report", "A design report is not a verifier receipt");
    }
    const reached = this.capReached(run, step);
    if (reached !== null) return this.cap(run, card, reached.limit, reached.value);
    const lastHumanRuling = run.decisions.findLast(
      (decision) => decision.card.operation === card.operation && decision.answer !== undefined,
    );
    if (lastHumanRuling?.answer !== undefined && lastHumanRuling.answer.choice !== lastHumanRuling.card.approve)
      return this.refuse(
        run,
        card,
        "runner:human-ruling",
        "A previous human refusal keeps this operation human-gated until a human approves it",
      );
    return null;
  }

  private capReached(run: Run, step: StageStep): { limit: string; value: number } | null {
    const elapsed = (Date.now() - Date.parse(run.created_at)) / 60_000;
    const limits = run.charter.limits;
    if (elapsed >= limits.elapsed_minutes) return { limit: "elapsed-minutes", value: limits.elapsed_minutes };
    if (step.budget !== undefined) {
      const used = run.budget_consumption[step.budget] ?? 0;
      const cap =
        step.budget === "alignment_questions"
          ? limits.alignment_questions
          : step.budget === "tickets"
            ? limits.tickets
            : limits.review_rounds;
      if (cap !== undefined && used >= cap) return { limit: LIMIT_NAME.get(step.budget) ?? step.budget, value: cap };
    }
    return null;
  }

  decide(id: string, cardId: string, seatFailures: string[] = []): OperationResult {
    const early = this.authorize(id, cardId);
    if (early !== null) return early;
    const run = this.load(id);
    const card = run.cards[cardId];
    if (card === undefined) throw new Error(unknownCard(run, cardId));
    const step = STAGE.get(card.operation);
    if (step === undefined) throw new Error("phase is not declared");
    if (seatFailures.length > 0)
      return this.refuse(
        run,
        card,
        "runner:seat-independence",
        `Supervisor seat dispatch failed: ${seatFailures.join("; ")}`.slice(0, 2000),
      );
    if (!this.seatsIndependent(run, card))
      return this.refuse(run, card, "runner:seat-independence", "Two independent supervisor dispatches are required");
    if (card.judgments[0]?.choice !== card.judgments[1]?.choice)
      return this.refuse(run, card, "runner:supervisor-disagreement", "Supervisor seats disagreed");
    const approve = card.judgments[0]?.choice === card.approve;
    if (approve && run.charter.council?.blind_veto === "required") {
      const blocked = vetoRefusal(card.approve, card.veto, card.judgments, run.excluded_actors);
      if (blocked !== null) return this.refuse(run, card, "runner:council-veto", blocked);
    }
    const result: OperationResult = {
      operation: card.operation,
      status: "complete",
      next_permitted_action: approve ? step.next : card.operation,
    };
    run.decisions.push({
      card,
      result,
      at: new Date().toISOString(),
      revision: run.revision,
      diff_hash: run.diff_hash,
    });
    if (approve) this.advance(run, step);
    this.save(run);
    return result;
  }

  answer(id: string, cardId: string, choice: string, by: string, rationale: string): OperationResult {
    const run = this.load(id);
    const decision = run.decisions.find((d) => d.card.id === cardId);
    const resume = run.resume;
    if (
      run.run_state !== "needs-input" ||
      !run.open_escalation?.blocked.includes(cardId) ||
      decision?.result.status !== "needs-input" ||
      resume === undefined
    )
      throw new Error("card has no open escalation to answer");
    const card = decision.card;
    if ((choice !== HUMAN_REFUSAL && !card.options.includes(choice)) || !ID.test(by) || !rationale.trim())
      throw new Error("answer must name the runner refusal or one of the card's options, who answered and why");
    if (run.excluded_actors.includes(by)) throw new Error("an excluded actor cannot answer the escalation");
    const step = STAGE.get(card.operation);
    if (step === undefined) throw new Error("phase is not declared");
    const approving = choice === card.approve && choice !== HUMAN_REFUSAL && choice !== HUMAN_RETRY;
    if (approving && (card.operation === "review.readiness" || card.operation === "ship.prepare")) {
      const refusal = this.structuredCheckpointRefusal(run);
      if (refusal !== undefined) throw new Error(`Structured verification refused: ${refusal}`);
    }
    run.run_state = resume.run_state;
    run.next_permitted_action = resume.next_permitted_action;
    const reached = approving ? this.capReached(run, step) : null;
    if (reached !== null) {
      run.run_state = "cap-reached";
      run.next_permitted_action = null;
    } else if (approving) this.advance(run, step);
    const result: OperationResult =
      reached === null
        ? { operation: card.operation, status: "complete", next_permitted_action: run.next_permitted_action }
        : { operation: card.operation, status: "cap-reached", next_permitted_action: null, cap: reached };
    decision.answer = { by, choice, rationale, at: new Date().toISOString(), refusal: decision.result };
    decision.result = result;
    run.open_escalation = null;
    delete run.resume;
    this.save(run);
    return result;
  }

  cancel(id: string, by: string, rationale: string): Run {
    if (!ID.test(by) || !rationale.trim()) throw new Error("cancel needs a supervisor actor and rationale");
    const runValue: unknown = JSON.parse(readFileSync(this.path(id), "utf8"));
    if (!this.runSchema(runValue)) throw new Error("runner state is invalid and cannot be cancelled");
    const run = runValue;
    if (run.excluded_actors.includes(by)) throw new Error("an excluded actor cannot cancel the run");
    if (run.run_state === "complete") throw new Error("completed run cannot be cancelled");
    if (run.run_state === "cancelled") return run;
    run.run_state = "cancelled";
    run.next_permitted_action = null;
    run.open_escalation = null;
    run.cancellation = { by, rationale, at: new Date().toISOString() };
    delete run.resume;
    this.save(run);
    return run;
  }

  private advance(run: Run, step: StageStep): void {
    if (step.budget !== undefined) {
      const used = run.budget_consumption[step.budget] ?? 0;
      const limits = run.charter.limits;
      const cap =
        step.budget === "alignment_questions"
          ? limits.alignment_questions
          : step.budget === "tickets"
            ? limits.tickets
            : limits.review_rounds;
      if (cap !== undefined) run.budget_consumption[step.budget] = used + 1;
    }
    run.run_state = step.to;
    run.next_permitted_action = step.next;
  }

  private cap(run: Run, card: Card, limit: string, value: number): OperationResult {
    const result: OperationResult = {
      operation: card.operation,
      status: "cap-reached",
      next_permitted_action: null,
      cap: { limit, value },
    };
    run.run_state = "cap-reached";
    run.next_permitted_action = null;
    run.decisions.push({
      card,
      result,
      at: new Date().toISOString(),
      revision: run.revision,
      diff_hash: run.diff_hash,
    });
    this.save(run);
    return result;
  }

  charge(id: string, limit: string, amount: number, subject?: string): OperationResult {
    const run = this.load(id);
    if (STOPPED.has(run.run_state)) throw new Error("run is stopped; no new budget charge is allowed");
    if (!Number.isInteger(amount) || amount < 1) throw new Error("budget charge must be a positive integer");
    const caps = run.charter.limits;
    const cap =
      limit === "fix_cycles"
        ? caps.fix_cycles
        : limit === "ci_repair_attempts"
          ? caps.ci_repair_attempts
          : limit === "alignment_questions"
            ? caps.alignment_questions
            : limit === "tickets"
              ? caps.tickets
              : limit === "review_rounds"
                ? caps.review_rounds
                : limit === "resource_units"
                  ? caps.resource_units
                  : undefined;
    if (cap === undefined) throw new Error("runner was not given this budget cap");
    if (limit === "fix_cycles" && !subject) throw new Error("fix-cycle charge needs a finding id");
    const key = subject === undefined ? limit : `${limit}:${subject}`;
    const used = run.budget_consumption[key] ?? 0;
    if (used + amount > cap) {
      run.run_state = "cap-reached";
      run.next_permitted_action = null;
      this.save(run);
      return {
        operation: "runner.charge",
        status: "cap-reached",
        next_permitted_action: null,
        cap: { limit: LIMIT_NAME.get(limit) ?? limit.replaceAll("_", "-"), value: cap },
      };
    }
    run.budget_consumption[key] = used + amount;
    this.save(run);
    return { operation: "runner.charge", status: "complete", next_permitted_action: run.next_permitted_action };
  }

  verify(id: string, evidenceId: string): Run {
    const run = this.load(id);
    const evidence = run.evidence[evidenceId];
    if (
      !["building", "repairing"].includes(run.run_state) ||
      run.next_permitted_action !== "verify.record" ||
      evidence?.kind !== "verify" ||
      evidence.revision !== run.revision ||
      evidence.diff_hash !== run.diff_hash ||
      !this.current(run) ||
      digest(this.evidenceStore.read(evidence.ref)) !== evidence.hash
    )
      throw new Error("current runner-collected verification receipt required");
    const raw: unknown = run.behavior;
    const binding = asJson(raw) ? parseBehaviorBinding(raw) : undefined;
    if (run.behavior !== undefined && binding === undefined)
      throw new Error("frozen behavior obligations are unavailable");
    // Presence of a freeze is not consumption of named checks (GS-017 T03).
    // Pre-feature and off runs do not look the ticket up; a frozen on-mode
    // binding is the obligation, including when the worker-writable project
    // file is gone.
    if (binding !== undefined && binding.mode === "on") {
      for (const check of binding.required_checks) {
        if (check.property_ids.length === 0)
          throw new Error(`required behavior check ${check.id} is missing its frozen definition`);
      }
    }
    const base = this.charterBaseCommit(run.charter);
    if (base !== undefined) run.verified_base_revision = base;
    else delete run.verified_base_revision;
    run.run_state = "verifying";
    run.next_permitted_action = "review.full";
    this.save(run);
    return run;
  }

  event(id: string, key: string, payload: string) {
    if (!EVENT_KEY.test(key) || ["__proto__", "prototype", "constructor"].includes(key))
      throw new Error("invalid event key");
    const run = this.load(id);
    const duplicate = run.events[key] !== undefined;
    const payloadHash = `sha256:${sha256Hex(payload)}`;
    if (duplicate && run.events[key]?.payload_hash !== payloadHash)
      throw new Error("event key was reused with a different payload");
    const terminal = TERMINAL.has(run.run_state);
    if (!duplicate)
      run.events[key] = {
        payload_hash: payloadHash,
        payload,
        received_at: new Date().toISOString(),
        acted: false,
        terminal,
      };
    this.save(run);
    return { duplicate, terminal };
  }

  pendingEvents(id: string): { key: string; payload: string }[] {
    const run = this.load(id);
    if (TERMINAL.has(run.run_state)) return [];
    return Object.entries(run.events).flatMap(([key, event]) => {
      if (event.acted || event.terminal) return [];
      if (event.payload === undefined || `sha256:${sha256Hex(event.payload)}` !== event.payload_hash)
        throw new Error(`event ${key} cannot be delivered: payload is missing or changed`);
      return [{ key, payload: event.payload }];
    });
  }

  ackEvent(id: string, key: string): void {
    const run = this.load(id);
    const event = run.events[key];
    if (event === undefined || event.terminal) throw new Error("event is not deliverable");
    if (event.acted) return;
    if (event.payload === undefined || `sha256:${sha256Hex(event.payload)}` !== event.payload_hash)
      throw new Error("event payload is missing or changed");
    event.acted = true;
    this.save(run);
  }

  registerDelegate(
    id: string,
    delegateId: string,
    expectedSeconds: number,
    parent?: string,
    now = Date.now(),
  ): Delegate {
    const run = this.load(id);
    if (
      STOPPED.has(run.run_state) ||
      !ID.test(delegateId) ||
      !Number.isSafeInteger(expectedSeconds) ||
      expectedSeconds < 1
    )
      throw new Error("invalid active delegate");
    const delegates = run.delegates ?? (run.delegates = {});
    if (delegates[delegateId] !== undefined) throw new Error("delegate id already registered");
    if (parent !== undefined && delegates[parent]?.state !== "active") throw new Error("parent delegate is not active");
    const delegate: Delegate = {
      id: delegateId,
      started_at: new Date(now).toISOString(),
      expected_runtime_seconds: expectedSeconds,
      state: "active",
      progress: [],
    };
    if (parent !== undefined) delegate.parent = parent;
    delegates[delegateId] = delegate;
    this.save(run);
    return delegate;
  }

  recordProgress(id: string, delegateId: string, kind: string, ref: string, now = Date.now()): void {
    this.recordProgressBatch(id, [{ delegate: delegateId, kind, ref }], now);
  }

  recordProgressBatch(
    id: string,
    entries: readonly { delegate: string; kind: string; ref: string }[],
    now = Date.now(),
  ): void {
    const run = this.load(id);
    for (const { delegate: delegateId, kind, ref } of entries) {
      const delegate = run.delegates?.[delegateId];
      if (delegate?.state !== "active" || !isProgressKind(kind) || !ref)
        throw new Error("progress must identify an active delegate and a side effect");
      if (kind === "commit") {
        const observed = runnerGit(this.gitContext, this.workerRoot, ["cat-file", "-t", ref]);
        if (observed.code !== 0 || observed.text !== "commit") throw new Error("commit side effect was not observed");
      }
      if (!delegate.progress.some((entry) => entry.kind === kind && entry.ref === ref))
        delegate.progress.push({ kind, ref, at: new Date(now).toISOString() });
    }
    this.save(run);
  }

  auditTick(id: string, now = Date.now()) {
    const run = this.load(id);
    if (run.charter.audit_cadence_seconds === undefined || run.procedure === undefined)
      throw new Error("audit loop is not configured for this charter");
    const procedure = this.governingProcedure();
    if (procedure.bundle_version !== run.procedure.bundle_version || procedure.hash !== run.procedure.hash)
      throw new Error("recorded bundle procedure changed; audit cannot continue");
    const active = Object.values(run.delegates ?? {}).filter((delegate) => delegate.state === "active");
    const replace = active
      .filter(
        (delegate) =>
          now - Date.parse(delegate.progress.at(-1)?.at ?? delegate.started_at) >
          delegate.expected_runtime_seconds * 1000,
      )
      .map((delegate) => delegate.id);
    return {
      run: id,
      at: new Date(now).toISOString(),
      procedure,
      active: active.map((delegate) => delegate.id),
      replace,
      drained: active.length === 0,
    };
  }

  replaceDelegate(
    id: string,
    oldId: string,
    replacementId: string,
    expectedSeconds: number,
    now = Date.now(),
  ): Delegate {
    const run = this.load(id);
    const old = run.delegates?.[oldId];
    if (old?.state !== "active") throw new Error("delegate is not eligible for replacement");
    if (
      !ID.test(replacementId) ||
      !Number.isSafeInteger(expectedSeconds) ||
      expectedSeconds < 1 ||
      run.delegates?.[replacementId] !== undefined
    )
      throw new Error("replacement id or expected runtime is invalid");
    const tick = this.auditTick(id, now);
    if (!tick.replace.includes(oldId)) throw new Error("delegate has not exceeded its expected runtime");
    const replacement: Delegate = {
      id: replacementId,
      started_at: new Date(now).toISOString(),
      expected_runtime_seconds: expectedSeconds,
      state: "active",
      progress: [],
    };
    if (old.parent !== undefined) replacement.parent = old.parent;
    old.state = "replaced";
    old.replacement = replacementId;
    const delegates = run.delegates;
    if (delegates === undefined) throw new Error("delegate registry is unavailable");
    for (const child of Object.values(delegates))
      if (child.parent === oldId && child.state === "active") child.parent = replacementId;
    delegates[replacementId] = replacement;
    this.save(run);
    return replacement;
  }

  recordAuditAdapterFailure(id: string, streak?: { startedAt: number; realStartedAt: number }) {
    const run = this.load(id);
    const cap = run.charter.limits.delegate_replacements;
    const backoff = run.charter.limits.outage_backoff_seconds;
    if (backoff !== undefined) {
      run.audit_adapter_failure = {
        started_at: streak?.startedAt ?? Date.now(),
        real_started_at: streak?.realStartedAt ?? Date.now(),
      };
    }
    if (cap === undefined) {
      if (backoff !== undefined) this.save(run);
      return { cap, spent: 0, exhausted: true };
    }
    const current = run.budget_consumption["delegate_replacements"] ?? 0;
    if (!Number.isSafeInteger(current) || current < 0) throw new Error("delegate replacement count is corrupt");
    const spent = current + 1;
    run.budget_consumption["delegate_replacements"] = spent;
    this.save(run);
    return { cap, spent, exhausted: spent >= cap };
  }

  recordAuditTickHalt(id: string): void {
    const run = this.load(id);
    if (run.charter.limits.outage_backoff_seconds === undefined) return;
    if (run.audit_tick_halted === true) return;
    run.audit_tick_halted = true;
    this.save(run);
  }

  clearAuditAdapterFailure(id: string): void {
    const run = this.load(id);
    if (run.audit_adapter_failure === undefined && run.audit_tick_halted === undefined) return;
    delete run.audit_adapter_failure;
    delete run.audit_tick_halted;
    this.save(run);
  }

  finishDelegate(id: string, delegateId: string): void {
    const run = this.load(id);
    const delegate = run.delegates?.[delegateId];
    if (delegate?.state !== "active") throw new Error("delegate is not active");
    delegate.state = "finished";
    this.save(run);
  }

  /** The callbacks belong to the trusted remote adapter, never to a worker request. */
  effect(
    id: string,
    operation: string,
    target: string,
    inputHash: string,
    readBack: () => string | null,
    perform: () => void,
  ): Effect {
    if (!HASH.test(inputHash) || !EFFECTS.has(operation) || !target) throw new Error("invalid remote effect request");
    const run = this.load(id);
    if (operation === "pr-open") this.requireCurrentVerdict(run);
    const key = sha256Hex(`${id}\0${operation}\0${target}\0${inputHash}`);
    const old = run.effects[key];
    const action = EFFECT_ACTION.get(operation);
    if (action === undefined || !run.charter.default_grants.includes(action) || !this.current(run))
      throw new Error("effect lacks a charter grant or current revision");
    if (operation === "remote-push" || operation === "pr-open") {
      const refusal = this.structuredCheckpointRefusal(run);
      if (refusal !== undefined) throw new Error(`Structured verification refused: ${refusal}`);
    }
    const repoEffect = ["remote-push", "pr-open", "pr-comment", "pr-thread-resolve"].includes(operation);
    if (repoEffect) {
      if (
        !run.charter.repos.some(
          (repo) =>
            target === repo.repo ||
            target.startsWith(`${repo.repo}/`) ||
            target.startsWith(`${repo.repo}#`) ||
            target.startsWith(`${repo.repo}:`),
        )
      )
        throw new Error("remote target is outside charter repositories");
    }
    if (old?.confirmed) return old;
    if (repoEffect) {
      const ship = run.decisions.findLast((decision) => decision.card.operation === "ship.prepare");
      const permitted =
        operation === "pr-open"
          ? run.run_state === "ready-to-ship" && run.next_permitted_action === "pr-open"
          : operation === "remote-push"
            ? ["ready-to-ship", "pr-open"].includes(run.run_state)
            : ["pr-open", "complete"].includes(run.run_state);
      if (
        !permitted ||
        ship === undefined ||
        !approved(ship) ||
        ship.revision !== run.revision ||
        ship.diff_hash !== run.diff_hash
      )
        throw new Error("remote effect requires a current ship checkpoint");
    }
    if (["local-commit", "branch-create"].includes(operation) && !["building", "repairing"].includes(run.run_state))
      throw new Error("local history effect requires an active build or repair");
    if (
      ["kb-publish", "tracker-write"].includes(operation) &&
      ["needs-input", "cap-reached", "failed", "cancelled"].includes(run.run_state)
    )
      throw new Error("new writes stop while the run is blocked");
    const observed = readBack();
    if (observed !== null && observed !== inputHash) throw new Error("remote target contains different input");
    if (observed === null) {
      run.effects[key] = {
        key,
        effect: operation,
        target,
        input_hash: inputHash,
        revision: run.revision,
        diff_hash: run.diff_hash,
        confirmed: false,
      };
      this.save(run);
      perform();
    }
    const after = readBack();
    if (after !== inputHash) throw new Error("remote read-back did not confirm effect");
    const effect = {
      key,
      effect: operation,
      target,
      input_hash: inputHash,
      revision: run.revision,
      diff_hash: run.diff_hash,
      confirmed: true,
      observed: after,
    };
    run.effects[key] = effect;
    if (operation === "pr-open") {
      run.run_state = "pr-open";
      run.next_permitted_action = null;
    }
    this.save(run);
    return effect;
  }

  complete(id: string): Run {
    const run = this.load(id);
    const refusal = this.structuredCheckpointRefusal(run);
    if (refusal !== undefined) throw new Error(`Structured verification refused: ${refusal}`);
    const ship = run.decisions.findLast((decision) => decision.card.operation === "ship.prepare" && approved(decision));
    const verification = Object.values(run.evidence).find(
      (evidence) =>
        evidence.kind === "verify" && evidence.revision === run.revision && evidence.diff_hash === run.diff_hash,
    );
    if (
      run.run_state !== "pr-open" ||
      !this.current(run) ||
      ship?.revision !== run.revision ||
      ship.diff_hash !== run.diff_hash ||
      verification === undefined ||
      digest(this.evidenceStore.read(verification.ref)) !== verification.hash ||
      !Object.values(run.effects).some(
        (effect) =>
          ["pr-open", "remote-push"].includes(effect.effect) &&
          effect.confirmed &&
          effect.revision === run.revision &&
          effect.diff_hash === run.diff_hash,
      )
    )
      throw new Error("a read-back-confirmed open pull request is required");
    run.run_state = "complete";
    run.next_permitted_action = null;
    this.save(run);
    return run;
  }
}
