import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import common from "../../schemas/common.schema.json" with { type: "json" };
import schema from "../../schemas/factory-v1.schema.json" with { type: "json" };
import ticket from "./fixtures/factory.ticket.valid.json" with { type: "json" };
import questionFixture from "./fixtures/factory.question.valid.json" with { type: "json" };
import answerFixture from "./fixtures/factory.question.answer.valid.json" with { type: "json" };
import extendedFixture from "./fixtures/factory.cap.extended.valid.json" with { type: "json" };
import reachedFixture from "./fixtures/factory.cap.reached.valid.json" with { type: "json" };
import reviewFixture from "./fixtures/factory.review.verdict.valid.json" with { type: "json" };
import retroFixture from "./fixtures/factory.retro.lesson.valid.json" with { type: "json" };
import { runCli } from "../../src/cli.ts";

const fixtures = join(import.meta.dir, "fixtures");
const files = readdirSync(fixtures);
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(common);
const validate = ajv.compile(schema);
function run(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(["factory", "validate", ...args], {
    cwd: fixtures,
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
  });
  return { code, out, err };
}

describe("factory/v1", () => {
  test("requires a scoped task identity and preserves colons in native IDs", () => {
    for (const task_id of ["SF-01", "personal::SF-01", "   ", `w:s:${"x".repeat(253)}`]) {
      expect(validate({ ...ticket, task_id })).toBe(false);
      expect(validate.errors?.some((error) => error.instancePath === "/task_id")).toBe(true);
    }
    expect(validate({ ...ticket, task_id: "personal:tracker:issue:SF-01" })).toBe(true);
    expect(validate({ ...ticket, task_id: `w:s:${"x".repeat(252)}` })).toBe(true);
  });
  test("requires the stopped state on cap reached events", () => {
    expect(validate(reachedFixture)).toBe(true);
    expect(validate({ ...reachedFixture, payload: { ...reachedFixture.payload, state: "building" } })).toBe(false);
  });
  test("checks optional artifact schema tags for review and lesson references", () => {
    for (const [event, field, ref, correct, incorrect] of [
      [reviewFixture, "review_ref", reviewFixture.payload.review_ref, "review", "lesson"],
      [retroFixture, "lesson_ref", retroFixture.payload.lesson_ref, "lesson", "ticket"],
    ] as const) {
      expect(validate(event)).toBe(true);
      expect(validate({ ...event, payload: { ...event.payload, [field]: { ...ref, schema: correct } } })).toBe(true);
      expect(validate({ ...event, payload: { ...event.payload, [field]: { ...ref, schema: incorrect } } })).toBe(false);
    }
  });
  test("validates each golden kind and rejects its unknown payload field", () => {
    const valid = files.filter((f) => f.endsWith(".valid.json"));
    const invalid = files.filter((f) => f.endsWith(".invalid.json"));
    expect(valid.length).toBe(14);
    expect(invalid.length).toBe(valid.length);
    expect(run(valid).code).toBe(0);
    const result = run(invalid);
    expect(result.code).toBe(1);
    expect(result.err.filter((s) => s.includes("/payload/unexpected")).length).toBe(valid.length);
  });
  test("rejects unknown kinds, root fields and invalid JSON while checking all files", () => {
    const event = ticket;
    expect(validate({ ...event, kind: "factory.unknown" })).toBe(false);
    expect(validate({ ...event, extra: true })).toBe(false);
    expect(validate({ ...event, trust: { grants_authority: true } })).toBe(false);
    const result = run(["missing.json", "factory.ticket.valid.json"]);
    expect(result.code).toBe(1);
    expect(result.out).toHaveLength(1);
    expect(run([]).code).toBe(1);
  });
  test("enforces question recommendations, answer text, hashes and human extensions", () => {
    const question = {
      ...questionFixture,
      payload: {
        ...questionFixture.payload,
        options: questionFixture.payload.options.map((option) => ({ ...option, recommended: true })),
      },
    };
    expect(validate(question)).toBe(false);
    const answer = { ...answerFixture, payload: { ...answerFixture.payload, option_id: "free-text" } };
    expect(validate(answer)).toBe(false);
    const answerWithText = { ...answer, payload: { ...answer.payload, text: "Proceed" } };
    expect(validate(answerWithText)).toBe(true);
    expect(validate({ ...answerWithText, payload: { ...answerWithText.payload, artifact_hash: "sha256:bad" } })).toBe(
      false,
    );
    expect(validate({ ...extendedFixture, payload: { ...extendedFixture.payload, authorized_by: "worker" } })).toBe(
      false,
    );
    const { authorized_by: _authorization, ...withoutAuthorization } = extendedFixture.payload;
    expect(validate({ ...extendedFixture, payload: withoutAuthorization })).toBe(false);
  });
});
