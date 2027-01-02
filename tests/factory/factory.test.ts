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
