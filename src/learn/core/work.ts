/**
 * The logical-work contract of the learning judge: what is being judged, what happened to each
 * request, and what became of its decision. Contract version `WORK_CONTRACT_VERSION`.
 *
 * Six identities, each its own unit (ADR-0019):
 *
 * - `invocation_id`: one hook, tick or manual trigger. New for every trigger.
 * - `logical_request_id`: one intended judgment over a fixed decision input. Resolved from the work
 *   fingerprint and kept across repeated triggers, retries, fallbacks and holds, so the request's
 *   `first_enqueued_at` is never reset.
 * - `call_id` (the attempt id): one dispatched judge process. Created only when a process runs.
 * - `provider_request_id`: a request the adapter reports inside a process. Never invented.
 * - `result_id`: one accepted canonical decision, created after the role's gates pass.
 * - `apply_id`: one application of a result to a ledger at a pre-state. Durable and idempotent.
 *
 * Execution, validation, decision and application are recorded on separate axes, so process success
 * is never read as acceptance and acceptance is never read as durable application.
 *
 * Nothing here names a model, a price or a route preference: the binding descriptor is whatever the
 * runner declares, and an undeclared field stays unknown.
 */
import { createHash, randomUUID } from "node:crypto";

export const WORK_CONTRACT_VERSION = 1;

/** A JSON value as a judge reply or host envelope carries it, after parsing. */
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue;
}

/** Version of the fingerprint recipe; a change makes every old fingerprint a different key. */
export const FINGERPRINT_VERSION = 1;

/**
 * What decides a judgment. Two requests with equal fields are the same work; any decision-changing
 * difference must show up in one of them. Account, binding and retry configuration are deliberately
 * absent: they change who answers, not what is asked, and live in attempt metadata instead.
 */
export interface WorkInput {
  /** The ledger the decision applies to, by stable identity (a path is acceptable within one runtime). */
  ledgerScope: string;
  /** The learn role whose prompt and output contract this is. */
  role: string;
  /** The full prompt text: role prose, output contract and the evidence and prior state it shows. */
  prompt: string;
  /** Version of the role's deterministic gates, so a gate change re-judges or revalidates. */
  gateVersion: string;
  /**
   * `shared` when any qualified judge may answer; otherwise the independence scope the seat requires.
   * A non-shared scope is never satisfied by another scope's result.
   */
  independence: string;
}

/** The work fingerprint: sha256 over the version and each field, length-prefixed so no field bleeds into the next. */
export function workFingerprint(input: WorkInput): string {
  const hash = createHash("sha256");
  for (const part of [
    `fp${FINGERPRINT_VERSION}`,
    input.ledgerScope,
    input.role,
    input.gateVersion,
    input.independence,
    input.prompt,
  ]) {
    hash.update(`${Buffer.byteLength(part)}:`);
    hash.update(part);
  }
  return hash.digest("hex");
}

export function newId(): string {
  return randomUUID();
}

/** Scheduling state of a logical request. */
export type SchedulingState = "queued" | "dispatched" | "coalesced" | "deferred" | "blocked" | "fulfilled";
/** What the judge process did. `not_dispatched` for a held, coalesced or reused request. */
export type ProcessState = "not_dispatched" | "running" | "ok" | "spawn_error" | "exit_error" | "timeout" | "unknown";
export type SchemaState = "not_checked" | "valid" | "invalid";
export type GateState = "not_checked" | "accepted" | "rejected";
/** `unavailable` is an inability to judge, never a no-op. */
export type DecisionKind = "change" | "noop" | "unavailable";
export type ApplicationState =
  | "not_started"
  | "prepared"
  | "committed"
  | "no_effect_required"
  | "failed"
  | "stale"
  | "rolled_back";

/**
 * Why a request was not dispatched now, or why its attempt failed. Each cause has its own retry rule
 * (`policy.ts`); the original cause survives every later hold.
 */
export type FailureCause =
  | "auth"
  | "quota"
  | "transient"
  | "timeout"
  | "invalid-output"
  | "gate-rejected"
  | "missing-evidence"
  | "policy-unavailable"
  | "unknown";

/** Which breaker scope held a request: the binding's availability, or this request's own failures. */
export type HoldScope = "binding" | "request";

/** Declared billing route. `unknown` unless the runner says; an observation is recorded apart. */
export type BillingRoute = "subscription" | "metered" | "unknown";

/**
 * The nonsecret description of a judge binding, as the runner declares it (`AK_LEARN_JUDGE_BINDING`).
 * Every field may be unknown. A declaration is not an observation: `observed_route` stays `unknown`
 * unless the adapter reports the route the call actually took.
 */
export interface BindingDescriptor {
  /** sha256 of the configured argv; never the argv itself. */
  command_sha256: string;
  /** Index in the configured order: 0 primary, then the fallbacks. */
  index: number;
  binding_id: string | null;
  account_scope: string | null;
  declared_route: BillingRoute;
  observed_route: BillingRoute;
  config_revision: string | null;
  /** The runner's binding contract version; null when the runner supplied none. */
  capability_version: string | null;
}

/** An amount's state. `estimated` always carries its method; unknown is never zero. */
export type AmountState = "known" | "unknown" | "estimated";

export interface Amount {
  state: AmountState;
  /** Present for `known` and `estimated`. */
  value: number | null;
  /** For `estimated` only, such as `chars/4@1`. */
  method: string | null;
}

/**
 * Normalised usage for one model within one scope. The four token buckets are disjoint: uncached
 * input, cache read, cache write and output. `reasoning` is a subset of `output` and is never added
 * to totals a second time.
 */
export interface ModelUsage {
  model: string;
  input_uncached: Amount;
  cache_read: Amount;
  cache_write: Amount;
  output: Amount;
  reasoning_subset_of_output: Amount;
  reported_cost_usd: Amount;
}

/**
 * One attempt's usage. `scope` says which level the totals come from: the process aggregate the host
 * reports, or the per-provider-request rows an adapter reports. When both exist the aggregate is
 * authoritative and the request rows only count `provider_requests`.
 */
export interface AttemptUsage {
  scope: "process_aggregate" | "provider_request";
  /** Observed provider requests in this process; null when the adapter reports none. Never one per process by assumption. */
  provider_requests: number | null;
  models: ModelUsage[];
}

/** The richer executor's reply. Exactly one variant; only `candidate` and `reused` carry a reply. */
export type JudgeExecution =
  | {
      kind: "candidate";
      logical_request_id: string;
      /** The process attempts this execution dispatched, oldest first. */
      call_ids: string[];
      reply: JsonObject;
    }
  | {
      kind: "reused";
      logical_request_id: string;
      /** The accepted result being reused, with its original provenance. */
      source_result_id: string;
      reply: JsonObject;
    }
  | {
      kind: "deferred";
      logical_request_id: string;
      cause: FailureCause | "coalesced";
      scope: HoldScope | "claim";
      /** When the request may run again; null when it waits on `dependency` instead. */
      next_retry_at: string | null;
      dependency: string | null;
      /** The failure being held, verbatim; never replaced by a later suppression. */
      original_failure: string | null;
      first_enqueued_at: string;
    }
  | {
      kind: "unavailable";
      logical_request_id: string;
      /** The role's or the policy's own words. */
      why: string;
      source: "role" | "policy";
      call_ids: string[];
    }
  | {
      kind: "failed";
      logical_request_id: string;
      cause: FailureCause;
      failure: string;
      call_ids: string[];
      /** True when a timeout or crash leaves it unknown whether the provider ran and charged. */
      ambiguous: boolean;
    };

/** The compatibility view of an execution: what a legacy `JudgeFn` returns for it. */
export function legacyReply(execution: JudgeExecution): JsonObject | null {
  if (execution.kind === "candidate" || execution.kind === "reused") return execution.reply;
  if (execution.kind === "unavailable" && execution.source === "policy") return { unavailable: execution.why };
  return null;
}

/**
 * A ledger commit's receipt (`Ledger.commitReceipt`). A failed git command is never read as a clean
 * no-change: `no_change` requires a verified clean index after staging.
 */
export type CommitReceipt =
  | { kind: "committed"; sha: string; apply_id: string | null }
  | { kind: "no_change"; head: string | null; verified_by: "index-clean" }
  | { kind: "failed"; stage: "stage" | "diff" | "commit" | "verify"; reason: string };

/** The role's report of what it did with a candidate: schema, gates, decision, application. */
export interface AcceptanceReport {
  schema: SchemaState;
  gates: GateState;
  /** Null until the gates accept. */
  decision: DecisionKind | null;
  /** The gate's own words for a rejection. */
  reason: string | null;
}

/** One row of the versioned logical-work stream (`work-events.jsonl`). Telemetry, never correctness state. */
export interface WorkEvent {
  v: typeof WORK_CONTRACT_VERSION;
  at: string;
  event:
    | "enqueued"
    | "triggered"
    | "dispatched"
    | "attempt"
    | "held"
    | "coalesced"
    | "reused"
    | "accepted"
    | "rejected"
    | "unavailable"
    | "failed"
    | "applied"
    | "apply-failed"
    | "fulfilled"
    | "shadow";
  invocation_id: string;
  logical_request_id: string;
  fingerprint: string;
  role: string;
  project: string;
  call_id?: string;
  result_id?: string;
  apply_id?: string;
  cause?: FailureCause | "coalesced";
  scope?: HoldScope | "claim";
  next_retry_at?: string | null;
  first_enqueued_at?: string;
  decision?: DecisionKind;
  application?: ApplicationState;
  commit?: CommitReceipt;
  /** Shadow mode: what enforce mode would have done. */
  shadow?: { would: JudgeExecution["kind"] | "dispatch"; cause?: string };
  /** Present only on `attempt` rows. */
  binding?: BindingDescriptor;
  usage?: AttemptUsage;
}
