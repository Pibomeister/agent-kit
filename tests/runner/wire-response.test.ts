import { describe, expect, test } from "bun:test";

import {
  isResponse,
  type ErrorResponse,
  type OkResponse,
  type Response,
  type ResponseResult,
} from "../../src/runner/wire.ts";

type Expect<T extends true> = T;
type Not<T extends boolean> = T extends true ? false : true;
type Assignable<From, To> = [From] extends [To] ? true : false;

function inspectResponse(response: Response): string | undefined {
  return response.ok ? JSON.stringify(response.result) : response.error;
}

describe("runner wire Response discriminated union", () => {
  test("type system accepts valid responses and rejects contradictory envelopes", () => {
    const typeChecks: [
      Expect<Assignable<{ ok: true }, Response>>,
      Expect<Assignable<{ ok: true; result: ResponseResult }, Response>>,
      Expect<Assignable<{ ok: true; result: null }, Response>>,
      Expect<Assignable<OkResponse, Response>>,
      Expect<Assignable<{ ok: false; error: string }, Response>>,
      Expect<Assignable<ErrorResponse, Response>>,
      Expect<Not<Assignable<{ ok: true; error: string }, Response>>>,
      Expect<Not<Assignable<{ ok: true; result: number; error: string }, Response>>>,
      Expect<Not<Assignable<{ ok: false }, Response>>>,
      Expect<Not<Assignable<{ ok: false; result: number }, Response>>>,
      Expect<Not<Assignable<{ ok: false; error: string; result: number }, Response>>>,
      Expect<Not<Assignable<{ ok: boolean; result?: number; error?: string }, Response>>>,
    ] = [true, true, true, true, true, true, true, true, true, true, true, true];

    expect(typeChecks.every(Boolean)).toBe(true);
  });

  test("narrowing on ok exposes only the variant-valid payload", () => {
    expect(inspectResponse({ ok: true, result: { run: "r1" } })).toBe('{"run":"r1"}');
    expect(inspectResponse({ ok: true })).toBeUndefined();
    expect(inspectResponse({ ok: false, error: "unauthorized" })).toBe("unauthorized");
  });

  test.each([
    ["ok without result", { ok: true }],
    ["ok with object result", { ok: true, result: { status: "complete" } }],
    ["ok with null result", { ok: true, result: null }],
    ["ok with numeric result", { ok: true, result: 0 }],
    ["ok with boolean result", { ok: true, result: false }],
    ["ok with string result", { ok: true, result: "" }],
    ["ok with array result", { ok: true, result: [1, "two"] }],
    ["error response", { ok: false, error: "denied" }],
    ["error response with empty string", { ok: false, error: "" }],
  ])("isResponse accepts %s", (_label, value) => {
    expect(isResponse(value)).toBe(true);
  });

  test.each([
    ["ok:true with error", { ok: true, error: "contradiction" }],
    ["ok:true with result and error", { ok: true, result: { a: 1 }, error: "contradiction" }],
    ["ok:false without error", { ok: false }],
    ["ok:false with result only", { ok: false, result: { a: 1 } }],
    ["ok:false with error and result", { ok: false, error: "failed", result: null }],
    ["ok:false with non-string error", { ok: false, error: 42 }],
    ["ok:true with unknown extra field", { ok: true, extra: true }],
    ["ok:false with unknown extra field", { ok: false, error: "failed", extra: true }],
    ["missing ok", { result: 1 }],
    ["non-boolean ok", { ok: "true", result: 1 }],
    ["null", null],
    ["primitive", "ok"],
  ])("isResponse rejects %s", (_label, value) => {
    expect(isResponse(value)).toBe(false);
  });
});
