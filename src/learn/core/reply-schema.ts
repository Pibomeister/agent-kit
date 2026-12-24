/**
 * The list-shaped reply gate the memory roles share (ADR-0019): parseable JSON whose named lists are
 * missing or mistyped is a schema rejection, never an empty decision.
 */
import Ajv, { type ValidateFunction } from "ajv";
import type { JsonObject } from "./work.ts";

const ajv = new Ajv({ strict: false });
const compiled = new Map<string, ValidateFunction<JsonObject>>();

/** Each named key, when present, holds a list, and at least one of them is present. */
export function hasLists(reply: JsonObject, keys: readonly string[]): boolean {
  const id = keys.join("\0");
  let check = compiled.get(id);
  if (check === undefined) {
    check = ajv.compile<JsonObject>({
      type: "object",
      properties: Object.fromEntries(keys.map((key) => [key, { type: "array" }])),
      anyOf: keys.map((key) => ({ required: [key] })),
    });
    compiled.set(id, check);
  }
  return check(reply);
}

/** How many entries the named lists hold together: a gated reply's change-or-noop, known before any write. */
export function listedEntries(reply: JsonObject, keys: readonly string[]): number {
  return keys.reduce((total, key) => {
    const value = reply[key];
    return total + (Array.isArray(value) ? value.length : 0);
  }, 0);
}
