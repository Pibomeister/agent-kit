/**
 * The judge's failure policy (ADR-0019, AK-EFF-03): what a failed attempt's cause is, which breaker
 * scope it opens, and when the request may run again.
 *
 * Three modes, read from `AK_LEARN_JUDGE_POLICY`:
 *
 * - `legacy` (default): the PR #330 per-prompt breaker decides, exactly as before. The work store
 *   records requests and attempts for telemetry only.
 * - `shadow`: dispatch follows `legacy`; the enforce decision is computed and logged as a `shadow`
 *   work event. No extra judge call, no evidence consumed.
 * - `enforce`: the two scopes below decide, and the #330 breaker is not consulted, so disabling one
 *   policy never reactivates the other.
 *
 * Scopes: a **binding** hold covers one configured judge binding and account scope, across every
 * prompt (auth, quota, transient and timeout causes). A **request** hold covers one work
 * fingerprint (invalid output, gate rejection, unknown). Another healthy binding the operator
 * already configured stays eligible while one binding is held. Nothing here adds a binding.
 *
 * Every parameter is bounded and listed in `POLICY_DEFAULTS`. `AK_LEARN_JUDGE_BREAKER_HOURS` keeps
 * its meaning as the longest a request hold lasts before one recovery probe; zero still disables the
 * #330 breaker in `legacy`, and in `enforce` disables request holds only.
 */
import type { FailureCause, HoldScope } from "./work.ts";

type PolicyMode = "legacy" | "shadow" | "enforce";

export interface PolicyConfig {
  mode: PolicyMode;
  /** Coalesce equivalent in-flight work through the store's claims (`AK_LEARN_JUDGE_COALESCE=1`). Enforce only. */
  coalesce: boolean;
  /** Roles whose accepted results may be reused (`AK_LEARN_JUDGE_REUSE`, comma-separated). Enforce only. */
  reuseRoles: ReadonlySet<string>;
  /** `AK_LEARN_JUDGE_BREAKER_HOURS`: the cap on a request hold, in hours; zero disables request holds. */
  requestHoldHours: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Base delay and cap per cause, in milliseconds. Exponential in the hold's failure count, with ±20% jitter. */
const POLICY_DEFAULTS: Readonly<Record<FailureCause, { scope: HoldScope; baseMs: number; capMs: number }>> = {
  auth: { scope: "binding", baseMs: 30 * MINUTE, capMs: 6 * HOUR },
  quota: { scope: "binding", baseMs: 15 * MINUTE, capMs: 6 * HOUR },
  transient: { scope: "binding", baseMs: 2 * MINUTE, capMs: HOUR },
  timeout: { scope: "binding", baseMs: 10 * MINUTE, capMs: 6 * HOUR },
  "invalid-output": { scope: "request", baseMs: HOUR, capMs: 6 * HOUR },
  "gate-rejected": { scope: "request", baseMs: HOUR, capMs: 6 * HOUR },
  unknown: { scope: "request", baseMs: 30 * MINUTE, capMs: 6 * HOUR },
  "missing-evidence": { scope: "request", baseMs: HOUR, capMs: 6 * HOUR },
  "policy-unavailable": { scope: "binding", baseMs: HOUR, capMs: 6 * HOUR },
};

const JITTER = 0.2;

export function policyConfig(env: NodeJS.ProcessEnv, breakerHours: number): PolicyConfig {
  const raw = env.AK_LEARN_JUDGE_POLICY?.trim() ?? "";
  const mode: PolicyMode = raw === "shadow" || raw === "enforce" ? raw : "legacy";
  const roles = (env.AK_LEARN_JUDGE_REUSE ?? "")
    .split(",")
    .map((role) => role.trim())
    .filter((role) => role !== "");
  return {
    mode,
    coalesce: env.AK_LEARN_JUDGE_COALESCE === "1",
    reuseRoles: new Set(roles),
    requestHoldHours: Math.max(0, breakerHours),
  };
}

const AUTH =
  /\b(?:401|403|unauthorized|unauthenticated|authentication|invalid api key|not logged in|please run \/login)\b/i;
const QUOTA =
  /\b(?:quota|resource exhausted|rate[ -]?limit(?:ed)?|usage[ -]?limit|(?:hit|reached|exceeded) (?:your |the )?limit|daily cap|429)\b/i;
const TRANSIENT =
  /\b(?:overload(?:ed)?|service unavailable|temporarily unavailable|502|503|504|529|ECONNREFUSED|ECONNRESET|ENETUNREACH|EAI AGAIN|ETIMEDOUT|socket hang up)\b/i;
const SETUP = /\b(?:ENOENT|EACCES|command not found|no such file)\b/i;
/** sysexits `EX_TEMPFAIL`: the runner's wrapper declares the binding temporarily unavailable (a cap, a lease). */
export const EX_TEMPFAIL = 75;
const ERROR_TEXT_CHARS = 300;

export function failureSummary(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, ERROR_TEXT_CHARS);
}

interface AttemptFacts {
  code: number;
  timedOut: boolean;
  /** The process could not be started at all. */
  spawnError: boolean;
  /** stderr and the envelope's result text, already redacted. */
  text: string;
  /** `judge.ts` outcome: ok, empty, unparseable, unavailable or error. */
  outcome: string;
}

function retryText(text: string): string {
  return text.replaceAll("_", " ").replace(/\b(?:try[ -]+again|retry(?:[ -]+again)?)[ -]+in\b/gi, "retry after");
}

const RETRY_DURATION =
  /retry[- ]after[: \t]+((?:\d{1,6}(?:\.\d+)?[ \t-]*[a-z]+[ \t]*)+|\d{1,6}(?:\.\d+)?[ \t]*)(?=$|[\r\n,;!?)\]}]|\.(?!\d))/gi;

function statusText(text: string): string {
  return retryText(text)
    .replace(RETRY_DURATION, " ")
    .replace(/\b\d+(?:\.\d+)?[ \t-]*(?:ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b/gi, " ")
    .replace(/resets?(?: at)?[:\s]+\d{4}-\d\d-\d\dT[\d:.]+Z/gi, " ");
}

export function authenticationFailure(text: string): boolean {
  return AUTH.test(statusText(text));
}

/** Whether a failure says the binding itself cannot serve now, so another binding is worth trying. */
export function availabilityFailure(text: string): boolean {
  const status = statusText(text);
  return QUOTA.test(status) || TRANSIENT.test(status) || /\bENOENT\b/i.test(status);
}

/** The cause of one failed attempt. Never `null` for a failure: an attempt that says nothing is `unknown`. */
export function classifyAttempt(facts: AttemptFacts): FailureCause {
  const text = statusText(facts.text);
  if (facts.timedOut) return "timeout";
  if (facts.outcome === "empty" || facts.outcome === "unparseable") return "invalid-output";
  if (AUTH.test(text)) return "auth";
  if (facts.code === EX_TEMPFAIL || QUOTA.test(text)) return "quota";
  if (TRANSIENT.test(text)) return "transient";
  if (facts.spawnError || facts.code === 127 || SETUP.test(text)) return "auth";
  return "unknown";
}

const RETRY_UNIT_MS = new Map<string, number>([
  ...["ms", "millisecond", "milliseconds"].map((unit) => [unit, 1] as const),
  ...["", "s", "sec", "secs", "second", "seconds"].map((unit) => [unit, 1000] as const),
  ...["m", "min", "mins", "minute", "minutes"].map((unit) => [unit, 60_000] as const),
  ...["h", "hr", "hrs", "hour", "hours"].map((unit) => [unit, 3_600_000] as const),
]);

/**
 * `retry after 120 s`, `retry after 5 minutes`, `retry-after: 120`, or an ISO reset time, from a quota
 * message; null when absent. A bare number is seconds; a unit not listed is not read as one.
 */
function retryAfterMs(text: string, now: number): number | null {
  const duration = text.matchAll(RETRY_DURATION).next().value?.[1];
  if (duration !== undefined) {
    let delay = 0;
    for (const [, amount, label] of duration.matchAll(/(\d+(?:\.\d+)?)[ \t-]*([a-z]*)/gi)) {
      const unit = RETRY_UNIT_MS.get((label ?? "").toLowerCase());
      if (unit === undefined) {
        delay = NaN;
        break;
      }
      delay += Number(amount) * unit;
    }
    if (Number.isFinite(delay)) return now + Math.ceil(delay);
  }
  const iso = /reset(?:s)?(?: at)?[:\s]+(\d{4}-\d\d-\d\dT[\d:.]+Z)/i.exec(text);
  const stamp = iso?.[1];
  if (stamp !== undefined) {
    const at = Date.parse(stamp);
    if (Number.isFinite(at) && at > now) return at;
  }
  return null;
}

export function retryHint(text: string, now: number): string {
  const message = retryText(text);
  const reset = retryAfterMs(message, now);
  if (reset !== null) return `retry after ${Math.min(reset - now, POLICY_DEFAULTS.quota.capMs) / 1000} s`;
  return /daily cap/i.test(message) ? "daily cap reached" : "";
}

/** The next local midnight after `now`: a wrapper's daily cap resets then. */
function nextLocalMidnight(now: number): number {
  const next = new Date(now);
  next.setHours(24, 0, 0, 0);
  return next.getTime();
}

/**
 * When a hold with `failures` failures may probe again. `random` is injected so tests are exact.
 * A trustworthy reset time from the provider wins over backoff, but never beyond the cause's cap.
 */
export function nextRetryAt(
  cause: FailureCause,
  failures: number,
  now: number,
  text: string,
  random: () => number,
  requestHoldHours: number,
): number {
  const rule = POLICY_DEFAULTS[cause];
  const cap =
    rule.scope === "request" && requestHoldHours > 0 ? Math.min(rule.capMs, requestHoldHours * HOUR) : rule.capMs;
  if (cause === "quota") {
    const message = retryText(text);
    const reset = retryAfterMs(message, now) ?? (/daily cap/i.test(message) ? nextLocalMidnight(now) : null);
    if (reset !== null) return Math.min(reset, now + cap);
  }
  const exponent = Math.max(0, Math.min(failures - 1, 16));
  const base = Math.min(cap, rule.baseMs * 2 ** exponent);
  const jitter = 1 + JITTER * (2 * random() - 1);
  return now + Math.min(cap, Math.round(base * jitter));
}

/** Whether a cause is evidence about the binding (holds every prompt on it) rather than about this request. */
export function bindingCause(cause: FailureCause): boolean {
  return POLICY_DEFAULTS[cause].scope === "binding";
}
