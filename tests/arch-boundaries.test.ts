/**
 * Architecture boundary, pure-module isolation, and shrink-only unused-export ratchet tests.
 *
 * Drives `tools/arch/check.ts` both against the real repository and against hermetic scratch trees
 * so each boundary rule, purity rule, and ratchet transition is verified end-to-end.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { analyzeRepo, BASELINE, parseBaseline, parseModule, readBaseline } from "../tools/arch/check.ts";
import { processScratch } from "./helpers/process-tmp.ts";

const REPO = resolve(import.meta.dir, "..");
const CHECK = join(REPO, "tools", "arch", "check.ts");

function tree(files: Record<string, string>): string {
  const root = processScratch("ak-arch-");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

function runCheck(root: string, ...flags: string[]) {
  const run = spawnSync("bun", [CHECK, "--root", root, ...flags], { encoding: "utf8" });
  return { status: run.status, out: `${run.stdout}${run.stderr}` };
}

describe("real repository passes architecture checks", () => {
  test("tools/arch/check.ts exits 0 on the repository tree", () => {
    const run = runCheck(REPO);
    expect(run.status).toBe(0);
    expect(run.out).toContain("arch: ok");
    expect(run.out).toContain("0 boundary violations");
    expect(run.out).toContain("0 purity violations");
  }, 30_000);
});

describe("import boundaries", () => {
  test("forbids src/ importing from tools/", () => {
    const root = tree({
      "tools/helper.ts": "export const helper = 1;\n",
      "src/app.ts": 'import { helper } from "../tools/helper.ts";\nconsole.log(helper);\n',
    });
    const run = runCheck(root);
    expect(run.status).toBe(1);
    expect(run.out).toContain("src/app.ts:1 boundary: src/ must not import from tools/");
  });

  test("forbids src/ importing from tests/", () => {
    const root = tree({
      "tests/fixture.ts": "export const value = 1;\n",
      "src/app.ts": 'import { value } from "../tests/fixture.ts";\nconsole.log(value);\n',
    });
    const run = runCheck(root);
    expect(run.status).toBe(1);
    expect(run.out).toContain("src/app.ts:1 boundary: src/ must not import from tests/");
  });

  test("forbids src/ importing from dist/, .cursor/, research/, or outside repo root", () => {
    const root = tree({
      "src/a.ts": 'import "../dist/bundle.js";\n',
      "src/b.ts": 'import "../.cursor/bin/ak.ts";\n',
      "src/c.ts": 'import "../research/probe.ts";\n',
      "src/d.ts": 'import "../../outside.ts";\n',
    });
    const report = analyzeRepo(root);
    expect(report.boundaryViolations.length).toBe(4);
    const messages = report.boundaryViolations.map((v) => `${v.file}:${v.reason}`);
    expect(messages).toContain("src/a.ts:src/ must not import from dist/");
    expect(messages).toContain("src/b.ts:src/ must not import from .cursor/");
    expect(messages).toContain("src/c.ts:src/ must not import from research/");
    expect(messages).toContain("src/d.ts:src/ must not import outside the repository root");
  });

  test("forbids dynamic import(), template-literal import(), and require() from src/ into tools/ or tests/", () => {
    const root = tree({
      "tools/x.ts": "export const x = 1;\n",
      "tests/y.ts": "export const y = 2;\n",
      "src/app.ts": [
        "export async function load() {",
        '  const a = await import("../tools/x.ts");',
        '  const b = require("../tests/y.ts");',
        "  const c = await import(`../tools/x.ts`);",
        "  return [a, b, c];",
        "}",
      ].join("\n"),
      "tests/app.test.ts": 'import { load } from "../src/app.ts";\nvoid load;\n',
    });
    const report = analyzeRepo(root);
    expect(report.boundaryViolations.length).toBe(3);
    expect(report.boundaryViolations[0]?.resolved).toBe("tools/x.ts");
    expect(report.boundaryViolations[1]?.resolved).toBe("tests/y.ts");
    expect(report.boundaryViolations[2]?.resolved).toBe("tools/x.ts");
  });

  test("forbids bare directory imports, export type * re-exports, and absolute/file URL imports from src/", () => {
    const root = tree({
      "src/a.ts": 'import "../tools";\n',
      "src/b.ts": 'export type * from "../tools/secret.ts";\nexport type * as Ns from "../tests/foo.ts";\n',
      "src/c.ts": 'import "/etc/hosts";\nimport "file:///tmp/evil.ts";\n',
      "tests/use.test.ts": 'import type { Ns } from "../src/b.ts";\nexport type Used = Ns;\n',
    });
    const report = analyzeRepo(root);
    expect(report.boundaryViolations.length).toBe(5);
    expect(report.boundaryViolations.some((v) => v.file === "src/a.ts" && v.resolved === "tools")).toBe(true);
    expect(report.boundaryViolations.some((v) => v.file === "src/b.ts" && v.resolved === "tools/secret.ts")).toBe(true);
    expect(report.boundaryViolations.some((v) => v.file === "src/b.ts" && v.resolved === "tests/foo.ts")).toBe(true);
    expect(report.boundaryViolations.filter((v) => v.file === "src/c.ts").length).toBe(2);
  });

  test("ignores comments, string literals, and template text mentioning forbidden paths", () => {
    const root = tree({
      "src/app.ts": [
        '// import { x } from "../tools/x.ts";',
        '/* import { y } from "../tests/y.ts"; */',
        "const text = 'import { z } from \"../tools/z.ts\"';",
        'const tmpl = `import { w } from "../tests/w.ts"`;',
        "console.log(text, tmpl);",
      ].join("\n"),
    });
    const run = runCheck(root);
    expect(run.status).toBe(0);
  });

  test("flags a stale legacy allowlist edge when the source file no longer imports it", () => {
    const root = tree({
      "src/maintenance/cli.ts": "console.log('clean');\n",
    });
    const run = runCheck(root);
    expect(run.status).toBe(1);
    expect(run.out).toContain("allowlisted legacy edge");
    expect(run.out).toContain("tools/hooks/semantic-lint.ts");
  });
});

describe("pure-module isolation", () => {
  test("forbids node builtins, dynamic imports, and ambient globals in pure modules", () => {
    const root = tree({
      "src/council/rule.ts":
        'import { readFileSync } from "node:fs";\nexport const x = () => readFileSync("a", "utf8");\n',
      "src/review/converge.ts": "export const now = () => Date.now() + Math.random() + Number(process.env.X ?? 0);\n",
      "src/review/types.ts": "export const load = (p: string) => import(p);\n",
      "tests/use.test.ts":
        'import { x } from "../src/council/rule.ts";\nimport { now } from "../src/review/converge.ts";\nimport { load } from "../src/review/types.ts";\nconsole.log(x, now, load);\n',
    });
    const report = analyzeRepo(root);
    expect(report.purityViolations.some((v) => v.file === "src/council/rule.ts" && v.detail.includes("node:fs"))).toBe(
      true,
    );
    expect(report.purityViolations.some((v) => v.file === "src/review/converge.ts" && v.detail.includes("Date"))).toBe(
      true,
    );
    expect(
      report.purityViolations.some((v) => v.file === "src/review/converge.ts" && v.detail.includes("Math.random")),
    ).toBe(true);
    expect(
      report.purityViolations.some((v) => v.file === "src/review/converge.ts" && v.detail.includes("process")),
    ).toBe(true);
    expect(
      report.purityViolations.some((v) => v.file === "src/review/types.ts" && v.detail.includes("dynamic import()")),
    ).toBe(true);
  });

  test("forbids relative value imports of non-pure modules while allowing type-only imports", () => {
    const root = tree({
      "src/guard/policy.ts":
        "export interface Policy { name: string }\nexport const loadPolicy = () => ({ name: 'p' });\n",
      "src/guard/evaluate.ts": 'import { loadPolicy } from "./policy.ts";\nexport const run = () => loadPolicy();\n',
      "src/guard/action.ts": 'import type { Policy } from "./policy.ts";\nexport type ActionPolicy = Policy;\n',
      "src/guard/glob.ts": 'import { type Policy } from "./policy.ts";\nexport type GlobPolicy = Policy;\n',
      "tests/use.test.ts":
        'import { run } from "../src/guard/evaluate.ts";\nimport type { ActionPolicy } from "../src/guard/action.ts";\nimport type { GlobPolicy } from "../src/guard/glob.ts";\nexport type T = ActionPolicy | GlobPolicy;\nconsole.log(run);\n',
    });
    const report = analyzeRepo(root);
    expect(report.purityViolations.length).toBe(1);
    expect(report.purityViolations[0]?.file).toBe("src/guard/evaluate.ts");
    expect(report.purityViolations[0]?.detail).toContain("value-import non-pure module");
  });

  test("forbids require() in pure modules", () => {
    const root = tree({
      "src/review/types.ts": 'export const load = () => require("./other.ts");\n',
      "tests/use.test.ts": 'import { load } from "../src/review/types.ts";\nconsole.log(load);\n',
    });
    const report = analyzeRepo(root);
    expect(
      report.purityViolations.some((v) => v.file === "src/review/types.ts" && v.detail.includes("require()")),
    ).toBe(true);
  });

  test("allows comments and property keys named like globals in pure modules", () => {
    const root = tree({
      "src/council/rule.ts": [
        "// No Date or process calls here.",
        "export interface RuleInput { process: string; Date?: string }",
        "export function evaluate(input: RuleInput): string { return input.process; }",
      ].join("\n"),
      "tests/rule.test.ts":
        'import { evaluate, type RuleInput } from "../src/council/rule.ts";\nconst x: RuleInput = { process: "ok" };\nconsole.log(evaluate(x));\n',
    });
    const run = runCheck(root);
    expect(run.status).toBe(0);
  });
});

describe("shrink-only unused-export ratchet", () => {
  test("fails closed when a new unused export is added beyond the baseline", () => {
    const root = tree({
      "src/lib.ts": "export const used = 1;\nexport const orphan = 2;\nexport type DeadType = string;\n",
      "src/main.ts": 'import { used } from "./lib.ts";\nconsole.log(used);\n',
      [BASELINE]: JSON.stringify({ "src/lib.ts": ["orphan"] }),
    });
    const run = runCheck(root);
    expect(run.status).toBe(1);
    expect(run.out).toContain('src/lib.ts:3 unused-export: "DeadType" (type)');
    expect(run.out).not.toContain('"orphan"');
  });

  test("refuses baseline growth without --allow-growth, then shrinks cleanly when an unused export is removed", () => {
    const root = tree({
      "src/lib.ts": "export const keep = 1;\nexport const deadA = 2;\nexport const deadB = 3;\n",
      "src/main.ts": 'import { keep } from "./lib.ts";\nconsole.log(keep);\n',
    });

    // Without --allow-growth, --update refuses to record new unused exports.
    expect(runCheck(root, "--update").status).toBe(1);

    // Seeding with --allow-growth records both unused exports and passes checks.
    expect(runCheck(root, "--update", "--allow-growth").status).toBe(0);
    expect([...(readBaseline(root).get("src/lib.ts") ?? [])]).toEqual(["deadA", "deadB"]);
    expect(runCheck(root).status).toBe(0);

    // Removing deadA makes the baseline stale and fails until shrunk.
    writeFileSync(join(root, "src/lib.ts"), "export const keep = 1;\nexport const deadB = 3;\n");
    const stale = runCheck(root);
    expect(stale.status).toBe(1);
    expect(stale.out).toContain('src/lib.ts unused-export: baselined "deadA" is now used or removed');

    // Shrinking via --update needs no --allow-growth flag, and check passes afterward.
    expect(runCheck(root, "--update").status).toBe(0);
    expect([...(readBaseline(root).get("src/lib.ts") ?? [])]).toEqual(["deadB"]);
    expect(runCheck(root).status).toBe(0);
  });

  test("counts aliased imports, namespace imports, re-exports, and test consumers as used", () => {
    const root = tree({
      "src/a.ts": "export const alpha = 1;\nexport const beta = 2;\n",
      "src/b.ts": "export const gamma = 3;\nexport default function def() { return 4; }\n",
      "src/barrel.ts": 'export { alpha as renamedAlpha } from "./a.ts";\nexport * as bNs from "./b.ts";\n',
      "src/consumer.ts": 'import { renamedAlpha, bNs } from "./barrel.ts";\nconsole.log(renamedAlpha, bNs);\n',
      "tests/a.test.ts": 'import { beta } from "../src/a.ts";\nconsole.log(beta);\n',
    });
    const run = runCheck(root);
    expect(run.status).toBe(0);
    expect(run.out).toContain("0 baselined unused exports");
  });

  test("does not leak local variables after ternary + comparison in exported const initializers", () => {
    const parsed = parseModule(
      "src/a.ts",
      "export const a = cond ? 1 : x < y;\nconst b = f(z > 0), leakedLocal = 42;\nexport const { d1, orig: d2 } = obj;\n",
      false,
    );
    expect(parsed.exports.map((e) => e.name)).toEqual(["a", "d1", "d2"]);
  });

  test("fails closed on malformed baseline JSON", () => {
    expect(() => parseBaseline("not json")).toThrow("malformed JSON");
    expect(() => parseBaseline("[]")).toThrow("malformed: root must be a JSON object");
    expect(() => parseBaseline(JSON.stringify({ "src/a.ts": "oops" }))).toThrow("must map to an array");
    expect(() => parseBaseline(JSON.stringify({ "src/a.ts": [42] }))).toThrow("non-string or empty");
  });
});
