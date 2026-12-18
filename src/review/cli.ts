/**
 * `ak review ledger add|show`, `ak review scope` and `ak review decide`: the
 * convergence ledger of one pull request, what its next review covers and the
 * verdict the engine reads from it (ADR-0018).
 *
 * - `ledger add` turns what seats, the author and the gate reported into
 *   ledger lines and appends them, or refuses the whole input.
 * - `ledger show` prints the state the lines fold to.
 * - `scope` compares the pull request at a head with the pull request at the
 *   last reviewed head and prints what the next review covers: the whole
 *   change, the delta, nothing, or a new scope. It reads git and appends
 *   nothing. Its record holds the ledger input that records a carry or a new scope.
 * - `decide` prints the verdict for one exact head: `approved`, `blocked` or
 *   `incomplete`, and the one next action.
 *
 * Each command writes one JSON record. With `--out` the record goes to that
 * file and one line goes to stdout, as `ak council run` does. No command
 * calls a model, runs a test or reads a clock.
 *
 * A record grants no authority. It is evidence a gate or an owner may read; it
 * approves no checkpoint, ticket, merge or deploy. The ledger is what its
 * writer says happened: the engine does not check who appended a line.
 * `ak review decide` trusts those lines, so the ledger file must sit outside
 * author write.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";

import Ajv2020, { type ValidateFunction } from "ajv/dist/2020.js";

import { CLASS_RANK, readMergeRecord, scoreDelegationRun } from "../delegation.ts";
import { decide, fold } from "./converge.ts";
import {
  commitParents,
  comparisonPin,
  trunkTip,
  diffPaths,
  isAncestor,
  mergeBase,
  readDelta,
  readHead,
  resolveCommit,
} from "./delta.ts";
import {
  addEvents,
  appendLedger,
  parseInput,
  readLedger,
  sha256,
  type AddOptions,
  type InputItem,
  type LedgerFile,
} from "./ledger.ts";
import { scopeOutcome, scopeTriggers, trunkSyncMaySkip, trunkSyncOnly, type ScopeFacts } from "./scope.ts";
import {
  DEFAULT_POLICY,
  SCOPE_TRIGGERS,
  type ConvergencePolicy,
  type LedgerEvent,
  type ScopeTrigger,
} from "./types.ts";

export interface ReviewIo {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Reads the `--event -` input. Defaults to the process's stdin. */
  stdin?: () => string;
}

const USAGE = [
  "usage: ak review ledger add --ledger <ledger.jsonl> --event <file|-> [--repo <dir>] [--base <rev>] [--previous <scope.json>] [--snapshot <dir>] [--max-rounds <2|3>] [--record <merge-record.json>] [--intent <file>] [--criteria <file>] [--out <record.json>]",
  "       ak review ledger show --ledger <ledger.jsonl> [--out <record.json>]",
  "       ak review scope --ledger <ledger.jsonl> --base <rev> --head <rev> [--repo <dir>] [--previous <scope.json>] [--record <merge-record.json>] [--ticket <file>] [--project <file>] [--intent <file>] [--criteria <file>] [--out <record.json>]",
  "       ak review decide --ledger <ledger.jsonl> --head <sha> --seats <n> [--missing-evidence <item>]... [--integrity-failure <reason>]... [--out <record.json>]",
  "       The ledger must sit outside author write. ak review decide trusts its lines.",
];

const NOTE = "This record grants no authority. It approves no checkpoint, ticket, merge or deploy.";

/** Flags that may be given more than once. */
const REPEATED = new Set(["--missing-evidence", "--integrity-failure"]);

const FLAGS = {
  add: [
    "--ledger",
    "--event",
    "--repo",
    "--base",
    "--previous",
    "--snapshot",
    "--max-rounds",
    "--record",
    "--intent",
    "--criteria",
    "--out",
  ],
  show: ["--ledger", "--out"],
  scope: [
    "--ledger",
    "--base",
    "--head",
    "--repo",
    "--previous",
    "--record",
    "--ticket",
    "--project",
    "--intent",
    "--criteria",
    "--out",
  ],
  decide: ["--ledger", "--head", "--seats", "--missing-evidence", "--integrity-failure", "--out"],
};

type Command = keyof typeof FLAGS;

/** `ledger add`, `ledger show`, `scope` or `decide`, or undefined for anything else. */
function commandOf(argv: readonly string[]): Command | undefined {
  if (argv[0] === "decide" || argv[0] === "scope") return argv[0];
  if (argv[0] !== "ledger") return undefined;
  return argv[1] === "add" || argv[1] === "show" ? argv[1] : undefined;
}

interface Flags {
  one: Map<string, string>;
  many: Map<string, string[]>;
}

type Parsed = { ok: true; flags: Flags } | { ok: false; error: string };

function parseFlags(argv: readonly string[], allowed: readonly string[]): Parsed {
  const one = new Map<string, string>();
  const many = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i] ?? "";
    const value = argv[i + 1];
    if (!allowed.includes(name)) return { ok: false, error: `unknown flag ${name}` };
    if (value === undefined || (value.startsWith("--") && value !== "-"))
      return { ok: false, error: `${name} needs a value` };
    if (REPEATED.has(name)) many.set(name, [...(many.get(name) ?? []), value]);
    else if (one.has(name)) return { ok: false, error: `${name} is given twice` };
    else one.set(name, value);
  }
  return { ok: true, flags: { one, many } };
}

class UsageError extends Error {}

function required(flags: Flags, name: string): string {
  const value = flags.one.get(name);
  if (value === undefined) throw new UsageError(`${name} is required`);
  return value;
}

function emit(io: ReviewIo, out: string | undefined, line: string, record: { schema: string }): void {
  const text = `${JSON.stringify(record, null, 2)}\n`;
  if (out === undefined) {
    io.out(text.trimEnd());
    return;
  }
  writeFileSync(out, text, { mode: 0o600 });
  io.out(`${line}: ${out}`);
}

function ledgerRef(path: string, file: LedgerFile) {
  return { path, sha256: file.sha256, lines: file.events.length, torn: file.torn };
}

function maxRounds(flags: Flags, policy: ConvergencePolicy): number | undefined {
  const given = flags.one.get("--max-rounds");
  if (given === undefined) return undefined;
  // The cap may be lowered to 2. Nothing raises it.
  if (given !== "2" && given !== String(policy.max_rounds))
    throw new UsageError(`--max-rounds is 2 or ${policy.max_rounds}`);
  return Number(given);
}

const COMMIT = { type: "string", pattern: "^[0-9a-f]{40}([0-9a-f]{24})?$" };
const DIGEST = { type: ["string", "null"], pattern: "^sha256:[0-9a-f]{64}$" };

interface CarryScope {
  schema: "review-scope";
  outcome: "carry";
  head: string;
  base: string;
  previous: { head: string };
  delta: { empty: true };
  event: { kind: "carry"; head: string };
}

interface NewScopeRecord {
  schema: "review-scope";
  outcome: "new-scope";
  head: string;
  base: string;
  class: keyof typeof CLASS_RANK | null;
  intent: string | null;
  criteria: string | null;
  review_surface_changed: boolean | null;
  previous: { head: string };
  event: { kind: "scope-open"; trigger: ScopeTrigger; head: string };
}

let scopeRecordValidator: ValidateFunction<{ schema: "review-scope" }> | null = null;
let carryValidator: ValidateFunction<CarryScope> | null = null;
let newScopeValidator: ValidateFunction<NewScopeRecord> | null = null;

function validateScopeRecord(): ValidateFunction<{ schema: "review-scope" }> {
  scopeRecordValidator ??= new Ajv2020({ strict: false }).compile<{ schema: "review-scope" }>({
    type: "object",
    required: ["schema"],
    properties: { schema: { const: "review-scope" } },
  });
  return scopeRecordValidator;
}

function validateCarryScope(): ValidateFunction<CarryScope> {
  carryValidator ??= new Ajv2020({ strict: false }).compile<CarryScope>({
    type: "object",
    required: ["schema", "outcome", "head", "base", "previous", "delta", "event"],
    properties: {
      schema: { const: "review-scope" },
      outcome: { const: "carry" },
      head: COMMIT,
      base: COMMIT,
      previous: { type: "object", required: ["head"], properties: { head: COMMIT } },
      delta: { type: "object", required: ["empty"], properties: { empty: { const: true } } },
      event: {
        type: "object",
        required: ["kind", "head"],
        properties: { kind: { const: "carry" }, head: COMMIT },
      },
    },
  });
  return carryValidator;
}

function validateNewScope(): ValidateFunction<NewScopeRecord> {
  newScopeValidator ??= new Ajv2020({ strict: false }).compile<NewScopeRecord>({
    type: "object",
    required: [
      "schema",
      "outcome",
      "head",
      "base",
      "class",
      "intent",
      "criteria",
      "review_surface_changed",
      "previous",
      "event",
    ],
    properties: {
      schema: { const: "review-scope" },
      outcome: { const: "new-scope" },
      head: COMMIT,
      base: COMMIT,
      class: { enum: [...Object.keys(CLASS_RANK), null] },
      intent: DIGEST,
      criteria: DIGEST,
      review_surface_changed: { type: ["boolean", "null"] },
      previous: { type: "object", required: ["head"], properties: { head: COMMIT } },
      event: {
        type: "object",
        required: ["kind", "trigger", "head"],
        properties: {
          kind: { const: "scope-open" },
          trigger: { enum: [...SCOPE_TRIGGERS] },
          head: COMMIT,
        },
      },
    },
  });
  return newScopeValidator;
}

function refuseUntrustedBase(
  repo: string,
  claimed: string,
  pin: string,
  covered: string,
  kind: "scope-open" | "carry" | "trunk-sync",
): void {
  const resolved = resolveCommit(
    repo,
    claimed,
    kind === "scope-open"
      ? "the scope record's comparison base"
      : kind === "trunk-sync"
        ? "the trunk-sync record's comparison base"
        : "the carry record's comparison base",
  );
  if (resolved === covered || mergeBase(repo, resolved, covered) !== pin) {
    throw new Error(`a ${kind} line needs a scope record whose base is the last reviewed comparison base`);
  }
}

/**
 * Covered heads and the first reviewed head of the current scope, read from
 * ledger lines. Round-close has no head: it takes the open round's. Import
 * rounds are not a review. A later scope-open starts a new current scope.
 * `synced` holds the trunk commits admitted trunk-sync lines merged in.
 */
function reviewedHeads(events: readonly LedgerEvent[]) {
  const covered: string[] = [];
  const synced: string[] = [];
  let first: string | null = null;
  let open: { head: string; imported: boolean } | null = null;
  for (const event of events) {
    if (event.kind === "scope-open") {
      first = null;
      open = null;
    } else if (event.kind === "round-open") {
      open = { head: event.head, imported: event.mode === "import" };
    } else if (event.kind === "round-close" && open !== null && !open.imported) {
      covered.push(open.head);
      first ??= open.head;
      open = null;
    } else if (event.kind === "carry") {
      covered.push(event.head);
    } else if (event.kind === "trunk-sync") {
      covered.push(event.head);
      synced.push(event.base);
    }
  }
  return { first, covered, synced };
}

/**
 * The pin `--base` or the trunk fallback computed. It is the PR base only
 * when it is a strict ancestor of the first reviewed head of the current
 * scope, or is the trunk commit an admitted trunk-sync merged in, and is not
 * a commit the ledger already covers. `--previous.base` matching the pin is
 * not that proof.
 */
function refuseUnprovenPin(
  repo: string,
  pin: string,
  events: readonly LedgerEvent[],
  kind: "scope-open" | "carry" | "trunk-sync",
): void {
  const { first, covered, synced } = reviewedHeads(events);
  const lineage = first !== null && ((pin !== first && isAncestor(repo, pin, first)) || synced.includes(pin));
  const already = covered.some((head) => isAncestor(repo, head, pin));
  if (!lineage || already) {
    throw new Error(
      `a ${kind} line needs a comparison pin that is a strict ancestor of the first reviewed head of the current scope, or a previously admitted trunk-sync base, not a commit the ledger already covers`,
    );
  }
}

/** A carry line is admitted only from a scope record whose delta is empty against the last reviewed head. */
function carryFromScope(
  record: CarryScope,
  covered: string,
  baseline: ScopeBaseline,
  repo: string,
  events: readonly LedgerEvent[],
  prBase?: string,
): InputItem {
  if (record.event.head !== record.head) throw new Error("a carry line needs a scope record of the carried head");
  if (record.previous.head !== covered)
    throw new Error("a carry line needs a scope record whose previous.head is the last reviewed head");
  const pin = comparisonPin(repo, covered, prBase);
  refuseUnprovenPin(repo, pin, events, "carry");
  refuseUntrustedBase(repo, baseline.base, pin, covered, "carry");
  refuseUntrustedBase(repo, record.base, pin, covered, "carry");
  const reading = readDelta(repo, record.base, record.previous.head, record.event.head);
  if (!reading.delta.empty) throw new Error("a carry line needs a scope record whose delta is empty against that head");
  const item = { kind: "carry", head: record.event.head };
  return item;
}

interface TrunkSyncScope {
  schema: "review-scope";
  outcome: "trunk-sync";
  head: string;
  base: string;
  previous: { head: string };
  event: { kind: "trunk-sync"; head: string; base: string };
}

let trunkSyncValidator: ValidateFunction<TrunkSyncScope> | null = null;

function validateTrunkSyncScope(): ValidateFunction<TrunkSyncScope> {
  trunkSyncValidator ??= new Ajv2020({ strict: false }).compile<TrunkSyncScope>({
    type: "object",
    required: ["schema", "outcome", "head", "base", "previous", "event"],
    properties: {
      schema: { const: "review-scope" },
      outcome: { const: "trunk-sync" },
      head: COMMIT,
      base: COMMIT,
      previous: { type: "object", required: ["head"], properties: { head: COMMIT } },
      event: {
        type: "object",
        required: ["kind", "head", "base"],
        properties: { kind: { const: "trunk-sync" }, head: COMMIT, base: COMMIT },
      },
    },
  });
  return trunkSyncValidator;
}

/**
 * The trunk base `head` merged in, proven from git, or null when the move
 * from `previous` to `head` is not a merge-only allowlisted trunk sync:
 * `head` is a two-parent merge whose second parent is the new base and is on
 * the trusted trunk at `tip`, the last reviewed head is an ancestor of the merge, the delta is
 * empty (no novel commit rides along), every changed path is
 * allowlisted with no conflict or path-identity change, and the pull
 * request's own patch against the new base is the reviewed patch.
 */
function proveTrunkSync(
  repo: string,
  base: string,
  previous: string,
  head: string,
  tip: string | null,
  delta: { empty: boolean; conflict_paths: readonly string[]; path_identity: readonly string[] },
): string | null {
  if (tip === null) return null;
  const parents = commitParents(repo, head);
  if (parents.length !== 2) return null;
  const trunk = parents[1];
  if (trunk === undefined || !isAncestor(repo, trunk, tip)) return null;
  if (!isAncestor(repo, previous, head) || isAncestor(repo, trunk, previous)) return null;
  // A clean trunk merge reads as an empty delta, so the allowlist reads the
  // tree diff itself, not the delta's changed paths.
  if (!trunkSyncOnly(diffPaths(repo, previous, head))) return null;
  if (!delta.empty || delta.conflict_paths.length > 0 || delta.path_identity.length > 0) return null;
  return readHead(repo, base, previous).patch_id === readHead(repo, trunk, head).patch_id ? trunk : null;
}

/** A trunk-sync line is admitted only when git, not the record's facts, proves the merge. */
function trunkSyncFromScope(
  record: TrunkSyncScope,
  covered: string,
  baseline: ScopeBaseline,
  repo: string,
  events: readonly LedgerEvent[],
  now: TriggerInputs,
  prBase?: string,
): InputItem {
  if (record.event.head !== record.head) throw new Error("a trunk-sync line needs a scope record of the synced head");
  if (record.previous.head !== covered)
    throw new Error("a trunk-sync line needs a scope record whose previous.head is the last reviewed head");
  const pin = comparisonPin(repo, covered, prBase);
  refuseUnprovenPin(repo, pin, events, "trunk-sync");
  refuseUntrustedBase(repo, baseline.base, pin, covered, "trunk-sync");
  refuseUntrustedBase(repo, record.base, pin, covered, "trunk-sync");
  const reading = readDelta(repo, record.base, record.previous.head, record.event.head);
  const tip = trunkTip(repo);
  const trunk = proveTrunkSync(repo, record.base, record.previous.head, record.event.head, tip, reading.delta);
  if (trunk === null || record.event.base !== trunk)
    throw new Error("a trunk-sync line needs a scope record whose delta is a merge-only allowlisted trunk sync");
  // Admission applies the same trigger check as `ak review scope`, over trigger
  // inputs it reads from --record, --intent and --criteria, never from the
  // submitted record: a sync may skip only the size triggers.
  if (now.merge !== null && now.merge.head !== record.head)
    throw new UsageError(
      `--record is the record of ${now.merge.head ?? "no head"}, and the synced head is ${record.head}: give the merge-stage record of this head`,
    );
  const nowClass = now.merge?.class ?? null;
  const nowSurface = now.merge?.review_surface_changed ?? null;
  if (
    (baseline.intent !== null && now.intent === null) ||
    (baseline.criteria !== null && now.criteria === null) ||
    (baseline.class !== null && nowClass === null) ||
    (baseline.review_surface_changed !== null && nowSurface === null)
  )
    throw new Error(
      "a trunk-sync line needs --record, --intent and --criteria for every trigger input the last reviewed round holds",
    );
  const facts: ScopeFacts = {
    delta: reading.delta,
    class_rose: baseline.class === null || nowClass === null ? null : CLASS_RANK[nowClass] > CLASS_RANK[baseline.class],
    surface_changed: nowSurface,
    intent: { before: baseline.intent, now: now.intent },
    criteria: { before: baseline.criteria, now: now.criteria },
  };
  const triggers = scopeTriggers(facts, DEFAULT_POLICY);
  if (!trunkSyncMaySkip(triggers, facts))
    throw new Error("a trunk-sync line needs a scope record whose triggers the sync may skip");
  const item = { kind: "trunk-sync", head: record.event.head, base: trunk };
  return item;
}

/** A scope-open line is admitted only when git, not the record's facts, proves a trigger. */
function scopeOpenFromScope(
  record: NewScopeRecord,
  covered: string,
  scope: number,
  baseline: ScopeBaseline,
  repo: string,
  events: readonly LedgerEvent[],
  prBase?: string,
): InputItem {
  if (record.event.head !== record.head) throw new Error("a scope-open line needs a scope record of the opened head");
  if (record.previous.head !== covered)
    throw new Error("a scope-open line needs a scope record whose previous.head is the last reviewed head");
  const pin = comparisonPin(repo, covered, prBase);
  refuseUnprovenPin(repo, pin, events, "scope-open");
  refuseUntrustedBase(repo, baseline.base, pin, covered, "scope-open");
  refuseUntrustedBase(repo, record.base, pin, covered, "scope-open");
  const reading = readDelta(repo, record.base, record.previous.head, record.event.head);
  const facts: ScopeFacts = {
    delta: reading.delta,
    class_rose: null,
    surface_changed: null,
    intent: { before: null, now: null },
    criteria: { before: null, now: null },
  };
  const triggers = scopeTriggers(facts, DEFAULT_POLICY);
  const outcome = scopeOutcome({ scope, reviewed: true }, triggers, reading.delta, DEFAULT_POLICY);
  const trigger = triggers.fired[0];
  if (outcome !== "new-scope" || trigger === undefined || record.event.trigger !== trigger)
    throw new Error("a scope-open line needs a scope record from ak review scope whose triggers opened a new scope");
  const item = { kind: "scope-open", trigger, head: record.event.head };
  return item;
}

function add(flags: Flags, io: ReviewIo): number {
  const path = required(flags, "--ledger");
  const source = required(flags, "--event");
  const cap = maxRounds(flags, DEFAULT_POLICY);
  const snapshot = flags.one.get("--snapshot");
  const repo = flags.one.get("--repo") ?? process.cwd();
  const text = source === "-" ? (io.stdin ?? (() => readFileSync(0, "utf8")))() : readFileSync(source, "utf8");
  const before = readLedger(path);
  const options: AddOptions = { policy: DEFAULT_POLICY };
  if (snapshot !== undefined) options.snapshot = snapshot;
  if (cap !== undefined) options.maxRounds = cap;
  const parsed: unknown = JSON.parse(text);
  const asScope = validateScopeRecord();
  const asCarry = validateCarryScope();
  const asTrunkSync = validateTrunkSyncScope();
  const asOpened = validateNewScope();
  let items: InputItem[];
  if (asScope(parsed)) {
    const state = fold(before.events, DEFAULT_POLICY);
    const covered = state.covered_head;
    const previousPath = flags.one.get("--previous");
    const prBase = flags.one.get("--base");
    if (asCarry(parsed)) {
      if (previousPath === undefined || covered === null)
        throw new UsageError("--previous is required: a carry line needs the last reviewed scope record");
      items = [carryFromScope(parsed, covered, readBaseline(previousPath, covered), repo, before.events, prBase)];
    } else if (asTrunkSync(parsed)) {
      if (previousPath === undefined || covered === null)
        throw new UsageError("--previous is required: a trunk-sync line needs the last reviewed scope record");
      items = [
        trunkSyncFromScope(
          parsed,
          covered,
          readBaseline(previousPath, covered),
          repo,
          before.events,
          triggerInputs(flags),
          prBase,
        ),
      ];
    } else if (asOpened(parsed)) {
      if (previousPath === undefined || covered === null)
        throw new UsageError("--previous is required: a scope-open line needs the last reviewed scope record");
      items = [
        scopeOpenFromScope(
          parsed,
          covered,
          state.scope,
          readBaseline(previousPath, covered),
          repo,
          before.events,
          prBase,
        ),
      ];
    } else if ("outcome" in parsed && parsed.outcome === "new-scope") {
      throw new Error("a scope-open line needs a scope record from ak review scope");
    } else {
      throw new Error("a carry line needs a scope record whose outcome is carry");
    }
  } else {
    items = parseInput(text);
    if (items.some((item) => item.kind === "carry"))
      throw new Error("a carry line needs a scope record whose outcome is carry");
    if (items.some((item) => item.kind === "trunk-sync"))
      throw new Error("a trunk-sync line needs a scope record whose outcome is trunk-sync");
    if (items.some((item) => item.kind === "scope-open"))
      throw new Error("a scope-open line needs a scope record from ak review scope");
  }
  const result = addEvents(before.events, items, options);
  appendLedger(path, result.appended, before.unterminated);
  const after = readLedger(path);
  const record = {
    schema: "review-ledger-add",
    schema_version: 1,
    ledger: ledgerRef(path, after),
    appended: result.appended,
    outcomes: result.outcomes,
    grants: [],
    note: NOTE,
  };
  emit(
    io,
    flags.one.get("--out"),
    `review ledger add lines=${result.appended.length} seq=${after.events.length}`,
    record,
  );
  return 0;
}

function show(flags: Flags, io: ReviewIo): number {
  const path = required(flags, "--ledger");
  const file = readLedger(path);
  const state = fold(file.events, DEFAULT_POLICY);
  const record = {
    schema: "review-ledger-state",
    schema_version: 1,
    ledger: ledgerRef(path, file),
    policy: DEFAULT_POLICY,
    state,
    grants: [],
    note: NOTE,
  };
  emit(
    io,
    flags.one.get("--out"),
    `review ledger scope=${state.scope} round=${state.round} rows=${state.rows.length} problems=${state.problems.length}`,
    record,
  );
  return state.problems.length === 0 ? 0 : 1;
}

function decideCommand(flags: Flags, io: ReviewIo): number {
  const path = required(flags, "--ledger");
  const head = required(flags, "--head");
  const seats = required(flags, "--seats");
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)) throw new UsageError("--head is a full commit id");
  if (!/^[1-9][0-9]?$/.test(seats)) throw new UsageError("--seats is a count from 1");
  const file = readLedger(path);
  const context = {
    head,
    seats_required: Number(seats),
    evidence_missing: flags.many.get("--missing-evidence") ?? [],
    integrity_failures: flags.many.get("--integrity-failure") ?? [],
  };
  const decision = decide(file.events, DEFAULT_POLICY, context);
  const state = fold(file.events, DEFAULT_POLICY);
  const record = {
    schema: "review-decision",
    schema_version: 1,
    ledger: ledgerRef(path, file),
    policy: DEFAULT_POLICY,
    context,
    ...decision,
    repeats: state.repeats,
    flips: state.flips,
    grants: [],
    note: NOTE,
  };
  emit(io, flags.one.get("--out"), `review ${decision.verdict} action=${decision.action}`, record);
  return decision.verdict === "approved" ? 0 : 1;
}

/** What a later `scope` run reads back from the record of the last reviewed round. */
interface ScopeBaseline {
  head: string;
  /** The resolved comparison base pinned when that round was scoped. */
  base: string;
  class: keyof typeof CLASS_RANK | null;
  intent: string | null;
  criteria: string | null;
  review_surface_changed: boolean | null;
}

let baselineValidator: ValidateFunction<ScopeBaseline> | null = null;

/** The members of a `scope` record that a later run reads. The record's other members are not read back. */
function validateBaseline(): ValidateFunction<ScopeBaseline> {
  baselineValidator ??= new Ajv2020({ strict: false }).compile<ScopeBaseline>({
    type: "object",
    required: ["schema", "schema_version", "head", "base", "class", "intent", "criteria", "review_surface_changed"],
    properties: {
      schema: { const: "review-scope" },
      schema_version: { const: 1 },
      head: { type: "string", pattern: "^[0-9a-f]{40}([0-9a-f]{24})?$" },
      base: COMMIT,
      class: { enum: [...Object.keys(CLASS_RANK), null] },
      intent: DIGEST,
      criteria: DIGEST,
      review_surface_changed: { type: ["boolean", "null"] },
    },
  });
  return baselineValidator;
}

/** The `scope` record of the last reviewed round, which must be the record of `reviewed`. */
function readBaseline(path: string, reviewed: string): ScopeBaseline {
  if (!existsSync(path)) throw new UsageError(`--previous ${path} does not exist`);
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`--previous ${path} is not JSON`);
  }
  const valid = validateBaseline();
  if (!valid(value)) throw new Error(`--previous ${path} is not a record of ak review scope`);
  if (value.head !== reviewed)
    throw new Error(
      `--previous ${path} is the record of ${value.head}, and the last reviewed head is ${reviewed}: give the record of that head, or none`,
    );
  return value;
}

/** The current trigger inputs, read from the files the caller names, never from a submitted record. */
interface TriggerInputs {
  merge: ReturnType<typeof readMergeRecord> | null;
  intent: string | null;
  criteria: string | null;
}

function triggerInputs(flags: Flags): TriggerInputs {
  const recordPath = flags.one.get("--record");
  return {
    merge: recordPath === undefined ? null : readMergeRecord(recordPath, process.cwd(), "--record"),
    intent: fileDigest(flags, "--intent"),
    criteria: fileDigest(flags, "--criteria"),
  };
}

function fileDigest(flags: Flags, name: string): string | null {
  const path = flags.one.get(name);
  if (path === undefined) return null;
  if (!existsSync(path)) throw new UsageError(`${name} ${path} does not exist`);
  return sha256(readFileSync(path));
}

/** An input the last round's record holds must be given again, so a trigger evaluated once is never dropped. */
function requireAgain(flags: Flags, name: string, held: string | null): void {
  if (held !== null && flags.one.get(name) === undefined)
    throw new UsageError(`${name} is required: the record of the last reviewed round holds its value`);
}

function scopeCommand(flags: Flags, io: ReviewIo): number {
  const path = required(flags, "--ledger");
  const repo = flags.one.get("--repo") ?? process.cwd();
  // Every required flag is read before the repository is: a missing flag is a usage error, whatever the repository holds.
  const revisions = { base: required(flags, "--base"), head: required(flags, "--head") };
  const base = resolveCommit(repo, revisions.base, "--base");
  const head = resolveCommit(repo, revisions.head, "--head");
  const file = readLedger(path);
  const state = fold(file.events, DEFAULT_POLICY);
  if (state.problems.length > 0) throw new Error(`the ledger has refused lines: ${state.problems.join("; ")}`);
  if (state.open !== null)
    throw new Error(`round ${state.open.round} of scope ${state.open.scope} is open: close it before the next scope`);
  const inputs = triggerInputs(flags);
  const merge = inputs.merge;
  const now = { class: merge?.class ?? null, intent: inputs.intent, criteria: inputs.criteria };
  const reviewed = state.covered_head;
  const position = { scope: state.scope, reviewed: reviewed !== null };
  // Before round 1 of a scope there is no reviewed head, so nothing is compared and `--previous` is not read.
  const previousPath = reviewed === null ? undefined : flags.one.get("--previous");
  if (reviewed !== null && previousPath === undefined)
    throw new UsageError(
      `--previous is required: the ledger holds a reviewed round at ${reviewed}, so give the scope record of that head`,
    );
  const before = reviewed === null || previousPath === undefined ? null : readBaseline(previousPath, reviewed);
  if (merge !== null && merge.head !== head)
    throw new UsageError(
      `--record is the record of ${merge.head ?? "no head"}, and --head is ${head}: give the merge-stage record of this head`,
    );
  if (before !== null) {
    requireAgain(flags, "--record", before.class);
    requireAgain(flags, "--intent", before.intent);
    requireAgain(flags, "--criteria", before.criteria);
    if (before.review_surface_changed !== null && merge?.review_surface_changed === undefined)
      throw new UsageError(
        "--record must state review_surface_changed: the record of the last reviewed round holds its value, so run ak delegation --stage merge with --previous",
      );
    if (before.class !== null && reviewed !== null) {
      const ticket = flags.one.get("--ticket");
      const project = flags.one.get("--project");
      if (ticket === undefined || project === undefined)
        throw new UsageError(
          "--ticket and --project are required: the record of the last reviewed round holds a class, so score ak delegation --stage merge at that head",
        );
      const scored = scoreDelegationRun({ ticket, project, stage: "merge", base, head: reviewed }, repo);
      if (scored.class !== before.class)
        throw new UsageError(
          `--previous class is ${before.class}, and merge-stage scoring at ${reviewed} is ${scored.class}`,
        );
    }
  }
  const reading =
    reviewed === null ? null : readDelta(repo, base, resolveCommit(repo, reviewed, "the last reviewed head"), head);
  const facts: ScopeFacts | null =
    reading === null
      ? null
      : {
          delta: reading.delta,
          class_rose:
            before === null || before.class === null || now.class === null
              ? null
              : CLASS_RANK[now.class] > CLASS_RANK[before.class],
          surface_changed: merge?.review_surface_changed ?? null,
          intent: { before: before?.intent ?? null, now: now.intent },
          criteria: { before: before?.criteria ?? null, now: now.criteria },
        };
  const triggers = facts === null ? null : scopeTriggers(facts, DEFAULT_POLICY);
  let outcome = scopeOutcome(position, triggers, facts?.delta ?? null, DEFAULT_POLICY);
  // Only the git merge proof sets trunk-sync, and only over the size triggers it may skip.
  let trunk: string | null = null;
  if (
    reviewed !== null &&
    reading !== null &&
    facts !== null &&
    triggers !== null &&
    outcome !== "full" &&
    position.scope <= DEFAULT_POLICY.max_scopes &&
    trunkSyncMaySkip(triggers, facts)
  ) {
    const last = resolveCommit(repo, reviewed, "the last reviewed head");
    trunk = proveTrunkSync(repo, base, last, head, trunkTip(repo), reading.delta);
    if (trunk !== null) outcome = "trunk-sync";
  }
  const trigger = triggers?.fired[0];
  const event =
    outcome === "new-scope" && trigger !== undefined
      ? { kind: "scope-open", trigger, head }
      : outcome === "carry" && head !== reviewed
        ? { kind: "carry", head }
        : outcome === "trunk-sync" && trunk !== null
          ? { kind: "trunk-sync", head, base: trunk }
          : null;
  const record = {
    schema: "review-scope",
    schema_version: 1,
    ledger: ledgerRef(path, file),
    policy: DEFAULT_POLICY,
    scope: state.scope,
    reviewed,
    base,
    head,
    outcome,
    triggers: triggers?.fired ?? [],
    reasons: triggers?.reasons ?? [],
    unevaluated: triggers?.unevaluated ?? [],
    pull_request: reading === null ? readHead(repo, base, head) : reading.now,
    previous: reading?.previous ?? null,
    delta: reading?.delta ?? null,
    ...now,
    review_surface_changed: merge?.review_surface_changed ?? null,
    event,
    grants: [],
    note: NOTE,
  };
  emit(
    io,
    flags.one.get("--out"),
    `review scope outcome=${outcome} triggers=${record.triggers.join(",") || "none"} unevaluated=${record.unevaluated.length}`,
    record,
  );
  return 0;
}

/**
 * Exit 0 when the command did its work and, for `decide`, the verdict is `approved`. 1 for any
 * other verdict. 2 for a usage error, or a ledger, a record or a revision that cannot be read.
 * `scope` exits 0 for every outcome: the outcome is in the record and in the line.
 */
export function runReview(argv: readonly string[], io: ReviewIo): number {
  const command = commandOf(argv);
  if (command === undefined) {
    for (const line of USAGE) io.err(line);
    return 2;
  }
  const parsed = parseFlags(argv.slice(command === "decide" || command === "scope" ? 1 : 2), FLAGS[command]);
  if (!parsed.ok) {
    io.err(`ak review: ${parsed.error}`);
    for (const line of USAGE) io.err(line);
    return 2;
  }
  try {
    if (command === "add") return add(parsed.flags, io);
    if (command === "show") return show(parsed.flags, io);
    if (command === "scope") return scopeCommand(parsed.flags, io);
    return decideCommand(parsed.flags, io);
  } catch (cause) {
    io.err(`ak review: ${cause instanceof Error ? cause.message : String(cause)}`);
    if (cause instanceof UsageError) for (const line of USAGE) io.err(line);
    return 2;
  }
}
