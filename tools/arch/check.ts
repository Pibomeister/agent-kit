/**
 * Architecture boundary, pure-module isolation, and shrink-only unused-export ratchet.
 *
 * Zero external dependencies (Node/Bun built-ins only). Enforces three deterministic invariants:
 *   1. Import boundaries: `src/` never imports from `tests/`, `dist/`, `.cursor/`, `.donors/`,
 *      `scripts/`, `evals/`, outside the repository, `tools/`, or `research/` (the three
 *      pre-existing `tools/`/`research/` edges are pinned in `ALLOWED_LEGACY_EDGES` and can only
 *      shrink).
 *   2. Pure-module isolation: documented pure modules (`src/review/{converge,types}.ts`,
 *      `src/council/rule.ts`, `src/runner/lineage.ts`, `src/guard/{action,evaluate,glob,shell}.ts`)
 *      never import runtime/host modules, dynamic `import()`/`require()`, or ambient globals.
 *   3. Unused-export ratchet: every exported value or type symbol in `src/` that no file in the
 *      repository imports is recorded in `tools/arch/unused-exports-baseline.json`. The check fails
 *      if any new unused export appears or if a baselined entry was cleaned up without shrinking
 *      the baseline via `--update`.
 *
 *   bun tools/arch/check.ts [--root <dir>] [--update [--allow-growth]]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";

export const BASELINE = "tools/arch/unused-exports-baseline.json";

export type ExportKind = "value" | "type";

export interface ExportedSymbol {
  name: string;
  kind: ExportKind;
  line: number;
}

export interface ModuleImport {
  specifier: string;
  line: number;
  kind: "import" | "export-from" | "dynamic-import" | "require";
  typeOnly: boolean;
  star: boolean;
  names: string[];
}

export interface ParsedModule {
  file: string;
  imports: ModuleImport[];
  exports: ExportedSymbol[];
  dynamicCalls: { kind: "dynamic-import" | "require"; line: number }[];
  pureGlobalHits: { symbol: string; line: number }[];
}

export interface BoundaryViolation {
  file: string;
  line: number;
  specifier: string;
  resolved: string;
  reason: string;
}

export interface StaleLegacyEdge {
  file: string;
  target: string;
}

export interface PurityViolation {
  file: string;
  line: number;
  detail: string;
}

export interface UnusedExport {
  file: string;
  name: string;
  kind: ExportKind;
  line: number;
}

export interface StaleBaselineEntry {
  file: string;
  name: string;
}

export interface ArchReport {
  boundaryViolations: BoundaryViolation[];
  staleLegacyEdges: StaleLegacyEdge[];
  purityViolations: PurityViolation[];
  unusedExports: UnusedExport[];
  newUnusedExports: UnusedExport[];
  staleBaselineEntries: StaleBaselineEntry[];
  srcFileCount: number;
  consumerFileCount: number;
}

/**
 * Pre-existing `src/` -> `tools/`|`research/` edges present when this gate was introduced.
 * No new edges may be added; removing one makes it stale here until its allowlist row is deleted.
 */
const ALLOWED_LEGACY_EDGES: readonly { file: string; target: string; note: string }[] = [
  {
    file: "src/maintenance/cli.ts",
    target: "tools/hooks/semantic-lint.ts",
    note: "pre-existing src -> tools edge; move hook helper into src/ to drop",
  },
  {
    file: "src/held-out/parse.ts",
    target: "research/held-out/evidence.schema.json",
    note: "pre-existing src -> research edge; move schema into schemas/ to drop",
  },
  {
    file: "src/t7-pilot/parse.ts",
    target: "research/t7-pilot/evidence.schema.json",
    note: "pre-existing src -> research edge; move schema into schemas/ to drop",
  },
];

const FORBIDDEN_SRC_PREFIXES: readonly string[] = [
  "tests/",
  "dist/",
  ".cursor/",
  ".donors/",
  "scripts/",
  "evals/",
  "tools/",
  "research/",
];

/** Modules whose contracts require pure computation (no I/O, clock, process, or network). */
const PURE_MODULES: ReadonlySet<string> = new Set([
  "src/review/converge.ts",
  "src/review/types.ts",
  "src/council/rule.ts",
  "src/routing/types.ts",
  "src/routing/defaults.ts",
  "src/routing/resolve.ts",
  "src/runner/lineage.ts",
  "src/guard/action.ts",
  "src/guard/evaluate.ts",
  "src/guard/glob.ts",
  "src/guard/shell.ts",
]);

const FORBIDDEN_PURE_GLOBALS: ReadonlySet<string> = new Set([
  "Date",
  "process",
  "Bun",
  "fetch",
  "performance",
  "globalThis",
  "setTimeout",
  "setInterval",
  "setImmediate",
  "crypto",
  "XMLHttpRequest",
  "WebSocket",
]);

const CONSUMER_ROOTS: readonly string[] = ["src", "tests", "tools", "research", "scripts"];

const EXCLUDED_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  "dist",
  ".donors",
  ".cursor",
  ".work",
  ".claude",
  ".codex",
  ".agent",
  ".agents",
  ".omc",
  ".lavish",
]);

const EXCLUDED_PREFIXES: readonly string[] = ["tests/fixtures", "research/sources", "tools/oxlint/anti-slop"];

type TokenKind = "ident" | "string" | "number" | "punct" | "regex" | "template";

interface Token {
  kind: TokenKind;
  value: string;
  line: number;
}

const REGEX_PRECEDING_KEYWORDS: ReadonlySet<string> = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "new",
  "await",
  "yield",
  "else",
  "do",
  "export",
  "default",
]);

const NO_REGEX_AFTER_PUNCT: ReadonlySet<string> = new Set([")", "]", "++", "--"]);

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function canStartRegex(prev: Token | undefined): boolean {
  if (prev === undefined) return true;
  if (prev.kind === "punct") return !NO_REGEX_AFTER_PUNCT.has(prev.value);
  if (prev.kind === "ident") return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  return false;
}

/**
 * Tokenize TypeScript source while skipping comments and tracking template-literal `${...}`
 * nesting and regex literals so strings/comments/patterns never spoof imports, exports, or globals.
 */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  // Stack of brace depths for active `${ ... }` template interpolations.
  const templateBraces: number[] = [];

  if (source.startsWith("#!")) {
    while (i < len && source.charCodeAt(i) !== 10) i += 1;
  }

  const scanTemplateChunk = (startLine: number): void => {
    let out = "";
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") {
        if (i + 1 < len) {
          if (source.charCodeAt(i + 1) === 10) line += 1;
          out += source[i + 1] ?? "";
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }
      if (ch === "`") {
        i += 1;
        tokens.push({ kind: "template", value: out, line: startLine });
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        i += 2;
        tokens.push({ kind: "template", value: out, line: startLine });
        tokens.push({ kind: "punct", value: "${", line });
        templateBraces.push(0);
        return;
      }
      if (ch === "\n") line += 1;
      out += ch ?? "";
      i += 1;
    }
    tokens.push({ kind: "template", value: out, line: startLine });
  };

  while (i < len) {
    const ch = source[i] ?? "";
    const code = source.charCodeAt(i);

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }

    // Comments
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < len && source.charCodeAt(i) !== 10) i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source.charCodeAt(i) === 10) line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }

    // String literals
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      i += 1;
      let val = "";
      while (i < len && source[i] !== quote) {
        if (source[i] === "\\") {
          if (i + 1 < len) {
            if (source.charCodeAt(i + 1) === 10) line += 1;
            val += source[i + 1] ?? "";
            i += 2;
          } else {
            i += 1;
          }
          continue;
        }
        if (source.charCodeAt(i) === 10) {
          break;
        }
        val += source[i] ?? "";
        i += 1;
      }
      if (source[i] === quote) i += 1;
      tokens.push({ kind: "string", value: val, line: startLine });
      continue;
    }

    // Template literals
    if (ch === "`") {
      const startLine = line;
      i += 1;
      scanTemplateChunk(startLine);
      continue;
    }

    // Template interpolation braces
    if (ch === "{" && templateBraces.length > 0) {
      const top = templateBraces.length - 1;
      templateBraces[top] = (templateBraces[top] ?? 0) + 1;
      tokens.push({ kind: "punct", value: "{", line });
      i += 1;
      continue;
    }
    if (ch === "}" && templateBraces.length > 0) {
      const top = templateBraces.length - 1;
      const depth = templateBraces[top] ?? 0;
      if (depth === 0) {
        templateBraces.pop();
        tokens.push({ kind: "punct", value: "}", line });
        i += 1;
        scanTemplateChunk(line);
        continue;
      }
      templateBraces[top] = depth - 1;
      tokens.push({ kind: "punct", value: "}", line });
      i += 1;
      continue;
    }

    // Regex literal vs division
    if (ch === "/" && canStartRegex(tokens[tokens.length - 1])) {
      const startLine = line;
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len) {
        const rc = source[j];
        if (rc === "\n" || rc === "\r") break;
        if (rc === "\\") {
          j += 2;
          continue;
        }
        if (rc === "[") {
          inClass = true;
        } else if (rc === "]") {
          inClass = false;
        } else if (rc === "/" && !inClass) {
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (closed) {
        while (j < len && isIdentPart(source.charCodeAt(j))) j += 1;
        tokens.push({ kind: "regex", value: source.slice(i, j), line: startLine });
        i = j;
        continue;
      }
    }

    // Identifiers
    if (isIdentStart(code)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source.charCodeAt(i))) i += 1;
      tokens.push({ kind: "ident", value: source.slice(start, i), line });
      continue;
    }

    // Numbers
    if (code >= 48 && code <= 57) {
      const start = i;
      i += 1;
      while (i < len && (isIdentPart(source.charCodeAt(i)) || source[i] === ".")) i += 1;
      tokens.push({ kind: "number", value: source.slice(start, i), line });
      continue;
    }

    // Multi-char punctuators relevant to parsing
    const next = source[i + 1] ?? "";
    const next2 = source[i + 2] ?? "";
    if (ch === "." && next === "." && next2 === ".") {
      tokens.push({ kind: "punct", value: "...", line });
      i += 3;
      continue;
    }
    if (
      (ch === "=" && next === ">") ||
      (ch === "+" && next === "+") ||
      (ch === "-" && next === "-") ||
      (ch === "?" && next === ".")
    ) {
      tokens.push({ kind: "punct", value: `${ch}${next}`, line });
      i += 2;
      continue;
    }

    tokens.push({ kind: "punct", value: ch, line });
    i += 1;
  }

  return tokens;
}

interface NamedBraceItem {
  local: string;
  exported: string;
  typeOnly: boolean;
}

interface NamedBraceList {
  items: NamedBraceItem[];
  nextIdx: number;
}

/** Parse `{ a, b as c, type d as e }` starting at `{`, returning pairs and index after `}`. */
function parseNamedBraces(tokens: readonly Token[], openIdx: number, outerTypeOnly: boolean): NamedBraceList {
  const items: NamedBraceItem[] = [];
  let idx = openIdx + 1;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === undefined) break;
    if (tok.kind === "punct" && tok.value === "}") {
      return { items, nextIdx: idx + 1 };
    }
    if (tok.kind === "punct" && tok.value === ",") {
      idx += 1;
      continue;
    }
    let itemTypeOnly = outerTypeOnly;
    if (
      tok.kind === "ident" &&
      tok.value === "type" &&
      tokens[idx + 1] !== undefined &&
      tokens[idx + 1]?.value !== "as" &&
      tokens[idx + 1]?.value !== "," &&
      tokens[idx + 1]?.value !== "}"
    ) {
      itemTypeOnly = true;
      idx += 1;
    }
    const first = tokens[idx];
    if (first === undefined || (first.kind !== "ident" && first.kind !== "string")) {
      idx += 1;
      continue;
    }
    idx += 1;
    let exported = first.value;
    if (tokens[idx]?.kind === "ident" && tokens[idx]?.value === "as") {
      idx += 1;
      const alias = tokens[idx];
      if (alias !== undefined && (alias.kind === "ident" || alias.kind === "string")) {
        exported = alias.value;
        idx += 1;
      }
    }
    items.push({ local: first.value, exported, typeOnly: itemTypeOnly });
  }
  return { items, nextIdx: idx };
}

const MAX_BINDING_DEPTH = 64;

/** Extract bound identifier names from a destructuring pattern (`{ a, b: c }` or `[a, ...b]`). */
function parseBindingPattern(
  tokens: readonly Token[],
  startIdx: number,
  out: { name: string; line: number }[],
  depth = 0,
): number {
  if (depth >= MAX_BINDING_DEPTH) return startIdx + 1;
  const open = tokens[startIdx];
  if (open === undefined || open.kind !== "punct") return startIdx;

  if (open.value === "{") {
    let idx = startIdx + 1;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok === undefined) break;
      if (tok.kind === "punct" && tok.value === "}") return idx + 1;
      if (tok.kind === "punct" && (tok.value === "," || tok.value === "...")) {
        idx += 1;
        continue;
      }
      if (tok.kind === "ident" || tok.kind === "string" || tok.kind === "number") {
        idx += 1;
        if (tokens[idx]?.kind === "punct" && tokens[idx]?.value === ":") {
          idx += 1;
          const target = tokens[idx];
          if (target?.kind === "punct" && (target.value === "{" || target.value === "[")) {
            idx = parseBindingPattern(tokens, idx, out, depth + 1);
          } else if (target?.kind === "ident") {
            out.push({ name: target.value, line: target.line });
            idx += 1;
          }
        } else if (tok.kind === "ident") {
          out.push({ name: tok.value, line: tok.line });
        }
        // Skip optional default value `= expr` until `,` or `}` at this depth.
        if (tokens[idx]?.kind === "punct" && tokens[idx]?.value === "=") {
          idx = skipUntilDelimiter(tokens, idx + 1, "}");
        }
        continue;
      }
      idx += 1;
    }
    return idx;
  }

  if (open.value === "[") {
    let idx = startIdx + 1;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok === undefined) break;
      if (tok.kind === "punct" && tok.value === "]") return idx + 1;
      if (tok.kind === "punct" && (tok.value === "," || tok.value === "...")) {
        idx += 1;
        continue;
      }
      if (tok.kind === "punct" && (tok.value === "{" || tok.value === "[")) {
        idx = parseBindingPattern(tokens, idx, out, depth + 1);
      } else if (tok.kind === "ident") {
        out.push({ name: tok.value, line: tok.line });
        idx += 1;
      } else {
        idx += 1;
      }
      if (tokens[idx]?.kind === "punct" && tokens[idx]?.value === "=") {
        idx = skipUntilDelimiter(tokens, idx + 1, "]");
      }
    }
    return idx;
  }

  return startIdx;
}

/** Skip expression tokens until top-level `,` or `closeChar` (matching nested brackets). */
function skipUntilDelimiter(tokens: readonly Token[], startIdx: number, closeChar: string): number {
  let idx = startIdx;
  let braces = 0;
  let parens = 0;
  let brackets = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === undefined) break;
    if (tok.kind === "punct") {
      if (braces === 0 && parens === 0 && brackets === 0 && (tok.value === "," || tok.value === closeChar)) {
        return idx;
      }
      if (tok.value === "{" || tok.value === "${") braces += 1;
      else if (tok.value === "}") braces -= 1;
      else if (tok.value === "(") parens += 1;
      else if (tok.value === ")") parens -= 1;
      else if (tok.value === "[") brackets += 1;
      else if (tok.value === "]") brackets -= 1;
    }
    idx += 1;
  }
  return idx;
}

/** Parse variable declarator names after `export const|let|var`. */
function parseVarExports(tokens: readonly Token[], startIdx: number): ExportedSymbol[] {
  const out: ExportedSymbol[] = [];
  let idx = startIdx;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === undefined) break;
    if (tok.kind === "punct" && (tok.value === "{" || tok.value === "[")) {
      const names: { name: string; line: number }[] = [];
      idx = parseBindingPattern(tokens, idx, names);
      for (const entry of names) out.push({ name: entry.name, kind: "value", line: entry.line });
    } else if (tok.kind === "ident") {
      out.push({ name: tok.value, kind: "value", line: tok.line });
      idx += 1;
    } else {
      break;
    }
    // Advance past optional `: Type` and `= initializer` until `;` or `,` at depth 0.
    let braces = 0;
    let parens = 0;
    let brackets = 0;
    let angles = 0;
    let inType = false;
    let seenInit = false;
    let hitComma = false;
    while (idx < tokens.length) {
      const cur = tokens[idx];
      if (cur === undefined) break;
      if (braces === 0 && parens === 0 && brackets === 0 && angles === 0) {
        if (cur.kind === "punct" && cur.value === ";") {
          return out;
        }
        if (cur.kind === "punct" && cur.value === ",") {
          idx += 1;
          hitComma = true;
          break;
        }
        if (cur.kind === "punct" && cur.value === ":" && !inType && !seenInit) {
          inType = true;
          idx += 1;
          continue;
        }
        if (cur.kind === "punct" && cur.value === "=") {
          inType = false;
          seenInit = true;
          idx += 1;
          continue;
        }
        // ASI at next top-level statement keyword on a new line
        const prev = tokens[idx - 1];
        if (
          prev !== undefined &&
          cur.line > prev.line &&
          cur.kind === "ident" &&
          (cur.value === "export" ||
            cur.value === "import" ||
            cur.value === "function" ||
            cur.value === "const" ||
            cur.value === "let" ||
            cur.value === "var" ||
            cur.value === "class" ||
            cur.value === "type" ||
            cur.value === "interface" ||
            cur.value === "enum")
        ) {
          return out;
        }
      }
      if (cur.kind === "punct") {
        if (cur.value === "{" || cur.value === "${") braces += 1;
        else if (cur.value === "}") braces = Math.max(0, braces - 1);
        else if (cur.value === "(") parens += 1;
        else if (cur.value === ")") parens = Math.max(0, parens - 1);
        else if (cur.value === "[") brackets += 1;
        else if (cur.value === "]") brackets = Math.max(0, brackets - 1);
        else if (inType && cur.value === "<") angles += 1;
        else if (inType && cur.value === ">") angles = Math.max(0, angles - 1);
      }
      idx += 1;
    }
    if (!hitComma) break;
  }
  return out;
}

function isPropertyKeyContext(tokens: readonly Token[], idx: number): boolean {
  const prev = tokens[idx - 1];
  const next = tokens[idx + 1];
  const next2 = tokens[idx + 2];
  const followedByColon =
    (next?.kind === "punct" && next.value === ":") ||
    (next?.kind === "punct" && next.value === "?" && next2?.kind === "punct" && next2.value === ":");
  if (!followedByColon) return false;
  if (prev === undefined) return false;
  if (prev.kind === "punct" && (prev.value === "{" || prev.value === "," || prev.value === ";")) return true;
  if (prev.kind === "ident" && prev.value === "readonly") return true;
  return false;
}

/** Parse one TypeScript file for imports, exports, dynamic calls, and pure-module global references. */
export function parseModule(file: string, source: string, checkPurityGlobals: boolean): ParsedModule {
  const tokens = tokenize(source);
  const imports: ModuleImport[] = [];
  const exports: ExportedSymbol[] = [];
  const dynamicCalls: { kind: "dynamic-import" | "require"; line: number }[] = [];
  const pureGlobalHits: { symbol: string; line: number }[] = [];

  let braces = 0;
  let parens = 0;
  let brackets = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) break;

    const atTopLevel = braces === 0 && parens === 0 && brackets === 0;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    // Dynamic `import(...)` and `require(...)` at any depth.
    if (
      tok.kind === "ident" &&
      (tok.value === "import" || tok.value === "require") &&
      next?.kind === "punct" &&
      next.value === "(" &&
      !(prev?.kind === "punct" && (prev.value === "." || prev.value === "?.")) &&
      !(prev?.kind === "ident" && (prev.value === "function" || prev.value === "class"))
    ) {
      const kind = tok.value === "import" ? "dynamic-import" : "require";
      dynamicCalls.push({ kind, line: tok.line });
      const arg = tokens[i + 2];
      const staticTemplate =
        arg?.kind === "template" && tokens[i + 3]?.kind === "punct" && tokens[i + 3]?.value === ")";
      if (arg?.kind === "string" || staticTemplate) {
        imports.push({
          specifier: arg.value,
          line: tok.line,
          kind,
          typeOnly: false,
          star: true,
          names: [],
        });
      }
    }

    // Ambient globals in pure modules.
    if (checkPurityGlobals && tok.kind === "ident") {
      const afterDot = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
      if (!afterDot && FORBIDDEN_PURE_GLOBALS.has(tok.value) && !isPropertyKeyContext(tokens, i)) {
        pureGlobalHits.push({ symbol: tok.value, line: tok.line });
      } else if (
        !afterDot &&
        tok.value === "Math" &&
        next?.kind === "punct" &&
        next.value === "." &&
        tokens[i + 2]?.kind === "ident" &&
        tokens[i + 2]?.value === "random"
      ) {
        pureGlobalHits.push({ symbol: "Math.random", line: tok.line });
      }
    }

    // Top-level static `import` statements.
    if (atTopLevel && tok.kind === "ident" && tok.value === "import") {
      if (next?.kind === "string") {
        imports.push({
          specifier: next.value,
          line: tok.line,
          kind: "import",
          typeOnly: false,
          star: false,
          names: [],
        });
      } else if (next !== undefined && !(next.kind === "punct" && (next.value === "(" || next.value === "."))) {
        let j = i + 1;
        let typeOnly = false;
        if (
          tokens[j]?.kind === "ident" &&
          tokens[j]?.value === "type" &&
          tokens[j + 1] !== undefined &&
          tokens[j + 1]?.value !== "from" &&
          tokens[j + 1]?.value !== ","
        ) {
          typeOnly = true;
          j += 1;
        }
        let star = false;
        const names: string[] = [];

        if (tokens[j]?.kind === "punct" && tokens[j]?.value === "*") {
          star = true;
          j += 1;
          if (tokens[j]?.kind === "ident" && tokens[j]?.value === "as") j += 2;
        } else if (tokens[j]?.kind === "punct" && tokens[j]?.value === "{") {
          const parsed = parseNamedBraces(tokens, j, typeOnly);
          for (const item of parsed.items) names.push(item.local);
          if (!typeOnly && parsed.items.length > 0 && parsed.items.every((item) => item.typeOnly)) {
            typeOnly = true;
          }
          j = parsed.nextIdx;
        } else if (tokens[j]?.kind === "ident") {
          // Default import or `import Foo = require("...")`
          if (tokens[j + 1]?.kind === "punct" && tokens[j + 1]?.value === "=") {
            // Handled by `require(...)` check above
            j += 2;
          } else {
            names.push("default");
            j += 1;
            if (tokens[j]?.kind === "punct" && tokens[j]?.value === ",") {
              j += 1;
              if (tokens[j]?.kind === "punct" && tokens[j]?.value === "*") {
                star = true;
                j += 1;
                if (tokens[j]?.kind === "ident" && tokens[j]?.value === "as") j += 2;
              } else if (tokens[j]?.kind === "punct" && tokens[j]?.value === "{") {
                const parsed = parseNamedBraces(tokens, j, typeOnly);
                for (const item of parsed.items) names.push(item.local);
                j = parsed.nextIdx;
              }
            }
          }
        }

        if (tokens[j]?.kind === "ident" && tokens[j]?.value === "from" && tokens[j + 1]?.kind === "string") {
          const specTok = tokens[j + 1];
          if (specTok !== undefined) {
            imports.push({
              specifier: specTok.value,
              line: tok.line,
              kind: "import",
              typeOnly,
              star,
              names,
            });
          }
        }
      }
    }

    // Top-level `export` declarations and re-exports.
    if (atTopLevel && tok.kind === "ident" && tok.value === "export") {
      let j = i + 1;
      if (tokens[j]?.kind === "ident" && tokens[j]?.value === "declare") j += 1;

      const cur = tokens[j];
      if (cur?.kind === "ident" && cur.value === "default") {
        exports.push({ name: "default", kind: "value", line: tok.line });
      } else if (
        (cur?.kind === "punct" && cur.value === "*") ||
        (cur?.kind === "ident" &&
          cur.value === "type" &&
          tokens[j + 1]?.kind === "punct" &&
          tokens[j + 1]?.value === "*")
      ) {
        const typeOnly = cur.kind === "ident" && cur.value === "type";
        j += typeOnly ? 2 : 1;
        if (tokens[j]?.kind === "ident" && tokens[j]?.value === "as") {
          const ns = tokens[j + 1];
          if (ns?.kind === "ident") {
            exports.push({ name: ns.value, kind: typeOnly ? "type" : "value", line: ns.line });
          }
          j += 2;
        }
        if (tokens[j]?.kind === "ident" && tokens[j]?.value === "from" && tokens[j + 1]?.kind === "string") {
          const specTok = tokens[j + 1];
          if (specTok !== undefined) {
            imports.push({
              specifier: specTok.value,
              line: tok.line,
              kind: "export-from",
              typeOnly,
              star: true,
              names: [],
            });
          }
        }
      } else if (
        (cur?.kind === "punct" && cur.value === "{") ||
        (cur?.kind === "ident" &&
          cur.value === "type" &&
          tokens[j + 1]?.kind === "punct" &&
          tokens[j + 1]?.value === "{")
      ) {
        const typeOnly = cur.kind === "ident" && cur.value === "type";
        const braceIdx = typeOnly ? j + 1 : j;
        const parsed = parseNamedBraces(tokens, braceIdx, typeOnly);
        const after = parsed.nextIdx;
        const isReExport =
          tokens[after]?.kind === "ident" && tokens[after]?.value === "from" && tokens[after + 1]?.kind === "string";

        if (isReExport) {
          const specTok = tokens[after + 1];
          if (specTok !== undefined) {
            const importedNames: string[] = [];
            for (const item of parsed.items) importedNames.push(item.local);
            const effectiveTypeOnly =
              typeOnly || (parsed.items.length > 0 && parsed.items.every((item) => item.typeOnly));
            imports.push({
              specifier: specTok.value,
              line: tok.line,
              kind: "export-from",
              typeOnly: effectiveTypeOnly,
              star: false,
              names: importedNames,
            });
          }
        }
        for (const item of parsed.items) {
          exports.push({
            name: item.exported,
            kind: item.typeOnly ? "type" : "value",
            line: tok.line,
          });
        }
      } else if (cur?.kind === "ident") {
        if (cur.value === "type" || cur.value === "interface") {
          const nameTok = tokens[j + 1];
          if (nameTok?.kind === "ident") {
            exports.push({ name: nameTok.value, kind: "type", line: nameTok.line });
          }
        } else if (cur.value === "async") {
          if (tokens[j + 1]?.kind === "ident" && tokens[j + 1]?.value === "function") {
            let nameIdx = j + 2;
            if (tokens[nameIdx]?.kind === "punct" && tokens[nameIdx]?.value === "*") nameIdx += 1;
            const nameTok = tokens[nameIdx];
            if (nameTok?.kind === "ident") {
              exports.push({ name: nameTok.value, kind: "value", line: nameTok.line });
            }
          }
        } else if (cur.value === "function") {
          let nameIdx = j + 1;
          if (tokens[nameIdx]?.kind === "punct" && tokens[nameIdx]?.value === "*") nameIdx += 1;
          const nameTok = tokens[nameIdx];
          if (nameTok?.kind === "ident") {
            exports.push({ name: nameTok.value, kind: "value", line: nameTok.line });
          }
        } else if (cur.value === "abstract") {
          if (tokens[j + 1]?.kind === "ident" && tokens[j + 1]?.value === "class") {
            const nameTok = tokens[j + 2];
            if (nameTok?.kind === "ident") {
              exports.push({ name: nameTok.value, kind: "value", line: nameTok.line });
            }
          }
        } else if (
          cur.value === "class" ||
          cur.value === "enum" ||
          cur.value === "namespace" ||
          cur.value === "module"
        ) {
          const nameTok = tokens[j + 1];
          if (nameTok?.kind === "ident") {
            exports.push({ name: nameTok.value, kind: "value", line: nameTok.line });
          }
        } else if (cur.value === "const" && tokens[j + 1]?.kind === "ident" && tokens[j + 1]?.value === "enum") {
          const nameTok = tokens[j + 2];
          if (nameTok?.kind === "ident") {
            exports.push({ name: nameTok.value, kind: "value", line: nameTok.line });
          }
        } else if (cur.value === "const" || cur.value === "let" || cur.value === "var") {
          for (const entry of parseVarExports(tokens, j + 1)) {
            exports.push(entry);
          }
        }
      }
    }

    // Track nesting depth.
    if (tok.kind === "punct") {
      if (tok.value === "{" || tok.value === "${") braces += 1;
      else if (tok.value === "}") braces = Math.max(0, braces - 1);
      else if (tok.value === "(") parens += 1;
      else if (tok.value === ")") parens = Math.max(0, parens - 1);
      else if (tok.value === "[") brackets += 1;
      else if (tok.value === "]") brackets = Math.max(0, brackets - 1);
    }
  }

  return { file, imports, exports, dynamicCalls, pureGlobalHits };
}

/** Code-unit comparator so baseline and diagnostic ordering never depends on locale. */
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isExcludedPrefix(rel: string): boolean {
  for (const prefix of EXCLUDED_PREFIXES) {
    if (rel === prefix || rel.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

function walkTsFiles(root: string, dirRel: string, out: string[]): void {
  const full = join(root, dirRel);
  if (!existsSync(full) || !statSync(full).isDirectory()) return;
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    if (EXCLUDED_DIRS.has(entry.name)) continue;
    const rel = posix.join(dirRel, entry.name);
    if (isExcludedPrefix(rel)) continue;
    if (entry.isDirectory()) {
      walkTsFiles(root, rel, out);
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      out.push(rel);
    }
  }
}

/** Resolve a relative import specifier from `fromFile` to a normalized repo-relative POSIX path. */
function resolveRelativeSpecifier(fromFile: string, specifier: string): string {
  return posix.normalize(posix.join(posix.dirname(fromFile), specifier));
}

/** Resolve a relative specifier to an existing `.ts` module path in `knownFiles`, if any. */
function resolveTsTarget(fromFile: string, specifier: string, knownFiles: ReadonlySet<string>): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const rawBase = resolveRelativeSpecifier(fromFile, specifier);
  const base = rawBase.endsWith("/") ? rawBase.slice(0, -1) : rawBase;
  if (knownFiles.has(base)) return base;
  if (knownFiles.has(`${base}.ts`)) return `${base}.ts`;
  if (knownFiles.has(`${base}/index.ts`)) return `${base}/index.ts`;
  if (base.endsWith(".js")) {
    const asTs = `${base.slice(0, -3)}.ts`;
    if (knownFiles.has(asTs)) return asTs;
  }
  return undefined;
}

/**
 * Strict, zero-dependency JSON parser for the baseline contract (`{ "<file>": ["<symbol>", ...] }`).
 * Avoids `JSON.parse` + type assertions while rejecting any non-object root, non-array value,
 * non-string/empty symbol, or trailing garbage.
 */
export function parseBaseline(text: string, source: string = BASELINE): Map<string, Set<string>> {
  let i = 0;
  const len = text.length;

  const skipWs = (): void => {
    while (i < len) {
      const ch = text[i];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") i += 1;
      else break;
    }
  };

  const fail = (detail: string): never => {
    throw new Error(`${source} is malformed: ${detail}`);
  };

  const readString = (): string => {
    skipWs();
    if (text[i] !== '"') fail(`expected string at offset ${i}`);
    const start = i;
    i += 1;
    while (i < len) {
      const ch = text[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        // Delegate escape decoding of this single validated JSON string literal to JSON.parse.
        const raw = text.slice(start, i);
        let decoded: unknown;
        try {
          decoded = JSON.parse(raw);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`${source} is malformed JSON: ${msg}`, { cause: err });
        }
        if (Object.prototype.toString.call(decoded) !== "[object String]") fail(`invalid string at offset ${start}`);
        return String(decoded);
      }
      if (ch !== undefined && ch.charCodeAt(0) < 0x20) fail(`unescaped control character in string at offset ${i}`);
      i += 1;
    }
    return fail(`unterminated string starting at offset ${start}`);
  };

  const readStringArray = (fileKey: string): Set<string> => {
    skipWs();
    if (text[i] !== "[") fail(`"${fileKey}" must map to an array of symbol names`);
    i += 1;
    const symbols = new Set<string>();
    skipWs();
    if (text[i] === "]") {
      i += 1;
      return symbols;
    }
    while (i < len) {
      skipWs();
      if (text[i] !== '"') fail(`"${fileKey}" contains a non-string or empty symbol entry`);
      const sym = readString();
      if (sym === "") fail(`"${fileKey}" contains a non-string or empty symbol entry`);
      symbols.add(sym);
      skipWs();
      if (text[i] === ",") {
        i += 1;
        continue;
      }
      if (text[i] === "]") {
        i += 1;
        return symbols;
      }
      fail(`expected "," or "]" in "${fileKey}" array at offset ${i}`);
    }
    return fail(`unterminated array for "${fileKey}"`);
  };

  skipWs();
  if (text[i] !== "{") {
    // Distinguish invalid JSON from valid non-object JSON (e.g. `[]`).
    try {
      JSON.parse(text);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`${source} is malformed JSON: ${msg}`, { cause: err });
    }
    fail("root must be a JSON object mapping file paths to symbol arrays");
  }
  i += 1;

  const result = new Map<string, Set<string>>();
  skipWs();
  if (text[i] === "}") {
    i += 1;
    skipWs();
    if (i !== len) fail(`unexpected trailing content at offset ${i}`);
    return result;
  }

  while (i < len) {
    skipWs();
    if (text[i] !== '"') fail(`expected object key string at offset ${i}`);
    const fileKey = readString();
    skipWs();
    if (text[i] !== ":") fail(`expected ":" after "${fileKey}" at offset ${i}`);
    i += 1;
    const symbols = readStringArray(fileKey);
    if (symbols.size > 0) result.set(fileKey, symbols);
    skipWs();
    if (text[i] === ",") {
      i += 1;
      continue;
    }
    if (text[i] === "}") {
      i += 1;
      skipWs();
      if (i !== len) fail(`unexpected trailing content at offset ${i}`);
      return result;
    }
    fail(`expected "," or "}" at offset ${i}`);
  }
  return fail("unterminated JSON object");
}

export function readBaseline(root: string): Map<string, Set<string>> {
  const file = join(root, BASELINE);
  if (!existsSync(file)) return new Map();
  return parseBaseline(readFileSync(file, "utf8"));
}

export function serializeBaseline(unused: readonly UnusedExport[]): string {
  const byFile = new Map<string, Set<string>>();
  for (const item of unused) {
    const existing = byFile.get(item.file) ?? new Set<string>();
    existing.add(item.name);
    byFile.set(item.file, existing);
  }
  const files = [...byFile.keys()].toSorted(byCodeUnit);
  if (files.length === 0) return "{}\n";
  const lines: string[] = ["{"];
  for (let idx = 0; idx < files.length; idx += 1) {
    const file = files[idx];
    if (file === undefined) continue;
    const symbols = [...(byFile.get(file) ?? new Set<string>())].toSorted(byCodeUnit);
    const comma = idx < files.length - 1 ? "," : "";
    const quotedKey = JSON.stringify(file);
    const quotedSyms = symbols.map((s) => JSON.stringify(s));
    const singleLine = `  ${quotedKey}: [${quotedSyms.join(", ")}]${comma}`;
    if (singleLine.length <= 120) {
      lines.push(singleLine);
    } else {
      lines.push(`  ${quotedKey}: [`);
      for (let sIdx = 0; sIdx < quotedSyms.length; sIdx += 1) {
        const symComma = sIdx < quotedSyms.length - 1 ? "," : "";
        lines.push(`    ${quotedSyms[sIdx]}${symComma}`);
      }
      lines.push(`  ]${comma}`);
    }
  }
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

function isLegacyEdgeAllowed(file: string, resolved: string): boolean {
  for (const edge of ALLOWED_LEGACY_EDGES) {
    if (edge.file === file && edge.target === resolved) return true;
  }
  return false;
}

export function analyzeRepo(root: string): ArchReport {
  const srcFiles: string[] = [];
  walkTsFiles(root, "src", srcFiles);
  srcFiles.sort(byCodeUnit);
  const srcSet = new Set(srcFiles);

  const consumerFiles: string[] = [];
  for (const dir of CONSUMER_ROOTS) walkTsFiles(root, dir, consumerFiles);
  consumerFiles.sort(byCodeUnit);

  const parsedByFile = new Map<string, ParsedModule>();
  for (const file of consumerFiles) {
    const source = readFileSync(join(root, file), "utf8");
    parsedByFile.set(file, parseModule(file, source, PURE_MODULES.has(file)));
  }

  // 1. Import boundaries for `src/`.
  const boundaryViolations: BoundaryViolation[] = [];
  const seenLegacyEdges = new Set<string>();

  for (const file of srcFiles) {
    const mod = parsedByFile.get(file);
    if (mod === undefined) continue;
    for (const imp of mod.imports) {
      if (imp.specifier.startsWith("/") || imp.specifier.startsWith("file:")) {
        boundaryViolations.push({
          file,
          line: imp.line,
          specifier: imp.specifier,
          resolved: imp.specifier,
          reason: "src/ must not use absolute or file: URL imports",
        });
        continue;
      }
      if (!imp.specifier.startsWith(".")) continue;
      const resolved = resolveRelativeSpecifier(file, imp.specifier);
      if (resolved === ".." || resolved.startsWith("../")) {
        boundaryViolations.push({
          file,
          line: imp.line,
          specifier: imp.specifier,
          resolved,
          reason: "src/ must not import outside the repository root",
        });
        continue;
      }
      for (const prefix of FORBIDDEN_SRC_PREFIXES) {
        const bare = prefix.slice(0, -1);
        if (resolved === bare || resolved.startsWith(prefix)) {
          if (isLegacyEdgeAllowed(file, resolved)) {
            seenLegacyEdges.add(`${file}->${resolved}`);
          } else {
            boundaryViolations.push({
              file,
              line: imp.line,
              specifier: imp.specifier,
              resolved,
              reason: `src/ must not import from ${prefix}`,
            });
          }
          break;
        }
      }
    }
  }

  const staleLegacyEdges: StaleLegacyEdge[] = [];
  for (const edge of ALLOWED_LEGACY_EDGES) {
    if (srcSet.has(edge.file) && !seenLegacyEdges.has(`${edge.file}->${edge.target}`)) {
      staleLegacyEdges.push({ file: edge.file, target: edge.target });
    }
  }

  // 2. Pure-module isolation (transitively closed over relative value imports).
  const purityViolations: PurityViolation[] = [];
  for (const file of srcFiles) {
    if (!PURE_MODULES.has(file)) continue;
    const mod = parsedByFile.get(file);
    if (mod === undefined) continue;
    for (const imp of mod.imports) {
      if (imp.kind === "dynamic-import" || imp.kind === "require") continue;
      if (!imp.specifier.startsWith(".")) {
        purityViolations.push({
          file,
          line: imp.line,
          detail: `pure module must not import non-relative module "${imp.specifier}"`,
        });
        continue;
      }
      if (!imp.typeOnly) {
        const target = resolveTsTarget(file, imp.specifier, srcSet);
        if (target === undefined || !PURE_MODULES.has(target)) {
          purityViolations.push({
            file,
            line: imp.line,
            detail: `pure module must not value-import non-pure module "${imp.specifier}"`,
          });
        }
      }
    }
    for (const call of mod.dynamicCalls) {
      purityViolations.push({
        file,
        line: call.line,
        detail: `pure module must not use ${call.kind === "dynamic-import" ? "dynamic import()" : "require()"}`,
      });
    }
    for (const hit of mod.pureGlobalHits) {
      purityViolations.push({
        file,
        line: hit.line,
        detail: `pure module must not reference ambient global "${hit.symbol}"`,
      });
    }
  }

  // 3. Unused exports across `src/`.
  const usedNames = new Map<string, Set<string>>();
  const usedAll = new Set<string>();

  for (const file of consumerFiles) {
    const mod = parsedByFile.get(file);
    if (mod === undefined) continue;
    for (const imp of mod.imports) {
      const target = resolveTsTarget(file, imp.specifier, srcSet);
      if (target === undefined || target === file) continue;
      if (imp.star) {
        usedAll.add(target);
        continue;
      }
      const names = usedNames.get(target) ?? new Set<string>();
      for (const name of imp.names) names.add(name);
      usedNames.set(target, names);
    }
  }

  const unusedExports: UnusedExport[] = [];
  for (const file of srcFiles) {
    if (usedAll.has(file)) continue;
    const mod = parsedByFile.get(file);
    if (mod === undefined) continue;
    const consumed = usedNames.get(file);
    // Deduplicate same-named value+type merged exports (keep "value" if both exist).
    const declared = new Map<string, ExportedSymbol>();
    for (const exp of mod.exports) {
      const prev = declared.get(exp.name);
      if (prev === undefined || (prev.kind === "type" && exp.kind === "value")) {
        declared.set(exp.name, exp);
      }
    }
    for (const name of [...declared.keys()].toSorted(byCodeUnit)) {
      if (consumed?.has(name)) continue;
      const exp = declared.get(name);
      if (exp !== undefined) {
        unusedExports.push({ file, name: exp.name, kind: exp.kind, line: exp.line });
      }
    }
  }

  // Compare against baseline.
  const baseline = readBaseline(root);
  const actualByFile = new Map<string, Set<string>>();
  for (const item of unusedExports) {
    const set = actualByFile.get(item.file) ?? new Set<string>();
    set.add(item.name);
    actualByFile.set(item.file, set);
  }

  const newUnusedExports: UnusedExport[] = [];
  for (const item of unusedExports) {
    if (!baseline.get(item.file)?.has(item.name)) {
      newUnusedExports.push(item);
    }
  }

  const staleBaselineEntries: StaleBaselineEntry[] = [];
  for (const file of [...baseline.keys()].toSorted(byCodeUnit)) {
    const recorded = baseline.get(file) ?? new Set<string>();
    const actual = actualByFile.get(file);
    for (const name of [...recorded].toSorted(byCodeUnit)) {
      if (!actual?.has(name)) {
        staleBaselineEntries.push({ file, name });
      }
    }
  }

  return {
    boundaryViolations,
    staleLegacyEdges,
    purityViolations,
    unusedExports,
    newUnusedExports,
    staleBaselineEntries,
    srcFileCount: srcFiles.length,
    consumerFileCount: consumerFiles.length,
  };
}

export function main(argv: readonly string[]): number {
  const args = [...argv];
  const take = (flag: string): boolean => {
    const at = args.indexOf(flag);
    if (at >= 0) args.splice(at, 1);
    return at >= 0;
  };
  const rootAt = args.indexOf("--root");
  const rootArg = rootAt >= 0 ? args.splice(rootAt, 2)[1] : ".";
  const update = take("--update");
  const allowGrowth = take("--allow-growth");
  if (rootArg === undefined || args.length > 0) {
    console.error("usage: check.ts [--root <dir>] [--update [--allow-growth]]");
    return 2;
  }

  const root = resolve(rootArg);
  const report = analyzeRepo(root);

  if (update) {
    if (report.newUnusedExports.length > 0 && !allowGrowth) {
      for (const item of report.newUnusedExports) {
        console.error(`${item.file}:${item.line} unused ${item.kind} export "${item.name}"`);
      }
      console.error(
        "The unused-exports baseline only shrinks. Remove or consume the exports above; --allow-growth is only for initial baseline seeding.",
      );
      return 1;
    }
    mkdirSync(dirname(join(root, BASELINE)), { recursive: true });
    writeFileSync(join(root, BASELINE), serializeBaseline(report.unusedExports));
    console.log(
      `${BASELINE} written: ${report.unusedExports.length} unused export(s) recorded (${report.staleBaselineEntries.length} removed, ${report.newUnusedExports.length} added).`,
    );
    return 0;
  }

  for (const v of report.boundaryViolations) {
    console.error(`${v.file}:${v.line} boundary: ${v.reason} (imports "${v.specifier}" -> ${v.resolved})`);
  }
  for (const s of report.staleLegacyEdges) {
    console.error(
      `${s.file} boundary: allowlisted legacy edge to "${s.target}" is gone; remove it from ALLOWED_LEGACY_EDGES in tools/arch/check.ts`,
    );
  }
  for (const p of report.purityViolations) {
    console.error(`${p.file}:${p.line} purity: ${p.detail}`);
  }
  for (const u of report.newUnusedExports) {
    console.error(
      `${u.file}:${u.line} unused-export: "${u.name}" (${u.kind}) is never imported and not in ${BASELINE}`,
    );
  }
  for (const s of report.staleBaselineEntries) {
    console.error(
      `${s.file} unused-export: baselined "${s.name}" is now used or removed. Shrink the baseline: bun run arch:baseline`,
    );
  }

  const failed =
    report.boundaryViolations.length > 0 ||
    report.staleLegacyEdges.length > 0 ||
    report.purityViolations.length > 0 ||
    report.newUnusedExports.length > 0 ||
    report.staleBaselineEntries.length > 0;
  if (failed) return 1;

  let valueCount = 0;
  let typeCount = 0;
  for (const item of report.unusedExports) {
    if (item.kind === "value") valueCount += 1;
    else typeCount += 1;
  }
  console.log(
    `arch: ok (${report.srcFileCount} src files, 0 boundary violations, 0 purity violations, ${report.unusedExports.length} baselined unused exports: ${valueCount} value, ${typeCount} type).`,
  );
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
