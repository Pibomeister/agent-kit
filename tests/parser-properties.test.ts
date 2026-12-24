/**
 * Seeded property-based tests for agent-kit's core parsers:
 * - `src/guard/shell.ts` (`parseShell`, `substitutionsIn`)
 * - `src/guard/glob.ts` (`compileGlob`, `coversPrefix`) & `src/util/glob.ts` (`globToRegExp`)
 * - `src/verdict.ts` (`parseFinalVerdict`, `parseAdversarialVerdict`, `failClosedAdversarialVerdict`)
 * - `src/util/frontmatter.ts` (`parseFrontmatter`)
 *
 * The seed is pinned so every run is deterministic across machines. Replay another:
 *   AK_PARSER_SEED=<seed> bun test tests/parser-properties.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  array,
  boolean,
  check as fcCheck,
  constantFrom,
  defaultReportMessage,
  integer,
  oneof,
  property,
  record,
  string,
  tuple,
  type Arbitrary,
} from "fast-check";

import { compileGlob, coversPrefix } from "../src/guard/glob.ts";
import { DYNAMIC, HOME, parseShell, substitutionsIn } from "../src/guard/shell.ts";
import { parseFrontmatter } from "../src/util/frontmatter.ts";
import { globToRegExp } from "../src/util/glob.ts";
import {
  ADVERSARIAL_VERDICTS,
  failClosedAdversarialVerdict,
  parseAdversarialVerdict,
  parseFinalVerdict,
} from "../src/verdict.ts";

const PINNED_SEED = 20_261_208;
const NUM_RUNS = 200;
const rawSeed = process.env["AK_PARSER_SEED"];
const parsedSeed = rawSeed !== undefined && rawSeed.trim() !== "" ? Number(rawSeed) : Number.NaN;
const SEED = Number.isSafeInteger(parsedSeed) ? parsedSeed : PINNED_SEED;

function charsFrom(alphabet: string, minLength: number, maxLength: number): Arbitrary<string> {
  const pool = alphabet.split("");
  const first = pool[0];
  if (first === undefined) throw new Error("alphabet must be non-empty");
  return array(constantFrom(first, ...pool.slice(1)), { minLength, maxLength }).map((parts) => parts.join(""));
}

function checkProp<T>(arb: Arbitrary<T>, predicate: (value: T) => void, numRuns = NUM_RUNS): void {
  const details = fcCheck(property(arb, predicate), { seed: SEED, numRuns });
  if (details.failed) throw new Error(defaultReportMessage(details));
  expect(details.numRuns).toBe(numRuns);
}

// ---------------------------------------------------------------------------
// 1. Shell lexer (`src/guard/shell.ts`)
// ---------------------------------------------------------------------------

const SHELL_CHAOS_ALPHABET = "abc012 /._-\t\n'\"\\$`(){}<>|&;#~*?[]";
const shellChaosArb = charsFrom(SHELL_CHAOS_ALPHABET, 0, 64);
const safeWordArb = charsFrom("abcdefghijklmnopqrstuvwxyz0123456789._-/", 1, 14);
const envNameArb = tuple(
  charsFrom("ABCDEFGHIJKLMNOPQRSTUVWXYZ_", 1, 1),
  charsFrom("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_", 0, 8),
)
  .map(([head, tail]) => `${head}${tail}`)
  .filter((name) => name !== "HOME");
const singleQuoteBodyArb = charsFrom('abc012 /._-\t\n"\\$`(){}<>|&;#~*?[]', 0, 32);
const innerCmdArb = tuple(safeWordArb, safeWordArb).map(([cmd, arg]) => `${cmd} ${arg}`);
const heredocDelimArb = charsFrom("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_", 2, 10);

describe("shell parser properties", () => {
  test("totality, determinism, and DYNAMIC sentinel soundness on arbitrary NUL-free input", () => {
    const inputArb = oneof(shellChaosArb, string({ maxLength: 64 })).filter((src) => !src.includes(DYNAMIC));
    checkProp(inputArb, (src) => {
      const subsFirst = substitutionsIn(src);
      const subsSecond = substitutionsIn(src);
      expect(subsSecond).toEqual(subsFirst);

      const first = parseShell(src);
      const second = parseShell(src);
      expect(second).toEqual(first);
      if (first === null) return;
      for (const cmd of first.commands) {
        expect(cmd.words.length + cmd.redirects.length).toBeGreaterThan(0);
        for (const word of cmd.words) {
          if (word.text.includes(DYNAMIC)) expect(word.dynamic).toBe(true);
        }
        for (const redir of cmd.redirects) {
          if (redir.target.text.includes(DYNAMIC)) expect(redir.target.dynamic).toBe(true);
        }
      }
    });
  });

  test("single-quoted payloads round-trip verbatim without dynamic expansion or nested commands", () => {
    checkProp(tuple(safeWordArb, singleQuoteBodyArb), ([cmd, payload]) => {
      const parsed = parseShell(`${cmd} '${payload}'`);
      expect(parsed).not.toBeNull();
      if (parsed === null) return;
      expect(parsed.nested).toEqual([]);
      expect(parsed.commands).toHaveLength(1);
      const first = parsed.commands[0];
      expect(first?.words).toEqual([
        { text: cmd, dynamic: false, quoted: false },
        { text: payload, dynamic: false, quoted: true },
      ]);
    });
  });

  test("unterminated quotes, substitutions, expansions, and dangling redirects fail closed", () => {
    const safeFragment = charsFrom("abc012 _-./", 0, 16);
    const brokenArb = oneof(
      tuple(safeWordArb, safeFragment).map(([cmd, tail]) => `${cmd} '${tail}`),
      tuple(safeWordArb, safeFragment).map(([cmd, tail]) => `${cmd} $'${tail}`),
      tuple(safeWordArb, safeFragment).map(([cmd, tail]) => `${cmd} "${tail}`),
      tuple(safeWordArb, safeFragment).map(([cmd, tail]) => `${cmd} $(${tail}`),
      tuple(safeWordArb, safeFragment).map(([cmd, tail]) => `${cmd} $((${tail}`),
      tuple(safeWordArb, safeFragment).map(([cmd, tail]) => `${cmd} \`${tail}`),
      tuple(safeWordArb, safeFragment).map(([cmd, tail]) => `${cmd} \${${tail}`),
      tuple(safeWordArb, safeFragment).map(([cmd, tail]) => `${cmd} <(${tail}`),
      tuple(safeWordArb, safeFragment).map(([cmd, tail]) => `${cmd} >(${tail}`),
      tuple(safeWordArb, constantFrom(">", ">>", "<", "<<", "<<<", "&>", "&>>")).map(([cmd, op]) => `${cmd} ${op}`),
    );
    checkProp(brokenArb, (src) => {
      expect(parseShell(src)).toBeNull();
    });
  });

  test("command and process substitutions always mark words dynamic and capture inner commands in nested", () => {
    const formArb = constantFrom(
      "dollar",
      "dquote-dollar",
      "backtick",
      "dquote-backtick",
      "proc-in",
      "proc-out",
      "param-default",
    );
    checkProp(tuple(safeWordArb, innerCmdArb, envNameArb, formArb), ([cmd, inner, envVar, form]) => {
      let arg = "";
      if (form === "dollar") arg = `$(${inner})`;
      else if (form === "dquote-dollar") arg = `"$(${inner})"`;
      else if (form === "backtick") arg = `\`${inner}\``;
      else if (form === "dquote-backtick") arg = `"\`${inner}\`"`;
      else if (form === "proc-in") arg = `<(${inner})`;
      else if (form === "proc-out") arg = `>(${inner})`;
      else arg = `\${${envVar}:-$(${inner})}`;
      const parsed = parseShell(`${cmd} ${arg}`);
      expect(parsed).not.toBeNull();
      if (parsed === null) return;
      expect(parsed.nested).toEqual([inner]);
      expect(parsed.commands[0]?.words[1]?.dynamic).toBe(true);
      expect(parsed.commands[0]?.words[1]?.text).toContain(DYNAMIC);
    });
  });

  test("substitutionsIn extracts command substitutions, ignores arithmetic and escapes, and fails closed on unclosed forms", () => {
    const plainArb = charsFrom("abc012 _-./", 0, 12);
    checkProp(tuple(plainArb, innerCmdArb, innerCmdArb, plainArb), ([pre, first, second, post]) => {
      expect(substitutionsIn(`${pre}$(${first}) \`${second}\`${post}`)).toEqual([first, second]);
      expect(substitutionsIn(`${pre}$((1 + 2)) \\$(${first}) \\\`${second}\\\`${post}`)).toEqual([]);
      expect(substitutionsIn(`${pre}$(${first}`)).toBeNull();
      expect(substitutionsIn(`${pre}\`${second}`)).toBeNull();
    });
  });

  test("arithmetic expansion marks dynamic without pushing into nested", () => {
    checkProp(tuple(safeWordArb, integer({ min: 0, max: 999 }), integer({ min: 0, max: 999 })), ([cmd, a, b]) => {
      const parsed = parseShell(`${cmd} $((${a} + ${b}))`);
      expect(parsed).not.toBeNull();
      if (parsed === null) return;
      expect(parsed.nested).toEqual([]);
      expect(parsed.commands[0]?.words[1]).toEqual({ text: DYNAMIC, dynamic: true, quoted: false });
    });
  });

  test("tilde and $HOME normalize to HOME (non-dynamic), while other variables become DYNAMIC", () => {
    checkProp(tuple(safeWordArb, envNameArb, safeWordArb), ([cmd, envVar, sub]) => {
      const homeForms = [`${cmd} ~/${sub}`, `${cmd} $HOME/${sub}`, `${cmd} \${HOME}/${sub}`];
      for (const src of homeForms) {
        const parsed = parseShell(src);
        expect(parsed).not.toBeNull();
        expect(parsed?.commands[0]?.words[1]?.text).toBe(`${HOME}/${sub}`);
        expect(parsed?.commands[0]?.words[1]?.dynamic).toBe(false);
      }
      const quotedTilde = parseShell(`${cmd} '~/${sub}'`);
      expect(quotedTilde?.commands[0]?.words[1]?.text).toBe(`~/${sub}`);
      const otherVar = parseShell(`${cmd} $${envVar}/${sub}`);
      expect(otherVar?.commands[0]?.words[1]?.text).toBe(`${DYNAMIC}/${sub}`);
      expect(otherVar?.commands[0]?.words[1]?.dynamic).toBe(true);
    });
  });

  test("pipelines propagate pipe stdin while control operators reset stdin to terminal", () => {
    const pipeOpArb = constantFrom("|", "|&");
    const ctrlOpArb = constantFrom(";", "&&", "||", "\n");
    checkProp(
      tuple(array(safeWordArb, { minLength: 2, maxLength: 5 }), pipeOpArb, ctrlOpArb),
      ([cmds, pipeOp, ctrlOp]) => {
        const piped = parseShell(cmds.join(` ${pipeOp} `));
        expect(piped).not.toBeNull();
        if (piped === null) return;
        expect(piped.commands).toHaveLength(cmds.length);
        expect(piped.commands[0]?.stdin).toEqual({ kind: "terminal" });
        for (let i = 1; i < piped.commands.length; i += 1) {
          expect(piped.commands[i]?.stdin).toEqual({ kind: "pipe" });
        }

        const chained = parseShell(cmds.join(` ${ctrlOp} `));
        expect(chained).not.toBeNull();
        if (chained === null) return;
        expect(chained.commands).toHaveLength(cmds.length);
        for (const cmd of chained.commands) {
          expect(cmd.stdin).toEqual({ kind: "terminal" });
        }
      },
    );
  });

  test("heredocs expand substitutions only when the delimiter is unquoted, and <<- strips leading tabs", () => {
    checkProp(
      tuple(safeWordArb, heredocDelimArb, innerCmdArb, boolean(), integer({ min: 0, max: 3 })),
      ([cmd, delim, inner, quotedDelim, tabs]) => {
        const prefix = "\t".repeat(tabs);
        const bodyLine = `say $(${inner})`;
        const headerDelim = quotedDelim ? `'${delim}'` : delim;
        const src = `${cmd} <<-${headerDelim}\n${prefix}${bodyLine}\n${prefix}${delim}\n`;
        const parsed = parseShell(src);
        expect(parsed).not.toBeNull();
        if (parsed === null) return;
        expect(parsed.commands).toHaveLength(1);
        expect(parsed.commands[0]?.stdin).toEqual({
          kind: "text",
          text: `${bodyLine}\n`,
          dynamic: !quotedDelim,
        });
        expect(parsed.nested).toEqual(quotedDelim ? [] : [inner]);
      },
    );
  });

  test("trailing shell comments are ignored even when containing unbalanced quotes or substitutions", () => {
    const commentArb = charsFrom("abc '\"$(`){};|&<>#", 0, 32);
    checkProp(tuple(safeWordArb, safeWordArb, commentArb), ([cmd, arg, comment]) => {
      const base = parseShell(`${cmd} ${arg}`);
      const commented = parseShell(`${cmd} ${arg} # ${comment}`);
      expect(commented).toEqual(base);
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Glob compilers (`src/guard/glob.ts` & `src/util/glob.ts`)
// ---------------------------------------------------------------------------

const GLOB_CHAOS_ALPHABET = "ab/.*?{},+^$()[]\\ \n";
const globChaosArb = charsFrom(GLOB_CHAOS_ALPHABET, 0, 28);
const literalSegmentArb = charsFrom("abc012._-+^$()[]\\", 1, 8);
const literalPathArb = array(literalSegmentArb, { minLength: 1, maxLength: 4 }).map((segs) => segs.join("/"));
const simpleGlobTokenArb = constantFrom("a", "b", "c", ".", "/", "*", "?", "**", "**/");
const braceFreeGlobArb = array(simpleGlobTokenArb, { minLength: 1, maxLength: 7 }).map((parts) => parts.join(""));
const singleLinePathArb = array(charsFrom("abc.+^$()[]\\", 0, 6), { minLength: 1, maxLength: 5 }).map((segs) =>
  segs.join("/"),
);

type SegmentKind = "literal" | "star" | "question" | "globstar" | "brace" | "nested-brace";

interface MatchedGlobCase {
  pattern: string;
  path: string;
}

function segmentPatternFor(seg: string, kind: SegmentKind, decoyA: string, decoyB: string): string {
  if (kind === "literal") return seg;
  if (kind === "star") return "*";
  if (kind === "question") return "?".repeat(seg.length);
  if (kind === "globstar") return "**";
  if (kind === "brace") return `{${decoyA},${seg}}`;
  return `{${decoyA},{${seg},${decoyB}}}`;
}

function constructiveGlobArb(allowBraces: boolean): Arbitrary<MatchedGlobCase> {
  const kindArb: Arbitrary<SegmentKind> = allowBraces
    ? constantFrom("literal", "star", "question", "globstar", "brace", "nested-brace")
    : constantFrom("literal", "star", "question", "globstar");
  const entryArb = tuple(literalSegmentArb, kindArb, literalSegmentArb, literalSegmentArb);
  return tuple(array(entryArb, { minLength: 2, maxLength: 5 }), boolean()).map(([entries, collapseHead]) => {
    const pathSegments = entries.map(([seg]) => seg);
    const globSegments = entries.map(([seg, kind, decoyA, decoyB]) => segmentPatternFor(seg, kind, decoyA, decoyB));
    if (collapseHead && globSegments.length >= 3) {
      return {
        pattern: `**/${globSegments.slice(2).join("/")}`,
        path: pathSegments.join("/"),
      };
    }
    return {
      pattern: globSegments.join("/"),
      path: pathSegments.join("/"),
    };
  });
}

function hasBalancedBraces(glob: string): boolean {
  let depth = 0;
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob.charAt(i);
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      if (depth === 0) return false;
      depth -= 1;
    }
  }
  return depth === 0;
}

describe("glob parser properties", () => {
  test("totality, determinism, and exact brace-balance acceptance for compileGlob and globToRegExp", () => {
    checkProp(globChaosArb, (pattern) => {
      const balanced = hasBalancedBraces(pattern);
      const first = compileGlob(pattern);
      const second = compileGlob(pattern);
      if (!balanced) {
        expect(first).toBeNull();
        expect(second).toBeNull();
      } else {
        expect(first).not.toBeNull();
        expect(second).not.toBeNull();
        expect(first?.source).toBe(pattern);
        expect(first?.floating).toBe(pattern.startsWith("**"));
        expect(first?.regex.source).toBe(second?.regex.source);
        expect(first?.prefixRegex.source).toBe(second?.prefixRegex.source);
        expect(first?.literalPrefix).toEqual(second?.literalPrefix);
      }
      const utilRe = globToRegExp(pattern);
      expect(utilRe.source).toBe(globToRegExp(pattern).source);
    });
  });

  test("literal paths with regex metacharacters match themselves exactly and respect coversPrefix", () => {
    checkProp(literalPathArb, (path) => {
      const compiled = compileGlob(path);
      expect(compiled).not.toBeNull();
      if (compiled === null) return;
      const segments = path.split("/");
      expect(compiled.regex.test(path)).toBe(true);
      expect(compiled.regex.test(`${path}x`)).toBe(false);
      expect(compiled.regex.test(`x${path}`)).toBe(false);
      expect(compiled.literalPrefix).toEqual(segments);
      for (let k = 0; k <= segments.length; k += 1) {
        expect(coversPrefix(compiled, segments.slice(0, k))).toBe(true);
      }
      expect(coversPrefix(compiled, [...segments, "extra"])).toBe(false);

      const utilRe = globToRegExp(path);
      expect(utilRe.test(path)).toBe(true);
      expect(utilRe.test(`${path}x`)).toBe(false);
    });
  });

  test("single-segment wildcards * and ? never cross slashes in either matcher", () => {
    const segArb = charsFrom("abc012._- \n", 0, 10);
    checkProp(tuple(segArb, segArb), ([left, right]) => {
      const star = compileGlob("*");
      const utilStar = globToRegExp("*");
      expect(star?.regex.test(left)).toBe(true);
      expect(utilStar.test(left)).toBe(true);
      expect(star?.regex.test(`${left}/${right}`)).toBe(false);
      expect(utilStar.test(`${left}/${right}`)).toBe(false);

      const q = compileGlob("?");
      const utilQ = globToRegExp("?");
      expect(q?.regex.test(left)).toBe(left.length === 1);
      expect(utilQ.test(left)).toBe(left.length === 1);
      expect(q?.regex.test("/")).toBe(false);
      expect(utilQ.test("/")).toBe(false);
    });
  });

  test("brace alternation {a,b} is equivalent to the union of its branches when no wildcard token fuses across {", () => {
    // Disallow `pre` ending in `*` so flattening `${pre}{${a},${b}}` cannot fuse `*`+`*` -> `**`
    // or `**`+`/` -> `**/` across the brace boundary.
    const prefixArb = charsFrom("abc/*", 0, 6).filter((pre) => !pre.endsWith("*"));
    const branchArb = charsFrom("abc/*", 0, 6);
    const fillArb = charsFrom("abc", 0, 3);
    checkProp(
      tuple(prefixArb, branchArb, branchArb, branchArb, singleLinePathArb, fillArb),
      ([pre, a, b, c, randomCandidate, fill]) => {
        const flat = compileGlob(`${pre}{${a},${b}}`);
        const left = compileGlob(`${pre}${a}`);
        const right = compileGlob(`${pre}${b}`);
        expect(flat).not.toBeNull();
        expect(left).not.toBeNull();
        expect(right).not.toBeNull();
        if (flat === null || left === null || right === null) return;

        const nested = compileGlob(`${pre}{${a},{${b},${c}}}`);
        const third = compileGlob(`${pre}${c}`);
        expect(nested).not.toBeNull();
        expect(third).not.toBeNull();
        if (nested === null || third === null) return;

        // Test both constructively matching candidates and an independent random path.
        const candidates = [
          randomCandidate,
          `${pre}${a}`.replaceAll("*", fill),
          `${pre}${b}`.replaceAll("*", fill),
          `${pre}${c}`.replaceAll("*", fill),
        ];
        for (const candidate of candidates) {
          expect(flat.regex.test(candidate)).toBe(left.regex.test(candidate) || right.regex.test(candidate));
          expect(nested.regex.test(candidate)).toBe(
            left.regex.test(candidate) || right.regex.test(candidate) || third.regex.test(candidate),
          );
        }
      },
    );
  });

  test("prefixRegex accepts every directory prefix of any constructively matched single-line path (including braces)", () => {
    checkProp(constructiveGlobArb(true), ({ pattern, path }) => {
      const compiled = compileGlob(pattern);
      expect(compiled).not.toBeNull();
      if (compiled === null) return;
      expect(compiled.regex.test(path)).toBe(true);
      expect(compiled.prefixRegex.test("")).toBe(true);
      const segments = path.split("/");
      for (let k = 1; k < segments.length; k += 1) {
        const dirPrefix = `${segments.slice(0, k).join("/")}/`;
        expect(compiled.prefixRegex.test(dirPrefix)).toBe(true);
      }
    });
  });

  test("compileGlob and globToRegExp agree on brace-free globs over both matched and random single-line paths", () => {
    const pairArb = oneof(
      constructiveGlobArb(false),
      tuple(braceFreeGlobArb, singleLinePathArb).map(([pattern, path]) => ({ pattern, path })),
    );
    checkProp(pairArb, ({ pattern, path }) => {
      const compiled = compileGlob(pattern);
      expect(compiled).not.toBeNull();
      if (compiled === null) return;
      expect(compiled.regex.test(path)).toBe(globToRegExp(pattern).test(path));
    });
  });

  test("documented boundary: globToRegExp spans newlines under ** while guard compileGlob currently uses dot-star", () => {
    // src/util/glob.ts compiles `**` as `[\s\S]*` (spanning `\n` in paths), while
    // src/guard/glob.ts:28-29,32-33 compiles `**` as `.*` (stopping at `\n` in both
    // `regex` and `prefixRegex`) even though single-segment `*` (`[^/]*`) matches `\n`.
    // Pin this fail-open boundary explicitly so a dedicated follow-up PR with the
    // required bundle version bump can align both matchers.
    const segArb = charsFrom("abc012._-", 1, 6);
    checkProp(tuple(segArb, segArb), ([head, tail]) => {
      const newlineSeg = `${head}\n${tail}`;
      const deepPath = `src/${newlineSeg}/x.ts`;
      const leafPath = `src/core/${newlineSeg}.ts`;

      expect(globToRegExp("src/core/**").test(leafPath)).toBe(true);
      expect(globToRegExp("src/**/x.ts").test(deepPath)).toBe(true);
      expect(globToRegExp("**/x.ts").test(deepPath)).toBe(true);

      const guardDeep = compileGlob("src/**/x.ts");
      const guardLeaf = compileGlob("src/core/**");
      const guardStar = compileGlob("src/core/*");
      expect(guardDeep?.regex.test(deepPath)).toBe(false);
      expect(guardLeaf?.regex.test(leafPath)).toBe(false);
      expect(guardStar?.regex.test(leafPath)).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// 3. Verdict parser (`src/verdict.ts`)
// ---------------------------------------------------------------------------

const verdictTokenArb = charsFrom("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-", 1, 12);
const proseLineArb = oneof(
  constantFrom(
    "This looks WORTHY of merging.",
    "Not REJECT yet, check again.",
    "  VERDICT: WORTHY",
    "Summary VERDICT: WORTHY",
    "verdict: WORTHY",
    "VERDICT WORTHY",
    "",
  ),
  charsFrom("abcVERDICTWORTHYREJECT :0123\t", 0, 28).filter((line) => !line.startsWith("VERDICT:")),
);
const eolArb = constantFrom("\n", "\r\n", "\r");
const hSpaceArb = charsFrom(" \t", 1, 4);
const optHSpaceArb = charsFrom(" \t", 0, 4);

describe("verdict parser properties", () => {
  test("totality, determinism, and fail-closed adversarial wrapper equivalence on both arbitrary and valid transcripts", () => {
    const validAdversarialArb = tuple(
      array(proseLineArb, { maxLength: 3 }),
      hSpaceArb,
      constantFrom("WORTHY", "REJECT"),
      optHSpaceArb,
      eolArb,
    ).map(([prose, sep, verdict, trail, eol]) => [...prose, `VERDICT:${sep}${verdict}${trail}`].join(eol));
    const textArb = oneof(
      validAdversarialArb,
      string({ maxLength: 80 }),
      charsFrom("VERDICT: WORTHY REJECT \t\r\nabc", 0, 80),
    );
    checkProp(textArb, (text) => {
      const parsed = parseAdversarialVerdict(text);
      expect(parseAdversarialVerdict(text)).toEqual(parsed);
      const closed = failClosedAdversarialVerdict(text);
      expect(ADVERSARIAL_VERDICTS.includes(closed)).toBe(true);
      if (parsed.ok) {
        expect(ADVERSARIAL_VERDICTS.includes(parsed.verdict)).toBe(true);
        expect(closed).toBe(parsed.verdict);
      } else {
        expect(parsed.verdict).toBeNull();
        expect(parsed.reason.length).toBeGreaterThan(0);
        expect(closed).toBe("REJECT");
      }
      expect(parseFinalVerdict(text, []).ok).toBe(false);
    });
  });

  test("a single final VERDICT line accepts any allowed token across LF/CRLF/CR and arbitrary preceding prose", () => {
    const allowedArb = array(verdictTokenArb, { minLength: 1, maxLength: 5 });
    checkProp(
      record({
        prose: array(proseLineArb, { maxLength: 6 }),
        allowed: allowedArb,
        pick: integer({ min: 0, max: 100 }),
        sep: hSpaceArb,
        trail: optHSpaceArb,
        blankAfter: array(optHSpaceArb, { maxLength: 3 }),
        eol: eolArb,
      }),
      ({ prose, allowed, pick, sep, trail, blankAfter, eol }) => {
        const chosen = allowed[pick % allowed.length];
        if (chosen === undefined) return;
        const lines = [...prose, `VERDICT:${sep}${chosen}${trail}`, ...blankAfter];
        const transcript = lines.join(eol);
        expect(parseFinalVerdict(transcript, allowed)).toEqual({ ok: true, verdict: chosen });

        const worthyTranscript = [...prose, `VERDICT:${sep}WORTHY${trail}`, ...blankAfter].join(eol);
        const rejectTranscript = [...prose, `VERDICT:${sep}REJECT${trail}`, ...blankAfter].join(eol);
        expect(failClosedAdversarialVerdict(worthyTranscript)).toBe("WORTHY");
        expect(failClosedAdversarialVerdict(rejectTranscript)).toBe("REJECT");
      },
    );
  });

  test("duplicate VERDICT lines always fail closed even when all values agree", () => {
    checkProp(
      tuple(
        array(proseLineArb, { maxLength: 3 }),
        constantFrom("WORTHY", "REJECT"),
        constantFrom("WORTHY", "REJECT"),
        eolArb,
      ),
      ([prose, first, second, eol]) => {
        const transcript = [...prose, `VERDICT: ${first}`, `VERDICT: ${second}`].join(eol);
        const parsed = parseAdversarialVerdict(transcript);
        expect(parsed.ok).toBe(false);
        expect(failClosedAdversarialVerdict(transcript)).toBe("REJECT");
      },
    );
  });

  test("non-final VERDICT lines, trailing tokens, missing space, and out-of-enum values all fail closed", () => {
    const nonBlankLineArb = charsFrom("abcdefghijklmnopqrstuvwxyz0123456789.", 1, 16);
    checkProp(
      tuple(array(proseLineArb, { maxLength: 3 }), nonBlankLineArb, verdictTokenArb, eolArb),
      ([prose, trailingLine, extraToken, eol]) => {
        const nonFinal = [...prose, "VERDICT: WORTHY", trailingLine].join(eol);
        expect(parseAdversarialVerdict(nonFinal).ok).toBe(false);
        expect(failClosedAdversarialVerdict(nonFinal)).toBe("REJECT");

        const extraWord = [...prose, `VERDICT: WORTHY ${extraToken}`].join(eol);
        expect(parseAdversarialVerdict(extraWord).ok).toBe(false);
        expect(failClosedAdversarialVerdict(extraWord)).toBe("REJECT");

        const noSpace = [...prose, "VERDICT:WORTHY"].join(eol);
        expect(parseAdversarialVerdict(noSpace).ok).toBe(false);
        expect(failClosedAdversarialVerdict(noSpace)).toBe("REJECT");

        const proseOnly = prose.join(eol);
        expect(parseAdversarialVerdict(proseOnly).ok).toBe(false);
        expect(failClosedAdversarialVerdict(proseOnly)).toBe("REJECT");

        if (extraToken !== "WORTHY" && extraToken !== "REJECT") {
          const unknownVal = [...prose, `VERDICT: ${extraToken}`].join(eol);
          expect(parseAdversarialVerdict(unknownVal).ok).toBe(false);
          expect(failClosedAdversarialVerdict(unknownVal)).toBe("REJECT");
        }
      },
    );
  });
});

// ---------------------------------------------------------------------------
// 4. Frontmatter parser (`src/util/frontmatter.ts`)
// ---------------------------------------------------------------------------

const FRONTMATTER_CHAOS_ALPHABET = "-: \t\n\r#[]{}'\"abc012\u0000";
const YAML_RESERVED_SCALAR = /^(?:true|false|null|yes|no|on|off|y|n|~)$/i;
const frontmatterChaosArb = charsFrom(FRONTMATTER_CHAOS_ALPHABET, 0, 80);
const fmKeyArb = tuple(
  charsFrom("abcdefghijklmnopqrstuvwxyz", 1, 1),
  charsFrom("abcdefghijklmnopqrstuvwxyz0123456789_-", 1, 10),
)
  .map(([head, tail]) => `${head}${tail}`)
  .filter((key) => !Object.prototype.hasOwnProperty.call(Object.prototype, key) && !YAML_RESERVED_SCALAR.test(key));
const fmSafeStringArb = tuple(
  charsFrom("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ", 1, 1),
  charsFrom("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._/", 0, 19),
)
  .map(([head, tail]) => `${head}${tail}`)
  .filter((value) => !YAML_RESERVED_SCALAR.test(value));
const fmScalarArb = oneof(fmSafeStringArb, integer({ min: -1000, max: 1000 }), boolean());
const bodyLineArb = oneof(
  constantFrom("---", "# Heading", "key: value", "```yaml", "```", ""),
  charsFrom("abc012 -:#*/`", 0, 30),
);

describe("frontmatter parser properties", () => {
  test("totality and determinism on arbitrary malformed YAML and delimiter inputs", () => {
    const inputArb = oneof(frontmatterChaosArb, string({ maxLength: 80 }));
    checkProp(inputArb, (text) => {
      const first = parseFrontmatter(text);
      const second = parseFrontmatter(text);
      expect(second).toEqual(first);
      expect(first.bodyStartLine).toBeGreaterThanOrEqual(1);
      expect(Array.isArray(first.data)).toBe(false);
      expect(first.data).not.toBeNull();
    });
  });

  test("text without a leading --- delimiter reports present: false and preserves body verbatim", () => {
    const noDelimFirstLineArb = charsFrom("abc012 #-:", 0, 24).filter((line) => !/^---\s*$/.test(line));
    checkProp(tuple(noDelimFirstLineArb, array(bodyLineArb, { maxLength: 5 })), ([firstLine, rest]) => {
      const text = [firstLine, ...rest].join("\n");
      const parsed = parseFrontmatter(text);
      expect(parsed).toEqual({
        present: false,
        data: {},
        body: text,
        bodyStartLine: 1,
        keyLines: {},
      });
    });
  });

  test("unterminated frontmatter fails closed with an error and preserves original text as body", () => {
    const nonDelimLineArb = charsFrom("abc012 :#-_", 0, 24).filter((line) => !/^---\s*$/.test(line));
    checkProp(tuple(optHSpaceArb, array(nonDelimLineArb, { maxLength: 6 })), ([pad, innerLines]) => {
      const text = [`---${pad}`, ...innerLines].join("\n");
      const parsed = parseFrontmatter(text);
      expect(parsed.present).toBe(true);
      expect(parsed.error).toBe("unterminated frontmatter block");
      expect(parsed.data).toEqual({});
      expect(parsed.body).toBe(text);
      expect(parsed.bodyStartLine).toBe(1);
      expect(parsed.keyLines).toEqual({});
    });
  });

  test("valid scalar mappings round-trip with exact keyLines, bodyStartLine, and verbatim body", () => {
    const entryArb = tuple(fmKeyArb, fmScalarArb, boolean());
    checkProp(
      tuple(array(entryArb, { minLength: 1, maxLength: 6 }), array(bodyLineArb, { maxLength: 6 })),
      ([rawEntries, bodyLines]) => {
        const seen = new Set<string>();
        const yamlLines: string[] = [];
        const expectedData: Record<string, string | number | boolean> = {};
        const expectedKeyLines: Record<string, number> = {};
        for (const [key, value, blankBefore] of rawEntries) {
          if (seen.has(key)) continue;
          seen.add(key);
          if (blankBefore) yamlLines.push("");
          expectedKeyLines[key] = yamlLines.length + 2;
          yamlLines.push(`${key}: ${String(value)}`);
          expectedData[key] = value;
        }
        const body = bodyLines.join("\n");
        const text = ["---", ...yamlLines, "---", body].join("\n");
        const parsed = parseFrontmatter(text);
        expect(parsed.present).toBe(true);
        expect(parsed.error).toBeUndefined();
        expect(parsed.data).toEqual(expectedData);
        expect(parsed.keyLines).toEqual(expectedKeyLines);
        expect(parsed.body).toBe(body);
        expect(parsed.bodyStartLine).toBe(yamlLines.length + 3);
      },
    );
  });

  test("empty frontmatter and non-mapping YAML behave predictably without throwing", () => {
    const nonMappingArb = oneof(
      array(fmSafeStringArb, { minLength: 1, maxLength: 3 }).map((items) => items.map((i) => `- ${i}`).join("\n")),
      fmSafeStringArb,
      integer({ min: 0, max: 500 }).map((n) => String(n)),
      constantFrom("true", "false"),
    );
    checkProp(tuple(nonMappingArb, array(bodyLineArb, { maxLength: 4 })), ([yamlBlock, bodyLines]) => {
      const body = bodyLines.join("\n");

      const emptyParsed = parseFrontmatter(`---\n---\n${body}`);
      expect(emptyParsed.present).toBe(true);
      expect(emptyParsed.error).toBeUndefined();
      expect(emptyParsed.data).toEqual({});
      expect(emptyParsed.body).toBe(body);
      expect(emptyParsed.bodyStartLine).toBe(3);

      const nonMapParsed = parseFrontmatter(`---\n${yamlBlock}\n---\n${body}`);
      expect(nonMapParsed.present).toBe(true);
      expect(nonMapParsed.error).toBe("frontmatter is not a mapping");
      expect(nonMapParsed.data).toEqual({});
      expect(nonMapParsed.body).toBe(body);
      expect(nonMapParsed.bodyStartLine).toBe(yamlBlock.split("\n").length + 3);
    });
  });

  test("malformed YAML inside closed delimiters reports an error while preserving body and bodyStartLine", () => {
    const brokenYamlArb = constantFrom("name: [unclosed", "a: {b: [1, 2}", ":\n  - [", "k: 'unterminated");
    checkProp(tuple(brokenYamlArb, array(bodyLineArb, { maxLength: 4 })), ([broken, bodyLines]) => {
      const body = bodyLines.join("\n");
      const parsed = parseFrontmatter(`---\n${broken}\n---\n${body}`);
      expect(parsed.present).toBe(true);
      expect(parsed.error).toBeDefined();
      expect(parsed.error?.length).toBeGreaterThan(0);
      expect(parsed.data).toEqual({});
      expect(parsed.body).toBe(body);
      expect(parsed.bodyStartLine).toBe(broken.split("\n").length + 3);
    });
  });
});
