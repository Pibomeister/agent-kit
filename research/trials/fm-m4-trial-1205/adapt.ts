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
 * deterministically by (machine, decision_id) in `adaptRows`. Earlier decision
 * rewrites stay separate rows so readout deduplication can keep a later
 * settlement: latest `ts` per (machine, decision_id), ties by import order.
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
  ["merged_pr", "pr_merged"],
  ["pr_merged", "pr_merged"],
]);

/** `kind` doubles as the decision category, so only unambiguous values discriminate. */
const KIND_DISCRIMINATORS = new Set([
  "reopen",
  "revert",
  "human_ask",
  "owner_ask",
  "owner_answer",
  "human_answer",
  "council_verdict",
  "merged_pr",
  "pr_merged",
]);

const ANSWER_PARTS = new Set(["owner_answer", "human_answer"]);

const DECISION_MARKERS = [
  "latency_s",
  "owner_asked_at",
  "owner_answered_at",
  "owner_ask",
  "owner_answer",
  "human_asked_at",
  "human_answered_at",
  "verdict",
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
      humanAskedAt: string | undefined;
      ownAskedAt: string | undefined;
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

function discriminatorLabel(raw: Record<string, unknown>): string {
  return JSON.stringify([raw.event, raw.type, raw.kind]);
}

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
  const value = raw.latency_s;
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
  ["council", "council"],
  ["unattended_policy", "unattended-policy"],
]);

type Outcome = { councilOutcome: string | null; settledCouncilVerdict: boolean } | { reason: string };

function outcomeOf(raw: Record<string, unknown>): Outcome {
  if (raw.council_outcome != null && raw.verdict != null && token(raw.council_outcome) !== token(raw.verdict)) {
    return { reason: "conflicting council_outcome and verdict" };
  }
  const value = raw.council_outcome ?? raw.verdict;
  if (value === undefined || value === null) return { councilOutcome: null, settledCouncilVerdict: false };
  const word = token(value);
  if (word === "split" || word === "veto") return { councilOutcome: word, settledCouncilVerdict: false };
  if (word === "seat_unavailable") {
    return { councilOutcome: "seat-unavailable", settledCouncilVerdict: false };
  }
  if (word === "not_eligible") {
    return { councilOutcome: "not-eligible", settledCouncilVerdict: false };
  }
  if (word === "unanimous") {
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
    else return { reason: `invalid options entry: ${JSON.stringify(entry)} (expected a string)` };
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

const HUMAN_ASKED_AT = ["owner_asked_at", "human_asked_at"];
const HUMAN_ANSWERED_AT = ["owner_answered_at", "human_answered_at"];

function endpoint(raw: Record<string, unknown>, field: "asked_at" | "answered_at"): ReturnType<typeof instantField> {
  const specific = field === "asked_at" ? HUMAN_ASKED_AT : HUMAN_ANSWERED_AT;
  let value: string | undefined;
  for (const key of specific) {
    if (raw[key] == null) continue;
    const instant = toInstant(raw[key], field);
    if (!instant.ok) return { reason: instant.reason };
    if (value && compareTime(value, instant.value) !== 0) return { reason: `conflicting human ${field} times` };
    value = instant.value;
  }
  if (value) return { value };
  return instantField(raw, [field], field);
}

function explicitHumanAskedAt(raw: Record<string, unknown>): string | undefined {
  let value: string | undefined;
  for (const key of HUMAN_ASKED_AT) {
    if (raw[key] == null) continue;
    const instant = toInstant(raw[key], "asked_at");
    if (!instant.ok) return undefined;
    if (value !== undefined && compareTime(value, instant.value) !== 0) return undefined;
    value = instant.value;
  }
  return value;
}

function chooserOf(raw: Record<string, unknown>): { value: string | undefined } | { reason: string } {
  const value = raw.chooser;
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
  const decisionId = idOf(raw, ["decision_id", "id"]);
  if (decisionId === undefined) {
    return {
      kind: "diag",
      reason: "decision row missing decision_id (checked decision_id, id); ids are never invented",
    };
  }
  const asked = endpoint(raw, "asked_at");
  if ("reason" in asked) return { kind: "diag", reason: asked.reason };
  const answered = endpoint(raw, "answered_at");
  if ("reason" in answered) return { kind: "diag", reason: answered.reason };
  const councilAt = instantField(raw, ["council_asked_at", "council_at"], "council_asked_at");
  if ("reason" in councilAt) return { kind: "diag", reason: councilAt.reason };
  const ts = instantField(raw, ["ts"], "ts");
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
  for (const key of ["owner_answer", "answer"]) {
    if (raw[key] != null && typeof raw[key] !== "string")
      return { kind: "diag", reason: `decision ${decisionId}: invalid ${key}` };
  }
  const answerText = firstString(raw, ["owner_answer", "answer"]);
  const answerPresent = answerText !== undefined && answerText.trim() !== "";
  const pickedRaw = raw.picked_recommended;
  const picked = typeof pickedRaw === "boolean" ? pickedRaw : undefined;
  if (pickedRaw !== undefined && pickedRaw !== null && picked === undefined) {
    return {
      kind: "diag",
      reason: `decision ${decisionId}: invalid picked_recommended: ${JSON.stringify(pickedRaw)} (expected a boolean)`,
    };
  }
  const recommended = firstString(raw, ["recommended"]) ?? "";
  const freeText = firstString(raw, ["free_text"]) ?? "";

  const humanAnswer =
    (discriminator !== undefined && ANSWER_PARTS.has(discriminator)) ||
    raw.owner_answer != null ||
    raw.owner_answered_at != null ||
    raw.human_answered_at != null;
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
  const councilRoute = discriminator === "council_verdict";
  const route = verdictRoute ?? (councilRoute ? "council" : humanRoute ? "human" : undefined);
  const resolvedChooser = chooser.value ?? route;
  if ((humanRoute && resolvedChooser !== "human") || (route && resolvedChooser !== route)) {
    return { kind: "diag", reason: `decision ${decisionId}: conflicting chooser and route` };
  }

  let askedAt = asked.value ?? undefined;
  let answeredAt = answered.value ?? undefined;
  const settledHint =
    humanAnswer || answeredAt !== undefined || answerPresent || picked !== undefined || outcome.settledCouncilVerdict;
  if (askedAt === undefined && !(pairAnswers && humanAnswer) && settledHint && latency.value !== undefined) {
    answeredAt ??= ts.value ?? undefined;
    if (answeredAt !== undefined) {
      const derived = addSeconds(answeredAt, -latency.value);
      if (!derived.ok) return { kind: "diag", reason: derived.reason };
      askedAt = derived.value;
    }
  }
  if (askedAt === undefined || (pairAnswers && humanAnswer)) {
    // The row's own endpoints, completed by its latency. Pairing must not
    // recompute them from whichever ask it joins.
    let ownAskedAt = askedAt;
    if (latency.value !== undefined && (ownAskedAt === undefined) !== (answeredAt === undefined)) {
      const derived =
        ownAskedAt !== undefined
          ? addSeconds(ownAskedAt, latency.value)
          : addSeconds(String(answeredAt), -latency.value);
      if (!derived.ok) return { kind: "diag", reason: derived.reason };
      if (ownAskedAt === undefined) ownAskedAt = derived.value;
      else answeredAt = derived.value;
    }
    const reason =
      `decision ${decisionId}: missing asked_at and cannot derive it ` +
      "(need asked_at/owner_asked_at, or answered_at with latency_s)";
    if (settledHint || humanAnswer) {
      return {
        kind: "answer",
        reason,
        decisionId,
        machine,
        humanAskedAt: explicitHumanAskedAt(raw),
        ownAskedAt,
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
          "(need answer/owner_answer, or picked_recommended=true with a recommended value)",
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
      reason: `decision ${decisionId}: missing chooser`,
    };
  }
  const kindText = firstString(raw, ["kind"]);
  const kind =
    kindText !== undefined && kindText.trim() !== "" && !DISCRIMINATORS.has(token(kindText) ?? "")
      ? kindText
      : "decision";
  const ownerAskText = firstString(raw, ["owner_ask"]);
  const question =
    firstString(raw, ["question"]) ??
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

function adaptMerge(raw: Record<string, unknown>, source: AdaptContext, ctx: AdaptContext): Internal {
  if (source.machine !== ctx.machine) return { kind: "diag", reason: "merged_pr machine conflicts with ledger" };
  if (source.arm !== ctx.arm) return { kind: "diag", reason: "merged_pr arm conflicts with ledger" };
  const invalid: Internal = { kind: "diag", reason: "pr_merged row has missing, invalid or conflicting repo/number" };
  const repos = new Set<string>();
  const numbers = new Set<number>();
  for (const key of ["repo", "repository", "repo_full_name"]) {
    if (!has(raw, key)) continue;
    const value = raw[key];
    if (typeof value !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(value)) return invalid;
    repos.add(value);
  }
  for (const key of ["number", "pr_number", "prNumber"]) {
    if (!has(raw, key)) continue;
    const value = raw[key];
    if (typeof value === "number") numbers.add(value);
    else if (typeof value === "string" && /^\d+$/.test(value)) numbers.add(Number(value));
    else return invalid;
  }
  for (const key of ["pr_id", "pr", "pr_url"]) {
    if (!has(raw, key)) continue;
    const ref = raw[key];
    if (typeof ref !== "string") return invalid;
    const match =
      /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(ref) ?? /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/.exec(ref);
    if (!match?.[1]) return invalid;
    repos.add(match[1]);
    numbers.add(Number(match[2]));
  }
  const [repo] = repos;
  const [number] = numbers;
  if (repos.size !== 1 || numbers.size !== 1 || !repo || !prNumber(number)) return invalid;
  if (raw.event === "pr_merged") return { kind: "row", row: raw };
  const merged = instantField(raw, ["merged_at"], "merged_at");
  if ("reason" in merged) return { kind: "diag", reason: merged.reason };
  const ts = instantField(raw, ["ts"], "ts");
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

function resolveDiscriminator(raw: Record<string, unknown>): string | undefined {
  let selected: string | undefined;
  for (const key of ["event", "type", "kind"]) {
    if (!has(raw, key)) continue;
    const word = token(raw[key]);
    if (key === "kind" && !KIND_DISCRIMINATORS.has(word ?? "")) continue;
    if (!word || !DISCRIMINATORS.has(word)) return undefined;
    if (selected && selected !== word && selected !== "decision" && word !== "decision") return undefined;
    if (selected && DISCRIMINATORS.get(selected) !== DISCRIMINATORS.get(word)) return undefined;
    if (!selected || selected === "decision") selected = word;
  }
  if (selected) return selected;
  return DECISION_MARKERS.some((key) => has(raw, key)) ? "decision" : undefined;
}

function adaptInternal(raw: Record<string, unknown>, ctx: AdaptContext, pairAnswers: boolean): Internal {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { kind: "diag", reason: "event must be a JSON object" };
  }
  const source = envelope(raw, ctx);
  if ("reason" in source) return { kind: "diag", reason: source.reason };
  const eventValue = raw.event;
  if (eventValue === "pr_merged") return adaptMerge(raw, source, ctx);
  if (typeof eventValue === "string" && Object.hasOwn(FIELDS, eventValue)) {
    const problem = eventValue === "decision" ? canonicalProblem(raw) : null;
    return problem ? { kind: "diag", reason: problem } : { kind: "row", row: raw };
  }
  const discriminator = resolveDiscriminator(raw);
  if (!discriminator)
    return {
      kind: "diag",
      reason: `unknown-row: missing or unknown event kind: ${discriminatorLabel(raw)}`,
    };
  if (DISCRIMINATORS.get(discriminator) === "pr_merged") return adaptMerge(raw, source, ctx);
  return adaptDecision(raw, source, discriminator, pairAnswers);
}

function mergePair(
  askRow: Record<string, unknown>,
  part: Extract<Internal, { kind: "answer" }>,
  askHumanAskedAt: string | undefined,
): Record<string, unknown> | string {
  if (part.humanAskedAt && askHumanAskedAt && compareTime(part.humanAskedAt, askHumanAskedAt) !== 0) {
    return "conflicting human asked_at times";
  }
  const askedAt = part.humanAskedAt ?? askRow.asked_at;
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
      "(need answer/owner_answer, or picked_recommended=true with a recommended value)"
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
  if (compareTime(answeredAt, askedAt) < 0) {
    return `decision ${part.decisionId}: answered_at ${answeredAt} is before asked_at ${askedAt}`;
  }
  const askFree = typeof askRow.free_text === "string" ? askRow.free_text : "";
  const row = {
    ...askRow,
    asked_at: askedAt,
    recommended,
    council_asked_at: part.councilAt ?? askRow.council_asked_at ?? null,
    ts: part.ts ?? answeredAt,
    answered_at: answeredAt,
    answer,
    picked_recommended: picked,
    council_outcome: part.councilOutcome ?? (unavailable ? null : (askRow.council_outcome ?? null)),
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
 * Adapts one ledger file. A human answer or an answer without `asked_at` joins the pending
 * ask row with the same (machine, decision_id) — the pending rewrite with
 * the latest `ts`, ties by later import order, whose `asked_at` is at or before
 * the answer's time (`answered_at`, else its own ask time plus `latency_s`,
 * else `ts`); rewrites asked at the answer's own ask time go first —
 * regardless of line order. An answer with no such ask adapts on its own when
 * it is self-contained, and is otherwise a diagnostic, never a negative wait.
 * Earlier pending rewrites
 * stay separate rows. A leftover pending rewrite of the joined ask that
 * outranks the joined row in readout order (later `ts`, or the same `ts`
 * imported later) does not; a pending ask first asked after the answer is a
 * re-ask and stays unresolved.
 */
export function adaptRows(raws: Record<string, unknown>[], ctx: AdaptContext): AdaptRowsResult {
  const internals = raws.map((raw) => adaptInternal(raw, ctx, true));
  const asksByKey = new Map<string, { index: number; row: Record<string, unknown> }[]>();
  internals.forEach((internal, index) => {
    if (internal.kind !== "row") return;
    const row = internal.row;
    if (row.event !== "decision" || row.answered_at !== null) return;
    const key = JSON.stringify([row.machine, row.decision_id]);
    const list = asksByKey.get(key) ?? [];
    list.push({ index, row });
    asksByKey.set(key, list);
  });
  const pairedAsks = new Set<number>();
  const joins: { key: string; ts: string; answeredAt: string; index: number }[] = [];
  const diagnostics: AdaptDiagnostic[] = [];
  raws.forEach((raw, index) => {
    const internal = internals[index];
    if (internal?.kind === "diag") diagnostics.push({ index, reason: internal.reason });
    if (internal?.kind !== "answer") return;
    const key = JSON.stringify([internal.machine, internal.decisionId]);
    const candidates = asksByKey.get(key);
    if (!candidates) {
      const standalone = adaptRow(raw, ctx);
      if (standalone.ok) internals[index] = { kind: "row", row: standalone.row };
      else diagnostics.push({ index, reason: standalone.reason });
      return;
    }
    // The answer time bounds which asks can join: the row's own `answered_at`
    // (stated, or its ask time plus `latency_s`), or `ts` when it carries only
    // `latency_s` (`answered_at` is then derived from the joined ask, but the
    // answer was still logged at `ts`, so an ask first asked after `ts` cannot
    // be the one it answers). A pending ask at the row's own ask time wins.
    const answerAt = internal.answeredAt ?? internal.ts;
    const own = internal.ownAskedAt;
    const exact = own === undefined ? [] : candidates.filter((c) => compareTime(String(c.row.asked_at), own) === 0);
    let ask: { index: number; row: Record<string, unknown> } | undefined;
    for (const candidate of exact.length > 0 ? exact : candidates) {
      if (answerAt !== undefined && compareTime(String(candidate.row.asked_at), answerAt) > 0) continue;
      if (!ask || compareTime(String(candidate.row.ts), String(ask.row.ts)) >= 0) ask = candidate;
    }
    if (!ask) {
      // A self-contained settled row needs no pending ask: it adapts on its
      // own unless that would still produce a negative wait.
      const standalone = adaptRow(raw, ctx);
      if (
        standalone.ok &&
        (standalone.row.answered_at === null ||
          compareTime(String(standalone.row.answered_at), String(standalone.row.asked_at)) >= 0)
      ) {
        internals[index] = { kind: "row", row: standalone.row };
        return;
      }
      diagnostics.push({
        index,
        reason:
          `decision ${internal.decisionId}: answered_at ${answerAt} is before every pending asked_at ` +
          "for this decision; no earlier pending ask to pair with",
      });
      return;
    }
    const merged = mergePair(ask.row, internal, explicitHumanAskedAt(raws[ask.index] ?? {}));
    if (typeof merged === "string") {
      diagnostics.push({ index, reason: merged });
      return;
    }
    pairedAsks.add(ask.index);
    joins.push({ key, ts: String(merged.ts), answeredAt: String(merged.answered_at), index });
    internals[index] = { kind: "row", row: merged };
  });

  const rows: Record<string, unknown>[] = [];
  const rowIndexes: number[] = [];
  internals.forEach((internal, index) => {
    if (internal.kind !== "row" || pairedAsks.has(index)) return;
    const row = internal.row;
    if (row.event === "decision" && row.answered_at === null) {
      const key = JSON.stringify([row.machine, row.decision_id]);
      const hidesSettlement = joins.some((join) => {
        if (join.key !== key) return false;
        if (compareTime(String(row.asked_at), join.answeredAt) > 0) return false;
        const order = compareTime(String(row.ts), join.ts);
        return order > 0 || (order === 0 && index > join.index);
      });
      if (hidesSettlement) return;
    }
    rows.push(row);
    rowIndexes.push(index);
  });
  return { rows, rowIndexes, diagnostics };
}
