import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
// An empty list would make the bundled gate look for adapters outside its bundle.
const ids: unknown = JSON.parse(adapterIds);
if (!Array.isArray(ids) || ids.length === 0) throw new Error(`build-gate: empty adapter list ${adapterIds}`);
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
// The hooks match by path, so a gate.ts or verification-schema.ts the bundler names by another path is
// not substituted. Each hook marks that it ran, and the output is refused when one that had to run did not.
let substituted = false;
let validatorSubstituted = false;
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
        build.onLoad({ filter: /[/\\]lifecycle[/\\]verification-schema\.ts$/ }, () => {
          validatorSubstituted = true;
          return { contents: gateValidator ?? standaloneValidator(), loader: "js" };
        });
        build.onLoad({ filter: /[/\\]lifecycle[/\\]gate\.ts$/ }, (args) => {
          const contents = readFileSync(args.path, "utf8");
          if (!contents.includes(adapterDeclaration))
            throw new Error(`${args.path}: bundled adapter declaration missing`);
          substituted = true;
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
const text = await output.text();
// bin/ak need not import the gate, but whatever carries it must carry the list.
if ((isGate && !substituted) || /\bBUNDLED_ADAPTER_IDS\d*\s*=\s*\[\]/.test(text))
  throw new Error(`${source}: the adapter-list substitution never ran, so the bundle would not carry the adapter list`);
if (result.metafile === undefined) throw new Error("gate build produced no metafile");
// Whatever carries the verification module must carry the compiled validator: the source module reads
// the schemas from the checkout, which is not where an installed bundle sits. The module is known by the
// file it resolves to, so a link to it under any name is still the module.
const verifierPath = join(root, "src", "lifecycle", "verification-schema.ts");
const verifierModule = existsSync(verifierPath) ? realpathSync(verifierPath) : undefined;
const carriesValidator = Object.keys(result.metafile.inputs).some((path) => {
  const input = resolve(path);
  return verifierModule !== undefined && existsSync(input) && realpathSync(input) === verifierModule;
});
if (carriesValidator && !validatorSubstituted)
  throw new Error(
    `${source}: the verification validator substitution never ran, so the bundle would read its schemas from outside itself`,
  );
await Bun.write(outfile, text);
await Bun.write(`${outfile}.meta.json`, JSON.stringify(result.metafile));
