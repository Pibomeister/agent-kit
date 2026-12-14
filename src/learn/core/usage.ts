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

/** Normalised usage of one attempt's envelope. An envelope with no usage at all yields no models. */
export function normalizeUsage(envelope: JsonObject): AttemptUsage {
  const listed = envelope.provider_requests;
  const requests = listed !== undefined && isArray(listed) ? listed.length : null;
  const byModel = object(envelope.modelUsage);
  if (byModel !== null && Object.keys(byModel).length > 0) {
    const models = Object.entries(byModel).flatMap(([model, usage]) => {
      const fields = object(usage);
      return fields === null ? [] : [fromCamel(model, fields)];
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
