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

const CANONICAL_EVENTS = new Set(["decision", "pr_merged", "revert", "reopen"]);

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
      decisionId: string;
      machine: string;
      answeredAt: string | undefined;
      latencyS: number | undefined;
      answer: string | undefined;
      picked: boolean | undefined;
      ts: string | undefined;
      chooser: string | undefined;
      freeText: string;
      reasonIfUnpaired: string;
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

function validUtc(value: string): boolean {
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 19) === value.slice(0, 19);
}

type Instant = { ok: true; value: string } | { ok: false; reason: string };

/**
 * Normalizes a legacy timestamp to UTC `Z` form. Canonical values keep their
 * full fractional precision. Offset and epoch values convert through `Date`
 * (millisecond precision); naive values are read as UTC, as the trial record
 * requires every ledger timestamp to be UTC.
 */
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
    if (CANONICAL_INSTANT.test(text) && validUtc(text)) return { ok: true, value: text };
    const offset = OFFSET_INSTANT.exec(text);
    if (offset) {
      const parsed = new Date(`${offset[1]}T${offset[2]}${offset[3]}:${offset[4]}`);
      if (Number.isFinite(parsed.getTime())) return { ok: true, value: parsed.toISOString() };
    }
    const naive = NAIVE_INSTANT.exec(text);
    if (naive) {
      const utc = `${naive[1]}T${naive[2]}Z`;
      if (validUtc(utc)) return { ok: true, value: utc };
    }
  }
  return { ok: false, reason: `invalid timestamp in ${field}: ${JSON.stringify(value)} (expected ISO 8601)` };
}

function addSeconds(instant: string, seconds: number): string {
  return new Date(Date.parse(instant) + Math.round(seconds * 1000)).toISOString();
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

function envelope(raw: Record<string, unknown>, ctx: AdaptContext): { machine: string; arm: string } {
  const machine = firstString(raw, ["machine", "host", "hostname", "device"]) ?? ctx.machine;
  const armRaw = firstString(raw, ["arm"]);
  const lowered = armRaw?.trim().toLowerCase();
  const arm = armRaw === undefined ? ctx.arm : lowered === "treatment" || lowered === "control" ? lowered : armRaw;
  return { machine, arm };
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

function chooserOf(raw: Record<string, unknown>): { value: string | undefined } | { reason: string } {
  const value = firstValue(raw, ["chooser", "decided_by", "actor", "route"]);
  if (value === undefined || value === null) return { value: undefined };
  const mapped = CHOOSERS.get(token(value) ?? "");
  return mapped === undefined
    ? { reason: `unknown chooser: ${JSON.stringify(value)} (expected human, council, or unattended-policy)` }
    : { value: mapped };
}

function adaptDecision(raw: Record<string, unknown>, ctx: AdaptContext, discriminator: string | undefined): Internal {
  const decisionId = idOf(raw, ["decision_id", "decisionId", "id"]);
  if (decisionId === undefined) {
    return {
      kind: "diag",
      reason: "decision row missing decision_id (checked decision_id, decisionId, id); ids are never invented",
    };
  }
  const asked = instantField(
    raw,
    ["asked_at", "ask_at", "askedAt", "owner_asked_at", "human_asked_at", "question_at"],
    "asked_at",
  );
  if ("reason" in asked) return { kind: "diag", reason: asked.reason };
  const answered = instantField(
    raw,
    ["answered_at", "answer_at", "answeredAt", "owner_answered_at", "responded_at", "decided_at"],
    "answered_at",
  );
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

  const { machine, arm } = envelope(raw, ctx);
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

  let askedAt = asked.value ?? undefined;
  let answeredAt = answered.value ?? undefined;
  if (askedAt === undefined && answeredAt !== undefined && latency.value !== undefined) {
    askedAt = addSeconds(answeredAt, -latency.value);
  }
  if (askedAt === undefined) {
    const reason =
      `decision ${decisionId}: missing asked_at and cannot derive it ` +
      "(need asked_at/owner_asked_at, or answered_at with latency_s)";
    if (answeredAt !== undefined || answerPresent || (discriminator !== undefined && ANSWER_PARTS.has(discriminator))) {
      return {
        kind: "answer",
        decisionId,
        machine,
        answeredAt,
        latencyS: latency.value,
        answer: answerPresent ? answerText : undefined,
        picked,
        ts: ts.value ?? undefined,
        chooser: chooser.value,
        freeText,
        reasonIfUnpaired: `${reason}; answer row has no matching ask row with the same decision_id`,
      };
    }
    return { kind: "diag", reason };
  }

  const settledHint = answeredAt !== undefined || answerPresent || picked !== undefined;
  let answer: string | null = null;
  let pickedRecommended: boolean | null = null;
  if (settledHint) {
    if (answeredAt === undefined) {
      if (latency.value !== undefined) answeredAt = addSeconds(askedAt, latency.value);
      else if (ts.value !== undefined && ts.value !== null) answeredAt = ts.value;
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
  } else {
    answeredAt = undefined;
  }

  if (
    (outcome.councilOutcome === "split" || outcome.councilOutcome === "veto") &&
    (councilAt.value === undefined || councilAt.value === null)
  ) {
    return {
      kind: "diag",
      reason: `decision ${decisionId}: ${outcome.councilOutcome} requires council_asked_at (checked council_asked_at, council_at, council_ts)`,
    };
  }
  const resolvedChooser =
    chooser.value ??
    (outcome.councilOutcome === "split" ||
    outcome.councilOutcome === "veto" ||
    outcome.councilOutcome === "not-eligible"
      ? "human"
      : outcome.councilOutcome === "seat-unavailable" || outcome.settledCouncilVerdict
        ? "council"
        : discriminator === "council_verdict" || discriminator === "council_decision"
          ? "council"
          : discriminator === "human_ask" ||
              discriminator === "owner_ask" ||
              discriminator === "owner_answer" ||
              discriminator === "human_answer"
            ? "human"
            : undefined);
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
  return {
    kind: "row",
    row: {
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
    },
  };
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
  const { machine, arm } = envelope(raw, ctx);
  return {
    kind: "row",
    row: { event: "pr_merged", machine, arm, ts: ts.value ?? mergedAt, repo, number, merged_at: mergedAt },
  };
}

function adaptRevertReopen(raw: Record<string, unknown>, ctx: AdaptContext, event: "revert" | "reopen"): Internal {
  const { machine, arm } = envelope(raw, ctx);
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
  const asked = instantField(raw, ["asked_at", "ask_at", "owner_asked_at"], "asked_at");
  if ("reason" in asked) return { kind: "diag", reason: asked.reason };
  const answered = instantField(raw, ["answered_at", "answer_at", "owner_answered_at"], "answered_at");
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

function adaptInternal(raw: Record<string, unknown>, ctx: AdaptContext): Internal {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { kind: "diag", reason: "event must be a JSON object" };
  }
  const eventValue = raw.event;
  if (typeof eventValue === "string" && CANONICAL_EVENTS.has(eventValue)) return { kind: "row", row: raw };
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
  if (event === "decision") return adaptDecision(raw, ctx, discriminator?.token);
  if (event === "pr_merged") return adaptMerge(raw, ctx);
  if (event === "revert" || event === "reopen") return adaptRevertReopen(raw, ctx, event);
  return {
    kind: "diag",
    reason: `unknown-row: unrecognized event kind ${discriminatorLabel(raw)} (no adapter rule matched this row shape)`,
  };
}

function mergePair(
  askRow: Record<string, unknown>,
  part: Extract<Internal, { kind: "answer" }>,
): Record<string, unknown> | string {
  const askedAt = askRow.asked_at as string;
  const recommended = typeof askRow.recommended === "string" ? askRow.recommended : "";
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
  const answeredAt =
    part.answeredAt ??
    (part.latencyS !== undefined ? addSeconds(askedAt, part.latencyS) : (part.ts ?? (askRow.ts as string)));
  const askTs = typeof askRow.ts === "string" ? askRow.ts : askedAt;
  const mergedTs = part.ts !== undefined && Date.parse(part.ts) >= Date.parse(askTs) ? part.ts : askTs;
  const askFree = typeof askRow.free_text === "string" ? askRow.free_text : "";
  const outcome = askRow.council_outcome === "seat-unavailable" ? null : (askRow.council_outcome ?? null);
  return {
    ...askRow,
    ts: mergedTs,
    answered_at: answeredAt,
    chooser: part.chooser ?? askRow.chooser,
    answer,
    picked_recommended: picked,
    council_outcome: outcome,
    free_text: askFree !== "" ? askFree : part.freeText,
  };
}

/** Adapts one ledger row. A lone answer row cannot pair here and diagnoses. */
export function adaptRow(raw: Record<string, unknown>, ctx: AdaptContext): AdaptResult {
  const internal = adaptInternal(raw, ctx);
  if (internal.kind === "row") return { ok: true, row: internal.row };
  if (internal.kind === "diag") return { ok: false, reason: internal.reason };
  return { ok: false, reason: internal.reasonIfUnpaired };
}

/**
 * Adapts one ledger file. An answer row without `asked_at` joins the pending
 * ask row with the same (machine, decision_id) — the pending rewrite with
 * the latest `ts`, ties by later import order — regardless of line order.
 * Every other rewrite stays a separate row for readout deduplication.
 */
export function adaptRows(raws: Record<string, unknown>[], ctx: AdaptContext): AdaptRowsResult {
  const internals = raws.map((raw) => adaptInternal(raw, ctx));
  const asksByKey = new Map<string, number[]>();
  internals.forEach((internal, index) => {
    if (internal.kind !== "row") return;
    const row = internal.row;
    if (row.event === "decision" && (row.answered_at === null || row.answered_at === undefined)) {
      const key = `${String(row.machine)}\0${String(row.decision_id)}`;
      const list = asksByKey.get(key) ?? [];
      list.push(index);
      asksByKey.set(key, list);
    }
  });
  const consumedAsks = new Set<number>();
  const mergedByAsk = new Map<number, Record<string, unknown>>();
  const diagnostics: AdaptDiagnostic[] = [];
  internals.forEach((internal, index) => {
    if (internal.kind === "diag") diagnostics.push({ index, reason: internal.reason });
  });
  internals.forEach((internal, index) => {
    if (internal.kind !== "answer") return;
    const candidates = (asksByKey.get(`${internal.machine}\0${internal.decisionId}`) ?? []).filter(
      (askIndex) => !consumedAsks.has(askIndex),
    );
    candidates.sort((a, b) => {
      const rowA = (internals[a] as Extract<Internal, { kind: "row" }>).row;
      const rowB = (internals[b] as Extract<Internal, { kind: "row" }>).row;
      const byTs = Date.parse(String(rowA.ts)) - Date.parse(String(rowB.ts));
      return byTs !== 0 ? byTs : a - b;
    });
    const askIndex = candidates[candidates.length - 1];
    if (askIndex === undefined) {
      diagnostics.push({ index, reason: internal.reasonIfUnpaired });
      return;
    }
    const askRow = (internals[askIndex] as Extract<Internal, { kind: "row" }>).row;
    const merged = mergePair(askRow, internal);
    if (typeof merged === "string") {
      diagnostics.push({ index, reason: merged });
      return;
    }
    consumedAsks.add(askIndex);
    mergedByAsk.set(askIndex, merged);
  });
  const rows: Record<string, unknown>[] = [];
  const rowIndexes: number[] = [];
  internals.forEach((internal, index) => {
    if (internal.kind !== "row") return;
    rows.push(mergedByAsk.get(index) ?? internal.row);
    rowIndexes.push(index);
  });
  diagnostics.sort((a, b) => a.index - b.index);
  return { rows, rowIndexes, diagnostics };
}
