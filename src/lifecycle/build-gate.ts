import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import standaloneCode from "ajv/dist/standalone/index.js";
import { compileVerificationSchema } from "./verification-schema.ts";

/**
 * Bundles a program that carries the lifecycle gate: `bin/ak-gate.mjs` (`gate`) or `bin/ak`
 * (`maintenance`). Neither sits where `src/lifecycle/` did, so what the gate reads relative to its
 * source -- the adapter list and the verification schemas -- is compiled into both.
 */
const [source, outfile, adapterIds, kind] = process.argv.slice(2);
if (source === undefined || outfile === undefined || adapterIds === undefined)
  throw new Error("build-gate requires source, outfile and adapter ids");
const isGate = kind !== "maintenance";
const root = dirname(dirname(dirname(source)));
function standaloneValidator(): string {
  const { ajv, validate } = compileVerificationSchema(root);
  return `${standaloneCode(ajv, validate)}\nexport const verificationValidator = () => validate;`;
}
// The gate always needs the schemas, so a broken one fails its build. Maintenance code needs them
// only when it imports the validator, so they are compiled when that module is reached.
const gateValidator = isGate ? standaloneValidator() : null;
const adapterDeclaration = "const BUNDLED_ADAPTER_IDS: readonly string[] = [];";
const gateEntryDeclaration = "const GATE_ENTRY = false;";
const result = await Bun.build({
  entrypoints: [source],
  target: isGate ? "node" : "bun",
  format: "esm",
  minify: isGate ? { whitespace: true } : false,
  metafile: true,
  plugins: [
    {
      name: "verification-schema",
      setup(build) {
        // Standalone code references the compiler's runtime packages, even when the input tree has no dependencies.
        build.onResolve({ filter: /^ajv(?:-formats)?\// }, (args) => ({
          path: Bun.resolveSync(args.path, import.meta.dir),
        }));
        build.onLoad({ filter: /[/\\]lifecycle[/\\]verification-schema\.ts$/ }, () => ({
          contents: gateValidator ?? standaloneValidator(),
          loader: "js",
        }));
        build.onLoad({ filter: /[/\\]lifecycle[/\\]gate\.ts$/ }, (args) => {
          const contents = readFileSync(args.path, "utf8");
          if (!contents.includes(adapterDeclaration))
            throw new Error(`${args.path}: bundled adapter declaration missing`);
          return {
            contents: contents
              .replace(adapterDeclaration, `const BUNDLED_ADAPTER_IDS: readonly string[] = ${adapterIds};`)
              .replace(gateEntryDeclaration, `const GATE_ENTRY = ${isGate};`),
            loader: "ts",
          };
        });
      },
    },
  ],
});
if (!result.success) throw new Error(result.logs.map(String).join("\n"));
const output = result.outputs[0];
if (output === undefined) throw new Error("gate build produced no output");
await Bun.write(outfile, await output.text());
if (result.metafile === undefined) throw new Error("gate build produced no metafile");
await Bun.write(`${outfile}.meta.json`, JSON.stringify(result.metafile));
