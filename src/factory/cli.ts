import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import common from "../../schemas/common.schema.json" with { type: "json" };
import schema from "../../schemas/factory-v1.schema.json" with { type: "json" };

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(common);
const validate = ajv.compile(schema);

export function runFactory(
  args: readonly string[],
  options: { cwd: string; io: { out: (line: string) => void; err: (line: string) => void } },
): number {
  if (args[0] !== "validate" || args.length < 2 || args.slice(1).some((arg) => arg.startsWith("--"))) {
    options.io.err("usage: ak factory validate <file...>");
    return 1;
  }
  let failed = false;
  for (const file of args.slice(1)) {
    try {
      const document: unknown = JSON.parse(readFileSync(resolve(options.cwd, file), "utf8"));
      if (validate(document)) {
        options.io.out(`${file}: valid`);
      } else {
        failed = true;
        for (const issue of validate.errors ?? []) {
          if (issue.keyword === "if") continue;
          const name =
            issue.keyword === "additionalProperties"
              ? `/${String(issue.params.additionalProperty)}`
              : issue.keyword === "required"
                ? `/${String(issue.params.missingProperty)}`
                : "";
          options.io.err(
            `${file}: ${issue.instancePath || ""}${name || (issue.instancePath ? "" : "/")}: ${issue.message ?? "invalid"}`,
          );
        }
      }
    } catch (cause) {
      failed = true;
      options.io.err(`${file}: /: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  return failed ? 1 : 0;
}
