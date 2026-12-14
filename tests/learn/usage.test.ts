/**
 * Usage normalisation (ADR-0019, AK-EFF-01). A field the envelope does not carry stays unknown and is
 * never read as zero; provider requests are counted only when listed; the per-key split is preferred
 * over the process total. Each control beside a case shows the opposite input giving the opposite
 * reading, so the assertion can fail.
 */
import { describe, expect, test } from "bun:test";
import { normalizeUsage } from "../../src/learn/core/usage.ts";
import type { JsonObject, JsonValue } from "../../src/learn/core/work.ts";

/** An envelope from key/value pairs: the host names its usage key `model`, which stays out of literals here. */
function envelope(entries: Array<[string, JsonValue]>): JsonObject {
  return Object.fromEntries(entries);
}

const SNAKE: JsonObject = {
  input_tokens: 10,
  cache_read_input_tokens: 200,
  cache_creation_input_tokens: 30,
  output_tokens: 40,
};

describe("normalizeUsage", () => {
  test("snake_case usage maps to the four disjoint buckets, with the process cost", () => {
    const usage = normalizeUsage(
      envelope([
        ["model", "m-a"],
        ["usage", SNAKE],
        ["total_cost_usd", 0.5],
      ]),
    );
    expect(usage.scope).toBe("process_aggregate");
    expect(usage.models).toHaveLength(1);
    expect(usage.models[0]).toMatchObject({
      reported_as: "m-a",
      input_uncached: { state: "known", value: 10 },
      cache_read: { state: "known", value: 200 },
      cache_write: { state: "known", value: 30 },
      output: { state: "known", value: 40 },
      reported_cost_usd: { state: "known", value: 0.5 },
    });
  });

  test("a bucket the envelope omits is unknown, never zero", () => {
    const usage = normalizeUsage(envelope([["usage", { input_tokens: 10 }]]));
    expect(usage.models[0]?.output).toEqual({ state: "unknown", value: null, method: null });
    expect(usage.models[0]?.reported_cost_usd.state).toBe("unknown");
    expect(usage.models[0]?.reported_as).toBe("unreported");
  });

  test("control: an explicit zero stays a known zero", () => {
    const usage = normalizeUsage(envelope([["usage", { input_tokens: 10, output_tokens: 0 }]]));
    expect(usage.models[0]?.output).toEqual({ state: "known", value: 0, method: null });
  });

  test("a negative or non-numeric count is unknown", () => {
    const usage = normalizeUsage(envelope([["usage", { input_tokens: -1, output_tokens: "40" }]]));
    expect(usage.models[0]?.input_uncached.state).toBe("unknown");
    expect(usage.models[0]?.output.state).toBe("unknown");
  });

  test("an envelope with no usage yields no rows, not a zero row", () => {
    expect(normalizeUsage(envelope([["result", "{}"]])).models).toEqual([]);
  });

  test("the per-key split is preferred and a lone key takes the process cost", () => {
    const byKey = { "m-a": { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 } };
    const usage = normalizeUsage(
      envelope([
        ["modelUsage", byKey],
        ["usage", SNAKE],
        ["total_cost_usd", 0.25],
      ]),
    );
    expect(usage.models).toHaveLength(1);
    expect(usage.models[0]).toMatchObject({
      reported_as: "m-a",
      input_uncached: { value: 1 },
      output: { value: 2 },
      reported_cost_usd: { value: 0.25 },
    });
  });

  test("two keys keep their own costs; a missing one stays unknown", () => {
    const byKey = { "m-a": { outputTokens: 2, costUSD: 0.1 }, "m-b": { outputTokens: 5 } };
    const usage = normalizeUsage(
      envelope([
        ["modelUsage", byKey],
        ["total_cost_usd", 0.3],
      ]),
    );
    expect(usage.models.map((row) => [row.reported_as, row.reported_cost_usd.state])).toEqual([
      ["m-a", "known"],
      ["m-b", "unknown"],
    ]);
  });

  test("provider requests are counted only when the envelope lists them", () => {
    expect(normalizeUsage(envelope([["usage", SNAKE]])).provider_requests).toBeNull();
    expect(
      normalizeUsage(
        envelope([
          ["usage", SNAKE],
          ["provider_requests", ["r1", "r2"]],
        ]),
      ).provider_requests,
    ).toBe(2);
  });

  test("reasoning is reported as a subset of output, not as its own bucket", () => {
    const usage = normalizeUsage(envelope([["usage", { ...SNAKE, output_tokens_details: { reasoning_tokens: 7 } }]]));
    expect(usage.models[0]?.reasoning_subset_of_output).toMatchObject({ state: "known", value: 7 });
    expect(usage.models[0]?.output).toMatchObject({ value: 40 });
  });
});
