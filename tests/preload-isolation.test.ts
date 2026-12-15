/**
 * Deterministic AST-backed gate enforcing the preload isolation invariant in `tests/preload.ts`.
 *
 * `tests/preload.ts` points `CLAUDE_CONFIG_DIR`, `CLAUDE_MEM_DATA_DIR`, `CODEX_HOME`, and
 * `AK_KB_REGISTRY` at process scratch directories and drops `AK_LEARN_*` variables from
 * `process.env`. Because Bun caches `HOME` at startup, `loadConfig({})` or any object literal
 * omitting `CLAUDE_CONFIG_DIR` falls back to `join(homedir(), ".claude")` — the operator's real
 * directory. This test parses every `tests/**\/*.ts` file (excluding `tests/fixtures/**`) with
 * TypeScript's AST and rejects unisolated `loadConfig(...)` calls, with a single pinned read-only
 * allowlist entry for the explicit `.configDir` fallback unit test.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, relative, resolve } from "node:path";
import {
  isArrayBindingPattern,
  isAsExpression,
  isBinaryExpression,
  isBindingElement,
  isBlock,
  isCallExpression,
  isCaseClause,
  isCatchClause,
  isComputedPropertyName,
  isDefaultClause,
  isElementAccessExpression,
  isForInStatement,
  isForOfStatement,
  isForStatement,
  isFunctionDeclaration,
  isFunctionExpression,
  isFunctionLikeDeclaration,
  isIdentifier,
  isImportDeclaration,
  isModuleBlock,
  isNamedImports,
  isNamespaceImport,
  isNonNullExpression,
  isNoSubstitutionTemplateLiteral,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isSatisfiesExpression,
  isShorthandPropertyAssignment,
  isSourceFile,
  isSpreadAssignment,
  isStringLiteral,
  isTypeAssertion,
  isVariableDeclarationList,
  isVariableStatement,
  NodeFlags,
  SyntaxKind,
  type BindingName,
  type CallExpression,
  type Expression,
  type Node,
  type ObjectLiteralExpression,
  type PropertyName,
  type SourceFile,
  type Statement,
} from "typescript/unstable/ast";
import { API } from "typescript/unstable/async";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import { loadConfig } from "../src/learn/core/config.ts";

const REPO = resolve(import.meta.dir, "..");
const LEARN_CONFIG_TARGETS = new Set(["src/learn/core/config.ts", "src/learn/core/config"]);

interface ReadOnlyFallbackAllowlistEntry {
  readonly file: string;
  readonly property: "configDir";
  readonly expectedCount: number;
  readonly reason: string;
}

const ALLOWED_READ_ONLY_FALLBACKS: readonly ReadOnlyFallbackAllowlistEntry[] = [
  {
    file: "tests/learn/setup-schedule.test.ts",
    property: "configDir",
    expectedCount: 1,
    reason: "pure read-only assertion that omitted CLAUDE_CONFIG_DIR falls back to join(homedir(), '.claude')",
  },
];

interface IsolationViolation {
  readonly file: string;
  readonly line: number;
  readonly callText: string;
  readonly reason: string;
}

interface StaleAllowlistEntry {
  readonly file: string;
  readonly property: string;
  readonly expectedCount: number;
  readonly actualCount: number;
}

interface ScanReport {
  readonly filesScanned: readonly string[];
  readonly violations: readonly IsolationViolation[];
  readonly staleAllowlist: readonly StaleAllowlistEntry[];
}

type EnvStatus = "safe" | "provided" | "missing" | "blank-or-undefined";

function toPosix(path: string): string {
  return path.replaceAll("\\", "/");
}

function testSourcesUnder(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = toPosix(relative(root, full));
      if (entry.isDirectory()) {
        if (rel === "tests/fixtures") continue;
        walk(full);
      } else if (entry.name.endsWith(".ts")) {
        out.push(rel);
      }
    }
  };
  walk(join(root, "tests"));
  out.sort();
  return out;
}

function unwrapExpression(expr: Expression): Expression {
  let current = expr;
  while (true) {
    if (
      isParenthesizedExpression(current) ||
      isAsExpression(current) ||
      isSatisfiesExpression(current) ||
      isNonNullExpression(current) ||
      isTypeAssertion(current)
    ) {
      current = current.expression;
      continue;
    }
    return current;
  }
}

function propertyNameText(name: PropertyName): string | null {
  if (isIdentifier(name) || isStringLiteral(name) || isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  if (isComputedPropertyName(name)) {
    const inner = unwrapExpression(name.expression);
    if (isStringLiteral(inner) || isNoSubstitutionTemplateLiteral(inner)) {
      return inner.text;
    }
  }
  return null;
}

function isBlankOrUndefinedExpression(expr: Expression): boolean {
  const inner = unwrapExpression(expr);
  if (isIdentifier(inner) && inner.text === "undefined") return true;
  if (inner.kind === SyntaxKind.VoidExpression) return true;
  if (isStringLiteral(inner) || isNoSubstitutionTemplateLiteral(inner)) {
    return inner.text.trim() === "";
  }
  return false;
}

function statementsOfContainer(node: Node): readonly Statement[] | null {
  if (isBlock(node) || isSourceFile(node) || isModuleBlock(node) || isCaseClause(node) || isDefaultClause(node)) {
    return node.statements;
  }
  return null;
}

function bindingPatternContainsIdentifier(name: BindingName | undefined, identifier: string): boolean {
  if (name === undefined) return false;
  if (isIdentifier(name)) return name.text === identifier;
  if (isObjectBindingPattern(name)) {
    return name.elements.some((elem) => bindingPatternContainsIdentifier(elem.name, identifier));
  }
  if (isArrayBindingPattern(name)) {
    return name.elements.some(
      (elem) => isBindingElement(elem) && bindingPatternContainsIdentifier(elem.name, identifier),
    );
  }
  return false;
}

function setsNonBlankClaudeConfigDir(
  statements: readonly Statement[],
  afterIndex: number,
  identifier: string,
  beforePos: number,
): boolean {
  let isolated = false;
  const visit = (node: Node): void => {
    if (isolated || node.pos >= beforePos) return;
    if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken) {
      const left = unwrapExpression(node.left);
      const assignsConfigDir =
        (isPropertyAccessExpression(left) &&
          isIdentifier(left.expression) &&
          left.expression.text === identifier &&
          left.name.text === "CLAUDE_CONFIG_DIR") ||
        (isElementAccessExpression(left) &&
          isIdentifier(left.expression) &&
          left.expression.text === identifier &&
          (() => {
            const arg = unwrapExpression(left.argumentExpression);
            return (isStringLiteral(arg) || isNoSubstitutionTemplateLiteral(arg)) && arg.text === "CLAUDE_CONFIG_DIR";
          })());
      if (assignsConfigDir && !isBlankOrUndefinedExpression(node.right)) {
        isolated = true;
        return;
      }
    }
    node.forEachChild(visit);
  };
  for (let index = afterIndex + 1; index < statements.length; index += 1) {
    const stmt = statements[index];
    if (stmt === undefined || stmt.pos >= beforePos) break;
    visit(stmt);
    if (isolated) return true;
  }
  return false;
}

type LexicalBinding =
  | { readonly kind: "const"; readonly initializer: Expression }
  | { readonly kind: "shadowed" }
  | { readonly kind: "none" };

function resolveLexicalBinding(
  identifier: string,
  fromNode: Node,
  requireNoConfigDirMutation: boolean,
): LexicalBinding {
  let cursor: Node | undefined = fromNode;
  while (cursor !== undefined) {
    if (isFunctionLikeDeclaration(cursor)) {
      if (cursor.parameters.some((param) => bindingPatternContainsIdentifier(param.name, identifier))) {
        return { kind: "shadowed" };
      }
      if (
        (isFunctionDeclaration(cursor) || isFunctionExpression(cursor)) &&
        cursor.name !== undefined &&
        isIdentifier(cursor.name) &&
        cursor.name.text === identifier
      ) {
        return { kind: "shadowed" };
      }
    } else if (isCatchClause(cursor)) {
      if (
        cursor.variableDeclaration !== undefined &&
        bindingPatternContainsIdentifier(cursor.variableDeclaration.name, identifier)
      ) {
        return { kind: "shadowed" };
      }
    } else if (isForStatement(cursor) || isForInStatement(cursor) || isForOfStatement(cursor)) {
      const init = cursor.initializer;
      if (
        init !== undefined &&
        isVariableDeclarationList(init) &&
        init.declarations.some((decl) => bindingPatternContainsIdentifier(decl.name, identifier))
      ) {
        return { kind: "shadowed" };
      }
    }

    const statements = statementsOfContainer(cursor);
    if (statements !== null) {
      for (let index = statements.length - 1; index >= 0; index -= 1) {
        const stmt = statements[index];
        if (stmt === undefined) continue;
        if (isFunctionDeclaration(stmt) && stmt.name !== undefined && stmt.name.text === identifier) {
          return { kind: "shadowed" };
        }
        if (stmt.pos >= fromNode.pos || !isVariableStatement(stmt)) continue;
        const declList = stmt.declarationList;
        const isConst = (declList.flags & NodeFlags.Const) !== 0;
        for (let dIdx = declList.declarations.length - 1; dIdx >= 0; dIdx -= 1) {
          const decl = declList.declarations[dIdx];
          if (decl === undefined || decl.end > fromNode.pos) continue;
          if (!bindingPatternContainsIdentifier(decl.name, identifier)) continue;
          if (!isIdentifier(decl.name) || !isConst || decl.initializer === undefined) {
            return { kind: "shadowed" };
          }
          if (requireNoConfigDirMutation && setsNonBlankClaudeConfigDir(statements, index, identifier, fromNode.pos)) {
            return { kind: "shadowed" };
          }
          return { kind: "const", initializer: decl.initializer };
        }
      }
    }
    cursor = cursor.parent;
  }
  return { kind: "none" };
}

function inspectObjectLiteral(node: ObjectLiteralExpression, scopeNode: Node, seen: Set<Node>): EnvStatus {
  let status: EnvStatus = "missing";
  for (const prop of node.properties) {
    if (isSpreadAssignment(prop)) {
      const spreadStatus = inspectEnvExpression(prop.expression, scopeNode, seen);
      if (spreadStatus === "safe" || spreadStatus === "provided") {
        status = "provided";
      } else if (spreadStatus === "blank-or-undefined") {
        status = "blank-or-undefined";
      }
    } else if (isPropertyAssignment(prop) && propertyNameText(prop.name) === "CLAUDE_CONFIG_DIR") {
      status = isBlankOrUndefinedExpression(prop.initializer) ? "blank-or-undefined" : "provided";
    } else if (isShorthandPropertyAssignment(prop) && propertyNameText(prop.name) === "CLAUDE_CONFIG_DIR") {
      status = "provided";
    }
  }
  return status;
}

function inspectEnvExpression(expr: Expression, scopeNode: Node, seen: Set<Node>): EnvStatus {
  const inner = unwrapExpression(expr);
  if (seen.has(inner)) return "safe";
  seen.add(inner);
  try {
    if (isObjectLiteralExpression(inner)) {
      return inspectObjectLiteral(inner, scopeNode, seen);
    }
    if (isIdentifier(inner)) {
      const binding = resolveLexicalBinding(inner.text, scopeNode, true);
      if (binding.kind === "const") {
        return inspectEnvExpression(binding.initializer, binding.initializer, seen);
      }
    }
    return "safe";
  } finally {
    seen.delete(inner);
  }
}

function resolvesToLearnConfig(file: string, specifier: string): boolean {
  if (!specifier.startsWith(".")) return false;
  const resolved = posix.normalize(posix.join(posix.dirname(toPosix(file)), specifier));
  return LEARN_CONFIG_TARGETS.has(resolved);
}

interface ImportedLoadConfigBindings {
  readonly directNames: Set<string>;
  readonly namespaceNames: Set<string>;
}

function collectLoadConfigImports(sourceFile: SourceFile, relFile: string): ImportedLoadConfigBindings {
  const directNames = new Set<string>();
  const namespaceNames = new Set<string>();

  for (const stmt of sourceFile.statements) {
    if (!isImportDeclaration(stmt)) continue;
    if (!isStringLiteral(stmt.moduleSpecifier)) continue;
    if (!resolvesToLearnConfig(relFile, stmt.moduleSpecifier.text)) continue;

    const clause = stmt.importClause;
    if (clause === undefined || clause.phaseModifier === SyntaxKind.TypeKeyword) continue;
    const bindings = clause.namedBindings;
    if (bindings === undefined) continue;

    if (isNamespaceImport(bindings)) {
      namespaceNames.add(bindings.name.text);
    } else if (isNamedImports(bindings)) {
      for (const spec of bindings.elements) {
        if (spec.isTypeOnly) continue;
        const imported = spec.propertyName?.text ?? spec.name.text;
        if (imported === "loadConfig") {
          directNames.add(spec.name.text);
        }
      }
    }
  }
  return { directNames, namespaceNames };
}

function isLoadConfigCallee(
  expr: Expression,
  scopeNode: Node,
  bindings: ImportedLoadConfigBindings,
  seen: Set<Node>,
): boolean {
  const inner = unwrapExpression(expr);
  if (seen.has(inner)) return false;
  seen.add(inner);
  try {
    if (isIdentifier(inner)) {
      const binding = resolveLexicalBinding(inner.text, scopeNode, false);
      if (binding.kind === "const") {
        return isLoadConfigCallee(binding.initializer, binding.initializer, bindings, seen);
      }
      if (binding.kind === "shadowed") return false;
      return bindings.directNames.has(inner.text);
    }

    if (isPropertyAccessExpression(inner)) {
      const obj = unwrapExpression(inner.expression);
      return (
        isIdentifier(obj) &&
        resolveLexicalBinding(obj.text, scopeNode, false).kind === "none" &&
        bindings.namespaceNames.has(obj.text) &&
        inner.name.text === "loadConfig"
      );
    }

    if (isElementAccessExpression(inner)) {
      const obj = unwrapExpression(inner.expression);
      const arg = unwrapExpression(inner.argumentExpression);
      return (
        isIdentifier(obj) &&
        resolveLexicalBinding(obj.text, scopeNode, false).kind === "none" &&
        bindings.namespaceNames.has(obj.text) &&
        (isStringLiteral(arg) || isNoSubstitutionTemplateLiteral(arg)) &&
        arg.text === "loadConfig"
      );
    }

    return false;
  } finally {
    seen.delete(inner);
  }
}

function readOnlyAccessedProperty(call: CallExpression): string | null {
  let node: Node = call;
  while (isParenthesizedExpression(node.parent)) {
    node = node.parent;
  }
  if (isPropertyAccessExpression(node.parent) && node.parent.expression === node) {
    return node.parent.name.text;
  }
  return null;
}

interface FileScanResult {
  readonly violations: IsolationViolation[];
  readonly allowlistHits: Map<ReadOnlyFallbackAllowlistEntry, number>;
}

function scanSourceFile(
  sourceFile: SourceFile,
  relFile: string,
  allowlist: readonly ReadOnlyFallbackAllowlistEntry[],
): FileScanResult {
  const bindings = collectLoadConfigImports(sourceFile, relFile);
  const violations: IsolationViolation[] = [];
  const allowlistHits = new Map<ReadOnlyFallbackAllowlistEntry, number>();
  for (const entry of allowlist) {
    if (entry.file === relFile) allowlistHits.set(entry, 0);
  }

  if (bindings.directNames.size === 0 && bindings.namespaceNames.size === 0) {
    return { violations, allowlistHits };
  }

  const visit = (node: Node): void => {
    if (isCallExpression(node) && isLoadConfigCallee(node.expression, node, bindings, new Set())) {
      const firstArg = node.arguments[0];
      // `loadConfig()` with no arguments defaults to `process.env`, which is isolated by `tests/preload.ts`.
      if (firstArg !== undefined) {
        const status = inspectEnvExpression(firstArg, node, new Set());
        if (status === "missing" || status === "blank-or-undefined") {
          const accessedProp = readOnlyAccessedProperty(node);
          const matchedAllow = allowlist.find(
            (entry) => entry.file === relFile && accessedProp !== null && entry.property === accessedProp,
          );
          if (matchedAllow !== undefined) {
            allowlistHits.set(matchedAllow, (allowlistHits.get(matchedAllow) ?? 0) + 1);
          } else {
            const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
            const reason =
              status === "blank-or-undefined"
                ? "explicit blank or undefined CLAUDE_CONFIG_DIR falls back to homedir()/.claude"
                : "object literal omits CLAUDE_CONFIG_DIR and falls back to homedir()/.claude; pass process.env or an isolated CLAUDE_CONFIG_DIR";
            violations.push({
              file: relFile,
              line,
              callText: node.getText(sourceFile),
              reason,
            });
          }
        }
      }
    }
    node.forEachChild(visit);
  };

  visit(sourceFile);
  return { violations, allowlistHits };
}

async function scanRepository(root: string, allowlist: readonly ReadOnlyFallbackAllowlistEntry[]): Promise<ScanReport> {
  const relFiles = testSourcesUnder(root);
  const api = new API({ cwd: root });
  try {
    const tsconfigPath = join(root, "tsconfig.json");
    const snapshot = await api.updateSnapshot({ openProject: tsconfigPath });
    try {
      const project = snapshot.getProject(tsconfigPath);
      if (project === undefined) {
        throw new Error(`TypeScript project failed to load: ${tsconfigPath}`);
      }
      const violations: IsolationViolation[] = [];
      const totalHits = new Map<ReadOnlyFallbackAllowlistEntry, number>();
      for (const entry of allowlist) totalHits.set(entry, 0);

      for (const relFile of relFiles) {
        const absFile = join(root, relFile);
        const sourceFile = await project.program.getSourceFile(absFile);
        if (sourceFile === undefined) {
          throw new Error(`TypeScript program did not include test file: ${relFile}`);
        }
        const fileResult = scanSourceFile(sourceFile, relFile, allowlist);
        violations.push(...fileResult.violations);
        for (const [entry, count] of fileResult.allowlistHits) {
          totalHits.set(entry, (totalHits.get(entry) ?? 0) + count);
        }
      }

      const staleAllowlist: StaleAllowlistEntry[] = [];
      for (const entry of allowlist) {
        const actualCount = totalHits.get(entry) ?? 0;
        if (actualCount !== entry.expectedCount) {
          staleAllowlist.push({
            file: entry.file,
            property: entry.property,
            expectedCount: entry.expectedCount,
            actualCount,
          });
        }
      }

      return { filesScanned: relFiles, violations, staleAllowlist };
    } finally {
      await snapshot.dispose();
    }
  } finally {
    await api.close();
  }
}

async function scanVirtualTests(
  files: Record<string, string>,
  allowlist: readonly ReadOnlyFallbackAllowlistEntry[] = [],
): Promise<ScanReport> {
  const entries: Array<[string, string]> = [
    [
      "/virtual/tsconfig.json",
      JSON.stringify({
        compilerOptions: { noEmit: true, target: "ESNext", module: "ESNext", types: [] },
        include: ["src/**/*.ts", "tests/**/*.ts"],
      }),
    ],
    [
      "/virtual/src/learn/core/config.ts",
      "export function loadConfig(_env?: Record<string, string | undefined>): { configDir: string } { return { configDir: '' }; }\n",
    ],
  ];
  const relFiles: string[] = [];
  for (const [relFile, content] of Object.entries(files)) {
    const normalized = toPosix(relFile);
    relFiles.push(normalized);
    entries.push([`/virtual/${normalized}`, content]);
  }
  relFiles.sort();

  const api = new API({ cwd: "/virtual", fs: createVirtualFileSystem(Object.fromEntries(entries)) });
  try {
    const snapshot = await api.updateSnapshot({ openProject: "/virtual/tsconfig.json" });
    try {
      const project = snapshot.getProject("/virtual/tsconfig.json");
      if (project === undefined) {
        throw new Error("Virtual TypeScript project failed to load");
      }
      const violations: IsolationViolation[] = [];
      const totalHits = new Map<ReadOnlyFallbackAllowlistEntry, number>();
      for (const entry of allowlist) totalHits.set(entry, 0);

      for (const relFile of relFiles) {
        const sourceFile = await project.program.getSourceFile(`/virtual/${relFile}`);
        if (sourceFile === undefined) {
          throw new Error(`Virtual TypeScript program missing file: ${relFile}`);
        }
        const fileResult = scanSourceFile(sourceFile, relFile, allowlist);
        violations.push(...fileResult.violations);
        for (const [entry, count] of fileResult.allowlistHits) {
          totalHits.set(entry, (totalHits.get(entry) ?? 0) + count);
        }
      }

      const staleAllowlist: StaleAllowlistEntry[] = [];
      for (const entry of allowlist) {
        const actualCount = totalHits.get(entry) ?? 0;
        if (actualCount !== entry.expectedCount) {
          staleAllowlist.push({
            file: entry.file,
            property: entry.property,
            expectedCount: entry.expectedCount,
            actualCount,
          });
        }
      }

      return { filesScanned: relFiles, violations, staleAllowlist };
    } finally {
      await snapshot.dispose();
    }
  } finally {
    await api.close();
  }
}

describe("preload environment isolation", () => {
  test("preload isolates CLAUDE_CONFIG_DIR and related roots away from homedir()", () => {
    const realClaudeDir = join(homedir(), ".claude");
    const preloadedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    expect(preloadedConfigDir).toBeDefined();
    expect(preloadedConfigDir).not.toBe(realClaudeDir);
    if (preloadedConfigDir === undefined) throw new Error("expected preload to set CLAUDE_CONFIG_DIR");
    expect(process.env.CLAUDE_MEM_DATA_DIR).toBeDefined();
    expect(process.env.CODEX_HOME).toBeDefined();
    expect(process.env.AK_KB_REGISTRY).toBeDefined();
    expect(loadConfig(process.env).configDir).toBe(preloadedConfigDir);
    expect(loadConfig().configDir).toBe(preloadedConfigDir);
  });
});

describe("loadConfig AST isolation gate", () => {
  test("every test file under tests/ isolates loadConfig(...) calls", async () => {
    const report = await scanRepository(REPO, ALLOWED_READ_ONLY_FALLBACKS);

    // Population check: ensure the scan actually parsed the test tree rather than an empty set.
    expect(report.filesScanned.length).toBeGreaterThan(50);
    expect(report.filesScanned).toContain("tests/learn/core.test.ts");
    expect(report.filesScanned).toContain("tests/learn/setup-schedule.test.ts");
    expect(report.filesScanned.some((file) => file.startsWith("tests/fixtures/"))).toBe(false);

    expect(report.violations).toEqual([]);
    expect(report.staleAllowlist).toEqual([]);
  }, 30_000);

  test("rejects empty, partial, aliased, parenthesized, spread-empty, and blank CLAUDE_CONFIG_DIR calls", async () => {
    const report = await scanVirtualTests({
      "tests/bad.test.ts": [
        'import { loadConfig, loadConfig as lc } from "../src/learn/core/config.ts";',
        'import * as cfg from "../src/learn/core/config.ts";',
        "const emptyEnv = {};",
        "const aliasFn = loadConfig;",
        "loadConfig({});",
        'loadConfig({ AK_LEARN_JUDGE: "x" });',
        "lc({});",
        "cfg.loadConfig({});",
        'cfg["loadConfig"]({});',
        "(loadConfig)({} as Record<string, string>);",
        "loadConfig(({}) satisfies Record<string, string>);",
        "loadConfig(emptyEnv);",
        "aliasFn({});",
        'loadConfig({ CLAUDE_CONFIG_DIR: "" });',
        'loadConfig({ CLAUDE_CONFIG_DIR: "   " });',
        "loadConfig({ ...process.env, CLAUDE_CONFIG_DIR: undefined });",
        'loadConfig({ ...{}, AK_LEARN_JUDGE: "x" });',
        "loadConfig({ ...emptyEnv, ...emptyEnv });",
        "const branchA = { ...emptyEnv };",
        "const branchB = { ...emptyEnv };",
        "loadConfig({ ...branchA, ...branchB });",
        "const outerEmpty = {};",
        "const outerWrap = { ...outerEmpty };",
        '{ const outerEmpty = { CLAUDE_CONFIG_DIR: "/tmp" }; void outerEmpty; loadConfig(outerWrap); }',
      ].join("\n"),
    });

    expect(report.violations.map((v) => v.line)).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 21, 24]);
  }, 30_000);

  test("accepts process.env, zero-arg, explicit CLAUDE_CONFIG_DIR, safe spreads, lexical shadowing, and ignores non-AST text", async () => {
    const report = await scanVirtualTests({
      "tests/good.test.ts": [
        'import { loadConfig } from "../src/learn/core/config.ts";',
        "declare const tmp: string;",
        "declare const env: Record<string, string>;",
        "const isolated = { CLAUDE_CONFIG_DIR: tmp };",
        "const outerBase = { CLAUDE_CONFIG_DIR: tmp };",
        "const outerFromBase = { ...outerBase };",
        "const emptyAtTop = {};",
        "void emptyAtTop;",
        "loadConfig();",
        "loadConfig(process.env);",
        "loadConfig({ CLAUDE_CONFIG_DIR: tmp });",
        'loadConfig({ ["CLAUDE_CONFIG_DIR"]: tmp });',
        'loadConfig({ ...process.env, AK_LEARN_JUDGE: "x" });',
        'loadConfig({ ...env, AK_LEARN_DRY_RUN: "1" });',
        "loadConfig({ ...isolated });",
        "loadConfig(isolated);",
        "{ const outerBase = {}; void outerBase; loadConfig(outerFromBase); }",
        "function withParam(emptyAtTop: Record<string, string>) { return loadConfig(emptyAtTop); }",
        "void withParam;",
        "{ const { emptyAtTop } = { emptyAtTop: env }; loadConfig(emptyAtTop); }",
        "function shadowedCallee(loadConfig: (v: Record<string, string>) => void) { loadConfig({}); }",
        "void shadowedCallee;",
        "// loadConfig({}) in a comment",
        'const text = "loadConfig({})";',
        "const tmpl = `loadConfig({ AK_LEARN_JUDGE: 'x' })`;",
        "void text;",
        "void tmpl;",
      ].join("\n"),
    });

    expect(report.violations).toEqual([]);
  }, 30_000);

  test("enforces strict allowlist matching and flags stale, over-count, or widened entries", async () => {
    const allowlist: readonly ReadOnlyFallbackAllowlistEntry[] = [
      {
        file: "tests/fallback.test.ts",
        property: "configDir",
        expectedCount: 1,
        reason: "read-only fallback unit test",
      },
    ];

    const matching = await scanVirtualTests(
      {
        "tests/fallback.test.ts": [
          'import { loadConfig } from "../src/learn/core/config.ts";',
          "void loadConfig({}).configDir;",
        ].join("\n"),
      },
      allowlist,
    );
    expect(matching.violations).toEqual([]);
    expect(matching.staleAllowlist).toEqual([]);

    // Storing the whole config or reading another property must NOT match the read-only `.configDir` allowlist.
    const widened = await scanVirtualTests(
      {
        "tests/fallback.test.ts": [
          'import { loadConfig } from "../src/learn/core/config.ts";',
          "const cfg = loadConfig({});",
          "void cfg;",
        ].join("\n"),
      },
      allowlist,
    );
    expect(widened.violations.length).toBe(1);
    expect(widened.staleAllowlist.length).toBe(1);
    expect(widened.staleAllowlist[0]?.actualCount).toBe(0);

    // Duplicating an allowlisted call past expectedCount must also fail closed.
    const overCount = await scanVirtualTests(
      {
        "tests/fallback.test.ts": [
          'import { loadConfig } from "../src/learn/core/config.ts";',
          "void loadConfig({}).configDir;",
          "void loadConfig({}).configDir;",
        ].join("\n"),
      },
      allowlist,
    );
    expect(overCount.violations).toEqual([]);
    expect(overCount.staleAllowlist.length).toBe(1);
    expect(overCount.staleAllowlist[0]?.actualCount).toBe(2);
  }, 30_000);
});
