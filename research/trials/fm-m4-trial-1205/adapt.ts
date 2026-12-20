/**
 * Host-format adapter for the FM-M4-TRIAL-1205 trial ledgers.
 *
 * `normalize.ts` validates and loads the canonical trial schema frozen in
 * `record-v1.md` section 7. The Dec 13 readout (`readout-2026-12-13.md`)
 * showed that host ledgers wrote heterogeneous shapes, so only a handful of
 * decision rows mapped. This pure module runs before that validation and
 * translates each known host shape into a canonical row:
 *
 *   decision-log style  no `event`; `ts`/`asked_at`/`answered_at`/`latency_s`
 *   type style          `type=decision`, `type=merged_pr`, `id` for the row id
 *   merged_pr style     `kind=merged_pr`, a combined `pr` reference, `pr_number`
 *   owner style         `human_ask`/`owner_ask`/`owner_answer`, `owner_*` fields
 *   council style       `council_verdict`/`verdict` outcome rows
 *
 * Canonical rows (a known `event`) pass through unchanged, so the frozen
 * fail-closed validation in `normalize.ts` keeps its exact behavior. A
 * non-canonical row is adapted only when it carries an explicit legacy
 * marker (a `type` discriminator, a discriminator alias, or an alias field
 * such as `latency_s`); a canonical-shaped row with no marker stays a
 * diagnostic, never a guess.
 *
 * Nothing measurable is invented. Decision ids, ask/answer timestamps and
 * the chooser must be present or derivable (`latency_s` supplies a missing
 * endpoint timestamp; `ts` supplies `answered_at` only when an answer proves
 * the row settled; `picked_recommended` derives from answer and
 * recommended). Descriptive fields that the readout never measures (`kind`,
 * `question`, `options`, `recommended`, `free_text`) take documented
 * defaults. Latency itself is not stored: the readout recomputes it from
 * `asked_at`/`answered_at`, which this adapter preserves or derives.
 *
 * Every unmappable row returns an explicit diagnostic naming what is
 * missing; there are no silent drops. Ask/answer line pairs join
 * deterministically by (machine, decision_id) in `adaptRows`; decision
 * rewrites stay separate rows because `readout.sql` deduplicates them by
 * latest `ts` per (machine, decision_id), ties by import order.
 */

export interface AdaptContext {
  machine: string;
  arm: "treatment" | "control";
}

export type AdaptResult = { ok: true; row: Record<string, unknown> } | { ok: false; reason: string };

export interface AdaptDiagnostic {
  index: number;
  reason: string;
}

export interface AdaptRowsResult {
  rows: Record<string, unknown>[];
  /** `rowIndexes[i]` is the input index that produced `rows[i]`. */
  rowIndexes: number[];
  diagnostics: AdaptDiagnostic[];
}

/** Discriminator token (lowercase, underscores) to canonical event. */
const DISCRIMINATORS = new Map<string, string>([
  ["decision", "decision"],
  ["human_ask", "decision"],
  ["human_answer", "decision"],
  ["owner_ask", "decision"],
  ["owner_answer", "decision"],
  ["council_verdict", "decision"],
  ["council_decision", "decision"],
  ["merged_pr", "pr_merged"],
  ["pr_merged", "pr_merged"],
  ["merge", "pr_merged"],
  ["revert", "revert"],
  ["reverted", "revert"],
  ["reopen", "reopen"],
  ["reopened", "reopen"],
]);

/** `kind` doubles as the decision category, so only unambiguous values discriminate. */
const KIND_DISCRIMINATORS = new Set([
  "human_ask",
  "owner_ask",
  "owner_answer",
  "human_answer",
  "council_verdict",
  "merged_pr",
  "pr_merged",
  "merge",
  "revert",
  "reopen",
]);

const ANSWER_PARTS = new Set(["owner_answer", "human_answer"]);

/** Fields that only legacy writers emit; presence marks a row as adaptable. */
const LEGACY_FIELDS = [
  "type",
  "id",
  "decisionId",
  "latency_s",
  "latencySec",
  "latency_seconds",
  "wait_s",
  "duration_s",
  "ask_at",
  "answer_at",
  "responded_at",
  "decided_at",
  "owner_asked_at",
  "owner_answered_at",
  "owner_answer",
  "owner_ask",
  "human_asked_at",
  "verdict",
  "outcome",
  "councilOutcome",
  "council_at",
  "council_ts",
  "council_started_at",
  "pr",
  "pr_id",
  "pr_number",
  "prNumber",
  "repository",
  "mergedAt",
  "merge_at",
  "revert_at",
  "decided_by",
  "actor",
  "route",
  "host",
  "hostname",
  "device",
  "timestamp",
  "logged_at",
  "category",
  "prompt",
  "text",
  "title",
  "summary",
  "recommendation",
  "suggested",
  "default_option",
  "note",
  "notes",
  "context",
  "detail",
  "reason",
  "choice",
  "picked",
  "selected",
  "response",
  "changed",
  "overturned",
];

type Internal =
  | { kind: "row"; row: Record<string, unknown> }
  | { kind: "diag"; reason: string }
  | {
      kind: "answer";
      reason: string;
      decisionId: string;
      machine: string;
      arm: string;
      councilOutcome: string | null;
      councilAt: string | null;
      recommended: string;
      answeredAt: string | undefined;
      latencyS: number | undefined;
      answer: string | undefined;
      picked: boolean | undefined;
      ts: string | undefined;
      chooser: string | undefined;
      freeText: string;
    };

const has = (raw: Record<string, unknown>, key: string): boolean => Object.hasOwn(raw, key) && raw[key] !== undefined;

function firstValue(raw: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) if (has(raw, key)) return raw[key];
  return undefined;
}

function firstString(raw: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function token(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim().toLowerCase().replaceAll("-", "_") : undefined;
}

const CANONICAL_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const OFFSET_INSTANT = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)([+-]\d{2})(?::?(\d{2}))$/;
const NAIVE_INSTANT = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)Z?$/;

function validUtc(value: unknown): value is string {
  if (typeof value !== "string" || !CANONICAL_INSTANT.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 19) === value.slice(0, 19);
}

type Instant = { ok: true; value: string } | { ok: false; reason: string };

export function canonicalInstant(value: string): string {
  const fraction = value.slice(19, -1).replace(/^\./, "").replace(/0+$/, "") || "0";
  return `${value.slice(0, 19)}.${fraction}Z`;
}

const text = (value: unknown): boolean => typeof value === "string";
const nonempty = (value: unknown): boolean => typeof value === "string" && value.trim().length > 0;
const boolean = (value: unknown): boolean => typeof value === "boolean";
const nullable =
  (check: (value: unknown) => boolean) =>
  (value: unknown): boolean =>
    value === null || check(value);
const chooser = (value: unknown): boolean => value === "human" || value === "council" || value === "unattended-policy";
const prNumber = (value: unknown): boolean => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const ENVELOPE = {
  machine: nonempty,
  arm: (value: unknown): boolean => value === "treatment" || value === "control",
  ts: validUtc,
};
const FIELDS: Record<string, Record<string, (value: unknown) => boolean>> = {
  decision: {
    decision_id: nonempty,
    asked_at: validUtc,
    council_asked_at: (value) => value === undefined || nullable(validUtc)(value),
    answered_at: nullable(validUtc),
    chooser,
    kind: nonempty,
    question: nonempty,
    options: (value) => Array.isArray(value) && value.every((option: unknown) => typeof option === "string"),
    recommended: text,
    answer: nullable(text),
    picked_recommended: nullable(boolean),
    free_text: text,
    council_outcome: (value) =>
      value === undefined ||
      value === null ||
      value === "split" ||
      value === "veto" ||
      value === "seat-unavailable" ||
      value === "not-eligible",
  },
  pr_merged: { repo: nonempty, number: prNumber, merged_at: validUtc },
  revert: {
    revert_id: nonempty,
    repo: nonempty,
    number: prNumber,
    reverted_at: validUtc,
    reverts_pr_id: nonempty,
    free_text: text,
  },
  reopen: {
    reopen_id: nonempty,
    reopens_decision_id: nonempty,
    asked_at: validUtc,
    answered_at: nullable(validUtc),
    chooser,
    changed_outcome: boolean,
    free_text: text,
  },
};

export function canonicalProblem(row: Record<string, unknown>): string | null {
  const event = row.event;
  if (typeof event !== "string" || !Object.hasOwn(FIELDS, event)) {
    return `missing or unknown event kind: ${discriminatorLabel(row)}`;
  }
  const invalid = Object.entries({ ...ENVELOPE, ...FIELDS[event] })
    .filter(([key, check]) => !check(row[key]))
    .map(([key]) => key);
  if (invalid.length) return `${event} row invalid or missing ${invalid.join(", ")}`;
  return event === "decision" ? decisionRouteProblem(row) : null;
}

function decisionRouteProblem(row: Record<string, unknown>): string | null {
  const pending = row.answered_at === null;
  if (
    pending
      ? row.answer !== null || row.picked_recommended !== null
      : row.answer === null || row.picked_recommended === null
  ) {
    return "answered_at, answer and picked_recommended must be all null or all populated";
  }
  const outcome = row.council_outcome ?? null;
  const councilAskedAt = row.council_asked_at;
  if (outcome === "split" || outcome === "veto") {
    if (councilAskedAt == null) return `${outcome} requires council_asked_at`;
    const validTimes =
      validUtc(councilAskedAt) && validUtc(row.asked_at) && compareTime(councilAskedAt, row.asked_at) <= 0;
    return row.chooser === "human" && validTimes
      ? null
      : `${outcome} requires chooser=human and council_asked_at at or before asked_at`;
  }
  if (councilAskedAt !== undefined && councilAskedAt !== null) {
    return "council_asked_at is only valid for split or veto";
  }
  if (outcome === "seat-unavailable") {
    return row.chooser === "council" && row.answered_at === null
      ? null
      : "seat-unavailable requires an unanswered council-routed row";
  }
  if (outcome === "not-eligible" && row.chooser !== "human") {
    return "not-eligible requires chooser=human";
  }
  return null;
}

function compareTime(a: string, b: string): number {
  const left = canonicalInstant(a).slice(0, -1);
  const right = canonicalInstant(b).slice(0, -1);
  return left < right ? -1 : left > right ? 1 : 0;
}

function toInstant(value: unknown, field: string): Instant {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = Math.abs(value) < 1e12 ? Math.round(value * 1000) : Math.round(value);
    const date = new Date(ms);
    return Number.isFinite(date.getTime())
      ? { ok: true, value: date.toISOString() }
      : { ok: false, reason: `invalid timestamp in ${field}: ${JSON.stringify(value)} (expected ISO 8601)` };
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (validUtc(text)) return { ok: true, value: text };
    const offset = OFFSET_INSTANT.exec(text);
    if (offset) {
      const local = `${offset[1]}T${offset[2]}`;
      const parsed = new Date(`${local.slice(0, 19)}${offset[3]}:${offset[4]}`);
      if (validUtc(`${local}Z`) && Number.isFinite(parsed.getTime()) && parsed.toISOString().length === 24) {
        return { ok: true, value: parsed.toISOString().slice(0, 20) + local.slice(20).padEnd(3, "0") + "Z" };
      }
    }
    const naive = NAIVE_INSTANT.exec(text);
    if (naive) {
      const utc = `${naive[1]}T${naive[2]}Z`;
      if (validUtc(utc)) return { ok: true, value: utc };
    }
  }
  return { ok: false, reason: `invalid timestamp in ${field}: ${JSON.stringify(value)} (expected ISO 8601)` };
}

function addSeconds(instant: string, seconds: number): Instant {
  const invalid = { ok: false, reason: "latency_s produces an invalid timestamp" } as const;
  if (!validUtc(instant)) return invalid;
  const fraction = instant.slice(20, -1);
  const [mantissa = "", exponent = "0"] = Math.abs(seconds).toString().split("e");
  const [whole = "", decimal = ""] = mantissa.split(".");
  const places = decimal.length - Number(exponent);
  const width = Math.max(3, fraction.length, places);
  const scale = 10n ** BigInt(width);
  const delta = BigInt(whole + decimal) * 10n ** BigInt(width - places);
  const ticks = BigInt(fraction.padEnd(width, "0")) + (seconds < 0 ? -delta : delta);
  const remainder = ((ticks % scale) + scale) % scale;
  const date = new Date(Date.parse(instant.slice(0, 19) + "Z") + Number((ticks - remainder) / scale) * 1000);
  if (!(date.getUTCFullYear() >= 0 && date.getUTCFullYear() <= 9999)) return invalid;
  return { ok: true, value: date.toISOString().slice(0, 20) + remainder.toString().padStart(width, "0") + "Z" };
}

function latencyOf(raw: Record<string, unknown>): { value: number | undefined } | { reason: string } {
  const value = firstValue(raw, ["latency_s", "latencySec", "latency_seconds", "wait_s", "duration_s"]);
  if (value === undefined || value === null) return { value: undefined };
  const numeric =
    typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  if (!Number.isFinite(numeric) || numeric < 0) {
    return { reason: `invalid latency_s: ${JSON.stringify(value)} (expected a non-negative number of seconds)` };
  }
  return { value: numeric };
}

const CHOOSERS = new Map<string, string>([
  ["human", "human"],
  ["owner", "human"],
  ["user", "human"],
  ["manual", "human"],
  ["council", "council"],
  ["panel", "council"],
  ["unattended_policy", "unattended-policy"],
  ["unattended", "unattended-policy"],
  ["policy", "unattended-policy"],
  ["auto", "unattended-policy"],
  ["automatic", "unattended-policy"],
]);

type Outcome = { councilOutcome: string | null; settledCouncilVerdict: boolean } | { reason: string };

function outcomeOf(raw: Record<string, unknown>): Outcome {
  const value = firstValue(raw, ["council_outcome", "councilOutcome", "verdict", "outcome"]);
  if (value === undefined || value === null) return { councilOutcome: null, settledCouncilVerdict: false };
  const word = token(value);
  if (word === "split" || word === "veto") return { councilOutcome: word, settledCouncilVerdict: false };
  if (word === "seat_unavailable" || word === "unavailable" || word === "no_seat" || word === "pending_seat") {
    return { councilOutcome: "seat-unavailable", settledCouncilVerdict: false };
  }
  if (word === "not_eligible" || word === "ineligible" || word === "human_only") {
    return { councilOutcome: "not-eligible", settledCouncilVerdict: false };
  }
  if (
    word === "unanimous" ||
    word === "agreed" ||
    word === "consensus" ||
    word === "pass" ||
    word === "passed" ||
    word === "approved"
  ) {
    return { councilOutcome: null, settledCouncilVerdict: true };
  }
  return {
    reason: `unknown council outcome: ${JSON.stringify(value)} (expected split, veto, seat-unavailable, not-eligible, or a settled verdict)`,
  };
}

function idOf(raw: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === "string" && value.trim() !== "") return value;
    if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  }
  return undefined;
}

function optionsOf(raw: Record<string, unknown>): { value: string[] } | { reason: string } {
  const value = raw.options;
  if (value === undefined || value === null) return { value: [] };
  if (!Array.isArray(value))
    return { reason: `invalid options: ${JSON.stringify(value)} (expected an array of strings)` };
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string") out.push(entry);
    else if (entry !== null && typeof entry === "object") {
      const label = firstString(entry as Record<string, unknown>, ["label", "value", "id", "name"]);
      if (label === undefined) return { reason: `invalid options entry: ${JSON.stringify(entry)} (expected a string)` };
      out.push(label);
    } else return { reason: `invalid options entry: ${JSON.stringify(entry)} (expected a string)` };
  }
  return { value: out };
}

function envelope(raw: Record<string, unknown>, ctx: AdaptContext): AdaptContext | { reason: string } {
  let machine: string | undefined;
  for (const key of ["machine", "host", "hostname", "device"]) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = raw[key];
    if (typeof value !== "string" || !value.trim()) return { reason: `invalid ${key}` };
    if (machine !== undefined && machine !== value) return { reason: `conflicting machine and ${key}` };
    machine = value;
  }
  const arm = Object.hasOwn(raw, "arm") ? token(raw.arm) : ctx.arm;
  if (arm !== "control" && arm !== "treatment") return { reason: "invalid arm" };
  return { machine: machine ?? ctx.machine, arm };
}

/** Converts the first present field; an explicit null stays null, absence stays absent. */
function instantField(
  raw: Record<string, unknown>,
  keys: string[],
  field: string,
): { value: string | null | undefined } | { reason: string } {
  const value = firstValue(raw, keys);
  if (value === undefined) return { value: undefined };
  if (value === null) return { value: null };
  const instant = toInstant(value, field);
  return instant.ok ? { value: instant.value } : { reason: instant.reason };
}

function endpoint(raw: Record<string, unknown>, field: "asked_at" | "answered_at"): ReturnType<typeof instantField> {
  const specific = field === "asked_at" ? ["owner_asked_at", "human_asked_at"] : ["owner_answered_at"];
  let value: string | undefined;
  for (const key of specific) {
    if (raw[key] == null) continue;
    const instant = toInstant(raw[key], field);
    if (!instant.ok) return { reason: instant.reason };
    if (value && compareTime(value, instant.value) !== 0) return { reason: "conflicting human ask times" };
    value = instant.value;
  }
  if (value) return { value };
  return field === "asked_at"
    ? instantField(raw, ["asked_at", "ask_at", "askedAt", "question_at"], field)
    : instantField(raw, ["answered_at", "answer_at", "answeredAt", "responded_at", "decided_at"], field);
}

function chooserOf(raw: Record<string, unknown>): { value: string | undefined } | { reason: string } {
  const value = firstValue(raw, ["chooser", "decided_by", "actor", "route"]);
  if (value === undefined || value === null) return { value: undefined };
  const mapped = CHOOSERS.get(token(value) ?? "");
  return mapped === undefined
    ? { reason: `unknown chooser: ${JSON.stringify(value)} (expected human, council, or unattended-policy)` }
    : { value: mapped };
}

function adaptDecision(
  raw: Record<string, unknown>,
  ctx: AdaptContext,
  discriminator: string | undefined,
  pairAnswers: boolean,
): Internal {
  const decisionId = idOf(raw, ["decision_id", "decisionId", "id"]);
  if (decisionId === undefined) {
    return {
      kind: "diag",
      reason: "decision row missing decision_id (checked decision_id, decisionId, id); ids are never invented",
    };
  }
  const asked = endpoint(raw, "asked_at");
  if ("reason" in asked) return { kind: "diag", reason: asked.reason };
  const answered = endpoint(raw, "answered_at");
  if ("reason" in answered) return { kind: "diag", reason: answered.reason };
  const councilAt = instantField(
    raw,
    ["council_asked_at", "council_at", "council_ts", "council_started_at"],
    "council_asked_at",
  );
  if ("reason" in councilAt) return { kind: "diag", reason: councilAt.reason };
  const ts = instantField(raw, ["ts", "timestamp", "logged_at"], "ts");
  if ("reason" in ts) return { kind: "diag", reason: ts.reason };
  const latency = latencyOf(raw);
  if ("reason" in latency) return { kind: "diag", reason: latency.reason };
  const chooser = chooserOf(raw);
  if ("reason" in chooser) return { kind: "diag", reason: chooser.reason };
  const options = optionsOf(raw);
  if ("reason" in options) return { kind: "diag", reason: options.reason };
  const outcome = outcomeOf(raw);
  if ("reason" in outcome) return { kind: "diag", reason: outcome.reason };

  const { machine, arm } = ctx;
  const answerText = firstString(raw, ["answer", "owner_answer", "choice", "picked", "selected", "response"]);
  const answerPresent = answerText !== undefined && answerText.trim() !== "";
  const pickedRaw = firstValue(raw, ["picked_recommended", "pickedRecommended", "accepted_recommendation"]);
  const picked = typeof pickedRaw === "boolean" ? pickedRaw : undefined;
  if (pickedRaw !== undefined && pickedRaw !== null && picked === undefined) {
    return {
      kind: "diag",
      reason: `decision ${decisionId}: invalid picked_recommended: ${JSON.stringify(pickedRaw)} (expected a boolean)`,
    };
  }
  const recommended = firstString(raw, ["recommended", "recommendation", "suggested", "default_option"]) ?? "";
  const freeText = firstString(raw, ["free_text", "note", "notes", "context", "detail", "reason"]) ?? "";

  const humanAnswer =
    (discriminator !== undefined && ANSWER_PARTS.has(discriminator)) ||
    raw.owner_answer != null ||
    raw.owner_answered_at != null;
  const humanRoute =
    humanAnswer ||
    discriminator === "owner_ask" ||
    discriminator === "human_ask" ||
    raw.owner_asked_at != null ||
    raw.human_asked_at != null ||
    (typeof raw.owner_ask === "string" && raw.owner_ask.trim() !== "");
  const verdictRoute =
    outcome.councilOutcome === "seat-unavailable" || outcome.settledCouncilVerdict
      ? "council"
      : outcome.councilOutcome !== null
        ? "human"
        : undefined;
  const councilRoute = discriminator === "council_verdict" || discriminator === "council_decision";
  const route = verdictRoute ?? (councilRoute ? "council" : humanRoute ? "human" : undefined);
  const resolvedChooser = chooser.value ?? route;
  if ((humanRoute && resolvedChooser !== "human") || (route && resolvedChooser !== route)) {
    return { kind: "diag", reason: `decision ${decisionId}: conflicting chooser and route` };
  }

  let askedAt = asked.value ?? undefined;
  let answeredAt = answered.value ?? undefined;
  const settledHint = answeredAt !== undefined || answerPresent || picked !== undefined || outcome.settledCouncilVerdict;
  if (askedAt === undefined && !(pairAnswers && humanAnswer) && settledHint && latency.value !== undefined) {
    answeredAt ??= ts.value ?? undefined;
    if (answeredAt !== undefined) {
      const derived = addSeconds(answeredAt, -latency.value);
      if (!derived.ok) return { kind: "diag", reason: derived.reason };
      askedAt = derived.value;
    }
  }
  if (askedAt === undefined) {
    const reason =
      `decision ${decisionId}: missing asked_at and cannot derive it ` +
      "(need asked_at/owner_asked_at, or answered_at with latency_s)";
    if (settledHint || humanAnswer) {
      return {
        kind: "answer",
        reason,
        decisionId,
        machine,
        answeredAt,
        latencyS: latency.value,
        answer: answerPresent ? answerText : undefined,
        picked,
        ts: ts.value ?? undefined,
        chooser: resolvedChooser,
        arm,
        councilOutcome: outcome.councilOutcome,
        councilAt: councilAt.value ?? null,
        recommended,
        freeText,
      };
    }
    return { kind: "diag", reason };
  }

  let answer: string | null = null;
  let pickedRecommended: boolean | null = null;
  if (settledHint) {
    if (answeredAt === undefined) {
      if (latency.value !== undefined) {
        const derived = addSeconds(askedAt, latency.value);
        if (!derived.ok) return { kind: "diag", reason: derived.reason };
        answeredAt = derived.value;
      } else if (ts.value !== undefined && ts.value !== null) answeredAt = ts.value;
      else {
        return {
          kind: "diag",
          reason: `decision ${decisionId}: missing answered_at and cannot derive it (need answered_at, latency_s, or ts)`,
        };
      }
    }
    answer = answerPresent ? (answerText as string) : picked === true && recommended !== "" ? recommended : null;
    if (answer === null) {
      return {
        kind: "diag",
        reason:
          `decision ${decisionId}: settled row missing answer ` +
          "(need answer/owner_answer/choice, or picked_recommended=true with a recommended value)",
      };
    }
    pickedRecommended = picked ?? (recommended !== "" ? answer === recommended : null);
    if (pickedRecommended === null) {
      return {
        kind: "diag",
        reason: `decision ${decisionId}: settled row missing picked_recommended and no recommended value derives it`,
      };
    }
  }

  if (resolvedChooser === undefined) {
    return {
      kind: "diag",
      reason: `decision ${decisionId}: missing chooser (checked chooser, decided_by, actor, route)`,
    };
  }
  const kindText = firstString(raw, ["kind", "category", "topic"]);
  const kind =
    kindText !== undefined && kindText.trim() !== "" && !DISCRIMINATORS.has(token(kindText) ?? "")
      ? kindText
      : "decision";
  const ownerAskText = firstString(raw, ["owner_ask", "ask"]);
  const question =
    firstString(raw, ["question", "prompt", "text", "title", "summary"]) ??
    (ownerAskText !== undefined && !toInstant(ownerAskText, "asked_at").ok ? ownerAskText : undefined) ??
    "(not recorded)";
  const row = {
    event: "decision",
    machine,
    arm,
    ts: ts.value ?? answeredAt ?? askedAt,
    decision_id: decisionId,
    asked_at: askedAt,
    council_asked_at: councilAt.value ?? null,
    answered_at: answeredAt ?? null,
    chooser: resolvedChooser,
    kind,
    question,
    options: options.value,
    recommended,
    answer,
    picked_recommended: pickedRecommended,
    council_outcome: outcome.councilOutcome,
    free_text: freeText,
  };
  const problem = decisionRouteProblem(row);
  return problem ? { kind: "diag", reason: `decision ${decisionId}: ${problem}` } : { kind: "row", row };
}

function prParts(raw: Record<string, unknown>): { repo: string | undefined; number: number | undefined } {
  let repo = firstString(raw, ["repo", "repository", "repo_full_name"]);
  const numberRaw = firstValue(raw, ["number", "pr_number", "prNumber"]);
  let number =
    typeof numberRaw === "number"
      ? numberRaw
      : typeof numberRaw === "string" && /^\d+$/.test(numberRaw.trim())
        ? Number(numberRaw)
        : undefined;
  if (repo === undefined || number === undefined) {
    for (const ref of [firstString(raw, ["pr_id", "pr", "pr_url"])]) {
      if (ref === undefined) continue;
      const hash = /([^/\s#]+\/[^/\s#]+)#(\d+)/.exec(ref);
      const pull = /\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(ref);
      const match = hash ?? pull;
      if (match) {
        repo ??= match[1];
        number ??= Number(match[2]);
      }
    }
  }
  return { repo, number };
}

function adaptMerge(raw: Record<string, unknown>, ctx: AdaptContext): Internal {
  const { repo, number } = prParts(raw);
  if (repo === undefined || number === undefined) {
    return {
      kind: "diag",
      reason: 'pr_merged row missing repo/number (need repo with number/pr_number, or pr/pr_id as "org/repo#number")',
    };
  }
  const merged = instantField(raw, ["merged_at", "mergedAt", "merge_at", "closed_at"], "merged_at");
  if ("reason" in merged) return { kind: "diag", reason: merged.reason };
  const ts = instantField(raw, ["ts", "timestamp", "logged_at"], "ts");
  if ("reason" in ts) return { kind: "diag", reason: ts.reason };
  const mergedAt = merged.value ?? ts.value ?? undefined;
  if (mergedAt === undefined) {
    return { kind: "diag", reason: "pr_merged row missing merged_at and no ts to fall back on" };
  }
  const { machine, arm } = ctx;
  return {
    kind: "row",
    row: { event: "pr_merged", machine, arm, ts: ts.value ?? mergedAt, repo, number, merged_at: mergedAt },
  };
}

function adaptRevertReopen(raw: Record<string, unknown>, ctx: AdaptContext, event: "revert" | "reopen"): Internal {
  const { machine, arm } = ctx;
  const ts = instantField(raw, ["ts", "timestamp", "logged_at"], "ts");
  if ("reason" in ts) return { kind: "diag", reason: ts.reason };
  const freeText = firstString(raw, ["free_text", "note", "notes", "context", "detail", "reason"]) ?? "";
  if (event === "revert") {
    const reverted = instantField(raw, ["reverted_at", "revert_at"], "reverted_at");
    if ("reason" in reverted) return { kind: "diag", reason: reverted.reason };
    const { repo, number } = prParts(raw);
    const revertedAt = reverted.value ?? ts.value ?? undefined;
    return {
      kind: "row",
      row: {
        event,
        machine,
        arm,
        ts: ts.value ?? revertedAt,
        revert_id: idOf(raw, ["revert_id", "id"]),
        repo,
        number,
        reverted_at: revertedAt,
        reverts_pr_id: firstString(raw, ["reverts_pr_id", "reverts"]),
        free_text: freeText,
      },
    };
  }
  const asked = endpoint(raw, "asked_at");
  if ("reason" in asked) return { kind: "diag", reason: asked.reason };
  const answered = endpoint(raw, "answered_at");
  if ("reason" in answered) return { kind: "diag", reason: answered.reason };
  const chooser = chooserOf(raw);
  if ("reason" in chooser) return { kind: "diag", reason: chooser.reason };
  return {
    kind: "row",
    row: {
      event,
      machine,
      arm,
      ts: ts.value ?? answered.value ?? asked.value ?? undefined,
      reopen_id: idOf(raw, ["reopen_id", "id"]),
      reopens_decision_id: idOf(raw, ["reopens_decision_id", "decision_id"]),
      asked_at: asked.value ?? undefined,
      answered_at: answered.value ?? null,
      chooser: chooser.value,
      changed_outcome: firstValue(raw, ["changed_outcome", "changed", "overturned"]),
      free_text: freeText,
    },
  };
}

function resolveDiscriminator(raw: Record<string, unknown>): { event: string; token: string } | null {
  for (const key of ["event", "type"]) {
    const word = token(raw[key]);
    const event = word === undefined ? undefined : DISCRIMINATORS.get(word);
    if (word !== undefined && event !== undefined) return { event, token: word };
  }
  const kindWord = token(raw.kind);
  if (kindWord !== undefined && KIND_DISCRIMINATORS.has(kindWord)) {
    const event = DISCRIMINATORS.get(kindWord);
    if (event !== undefined) return { event, token: kindWord };
  }
  return null;
}

function inferEvent(raw: Record<string, unknown>): string | null {
  const decisionish =
    idOf(raw, ["decision_id", "decisionId", "id"]) !== undefined ||
    has(raw, "asked_at") ||
    has(raw, "owner_asked_at") ||
    has(raw, "chooser") ||
    has(raw, "decided_by") ||
    has(raw, "question") ||
    has(raw, "latency_s");
  const { repo, number } = prParts(raw);
  const mergeish = (repo !== undefined && number !== undefined) || has(raw, "merged_at") || has(raw, "mergedAt");
  if (mergeish && !decisionish) return "pr_merged";
  if (decisionish) return "decision";
  if (has(raw, "reverts_pr_id") || has(raw, "reverted_at")) return "revert";
  if (has(raw, "reopens_decision_id") || has(raw, "changed_outcome")) return "reopen";
  return null;
}

function discriminatorLabel(raw: Record<string, unknown>): string {
  for (const key of ["event", "type", "kind"]) {
    const value = raw[key];
    if (typeof value === "string") return JSON.stringify(value);
  }
  return "(absent)";
}

function adaptInternal(raw: Record<string, unknown>, ctx: AdaptContext, pairAnswers: boolean): Internal {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { kind: "diag", reason: "event must be a JSON object" };
  }
  const eventValue = raw.event;
  if (typeof eventValue === "string" && Object.hasOwn(FIELDS, eventValue)) {
    const problem = eventValue === "decision" ? canonicalProblem(raw) : null;
    return problem ? { kind: "diag", reason: problem } : { kind: "row", row: raw };
  }
  const discriminator = resolveDiscriminator(raw);
  const legacy = discriminator !== null || LEGACY_FIELDS.some((field) => has(raw, field));
  if (!legacy) {
    return {
      kind: "diag",
      reason:
        `unknown-row: missing or unknown event kind: ${discriminatorLabel(raw)} ` +
        "(no canonical event, known type/kind alias, or legacy field marker)",
    };
  }
  const event = discriminator?.event ?? inferEvent(raw);
  if (event === null) {
    return {
      kind: "diag",
      reason: `unknown-row: unrecognized event kind ${discriminatorLabel(raw)} (no adapter rule matched this row shape)`,
    };
  }
  const source = envelope(raw, ctx);
  if ("reason" in source) return { kind: "diag", reason: source.reason };
  if (event === "decision") return adaptDecision(raw, source, discriminator?.token, pairAnswers);
  if (event === "pr_merged") return adaptMerge(raw, source);
  if (event === "revert" || event === "reopen") return adaptRevertReopen(raw, source, event);
  return {
    kind: "diag",
    reason: `unknown-row: unrecognized event kind ${discriminatorLabel(raw)} (no adapter rule matched this row shape)`,
  };
}

function mergePair(
  askRow: Record<string, unknown>,
  part: Extract<Internal, { kind: "answer" }>,
): Record<string, unknown> | string {
  const askedAt = askRow.asked_at;
  if (!validUtc(askedAt)) return "invalid asked_at";
  if (part.arm !== askRow.arm) return `decision ${part.decisionId}: conflicting arm`;
  if (part.chooser !== undefined && part.chooser !== askRow.chooser) {
    return `decision ${part.decisionId}: conflicting chooser or missing human escalation asked_at`;
  }
  const unavailable = askRow.council_outcome === "seat-unavailable";
  if (unavailable && part.chooser !== "council") return "seat-unavailable requires evidence of council settlement";
  if (part.councilOutcome && askRow.council_outcome && part.councilOutcome !== askRow.council_outcome) {
    return "conflicting council outcomes";
  }
  if (
    part.councilAt &&
    typeof askRow.council_asked_at === "string" &&
    compareTime(part.councilAt, askRow.council_asked_at) !== 0
  ) {
    return "conflicting council_asked_at";
  }
  const recommended =
    typeof askRow.recommended === "string" && askRow.recommended !== "" ? askRow.recommended : part.recommended;
  const answer = part.answer ?? (part.picked === true && recommended !== "" ? recommended : undefined);
  if (answer === undefined) {
    return (
      `decision ${part.decisionId}: settled row missing answer ` +
      "(need answer/owner_answer/choice, or picked_recommended=true with a recommended value)"
    );
  }
  const picked = part.picked ?? (recommended !== "" ? answer === recommended : undefined);
  if (picked === undefined) {
    return `decision ${part.decisionId}: settled row missing picked_recommended and no recommended value derives it`;
  }
  let answeredAt = part.answeredAt;
  if (answeredAt === undefined && part.latencyS !== undefined) {
    const derived = addSeconds(askedAt, part.latencyS);
    if (!derived.ok) return derived.reason;
    answeredAt = derived.value;
  }
  answeredAt ??= part.ts;
  if (answeredAt === undefined) return `decision ${part.decisionId}: missing answered_at, latency_s or ts`;
  const askFree = typeof askRow.free_text === "string" ? askRow.free_text : "";
  const row = {
    ...askRow,
    recommended,
    council_asked_at: part.councilAt ?? askRow.council_asked_at ?? null,
    ts: part.ts ?? answeredAt,
    answered_at: answeredAt,
    answer,
    picked_recommended: picked,
    council_outcome: part.councilOutcome ?? (unavailable ? null : askRow.council_outcome ?? null),
    free_text: askFree !== "" ? askFree : part.freeText,
  };
  return decisionRouteProblem(row) ?? row;
}

export function adaptRow(raw: Record<string, unknown>, ctx: AdaptContext): AdaptResult {
  const internal = adaptInternal(raw, ctx, false);
  if (internal.kind === "row") return { ok: true, row: internal.row };
  return { ok: false, reason: internal.reason };
}

/**
 * Adapts one ledger file. An answer row without `asked_at` joins the pending
 * ask row with the same (machine, decision_id) — the pending rewrite with
 * the latest `ts`, ties by later import order — regardless of line order.
 * Every other rewrite stays a separate row for readout deduplication.
 */
export function adaptRows(raws: Record<string, unknown>[], ctx: AdaptContext): AdaptRowsResult {
  const internals = raws.map((raw) => adaptInternal(raw, ctx, true));
  const asksByKey = new Map<string, { index: number; row: Record<string, unknown> }>();
  internals.forEach((internal, index) => {
    if (internal.kind !== "row") return;
    const row = internal.row;
    if (row.event !== "decision" || row.answered_at !== null) return;
    const key = JSON.stringify([row.machine, row.decision_id]);
    const previous = asksByKey.get(key);
    if (!previous || compareTime(String(row.ts), String(previous.row.ts)) >= 0) {
      asksByKey.set(key, { index, row });
    }
  });
  const pairedAsks = new Map<number, Record<string, unknown>>();
  const diagnostics: AdaptDiagnostic[] = [];
  raws.forEach((raw, index) => {
    const internal = internals[index];
    if (internal?.kind === "diag") diagnostics.push({ index, reason: internal.reason });
    if (internal?.kind !== "answer") return;
    const ask = asksByKey.get(JSON.stringify([internal.machine, internal.decisionId]));
    if (!ask) {
      if (internal.latencyS === undefined) {
        diagnostics.push({ index, reason: internal.reason });
        return;
      }
      const standalone = adaptRow(raw, ctx);
      if (standalone.ok) internals[index] = { kind: "row", row: standalone.row };
      else diagnostics.push({ index, reason: standalone.reason });
      return;
    }
    const merged = mergePair(ask.row, internal);
    if (typeof merged === "string") {
      diagnostics.push({ index, reason: merged });
      return;
    }
    const previous = pairedAsks.get(ask.index);
    if (!previous || compareTime(String(merged.ts), String(previous.ts)) >= 0) pairedAsks.set(ask.index, merged);
    internals[index] = { kind: "row", row: merged };
  });
  for (const ask of asksByKey.values()) {
    const latest = pairedAsks.get(ask.index);
    if (latest && compareTime(String(ask.row.ts), String(latest.ts)) > 0) latest.ts = ask.row.ts;
  }
  const rows: Record<string, unknown>[] = [];
  const rowIndexes: number[] = [];
  internals.forEach((internal, index) => {
    if (internal.kind !== "row" || pairedAsks.has(index)) return;
    rows.push(internal.row);
    rowIndexes.push(index);
  });
  return { rows, rowIndexes, diagnostics };
}
