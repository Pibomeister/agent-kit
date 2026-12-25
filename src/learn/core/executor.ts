/**
 * The judge executor (ADR-0019): resolves a prompt to its logical request, decides whether a judge
 * process runs, and tracks what the role did with the reply until its ledger commit.
 *
 * `workRuntime` serves two kinds of caller:
 *
 * - `judgeFn`, the legacy `JudgeFn` shape, for callers not yet migrated. It returns an object or
 *   null exactly as before; the request is closed as `returned` once a reply is handed over, since
 *   acceptance is then unknown.
 * - `begin`, for migrated roles: a `Judgment` whose `accept`, `reject` and `apply` record schema,
 *   gates, decision and application. Only these roles can be fulfilled, and only their accepted
 *   results can be reused.
 *
 * Policy (`policy.ts`): `legacy` and `shadow` dispatch through the caller-supplied legacy path (the
 * PR #330 breaker); `enforce` uses binding and request holds, optional coalescing and the role reuse
 * allowlist. In `legacy` and `shadow` a store that cannot be opened only loses telemetry. In `enforce`
 * it defers the request: ownership cannot be proven, so nothing is dispatched or written. In every
 * mode a result row or prepared record that cannot be written refuses the judgment as stale.
 */
import Ajv from "ajv";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { bindingKey, configRevision, configuredBindings } from "./binding.ts";
import { breakerKey, openFailure } from "./breaker.ts";
import type { LearnConfig } from "./config.ts";
import type { AttemptLink, JudgeCallContext, JudgeFn, SendFn, SentJudge } from "./judge.ts";
import { Ledger } from "./ledger.ts";
import { bindingCause, failureSummary, nextRetryAt } from "./policy.ts";
import { gateJsonText } from "./store.ts";
import { currentOwner, type Owner, type ReuseState, WorkStore } from "./work-store.ts";
import {
  type CommitReceipt,
  type DecisionKind,
  type FailureCause,
  type JsonObject,
  type JsonValue,
  type JudgeExecution,
  legacyReply,
  newId,
  WORK_CONTRACT_VERSION,
  type WorkEvent,
  workFingerprint,
} from "./work.ts";

export const WORK_EVENTS_FILE = "work-events.jsonl";
const EVENTS_MAX_BYTES = 10 * 1024 * 1024;
/** Time beyond the judge chain's own timeouts before a claim or probe may be taken over. */
const CLAIM_MARGIN_MS = 60_000;

/** What a migrated caller knows about the work, beyond the prompt. */
interface WorkMeta {
  /** The ledger the decision applies to. */
  ledgerScope: string;
  /** The role's gate version; bump it when the gates change. */
  gateVersion: string;
  /** `shared` unless the seat requires an independent judgment. */
  independence?: string;
  /** The slot the judgment fills; defaults to role and ledger. */
  lineage?: string;
  /** The ledger HEAD the prompt was built from. */
  preHead?: string | null;
}

export interface Judgment {
  execution: JudgeExecution;
  /** The legacy view: an object for a candidate or reused reply, else null (or a policy `unavailable`). */
  reply: JsonObject | null;
  /** The role's gates accepted the reply. Returns the result id, or null when the fence moved (stale). */
  accept(decision: Exclude<DecisionKind, "unavailable">, canonical?: JsonObject): string | null;
  /** The role's schema or gates rejected the reply: nothing is cached and the evidence stays pending. */
  reject(reason: string, cause: "invalid-output" | "gate-rejected"): void;
  /**
   * Commit the accepted result's effects, and those of `also` (accepted in order after this one), with
   * a receipt carrying one apply-id trailer per result. `no_change` only for a verified clean index.
   * Refused, as `failed` at stage `fence`, when any result is no longer applicable (`refusal`).
   * On `failed` the effects written since this judgment's acceptance are rolled back and the request
   * stays open; on `committed` or `no_change` it is fulfilled.
   */
  apply(ledger: Ledger, message: string, also?: readonly Judgment[]): CommitReceipt;
  /** The accepted result's apply id for this ledger, or null before acceptance. */
  applyIdOf(): string | null;
  /**
   * Why the accepted result may not be applied to `ledger` now, or null: the ledger moved since
   * acceptance, the result was revoked, its request closed or superseded, or its claim taken over.
   * `landed`, a commit already carrying the result's apply id, counts as not moving the ledger only
   * when it is HEAD and sits directly on the HEAD the result was accepted at.
   */
  refusal(ledger: Ledger, landed?: string | null): string | null;
  /**
   * Record the application as prepared: effects may be in the working tree and no commit carries them
   * yet, so an interrupted one is reconciled. Acceptance already records it; `apply` repeats it.
   */
  prepare(): void;
  /** Record a commit another judgment made carrying this result's apply id too (`apply`'s `also`). */
  settle(receipt: CommitReceipt): void;
}

export interface WorkRuntime {
  judgeFn: JudgeFn;
  begin(prompt: string, context: JudgeCallContext, meta: WorkMeta): Judgment;
  /** A rollback of `ledgerScope`: every cached result for it becomes ineligible. */
  revoke(ledgerScope: string): void;
  /**
   * Apply accepted results whose earlier application failed or was interrupted, before new work on
   * this ledger: a commit carrying the apply id is found again, otherwise the effects already written
   * are committed under it. No judge runs. Returns the receipts, one per result.
   */
  reconcile(ledger: Ledger): CommitReceipt[];
  store(): WorkStore | null;
}

/** The legacy dispatch path: the #330 breaker's suppression, or the chain it sent. */
type LegacyDispatch = (
  prompt: string,
  context: JudgeCallContext,
  link: AttemptLink | undefined,
) => { suppressed: string } | { sent: SentJudge };

interface Eligibility {
  eligible: Set<number>;
  earliest: number | null;
  cause: FailureCause | null;
  failure: string | null;
}

export interface RuntimeDeps {
  now?: () => number;
  random?: () => number;
  owner?: Owner;
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

const ajv = new Ajv({ strict: false });
const isJsonValue = ajv.compile<JsonValue>({
  $defs: {
    value: {
      anyOf: [
        { type: "string" },
        { type: "number" },
        { type: "boolean" },
        { type: "null" },
        { type: "array", items: { $ref: "#/$defs/value" } },
        { type: "object", additionalProperties: { $ref: "#/$defs/value" } },
      ],
    },
  },
  $ref: "#/$defs/value",
});
const isJsonObject = ajv.compile<JsonObject>({ type: "object" });
const isJsonArray = ajv.compile<JsonValue[]>({ type: "array" });

/**
 * A reply as a JSON object, checked; null for anything that is not one. It goes through JSON first,
 * as a command judge's reply already has: a scripted judge's undefined field is absent, not invalid.
 */
function jsonObject(reply: ReturnType<JudgeFn>): JsonObject | null {
  if (reply === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(JSON.stringify(reply));
  } catch {
    return null;
  }
  return isJsonValue(parsed) && isJsonObject(parsed) ? parsed : null;
}

/** A stored canonical reply; one that no longer parses as an object reads as empty, never as a judgment. */
function storedReply(text: string): JsonObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  return isJsonValue(parsed) && isJsonObject(parsed) ? parsed : {};
}

/** JSON with object keys sorted at every level, so equal decisions hash equally. */
function canonicalJson(value: JsonValue): string {
  if (isJsonArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && isJsonObject(value))
    return `{${Object.keys(value)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] ?? null)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

export function applyId(resultId: string, ledgerScope: string): string {
  return createHash("sha256").update(`${resultId}\0${ledgerScope}`).digest("hex").slice(0, 32);
}

export function workRuntime(
  config: LearnConfig,
  send: SendFn,
  legacy: LegacyDispatch = (prompt, context, link) => ({ sent: send(prompt, context, { link }) }),
  deps: RuntimeDeps = {},
): WorkRuntime {
  const policy = config.judgePolicy;
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const owner = deps.owner ?? currentOwner();
  const bindings = configuredBindings(config);
  // What a reusable result must have been judged under: every binding's command, revision and capability.
  const bindingRevision = bindings
    .map((binding) => `${configRevision(binding)}:${binding.capability_version ?? "-"}`)
    .join("|");
  const chainMs = bindings.length * 2 * config.judgeTimeoutMs + CLAIM_MARGIN_MS;
  let opened: WorkStore | null | undefined;
  let storeError: string | null = null;

  function openStore(): WorkStore | null {
    if (opened !== undefined) return opened;
    try {
      opened = WorkStore.open(config.runtimeDir);
    } catch (error) {
      storeError = error instanceof Error ? error.message : String(error);
      opened = null;
    }
    return opened;
  }

  /** Best-effort: a stream that cannot be written never changes a decision. */
  function emit(event: Omit<WorkEvent, "v" | "at">): void {
    if (config.dryRun) return;
    try {
      mkdirSync(config.runtimeDir, { recursive: true });
      const path = join(config.runtimeDir, WORK_EVENTS_FILE);
      const line = gateJsonText(
        config.runtimeDir,
        path,
        `${JSON.stringify({ v: WORK_CONTRACT_VERSION, at: new Date(now()).toISOString(), ...event })}\n`,
      );
      if (existsSync(path) && statSync(path).size + Buffer.byteLength(line) > EVENTS_MAX_BYTES)
        renameSync(path, join(config.runtimeDir, "work-events.1.jsonl"));
      appendFileSync(path, line);
    } catch {
      return;
    }
  }

  /** Run a store step; in `enforce` an error propagates, elsewhere it is telemetry lost. */
  function guarded<T>(step: (db: WorkStore) => T, fallback: T): T {
    const db = openStore();
    if (db === null) return fallback;
    try {
      return step(db);
    } catch (error) {
      if (policy.mode === "enforce") throw error;
      return fallback;
    }
  }

  function recordHolds(db: WorkStore, sent: SentJudge, requestKey: string, at: number): void {
    for (const attempt of sent.attempts) {
      const key = bindingKey(attempt.binding);
      if (attempt.cause === null) db.clearHold(key);
      else if (bindingCause(attempt.cause)) {
        const failures = (db.hold(key)?.failures ?? 0) + 1;
        db.openHold(
          key,
          "binding",
          attempt.cause,
          `${attempt.cause}: ${failureSummary(attempt.text) || "no diagnostics"}`,
          nextRetryAt(attempt.cause, failures, at, attempt.text, random, policy.requestHoldHours),
          null,
          configRevision(attempt.binding),
          at,
        );
      }
    }
    if (sent.reply !== null && sent.declared === null) db.clearHold(requestKey);
  }

  function openRequestHold(
    db: WorkStore,
    key: string,
    cause: FailureCause,
    failure: string,
    at: number,
  ): number | null {
    if (policy.requestHoldHours <= 0) return null;
    const failures = (db.hold(key)?.failures ?? 0) + 1;
    return db.openHold(
      key,
      "request",
      cause,
      failure,
      nextRetryAt(cause, failures, at, failure, random, policy.requestHoldHours),
      cause === "missing-evidence" ? "evidence-change" : null,
      null,
      at,
    ).next_retry_at;
  }

  /** Bindings that may be dispatched now, clearing holds whose configuration changed and taking due probes. */
  function eligibleBindings(db: WorkStore, at: number): Eligibility {
    const eligible = new Set<number>();
    let earliest: number | null = null;
    let cause: FailureCause | null = null;
    let failure: string | null = null;
    for (const binding of bindings) {
      const key = bindingKey(binding);
      const hold = db.hold(key);
      if (hold === null) {
        eligible.add(binding.index);
        continue;
      }
      if (hold.config_revision !== null && hold.config_revision !== configRevision(binding)) {
        db.clearHold(key);
        eligible.add(binding.index);
        continue;
      }
      if (db.takeProbe(key, owner.id, at + chainMs, at) !== null) {
        eligible.add(binding.index);
        continue;
      }
      db.noteSuppressed(key, at);
      cause ??= hold.cause;
      failure ??= hold.original_failure;
      const next =
        hold.probe_deadline !== null && (hold.next_retry_at ?? 0) <= at ? hold.probe_deadline : hold.next_retry_at;
      if (next !== null && (earliest === null || next < earliest)) earliest = next;
    }
    return { eligible, earliest, cause, failure };
  }

  function begin(prompt: string, context: JudgeCallContext, meta: WorkMeta, migrated: boolean): Judgment {
    const at = now();
    const invocationId = newId();
    const independence = meta.independence ?? "shared";
    const fingerprint = workFingerprint({
      ledgerScope: meta.ledgerScope,
      role: context.role,
      prompt,
      gateVersion: meta.gateVersion,
      independence,
    });
    const base = { invocation_id: invocationId, fingerprint, role: context.role, project: context.project };
    const requestKey = `request:${fingerprint}`;
    let fence: number | null = null;
    let resultId: string | null = null;
    let requestId = "";
    // The ledger as it stood at acceptance: HEAD, and the working tree as a commit would stage it.
    const book = new Ledger(meta.ledgerScope);
    let acceptedHead: string | null = null;
    let preTree: string | null = null;
    /** True when this judgment reuses a result another request accepted: its application is its own. */
    let crossRequest = false;
    /**
     * The id of this judgment's application of `recorded`. A result reused by another request gets an
     * application of its own, so the source request's settlement record is never overwritten.
     */
    const applyIdFor = (recorded: string): string =>
      applyId(crossRequest ? `${recorded}\0${requestId}` : recorded, meta.ledgerScope);
    /** The ledger state a reused result must match: the prompt's HEAD, the working tree, the bindings. */
    const reuseState = (): ReuseState => ({
      head: meta.preHead ?? null,
      tree: book.initialized ? book.snapshot() : null,
      bindings: bindingRevision,
    });
    const stale = (): null => {
      guarded((db) => {
        if (fence !== null) db.release(fingerprint, fence);
      }, undefined);
      emit({ ...base, event: "rejected", logical_request_id: requestId, cause: "unknown", application: "stale" });
      return null;
    };
    /**
     * Put the effects written since acceptance back; what happened, for the receipt's reason. Over a
     * HEAD that moved, a path a later commit changed keeps that commit's content (`rollbackTarget`).
     */
    const rollBack = (ledger: Ledger): string => {
      if (preTree === null || acceptedHead === null) return "no snapshot to roll effects back to";
      const target = ledger.rollbackTarget(preTree, acceptedHead);
      if (target === null || !ledger.restore(target)) return "effects could not be rolled back";
      return ledger.head() === acceptedHead ? "effects rolled back" : "effects rolled back over the moved HEAD";
    };
    /** Record this judgment's application of `recorded` in `state`, for the request it serves. */
    const record = (db: WorkStore, recorded: string, state: string, receipt: CommitReceipt | null): void =>
      db.recordApplication(
        {
          apply_id: applyIdFor(recorded),
          result_id: recorded,
          ledger_scope: meta.ledgerScope,
          pre_head: acceptedHead,
          state,
          sha: receipt?.kind === "committed" ? receipt.sha : null,
          stage: receipt?.kind === "failed" ? receipt.stage : null,
          reason: receipt?.kind === "failed" ? receipt.reason : null,
          request_id: requestId,
        },
        now(),
      );

    const finish = (execution: JudgeExecution): Judgment => {
      const judgment: Judgment = {
        execution,
        reply: legacyReply(execution),
        accept(decision, canonical) {
          if (execution.kind === "reused") {
            // A reused result is applied again only to the ledger HEAD it was accepted at
            // and working tree, under the same bindings.
            const source = execution.source_result_id;
            const head = book.head();
            const tree = book.snapshot();
            const refused = guarded((db) => {
              const row = db.result(source);
              if (row === null || row.pre_head === null || row.pre_head !== head) return "ledger moved";
              if (tree === null || row.pre_tree !== tree) return "working tree changed";
              if (row.binding_revision !== bindingRevision) return "bindings changed";
              const reason = db.unapplicable(source, requestId, fence, owner.id, now());
              if (reason === null) {
                acceptedHead = head;
                crossRequest = row.logical_request_id !== requestId;
                record(db, source, "prepared", null);
              }
              return reason;
            }, "work store unavailable");
            if (refused !== null || tree === null) return stale();
            resultId = source;
            preTree = tree;
            return resultId;
          }
          if (execution.kind !== "candidate") return null;
          const head = book.head();
          // The prompt was built from `meta.preHead`: a ledger that moved since makes the judgment stale.
          if (meta.preHead !== undefined && meta.preHead !== head) return stale();
          const tree = book.initialized ? book.snapshot() : null;
          // Effects that could not be rolled back are never written under enforce.
          if (book.initialized && tree === null && policy.mode === "enforce") return stale();
          const stored =
            openStore() === null
              ? undefined
              : guarded(
                  (db) =>
                    db.accept(
                      {
                        logical_request_id: requestId,
                        fingerprint,
                        role: context.role,
                        ledger_scope: meta.ledgerScope,
                        gate_version: meta.gateVersion,
                        independence,
                        decision,
                        reply: canonicalJson(canonical ?? execution.reply),
                        fence,
                        call_ids: JSON.stringify(execution.call_ids),
                        pre_head: head,
                        pre_tree: tree,
                        binding_revision: bindingRevision,
                      },
                      owner.id,
                      now(),
                    ),
                  null,
                );
          if (stored === null) return stale();
          acceptedHead = head;
          // Prepared from acceptance on: effects the role writes before `apply` are reconciled if it dies.
          // An accepted result whose prepared record cannot be written is refused in every mode, so no
          // effect is written that a reconcile could not find.
          if (
            stored !== undefined &&
            !guarded((db) => {
              record(db, stored.result_id, "prepared", null);
              return true;
            }, false)
          )
            return stale();
          // Without a store the decision is still the role's to apply; it just cannot be cached.
          resultId = stored?.result_id ?? `unrecorded-${newId()}`;
          preTree = tree;
          guarded((db) => db.clearHold(requestKey), undefined);
          emit({ ...base, event: "accepted", logical_request_id: requestId, result_id: resultId, decision });
          return resultId;
        },
        reject(reason, cause) {
          const failedAt = now();
          guarded((db) => {
            const next = openRequestHold(db, requestKey, cause, `${cause}: ${reason}`, failedAt);
            db.defer(requestId, "deferred", cause, `${cause}: ${reason}`, next, null, failedAt);
            if (fence !== null) db.release(fingerprint, fence);
          }, undefined);
          emit({ ...base, event: "rejected", logical_request_id: requestId, cause });
        },
        applyIdOf() {
          return resultId === null ? null : applyIdFor(resultId);
        },
        refusal(ledger, landed = null) {
          if (resultId === null) return "no accepted result";
          const head = ledger.head();
          const onAccepted =
            head === acceptedHead || (landed !== null && head === landed && ledger.parent(landed) === acceptedHead);
          if (!onAccepted) return "ledger moved since acceptance";
          const recorded = resultId.startsWith("unrecorded-") ? null : resultId;
          if (recorded === null) return null;
          return guarded(
            (db) => db.unapplicable(recorded, requestId, fence, owner.id, now()),
            policy.mode === "enforce" ? "work store unavailable" : null,
          );
        },
        prepare() {
          if (resultId === null || resultId.startsWith("unrecorded-")) return;
          const recorded = resultId;
          guarded((db) => record(db, recorded, "prepared", null), undefined);
        },
        settle(receipt) {
          if (resultId === null) return;
          const id = applyIdFor(resultId);
          const recorded = resultId.startsWith("unrecorded-") ? null : resultId;
          const state =
            receipt.kind === "committed" ? "committed" : receipt.kind === "no_change" ? "no_effect_required" : "failed";
          if (recorded !== null)
            guarded((db) => {
              record(db, recorded, state, receipt);
              if (receipt.kind !== "failed") db.fulfill(requestId, recorded, now());
              else db.defer(requestId, "deferred", null, null, null, "application-retry", now());
              // A claim taken to reuse a result is this judgment's own; fulfilment releases only the result's.
              if (fence !== null) db.release(fingerprint, fence);
            }, undefined);
          emit({
            ...base,
            event: receipt.kind === "failed" ? "apply-failed" : "applied",
            logical_request_id: requestId,
            result_id: resultId,
            apply_id: id,
            application: state,
            commit: receipt,
          });
          if (receipt.kind !== "failed")
            emit({ ...base, event: "fulfilled", logical_request_id: requestId, result_id: resultId });
        },
        apply(ledger, message, also = []) {
          if (resultId === null) return { kind: "failed", stage: "verify", reason: "no accepted result to apply" };
          const id = applyIdFor(resultId);
          const group = [judgment, ...also.filter((other) => other !== judgment)];
          const settled = (receipt: CommitReceipt): CommitReceipt => {
            for (const member of group) member.settle(receipt);
            return receipt;
          };
          // Every result in the commit must still be applicable, or none of the effects land. A commit
          // already carrying the apply id counts only on the HEAD it was accepted at, and only for
          // results still owned and unrevoked: an old trailer never certifies a revoked or moved result.
          const already = ledger.appliedCommit(id);
          const refused = group.map((member) => member.refusal(ledger, already)).find((reason) => reason !== null);
          if (refused !== undefined && refused !== null)
            return settled({ kind: "failed", stage: "fence", reason: `${refused}; ${rollBack(ledger)}` });
          // Committed already, by an attempt that stopped before recording it: nothing is written again.
          if (already !== null) return settled({ kind: "committed", sha: already, apply_id: id });
          for (const member of group) member.prepare();
          const siblings = group.slice(1).flatMap((other) => {
            const otherId = other.applyIdOf();
            return otherId === null || otherId === id ? [] : [otherId];
          });
          const receipt = ledger.commitReceipt(message, id, siblings);
          // A failed commit takes its effects back out, so nothing uncommitted counts as done.
          return settled(
            receipt.kind === "failed" ? { ...receipt, reason: `${receipt.reason}; ${rollBack(ledger)}` } : receipt,
          );
        },
      };
      return judgment;
    };

    // 1. Resolve the logical request.
    const db = openStore();
    if (db === null && policy.mode === "enforce") {
      emit({ ...base, event: "held", logical_request_id: "", cause: "unknown", scope: "claim" });
      return finish({
        kind: "deferred",
        logical_request_id: "",
        cause: "unknown",
        scope: "claim",
        next_retry_at: null,
        dependency: `work-store: ${storeError ?? "unavailable"}`,
        original_failure: storeError,
        first_enqueued_at: new Date(at).toISOString(),
      });
    }
    const enqueued = guarded(
      (w) =>
        w.enqueue(
          {
            fingerprint,
            role: context.role,
            project: context.project,
            ledgerScope: meta.ledgerScope,
            lineage: meta.lineage ?? `${context.role}\0${meta.ledgerScope}`,
          },
          at,
        ),
      null,
    );
    requestId = enqueued?.request.logical_request_id ?? newId();
    const firstEnqueued = new Date(enqueued?.request.first_enqueued_at ?? at).toISOString();
    emit({
      ...base,
      event: enqueued?.created === false ? "triggered" : "enqueued",
      logical_request_id: requestId,
      first_enqueued_at: firstEnqueued,
    });
    const link: AttemptLink = { logicalRequestId: requestId, invocationId };

    const deferred = (
      cause: FailureCause | "coalesced",
      scope: "binding" | "request" | "claim",
      next: number | null,
      failure: string | null,
      dependency: string | null = null,
    ): Judgment => {
      if (cause !== "coalesced")
        guarded((w) => w.defer(requestId, "deferred", cause, failure, next, dependency, now()), undefined);
      emit({
        ...base,
        event: cause === "coalesced" ? "coalesced" : "held",
        logical_request_id: requestId,
        cause,
        scope,
        next_retry_at: iso(next),
        first_enqueued_at: firstEnqueued,
      });
      return finish({
        kind: "deferred",
        logical_request_id: requestId,
        cause,
        scope,
        next_retry_at: iso(next),
        dependency,
        original_failure: failure,
        first_enqueued_at: firstEnqueued,
      });
    };

    /**
     * The request closed (superseded, fulfilled or returned) between its enqueue and its dispatch.
     * Nothing was sent and nobody else holds it, so this is neither a coalescing nor a hold: the
     * judgment is unavailable to this invocation by policy.
     */
    const closedBeforeDispatch = (): Judgment => {
      const state = guarded((w) => w.request(requestId)?.state ?? "missing", "unknown");
      emit({ ...base, event: "unavailable", logical_request_id: requestId });
      return finish({
        kind: "unavailable",
        logical_request_id: requestId,
        why: `request ${state} before dispatch`,
        source: "policy",
        call_ids: [],
      });
    };

    const releaseClaim = (): void => {
      const held = fence;
      if (held !== null) guarded((w) => w.release(fingerprint, held), false);
    };

    // Nothing re-dispatches an unmigrated caller's request, so outside `enforce` every outcome closes
    // it, as a reply does: a deferred row would read as judge work pending for ever.
    const closeUnmigrated = (): void => {
      if (!migrated && policy.mode !== "enforce") guarded((w) => w.markReturned(requestId), undefined);
    };

    const fromSent = (sent: SentJudge): Judgment => {
      const callIds = sent.attempts.map((attempt) => attempt.call_id);
      for (const attempt of sent.attempts) {
        const row: Omit<WorkEvent, "v" | "at"> = {
          ...base,
          event: "attempt",
          logical_request_id: requestId,
          call_id: attempt.call_id,
          binding: attempt.binding,
        };
        if (attempt.cause !== null) row.cause = attempt.cause;
        emit(row);
      }
      const declared = sent.declared;
      if (declared !== null) {
        if (declared.source === "role")
          guarded((w) => {
            const next = openRequestHold(w, requestKey, "missing-evidence", declared.why, now());
            w.defer(requestId, "deferred", "missing-evidence", declared.why, next, "evidence-change", now());
          }, undefined);
        closeUnmigrated();
        releaseClaim();
        emit({ ...base, event: "unavailable", logical_request_id: requestId });
        return finish({
          kind: "unavailable",
          logical_request_id: requestId,
          why: declared.why,
          source: declared.source,
          call_ids: callIds,
        });
      }
      const reply = jsonObject(sent.reply);
      if (reply !== null) {
        if (!migrated) {
          guarded((w) => w.markReturned(requestId), undefined);
          releaseClaim();
        }
        return finish({ kind: "candidate", logical_request_id: requestId, call_ids: callIds, reply });
      }
      const malformed = sent.reply !== null;
      const cause = sent.cause ?? (malformed ? "invalid-output" : "unknown");
      const failure = sent.failure ?? (malformed ? "reply is not a JSON object" : "no eligible binding");
      // A binding cause is held on the binding: the request row carries that hold's retry time.
      const next = guarded(
        (w) => (bindingCause(cause) ? bindingRetry(w, sent) : openRequestHold(w, requestKey, cause, failure, now())),
        null,
      );
      const dependency = bindingCause(cause) ? BINDING_DEPENDENCY : null;
      guarded((w) => w.defer(requestId, "deferred", cause, failure, next, dependency, now()), undefined);
      closeUnmigrated();
      releaseClaim();
      emit({ ...base, event: "failed", logical_request_id: requestId, cause, next_retry_at: iso(next) });
      return finish({
        kind: "failed",
        logical_request_id: requestId,
        cause,
        failure,
        call_ids: callIds,
        ambiguous: cause === "timeout",
      });
    };

    // 2. Legacy and shadow: the #330 path dispatches, unless an enforce owner holds a live claim on
    // this request (a policy change mid-flight): that owner's work is never duplicated or overwritten.
    if (policy.mode !== "enforce") {
      if (policy.mode === "shadow" && db !== null) {
        const reuse =
          migrated && enqueued !== null && policy.reuseRoles.has(context.role)
            ? guarded((w) => reusableFor(w, enqueued.request, meta, independence, reuseState()) !== null, false)
            : false;
        const claimed = policy.coalesce && guarded((w) => w.claimHeld(fingerprint, owner.id, at) !== null, false);
        emitShadow(db, base, requestId, requestKey, at, { reuse, claimed });
      }
      const owned = guarded((w) => w.claimHeld(fingerprint, owner.id, at), null);
      if (owned !== null) return deferred("coalesced", "claim", owned.deadline, null);
      const outcome = legacy(prompt, context, link);
      if ("suppressed" in outcome) {
        guarded(
          (w) => w.defer(requestId, "deferred", "unknown", outcome.suppressed, null, "legacy-breaker", now()),
          undefined,
        );
        closeUnmigrated();
        emit({
          ...base,
          event: "held",
          logical_request_id: requestId,
          cause: "unknown",
          scope: "request",
          first_enqueued_at: firstEnqueued,
        });
        return finish({
          kind: "deferred",
          logical_request_id: requestId,
          cause: "unknown",
          scope: "request",
          next_retry_at: null,
          dependency: "legacy-breaker",
          original_failure: outcome.suppressed,
          first_enqueued_at: firstEnqueued,
        });
      }
      guarded((w) => recordHolds(w, outcome.sent, requestKey, now()), undefined);
      return fromSent(outcome.sent);
    }

    // 3. Enforce. The store is open: ownership-critical steps below throw rather than fall through.
    if (db === null || enqueued === null) throw new Error("work store unavailable in enforce");
    const work = db;
    const request = enqueued.request;
    // Reuse passes the role allowlist and the seat's independence first, then needs the ledger HEAD
    // the result was accepted at: an accepted result whose application failed is applied again, else
    // the newest exact result is served. Under coalescing a reuse takes the claim like a dispatch.
    const source =
      migrated && policy.reuseRoles.has(context.role)
        ? reusableFor(work, request, meta, independence, reuseState())
        : null;
    if (source !== null) {
      if (policy.coalesce) {
        const claimed = work.claim(fingerprint, requestId, owner, at + chainMs, at);
        if (claimed.kind === "held") return deferred("coalesced", "claim", claimed.claim.deadline, null);
        fence = claimed.fence;
      }
      emit({ ...base, event: "reused", logical_request_id: requestId, result_id: source.result_id });
      return finish({
        kind: "reused",
        logical_request_id: requestId,
        source_result_id: source.result_id,
        reply: storedReply(source.reply),
      });
    }
    // Request hold, including one imported from the #330 breaker for the same role and prompt.
    let hold = work.hold(requestKey);
    if (hold === null && policy.requestHoldHours > 0) {
      const legacyOpen = openFailure(
        { ...config, judgeBreakerHours: policy.requestHoldHours },
        breakerKey(context.role, prompt),
        at,
      );
      if (legacyOpen !== null)
        hold = work.openHold(
          requestKey,
          "request",
          "unknown",
          `${legacyOpen.reason ?? "unknown"} (imported from judge-breaker at ${legacyOpen.at})`,
          Date.parse(legacyOpen.at) + policy.requestHoldHours * 3_600_000,
          null,
          null,
          at,
        );
    }
    if (
      hold !== null &&
      policy.requestHoldHours > 0 &&
      work.takeProbe(requestKey, owner.id, at + chainMs, at) === null
    ) {
      work.noteSuppressed(requestKey, at);
      return deferred(
        hold.cause,
        "request",
        hold.next_retry_at ?? hold.probe_deadline,
        hold.original_failure,
        hold.dependency,
      );
    }
    const { eligible, earliest, cause, failure } = eligibleBindings(work, at);
    if (eligible.size === 0) return deferred(cause ?? "unknown", "binding", earliest, failure, BINDING_DEPENDENCY);
    if (policy.coalesce) {
      const claimed = work.claim(fingerprint, requestId, owner, at + chainMs, at);
      if (claimed.kind === "held") return deferred("coalesced", "claim", claimed.claim.deadline, null);
      fence = claimed.fence;
      if (claimed.recovered !== null && claimed.recovered.dispatched === 1)
        emit({
          ...base,
          event: "held",
          logical_request_id: requestId,
          cause: "timeout",
          scope: "claim",
          first_enqueued_at: firstEnqueued,
        });
      if (!work.markDispatched(fingerprint, fence, requestId, at)) return closedBeforeDispatch();
    } else if (!work.markDispatchedUnclaimed(requestId, at)) return closedBeforeDispatch();
    emit({ ...base, event: "dispatched", logical_request_id: requestId });
    const sent = send(prompt, context, { eligible: (index) => eligible.has(index), link });
    recordHolds(work, sent, requestKey, now());
    return fromSent(sent);
  }

  /**
   * Shadow: what `enforce` would do, computed without probes, claims or suppression counts. `ahead`
   * is what precedes the holds in enforce: a reusable result, and a live claim by another owner.
   */
  function emitShadow(
    db: WorkStore,
    base: Pick<WorkEvent, "invocation_id" | "fingerprint" | "role" | "project">,
    requestId: string,
    requestKey: string,
    at: number,
    ahead: { reuse: boolean; claimed: boolean },
  ): void {
    try {
      let would: "dispatch" | "deferred" | "reused" = "dispatch";
      let cause: string | undefined;
      const hold = db.hold(requestKey);
      const held = bindings.filter((binding) => {
        const row = db.hold(bindingKey(binding));
        return (
          row !== null &&
          (row.next_retry_at ?? Number.POSITIVE_INFINITY) > at &&
          row.config_revision === configRevision(binding)
        );
      });
      if (ahead.reuse && ahead.claimed) {
        would = "deferred";
        cause = "coalesced";
      } else if (ahead.reuse) {
        would = "reused";
      } else if (hold !== null && policy.requestHoldHours > 0 && (hold.next_retry_at ?? 0) > at) {
        would = "deferred";
        cause = `request:${hold.cause}`;
      } else if (held.length === bindings.length) {
        would = "deferred";
        const [first] = held;
        cause = `binding:${(first === undefined ? null : db.hold(bindingKey(first)))?.cause ?? "unknown"}`;
      } else if (ahead.claimed) {
        would = "deferred";
        cause = "coalesced";
      }
      const shadow: NonNullable<WorkEvent["shadow"]> = { would };
      if (cause !== undefined) shadow.cause = cause;
      emit({ ...base, event: "shadow", logical_request_id: requestId, shadow });
    } catch {
      return;
    }
  }

  return {
    judgeFn: (prompt, context) =>
      begin(prompt, context, { ledgerScope: context.project, gateVersion: "legacy" }, false).reply,
    begin: (prompt, context, meta) => begin(prompt, context, meta, true),
    revoke(ledgerScope) {
      guarded((db) => db.bumpGeneration(ledgerScope), 0);
    },
    reconcile(ledger) {
      if (config.dryRun) return [];
      const pending = guarded((db) => db.unapplied(ledger.dir), []);
      // Only an application left prepared is reconciled: accepted, its effects possibly written, and
      // its commit not recorded. A failed one already rolled its effects back and waits for its role.
      const interrupted = pending.filter((row) => row.app_state === "prepared");
      const landed = new Map(interrupted.map((row) => [row.apply_id, ledger.appliedCommit(row.apply_id)]));
      const lost = interrupted
        .filter((row) => (landed.get(row.apply_id) ?? null) === null)
        .toSorted((a, b) => a.accepted_at - b.accepted_at);
      // Effects no commit carries are never certified: they are rolled back to the earliest
      // acceptance's tree, keeping what commits since then carry (`rollbackTarget`), else left for an operator.
      const [earliest] = lost;
      const target =
        earliest === undefined || earliest.pre_tree === null || earliest.pre_head === null
          ? null
          : ledger.rollbackTarget(earliest.pre_tree, earliest.pre_head);
      const outcome =
        earliest === undefined
          ? ""
          : target !== null && ledger.restore(target)
            ? "effects rolled back"
            : "effects could not be rolled back; left as found";
      return interrupted.map((row) => {
        const sha = landed.get(row.apply_id) ?? null;
        // A reused result's application serves the reusing request, recorded on the application.
        const requestId = row.app_request_id ?? row.logical_request_id;
        const receipt: CommitReceipt =
          sha !== null
            ? { kind: "committed", sha, apply_id: row.apply_id }
            : { kind: "failed", stage: "reconcile", reason: `interrupted before its commit; ${outcome}` };
        guarded((db) => {
          db.recordApplication(
            {
              apply_id: row.apply_id,
              result_id: row.result_id,
              ledger_scope: row.ledger_scope,
              pre_head: row.pre_head,
              state: receipt.kind === "committed" ? "committed" : "failed",
              sha: receipt.kind === "committed" ? receipt.sha : null,
              stage: receipt.kind === "failed" ? receipt.stage : null,
              reason: receipt.kind === "failed" ? receipt.reason : null,
              request_id: requestId,
            },
            now(),
          );
          if (receipt.kind === "committed") db.fulfill(requestId, row.result_id, now());
          else db.defer(requestId, "deferred", null, null, null, "application-retry", now());
        }, undefined);
        const base = {
          invocation_id: newId(),
          logical_request_id: requestId,
          fingerprint: row.fingerprint,
          role: row.role,
          project: guarded((db) => db.request(requestId)?.project, undefined) ?? basename(row.ledger_scope),
          result_id: row.result_id,
          apply_id: row.apply_id,
        };
        emit({
          ...base,
          event: receipt.kind === "failed" ? "apply-failed" : "applied",
          application: receipt.kind === "committed" ? "committed" : "failed",
          commit: receipt,
        });
        if (receipt.kind === "committed") emit({ ...base, event: "fulfilled" });
        return receipt;
      });
    },
    store: openStore,
  };
}

/** The request dependency recorded while a binding hold, not the request itself, keeps it waiting. */
const BINDING_DEPENDENCY = "binding-hold";

type RequestRow = ReturnType<WorkStore["enqueue"]>["request"];
type ResultRow = NonNullable<ReturnType<WorkStore["result"]>>;

/** The earliest retry time among the binding holds a failed chain opened or extended; null when none is timed. */
function bindingRetry(db: WorkStore, sent: SentJudge): number | null {
  const times = sent.attempts.flatMap((attempt) => {
    if (attempt.cause === null || !bindingCause(attempt.cause)) return [];
    const at = db.hold(bindingKey(attempt.binding))?.next_retry_at ?? null;
    return at === null ? [] : [at];
  });
  return times.length === 0 ? null : Math.min(...times);
}

/**
 * The accepted result that may stand in for a judgment of `request`, or null. Only a `shared` seat
 * reuses, and only a result accepted at the ledger state the prompt was built from (`at`: the HEAD
 * `meta.preHead`, the working tree, the bindings): the request's own accepted result whose
 * application failed first, else the newest exact one.
 */
function reusableFor(
  db: WorkStore,
  request: RequestRow,
  meta: WorkMeta,
  independence: string,
  at: ReuseState,
): ResultRow | null {
  if (independence !== "shared" || at.head === null || at.tree === null) return null;
  const prior = request.result_id === null ? null : db.result(request.result_id);
  if (
    prior !== null &&
    prior.revoked === 0 &&
    prior.rollback_generation === db.generation(meta.ledgerScope) &&
    prior.pre_head === at.head &&
    prior.pre_tree === at.tree &&
    prior.binding_revision === at.bindings
  )
    return prior;
  return db.reusable(request.fingerprint, meta.gateVersion, meta.ledgerScope, independence, at);
}

/** A scripted `JudgeFn` (tests, evals) as a send: its object is the reply, its null an unexplained failure. */
export function judgeFnSend(judge: JudgeFn): SendFn {
  return (prompt, context) => {
    const reply = judge(prompt, context);
    return {
      reply,
      failure: reply === null ? "unknown: no reply" : null,
      cause: reply === null ? "unknown" : null,
      attempts: [],
      declared: null,
    };
  };
}

/** The context's executor, or one over its scripted judge (tests and evals construct contexts by hand). */
export function workOf(ctx: { config: LearnConfig; judge: JudgeFn; work?: WorkRuntime }): WorkRuntime {
  return ctx.work ?? workRuntime(ctx.config, judgeFnSend(ctx.judge));
}
