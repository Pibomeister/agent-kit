/**
 * The judge's correctness state: logical requests, execution claims, accepted results, applications,
 * breaker holds and ledger rollback generations, in one runtime-local SQLite file (ADR-0019).
 *
 * Boundary: one `<runtimeDir>/work.sqlite` on one host's local filesystem. Every write runs in a
 * `BEGIN IMMEDIATE` transaction under WAL, so concurrent hook and tick processes on that host see one
 * order. Two runtime directories, or two machines, are two scopes; copying the file does not join
 * them. Retention: closed requests, their results and settled applications are pruned after
 * `RETENTION_DAYS`; open requests, holds, claims and generations are never pruned.
 *
 * Schema version `STORE_VERSION`. A database written by a newer version is not opened: the caller
 * treats that as an ownership-critical store error.
 */
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { DecisionKind, FailureCause, HoldScope } from "./work.ts";
import { newId } from "./work.ts";

export const WORK_STORE_FILE = "work.sqlite";
const STORE_VERSION = 2;
const BUSY_MS = 5_000;
const RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS requests (
  logical_request_id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  role TEXT NOT NULL,
  project TEXT NOT NULL,
  ledger_scope TEXT NOT NULL,
  lineage TEXT NOT NULL,
  first_enqueued_at INTEGER NOT NULL,
  last_triggered_at INTEGER NOT NULL,
  triggers INTEGER NOT NULL,
  state TEXT NOT NULL,
  cause TEXT,
  original_failure TEXT,
  failed_at INTEGER,
  next_retry_at INTEGER,
  dependency TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  recoveries INTEGER NOT NULL DEFAULT 0,
  result_id TEXT,
  fulfilled_at INTEGER,
  predecessor_id TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS requests_open ON requests(fingerprint) WHERE state NOT IN ('fulfilled', 'superseded', 'returned');
CREATE TABLE IF NOT EXISTS claims (
  fingerprint TEXT PRIMARY KEY,
  logical_request_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  pid INTEGER NOT NULL,
  pid_start TEXT,
  host TEXT NOT NULL,
  fence INTEGER NOT NULL,
  state TEXT NOT NULL,
  claimed_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  dispatched INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS results (
  result_id TEXT PRIMARY KEY,
  logical_request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  role TEXT NOT NULL,
  ledger_scope TEXT NOT NULL,
  gate_version TEXT NOT NULL,
  independence TEXT NOT NULL,
  rollback_generation INTEGER NOT NULL,
  decision TEXT NOT NULL,
  reply TEXT NOT NULL,
  result_hash TEXT NOT NULL,
  fence INTEGER,
  accepted_at INTEGER NOT NULL,
  call_ids TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  pre_head TEXT,
  pre_tree TEXT,
  binding_revision TEXT
);
CREATE INDEX IF NOT EXISTS results_fp ON results(fingerprint);
CREATE TABLE IF NOT EXISTS applications (
  apply_id TEXT PRIMARY KEY,
  result_id TEXT NOT NULL,
  ledger_scope TEXT NOT NULL,
  pre_head TEXT,
  state TEXT NOT NULL,
  sha TEXT,
  stage TEXT,
  reason TEXT,
  updated_at INTEGER NOT NULL,
  request_id TEXT
);
CREATE TABLE IF NOT EXISTS generations (ledger_scope TEXT PRIMARY KEY, rollback_generation INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS holds (
  scope_key TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  cause TEXT NOT NULL,
  original_failure TEXT NOT NULL,
  failed_at INTEGER NOT NULL,
  failures INTEGER NOT NULL,
  next_retry_at INTEGER,
  dependency TEXT,
  config_revision TEXT,
  probe_owner TEXT,
  probe_deadline INTEGER,
  suppressed INTEGER NOT NULL DEFAULT 0,
  last_suppressed_at INTEGER
);
`;

/** Columns added after version 1, each `[table, column]`, all nullable text. */
const MIGRATED_COLUMNS = [
  ["results", "pre_head"],
  ["results", "pre_tree"],
  ["results", "binding_revision"],
  ["applications", "request_id"],
] as const;

/** This process, as a claim owner: host, pid, the pid's start token where the OS exposes one, and a random nonce. */
export interface Owner {
  id: string;
  pid: number;
  pidStart: string | null;
  host: string;
}

/** A pid's start time from `/proc/<pid>/stat` (Linux); null where unavailable. Distinguishes a reused pid. */
function pidStartToken(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Field 22 (starttime) follows the parenthesised command name, which may contain spaces.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

export function currentOwner(): Owner {
  return {
    id: `${hostname()}:${process.pid}:${randomBytes(6).toString("hex")}`,
    pid: process.pid,
    pidStart: pidStartToken(process.pid),
    host: hostname(),
  };
}

/** Whether a recorded owner is provably gone: same host, and its pid is dead or now names another process. */
function ownerGone(owner: { pid: number; pid_start: string | null; host: string }): boolean {
  if (owner.host !== hostname()) return false;
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
  if (owner.pid_start === null) return false;
  const now = pidStartToken(owner.pid);
  return now !== null && now !== owner.pid_start;
}

interface RequestRow {
  logical_request_id: string;
  fingerprint: string;
  role: string;
  project: string;
  ledger_scope: string;
  lineage: string;
  first_enqueued_at: number;
  last_triggered_at: number;
  triggers: number;
  state: string;
  cause: FailureCause | null;
  original_failure: string | null;
  failed_at: number | null;
  next_retry_at: number | null;
  dependency: string | null;
  attempts: number;
  recoveries: number;
  result_id: string | null;
  fulfilled_at: number | null;
  predecessor_id: string | null;
}

interface ClaimRow {
  fingerprint: string;
  logical_request_id: string;
  owner: string;
  pid: number;
  pid_start: string | null;
  host: string;
  fence: number;
  state: string;
  claimed_at: number;
  deadline: number;
  dispatched: number;
}

interface ResultRow {
  result_id: string;
  logical_request_id: string;
  fingerprint: string;
  role: string;
  ledger_scope: string;
  gate_version: string;
  independence: string;
  rollback_generation: number;
  decision: DecisionKind;
  reply: string;
  result_hash: string;
  fence: number | null;
  accepted_at: number;
  call_ids: string;
  revoked: number;
  /** The ledger HEAD when the result was accepted: it is reusable only while HEAD is still this. */
  pre_head: string | null;
  /**
   * The ledger's working tree when the result was accepted (`Ledger.snapshot`): effects are rolled
   * back to it, and the result is reusable only while the tree is still this.
   */
  pre_tree: string | null;
  /** The configured bindings' commands, revisions and capability versions: a change ends reuse. */
  binding_revision: string | null;
}

interface ApplicationRow {
  apply_id: string;
  result_id: string;
  ledger_scope: string;
  pre_head: string | null;
  state: string;
  sha: string | null;
  stage: string | null;
  reason: string | null;
  updated_at: number;
  /** The request the application serves: a reused result's is the reusing request, not its source's. */
  request_id: string | null;
}

interface HoldRow {
  scope_key: string;
  scope: HoldScope;
  cause: FailureCause;
  original_failure: string;
  failed_at: number;
  failures: number;
  next_retry_at: number | null;
  dependency: string | null;
  config_revision: string | null;
  probe_owner: string | null;
  probe_deadline: number | null;
  suppressed: number;
  last_suppressed_at: number | null;
}

/** The ledger state a reusable result must have been accepted at. */
export interface ReuseState {
  head: string | null;
  tree: string | null;
  bindings: string;
}

/** What a claim attempt found. */
type ClaimOutcome = { kind: "owner"; fence: number; recovered: ClaimRow | null } | { kind: "held"; claim: ClaimRow };

interface EnqueueInput {
  fingerprint: string;
  role: string;
  project: string;
  ledgerScope: string;
  /**
   * The slot this judgment fills. A new fingerprint in the same lineage supersedes the open request
   * there and inherits its `first_enqueued_at`, so changed evidence never hides how long work waited.
   */
  lineage: string;
}

/** States after which a request no longer counts as pending. */
const CLOSED = "('fulfilled', 'superseded', 'returned')";

interface PendingSummary {
  open: number;
  deferred: number;
  blocked: number;
  oldest_first_enqueued_at: number | null;
  last_fulfilled_at: number | null;
  holds: number;
  oldest_hold_failed_at: number | null;
  /** Dispatches suppressed by the open holds, in total. */
  suppressed: number;
}

export class WorkStore {
  private constructor(readonly db: Database) {}

  /** Open or create the store. Throws on a newer schema or an unusable file: an ownership-critical error. */
  static open(runtimeDir: string): WorkStore {
    mkdirSync(runtimeDir, { recursive: true });
    const db = new Database(join(runtimeDir, WORK_STORE_FILE), { create: true });
    try {
      db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
      db.exec("PRAGMA journal_mode = WAL");
      db.exec(SCHEMA);
      const row = db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'version'").get();
      if (row !== null && Number(row.value) > STORE_VERSION)
        throw new Error(`work store version ${row.value} is newer than ${STORE_VERSION}`);
      // An older store lacks the result's ledger state and binding revision, and the request an
      // application serves: the columns are added empty, so no older result is reusable and none can
      // be rolled back.
      db.transaction(() => {
        for (const [table, column] of MIGRATED_COLUMNS) {
          const columns = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
          if (!columns.some((info) => info.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
        }
        db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('version', ?1)").run(String(STORE_VERSION));
      }).immediate();
    } catch (error) {
      db.close();
      throw error;
    }
    return new WorkStore(db);
  }

  close(): void {
    this.db.close();
  }

  /** Run `body` inside one `BEGIN IMMEDIATE` transaction. */
  tx<T>(body: () => T): T {
    return this.db.transaction(body).immediate();
  }

  openRequest(fingerprint: string): RequestRow | null {
    return this.db
      .query<RequestRow, [string]>(
        "SELECT * FROM requests WHERE fingerprint = ?1 AND state NOT IN ('fulfilled', 'superseded', 'returned')",
      )
      .get(fingerprint);
  }

  private mustRequest(id: string): RequestRow {
    const row = this.request(id);
    if (row === null) throw new Error(`request ${id} vanished inside its own transaction`);
    return row;
  }

  request(id: string): RequestRow | null {
    return this.db.query<RequestRow, [string]>("SELECT * FROM requests WHERE logical_request_id = ?1").get(id);
  }

  /**
   * Resolve the open logical request for a fingerprint, or create one. A repeated trigger bumps the
   * trigger count and `last_triggered_at` and never touches `first_enqueued_at`.
   */
  enqueue(input: EnqueueInput, now: number): { request: RequestRow; created: boolean } {
    return this.tx(() => {
      const open = this.openRequest(input.fingerprint);
      if (open !== null) {
        this.db
          .query("UPDATE requests SET triggers = triggers + 1, last_triggered_at = ?2 WHERE logical_request_id = ?1")
          .run(open.logical_request_id, now);
        return { request: this.mustRequest(open.logical_request_id), created: false };
      }
      const id = newId();
      const earlier = this.db
        .query<RequestRow, [string]>(
          `SELECT * FROM requests WHERE lineage = ?1 AND state NOT IN ${CLOSED} ORDER BY first_enqueued_at`,
        )
        .all(input.lineage);
      for (const row of earlier)
        this.db
          .query("UPDATE requests SET state = 'superseded' WHERE logical_request_id = ?1")
          .run(row.logical_request_id);
      const first = Math.min(now, ...earlier.map((row) => row.first_enqueued_at));
      this.db
        .query(
          `INSERT INTO requests (logical_request_id, fingerprint, role, project, ledger_scope, lineage, first_enqueued_at,
             last_triggered_at, triggers, state, predecessor_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, 'queued', ?9)`,
        )
        .run(
          id,
          input.fingerprint,
          input.role,
          input.project,
          input.ledgerScope,
          input.lineage,
          first,
          now,
          earlier.at(-1)?.logical_request_id ?? null,
        );
      return { request: this.mustRequest(id), created: true };
    });
  }

  /**
   * Take the execution claim for a fingerprint. A live, unexpired claim by another owner is
   * returned as `held`. An expired claim, or one whose owner is provably gone, is taken over with
   * the next fence; the previous claim is returned so the caller can record the ambiguity.
   */
  claim(fingerprint: string, requestId: string, owner: Owner, deadline: number, now: number): ClaimOutcome {
    return this.tx(() => {
      const current = this.db.query<ClaimRow, [string]>("SELECT * FROM claims WHERE fingerprint = ?1").get(fingerprint);
      if (current !== null && current.state === "active" && current.owner !== owner.id) {
        if (current.deadline > now && !ownerGone(current)) return { kind: "held", claim: current };
      }
      const fence = (current?.fence ?? 0) + 1;
      const recovered = current !== null && current.state === "active" && current.owner !== owner.id ? current : null;
      this.db
        .query(
          `INSERT INTO claims (fingerprint, logical_request_id, owner, pid, pid_start, host, fence, state, claimed_at, deadline, dispatched)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'active', ?8, ?9, 0)
           ON CONFLICT(fingerprint) DO UPDATE SET logical_request_id = ?2, owner = ?3, pid = ?4, pid_start = ?5,
             host = ?6, fence = ?7, state = 'active', claimed_at = ?8, deadline = ?9, dispatched = 0`,
        )
        .run(fingerprint, requestId, owner.id, owner.pid, owner.pidStart, owner.host, fence, now, deadline);
      if (recovered !== null && recovered.dispatched === 1)
        this.db
          .query("UPDATE requests SET recoveries = recoveries + 1 WHERE logical_request_id = ?1")
          .run(recovered.logical_request_id);
      return { kind: "owner", fence, recovered };
    });
  }

  /** Whether `fence` is still the current active fence for the fingerprint. */
  fenceCurrent(fingerprint: string, fence: number): boolean {
    const row = this.db
      .query<{ fence: number; state: string }, [string]>("SELECT fence, state FROM claims WHERE fingerprint = ?1")
      .get(fingerprint);
    return row !== null && row.fence === fence && row.state === "active";
  }

  /** A live, unexpired claim on the fingerprint by an owner other than `owner`, or null. */
  claimHeld(fingerprint: string, owner: string, now: number): ClaimRow | null {
    const current = this.db.query<ClaimRow, [string]>("SELECT * FROM claims WHERE fingerprint = ?1").get(fingerprint);
    if (current === null || current.state !== "active" || current.owner === owner) return null;
    return current.deadline > now && !ownerGone(current) ? current : null;
  }

  markDispatched(fingerprint: string, fence: number, requestId: string, now: number): boolean {
    return this.tx(() => {
      const changed = this.db
        .query("UPDATE claims SET dispatched = 1 WHERE fingerprint = ?1 AND fence = ?2 AND state = 'active'")
        .run(fingerprint, fence).changes;
      if (changed === 0) return false;
      if (this.markDispatchedUnclaimed(requestId, now)) return true;
      this.release(fingerprint, fence);
      return false;
    });
  }

  /**
   * Dispatch without a claim (coalescing off): count the attempt chain against the request. False when
   * the request closed since it was enqueued, so it is not dispatched.
   */
  markDispatchedUnclaimed(requestId: string, now: number): boolean {
    return (
      this.db
        .query(
          `UPDATE requests SET state = 'dispatched', attempts = attempts + 1, last_triggered_at = MAX(last_triggered_at, ?2) WHERE logical_request_id = ?1 AND state NOT IN ${CLOSED}`,
        )
        .run(requestId, now).changes > 0
    );
  }

  /** Release a claim this owner holds at `fence`. A claim already taken over is left alone. */
  release(fingerprint: string, fence: number): boolean {
    return (
      this.db
        .query("UPDATE claims SET state = 'released' WHERE fingerprint = ?1 AND fence = ?2 AND state = 'active'")
        .run(fingerprint, fence).changes > 0
    );
  }

  /**
   * Hold a request after a failure or a breaker decision. The first failure of a streak is kept as
   * `original_failure` and `failed_at`; a later hold updates the cause and retry time only.
   */
  defer(
    requestId: string,
    state: "deferred" | "blocked" | "queued",
    cause: FailureCause | null,
    failure: string | null,
    nextRetryAt: number | null,
    dependency: string | null,
    now: number,
  ): void {
    this.db
      .query(
        `UPDATE requests SET state = ?2, cause = COALESCE(?3, cause),
           original_failure = COALESCE(original_failure, ?4),
           failed_at = CASE WHEN ?4 IS NOT NULL AND failed_at IS NULL THEN ?7 ELSE failed_at END,
           next_retry_at = ?5, dependency = ?6
         WHERE logical_request_id = ?1 AND state NOT IN ('fulfilled', 'superseded', 'returned')`,
      )
      .run(requestId, state, cause, failure, nextRetryAt, dependency, now);
  }

  /**
   * Record an accepted decision. Refused (null) when the request is no longer open (superseded by
   * changed evidence, fulfilled or returned), when `fence` is given and is no longer current, or, with
   * no fence, when another owner holds a live claim on the fingerprint (a policy change mid-flight).
   * An earlier failed application of the same request is abandoned: this result replaces it.
   */
  accept(
    row: Omit<ResultRow, "result_id" | "result_hash" | "accepted_at" | "revoked" | "rollback_generation">,
    owner: string,
    now: number,
  ): ResultRow | null {
    return this.tx(() => {
      if (this.closed(row.logical_request_id)) return null;
      if (row.fence !== null && !this.fenceCurrent(row.fingerprint, row.fence)) return null;
      if (row.fence === null && this.claimHeld(row.fingerprint, owner, now) !== null) return null;
      this.db
        .query(
          `UPDATE applications SET state = 'abandoned' WHERE state = 'failed' AND (request_id = ?1
             OR (request_id IS NULL AND result_id IN (SELECT result_id FROM results WHERE logical_request_id = ?1)))`,
        )
        .run(row.logical_request_id);
      const result: ResultRow = {
        ...row,
        result_id: newId(),
        result_hash: createHash("sha256").update(row.reply).digest("hex"),
        accepted_at: now,
        revoked: 0,
        rollback_generation: this.generation(row.ledger_scope),
      };
      this.db
        .query(
          `INSERT INTO results (result_id, logical_request_id, fingerprint, role, ledger_scope, gate_version, independence,
             rollback_generation, decision, reply, result_hash, fence, accepted_at, call_ids, revoked, pre_head, pre_tree,
             binding_revision)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 0, ?15, ?16, ?17)`,
        )
        .run(
          result.result_id,
          result.logical_request_id,
          result.fingerprint,
          result.role,
          result.ledger_scope,
          result.gate_version,
          result.independence,
          result.rollback_generation,
          result.decision,
          result.reply,
          result.result_hash,
          result.fence,
          result.accepted_at,
          result.call_ids,
          result.pre_head,
          result.pre_tree,
          result.binding_revision,
        );
      this.db
        .query("UPDATE requests SET result_id = ?2, cause = NULL WHERE logical_request_id = ?1")
        .run(row.logical_request_id, result.result_id);
      return result;
    });
  }

  result(id: string): ResultRow | null {
    return this.db.query<ResultRow, [string]>("SELECT * FROM results WHERE result_id = ?1").get(id);
  }

  /** Whether a request is closed, or gone: nothing may be accepted or applied for it. */
  private closed(requestId: string): boolean {
    const request = this.request(requestId);
    return request === null || ["fulfilled", "superseded", "returned"].includes(request.state);
  }

  /**
   * Why an accepted result may not be applied for `requestId` now, or null when it may: the result is
   * gone or revoked, the ledger was rolled back since it was accepted, the request was closed or
   * superseded, or `fence` (the applying owner's claim) is no longer the current one. Work without a
   * fence is refused while another owner holds a live claim on the fingerprint (a policy change mid-flight).
   */
  unapplicable(resultId: string, requestId: string, fence: number | null, owner: string, now: number): string | null {
    const result = this.result(resultId);
    if (result === null) return "result no longer recorded";
    if (result.revoked !== 0 || result.rollback_generation !== this.generation(result.ledger_scope))
      return "result revoked by a rollback";
    if (this.closed(requestId)) return "request closed or superseded";
    if (fence !== null && !this.fenceCurrent(result.fingerprint, fence)) return "a newer claim owns this request";
    if (fence === null && this.claimHeld(result.fingerprint, owner, now) !== null)
      return "another owner claims this request";
    return null;
  }

  /**
   * The newest accepted result that may stand in for a fresh judgment: same fingerprint, gate
   * version, ledger scope and independence scope, not revoked, and accepted under the ledger's
   * current rollback generation, from the ledger state it is asked about (`at`: HEAD, working tree
   * and binding revision; with any of them unknown, nothing is reusable). Only a `shared`
   * independence scope is ever reusable.
   */
  reusable(
    fingerprint: string,
    gateVersion: string,
    ledgerScope: string,
    independence: string,
    at: ReuseState,
  ): ResultRow | null {
    if (independence !== "shared") return null;
    if (at.head === null || at.tree === null) return null;
    return this.db
      .query<ResultRow, [string, string, string, number, string, string, string]>(
        `SELECT * FROM results WHERE fingerprint = ?1 AND gate_version = ?2 AND ledger_scope = ?3
           AND independence = 'shared' AND revoked = 0 AND rollback_generation = ?4 AND pre_head = ?5
           AND pre_tree = ?6 AND binding_revision = ?7
         ORDER BY accepted_at DESC LIMIT 1`,
      )
      .get(fingerprint, gateVersion, ledgerScope, this.generation(ledgerScope), at.head, at.tree, at.bindings);
  }

  /** A legacy caller took the reply: acceptance and application are unknown, and the request stops being pending. */
  markReturned(requestId: string): void {
    this.db
      .query(
        `UPDATE requests SET state = 'returned', cause = NULL, next_retry_at = NULL WHERE logical_request_id = ?1 AND state NOT IN ${CLOSED}`,
      )
      .run(requestId);
  }

  /** Requests whose application was prepared or failed in this ledger, to reconcile before new work. */
  interrupted(ledgerScope: string): Array<ApplicationRow & { logical_request_id: string }> {
    return this.db
      .query<ApplicationRow & { logical_request_id: string }, [string]>(
        `SELECT applications.*, results.logical_request_id AS logical_request_id FROM applications
           JOIN results ON results.result_id = applications.result_id
         WHERE applications.ledger_scope = ?1 AND applications.state IN ('prepared', 'failed')`,
      )
      .all(ledgerScope);
  }

  fulfill(requestId: string, resultId: string, now: number): void {
    this.tx(() => {
      this.db
        .query(
          "UPDATE requests SET state = 'fulfilled', result_id = ?2, fulfilled_at = ?3, cause = NULL, next_retry_at = NULL, dependency = NULL WHERE logical_request_id = ?1",
        )
        .run(requestId, resultId, now);
      const result = this.result(resultId);
      if (result !== null && result.logical_request_id === requestId && result.fence !== null)
        this.release(result.fingerprint, result.fence);
    });
  }

  application(applyId: string): ApplicationRow | null {
    return this.db.query<ApplicationRow, [string]>("SELECT * FROM applications WHERE apply_id = ?1").get(applyId);
  }

  /** Record an application's state. A committed application stays committed: a later refusal never undoes it. */
  recordApplication(row: Omit<ApplicationRow, "updated_at">, now: number): void {
    this.db
      .query(
        `INSERT INTO applications (apply_id, result_id, ledger_scope, pre_head, state, sha, stage, reason, updated_at, request_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(apply_id) DO UPDATE SET state = ?5, sha = ?6, stage = ?7, reason = ?8, updated_at = ?9,
           request_id = COALESCE(?10, request_id)
         WHERE applications.state <> 'committed' OR ?5 = 'committed'`,
      )
      .run(
        row.apply_id,
        row.result_id,
        row.ledger_scope,
        row.pre_head,
        row.state,
        row.sha,
        row.stage,
        row.reason,
        now,
        row.request_id,
      );
  }

  /**
   * Accepted results whose application is prepared or failed: applicable again without a new judgment.
   * `app_request_id` is the request the application serves, when it recorded one.
   */
  unapplied(
    ledgerScope: string,
  ): Array<ResultRow & { apply_id: string; app_state: string; app_request_id: string | null }> {
    return this.db
      .query<ResultRow & { apply_id: string; app_state: string; app_request_id: string | null }, [string]>(
        `SELECT results.*, applications.apply_id AS apply_id, applications.state AS app_state,
           applications.request_id AS app_request_id FROM results
           JOIN applications ON applications.result_id = results.result_id
         WHERE results.ledger_scope = ?1 AND applications.state IN ('prepared', 'failed') AND results.revoked = 0`,
      )
      .all(ledgerScope);
  }

  generation(ledgerScope: string): number {
    return (
      this.db
        .query<{ rollback_generation: number }, [string]>(
          "SELECT rollback_generation FROM generations WHERE ledger_scope = ?1",
        )
        .get(ledgerScope)?.rollback_generation ?? 0
    );
  }

  /** A rollback of this ledger: every cached result for it becomes ineligible and is marked revoked. */
  bumpGeneration(ledgerScope: string): number {
    return this.tx(() => {
      const next = this.generation(ledgerScope) + 1;
      this.db
        .query(
          `INSERT INTO generations (ledger_scope, rollback_generation) VALUES (?1, ?2)
           ON CONFLICT(ledger_scope) DO UPDATE SET rollback_generation = ?2`,
        )
        .run(ledgerScope, next);
      this.db.query("UPDATE results SET revoked = 1 WHERE ledger_scope = ?1").run(ledgerScope);
      // An accepted result not yet applied is rolled back with the ledger: it is never applied later.
      this.db
        .query(
          `UPDATE requests SET state = 'superseded', next_retry_at = NULL, dependency = NULL
           WHERE state NOT IN ${CLOSED} AND logical_request_id IN (
             SELECT COALESCE(applications.request_id, results.logical_request_id) FROM applications
               JOIN results ON results.result_id = applications.result_id
             WHERE applications.ledger_scope = ?1 AND applications.state IN ('prepared', 'failed'))`,
        )
        .run(ledgerScope);
      this.db
        .query(
          "UPDATE applications SET state = 'rolled_back' WHERE ledger_scope = ?1 AND state IN ('prepared', 'failed')",
        )
        .run(ledgerScope);
      return next;
    });
  }

  hold(scopeKey: string): HoldRow | null {
    return this.db.query<HoldRow, [string]>("SELECT * FROM holds WHERE scope_key = ?1").get(scopeKey);
  }

  holds(): HoldRow[] {
    return this.db.query<HoldRow, []>("SELECT * FROM holds ORDER BY failed_at").all();
  }

  /**
   * Record a failure against a breaker scope. An existing hold keeps its original failure and time;
   * only the failure count, the cause, the retry time and the dependency move.
   */
  openHold(
    scopeKey: string,
    scope: HoldScope,
    cause: FailureCause,
    failure: string,
    nextRetryAt: number | null,
    dependency: string | null,
    configRevision: string | null,
    now: number,
  ): HoldRow {
    return this.tx(() => {
      this.db
        .query(
          `INSERT INTO holds (scope_key, scope, cause, original_failure, failed_at, failures, next_retry_at, dependency, config_revision)
           VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?8)
           ON CONFLICT(scope_key) DO UPDATE SET cause = ?3, failures = failures + 1, next_retry_at = ?6,
             dependency = ?7, config_revision = ?8, probe_owner = NULL, probe_deadline = NULL`,
        )
        .run(scopeKey, scope, cause, failure, now, nextRetryAt, dependency, configRevision);
      const row = this.hold(scopeKey);
      if (row === null) throw new Error(`hold ${scopeKey} vanished inside its own transaction`);
      return row;
    });
  }

  clearHold(scopeKey: string): void {
    this.db.query("DELETE FROM holds WHERE scope_key = ?1").run(scopeKey);
  }

  /** Count a suppressed dispatch against a hold without moving its failure time or retry time. */
  noteSuppressed(scopeKey: string, now: number): void {
    this.db
      .query("UPDATE holds SET suppressed = suppressed + 1, last_suppressed_at = ?2 WHERE scope_key = ?1")
      .run(scopeKey, now);
  }

  /**
   * Take the one half-open probe for a hold whose retry time has come. Null when the hold is not
   * due, or another owner's probe is still inside its deadline.
   */
  takeProbe(scopeKey: string, owner: string, probeDeadline: number, now: number): HoldRow | null {
    return this.tx(() => {
      const row = this.hold(scopeKey);
      if (row === null) return null;
      if (row.next_retry_at !== null && row.next_retry_at > now) return null;
      if (row.next_retry_at === null && row.dependency !== null) return null;
      if (row.probe_owner !== null && row.probe_owner !== owner && (row.probe_deadline ?? 0) > now) return null;
      this.db
        .query("UPDATE holds SET probe_owner = ?2, probe_deadline = ?3 WHERE scope_key = ?1")
        .run(scopeKey, owner, probeDeadline);
      return this.hold(scopeKey);
    });
  }

  /** Open requests, oldest first. */
  pending(): RequestRow[] {
    return this.db
      .query<RequestRow, []>(
        "SELECT * FROM requests WHERE state NOT IN ('fulfilled', 'superseded', 'returned') ORDER BY first_enqueued_at",
      )
      .all();
  }

  /**
   * Applications prepared or failed and not touched since `before`: accepted work that is not landing.
   * A failed one whose request has closed (superseded, fulfilled or returned) waits for nothing.
   */
  unsettledApplications(before: number): number {
    return (
      this.db
        .query<{ n: number }, [number]>(
          `SELECT COUNT(*) AS n FROM applications
             LEFT JOIN results ON results.result_id = applications.result_id
             LEFT JOIN requests ON requests.logical_request_id = COALESCE(applications.request_id, results.logical_request_id)
           WHERE applications.updated_at < ?1 AND (applications.state = 'prepared'
             OR (applications.state = 'failed' AND (requests.state IS NULL OR requests.state NOT IN ${CLOSED})))`,
        )
        .get(before)?.n ?? 0
    );
  }

  summary(): PendingSummary {
    const open = this.pending();
    const holds = this.holds();
    const last = this.db
      .query<{ at: number | null }, []>("SELECT MAX(fulfilled_at) AS at FROM requests WHERE state = 'fulfilled'")
      .get();
    return {
      open: open.length,
      deferred: open.filter((row) => row.state === "deferred").length,
      blocked: open.filter((row) => row.state === "blocked").length,
      oldest_first_enqueued_at: open[0]?.first_enqueued_at ?? null,
      last_fulfilled_at: last?.at ?? null,
      holds: holds.length,
      oldest_hold_failed_at: holds[0]?.failed_at ?? null,
      suppressed: holds.reduce((sum, hold) => sum + hold.suppressed, 0),
    };
  }

  /**
   * Drop closed requests (fulfilled, superseded, returned) last touched before the retention window,
   * their results, and settled applications whose result is gone. Open work, and a request or result
   * an unsettled application refers to, is never pruned.
   */
  prune(now: number): void {
    const cutoff = now - RETENTION_DAYS * DAY_MS;
    const expired = `state IN ${CLOSED} AND COALESCE(fulfilled_at, last_triggered_at) < ?1`;
    this.tx(() => {
      this.db
        .query(
          `DELETE FROM results WHERE logical_request_id IN (SELECT logical_request_id FROM requests WHERE ${expired})
             AND result_id NOT IN (SELECT result_id FROM applications WHERE state IN ('prepared', 'failed'))`,
        )
        .run(cutoff);
      this.db
        .query(
          `DELETE FROM requests WHERE ${expired} AND logical_request_id NOT IN (SELECT logical_request_id FROM results)
             AND logical_request_id NOT IN (SELECT request_id FROM applications
               WHERE state IN ('prepared', 'failed') AND request_id IS NOT NULL)`,
        )
        .run(cutoff);
      this.db
        .query(
          `DELETE FROM applications WHERE state IN ('committed', 'rolled_back', 'abandoned')
             AND result_id NOT IN (SELECT result_id FROM results)`,
        )
        .run();
    });
  }
}
