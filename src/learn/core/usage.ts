/**
 * Usage normalisation for one judge attempt (ADR-0019, AK-EFF-01).
 *
 * The host's JSON envelope reports usage once per process: `usage` for the whole process and,
 * where the host gives it, `modelUsage` keyed by model. Both are the same level, the process
 * aggregate; `modelUsage` is preferred because it splits by model. The four token buckets are kept
 * disjoint (uncached input, cache read, cache write, output). A reasoning count, where a host
 * reports one, is a subset of output and is never added to totals.
 *
 * A field the envelope does not carry is `unknown`, never zero. Prompt characters are reported
 * apart as an estimate and never enter these buckets. Observed provider requests are counted only
 * when an adapter lists them (`provider_requests` in the envelope); a process is never assumed to
 * be one request.
 */
import Ajv from "ajv";
import type { Amount, AttemptUsage, JsonObject, JsonValue, ModelUsage } from "./work.ts";

const ajv = new Ajv({ strict: false });
const isObject = ajv.compile<JsonObject>({ type: "object" });
const isCount = ajv.compile<number>({ type: "number", minimum: 0 });
const isString = ajv.compile<string>({ type: "string" });
const isArray = ajv.compile<JsonValue[]>({ type: "array" });

const UNKNOWN: Amount = { state: "unknown", value: null, method: null };

function known(value: number): Amount {
  return { state: "known", value, method: null };
}

function object(value: JsonValue | undefined): JsonObject | null {
  return value !== undefined && isObject(value) ? value : null;
}

/** A non-negative finite count, or unknown. */
function count(value: JsonValue | undefined): Amount {
  return value !== undefined && isCount(value) && Number.isFinite(value) ? known(value) : UNKNOWN;
}

function fromSnake(model: string, usage: JsonObject, cost: JsonValue | undefined): ModelUsage {
  const details = object(usage.output_tokens_details) ?? object(usage.completion_tokens_details);
  return {
    reported_as: model,
    input_uncached: count(usage.input_tokens),
    cache_read: count(usage.cache_read_input_tokens),
    cache_write: count(usage.cache_creation_input_tokens),
    output: count(usage.output_tokens),
    reasoning_subset_of_output: details === null ? UNKNOWN : count(details.reasoning_tokens),
    reported_cost_usd: count(cost),
  };
}

function fromCamel(model: string, usage: JsonObject): ModelUsage {
  return {
    reported_as: model,
    input_uncached: count(usage.inputTokens),
    cache_read: count(usage.cacheReadInputTokens),
    cache_write: count(usage.cacheCreationInputTokens),
    output: count(usage.outputTokens),
    reasoning_subset_of_output: count(usage.reasoningOutputTokens),
    reported_cost_usd: count(usage.costUSD),
  };
}

function unreadable(model: string): ModelUsage {
  return {
    reported_as: model,
    input_uncached: UNKNOWN,
    cache_read: UNKNOWN,
    cache_write: UNKNOWN,
    output: UNKNOWN,
    reasoning_subset_of_output: UNKNOWN,
    reported_cost_usd: UNKNOWN,
  };
}

/** Normalised usage of one attempt's envelope. An envelope with no usage at all yields no models. */
export function normalizeUsage(envelope: JsonObject): AttemptUsage {
  const listed = envelope.provider_requests;
  const requests = listed !== undefined && isArray(listed) ? listed.length : null;
  const byModel = object(envelope.modelUsage);
  if (byModel !== null && Object.keys(byModel).length > 0) {
    // A per-model entry that is not an object stays in the list with every bucket unknown, so the
    // attempt's totals read as partial rather than as the sum of the models that did parse.
    const models = Object.entries(byModel).map(([model, usage]) => {
      const fields = object(usage);
      return fields === null ? unreadable(model) : fromCamel(model, fields);
    });
    // A single-model envelope whose per-model cost is missing takes the process total.
    const [only] = models;
    if (models.length === 1 && only !== undefined && only.reported_cost_usd.state === "unknown")
      models[0] = { ...only, reported_cost_usd: count(envelope.total_cost_usd) };
    return { scope: "process_aggregate", provider_requests: requests, models };
  }
  const usage = object(envelope.usage);
  if (usage === null) return { scope: "process_aggregate", provider_requests: requests, models: [] };
  const named = envelope.model;
  const model = named !== undefined && isString(named) ? named : "unreported";
  return {
    scope: "process_aggregate",
    provider_requests: requests,
    models: [fromSnake(model, usage, envelope.total_cost_usd)],
  };
}

type Bucket = "input_uncached" | "cache_read" | "cache_write" | "output" | "reported_cost_usd";
const BUCKETS: readonly Bucket[] = ["input_uncached", "cache_read", "cache_write", "output", "reported_cost_usd"];

/** One bucket's total over attempts: unknown attempts are counted apart, never read as zero. */
export interface UsageTotal {
  /** Sum over attempts whose bucket was known. */
  known: number;
  /** Attempts whose bucket was known. */
  known_attempts: number;
  /** Attempts whose bucket was unknown, including attempts that reported no usage at all. */
  unknown_attempts: number;
}

/**
 * Totals per bucket over attempts. Each attempt is one process aggregate, counted once; an attempt
 * with any unknown per-key bucket counts as unknown for that bucket rather than as a partial sum.
 */
export function usageTotals(attempts: readonly AttemptUsage[]): Record<Bucket, UsageTotal> {
  const out: Record<Bucket, UsageTotal> = {
    input_uncached: { known: 0, known_attempts: 0, unknown_attempts: 0 },
    cache_read: { known: 0, known_attempts: 0, unknown_attempts: 0 },
    cache_write: { known: 0, known_attempts: 0, unknown_attempts: 0 },
    output: { known: 0, known_attempts: 0, unknown_attempts: 0 },
    reported_cost_usd: { known: 0, known_attempts: 0, unknown_attempts: 0 },
  };
  for (const attempt of attempts) {
    for (const key of BUCKETS) {
      const amounts = attempt.models.map((row) => row[key]);
      if (amounts.length === 0 || amounts.some((amount) => amount.state !== "known")) {
        out[key].unknown_attempts += 1;
        continue;
      }
      out[key].known += amounts.reduce((sum, amount) => sum + (amount.value ?? 0), 0);
      out[key].known_attempts += 1;
    }
  }
  for (const key of BUCKETS) out[key].known = Number(out[key].known.toFixed(6));
  return out;
}
