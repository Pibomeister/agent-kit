/**
 * Fast, deterministic in-process mutation baseline for agent-kit's two pure
 * core ship/veto decision modules:
 * - `src/verdict.ts` (`parseFinalVerdict`, `parseAdversarialVerdict`, `failClosedAdversarialVerdict`)
 * - `src/council/rule.ts` (`workerVeto`, `vetoRefusal`, `councilOutcome`)
 *
 * Each mutant makes one targeted textual change to the live source file, writes
 * the mutated module into an isolated `processScratch` directory, dynamically
 * imports it in-process, and runs the module's contract suite. Anti-staleness
 * rules match `tests/review/mutation.test.ts`:
 * - Every mutant's `from` anchor must occur exactly once in the live source.
 * - Every mutant must modify the source and import cleanly as valid TypeScript.
 * - The unmutated source copy must pass 100% of the contract suite.
 * - Every mutant must be killed by a contract assertion (0 surviving mutants).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, test } from "bun:test";

import type { AnsweredVeto, CouncilResult, VetoRecord } from "../src/council/rule.ts";
import type { Lineaged } from "../src/runner/lineage.ts";
import { processScratch } from "./helpers/process-tmp.ts";

const ROOT = join(import.meta.dir, "..");

type VerdictParseResult<V extends string = string> =
  | { ok: true; verdict: V }
  | { ok: false; verdict: null; reason: string };

interface VerdictModule {
  readonly ADVERSARIAL_VERDICTS: readonly ["WORTHY", "REJECT"];
  parseFinalVerdict<V extends string>(text: string, allowed: readonly V[]): VerdictParseResult<V>;
  parseAdversarialVerdict(text: string): VerdictParseResult<"WORTHY" | "REJECT">;
  failClosedAdversarialVerdict(text: string): "WORTHY" | "REJECT";
}

interface CouncilRuleModule {
  workerVeto(veto: VetoRecord): { status: VetoRecord["status"]; choice?: string };
  vetoRefusal(
    approve: string,
    veto: VetoRecord | undefined,
    pair: readonly Lineaged[],
    excluded: readonly string[],
  ): string | null;
  councilOutcome(approve: string, pair: readonly (string | null)[], veto: string | null | undefined): CouncilResult;
}

interface Mutant {
  /** The rule or invariant this mutation breaks. */
  rule: string;
  from: string;
  to: string;
}

type ApplyResult = { ok: true; mutated: string } | { ok: false; reason: string };

class ContractViolation extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContractViolation";
  }
}

function check(condition: boolean, detail: string): void {
  if (!condition) throw new ContractViolation(detail);
}

function checkEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new ContractViolation(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function checkStringArrayEqual(actual: readonly string[], expected: readonly string[], label: string): void {
  check(
    actual.length === expected.length && actual.every((item, index) => item === expected[index]),
    `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  );
}

function readNormalizedSource(relativePath: string): string {
  return readFileSync(join(ROOT, relativePath), "utf8").replaceAll("\r\n", "\n");
}

function countOccurrences(source: string, needle: string): number {
  if (needle.length === 0) return 0;
  return source.split(needle).length - 1;
}

function applyMutant(source: string, mutant: Mutant): ApplyResult {
  const hits = countOccurrences(source, mutant.from);
  if (hits !== 1) return { ok: false, reason: `anchor occurs ${hits} times in source (expected 1)` };
  const mutated = source.replace(mutant.from, mutant.to);
  if (mutated === source) return { ok: false, reason: "no-op mutation (mutated source equals original)" };
  return { ok: true, mutated };
}

const scratch = processScratch("core-mutants-");
const councilScratchDir = join(scratch, "src", "council");
const runnerScratchDir = join(scratch, "src", "runner");
const verdictScratchDir = join(scratch, "src");
mkdirSync(councilScratchDir, { recursive: true });
mkdirSync(runnerScratchDir, { recursive: true });
writeFileSync(join(runnerScratchDir, "lineage.ts"), readNormalizedSource("src/runner/lineage.ts"));

let moduleCounter = 0;

function nextScratchFile(dir: string, prefix: string): string {
  moduleCounter += 1;
  const file = join(dir, `${prefix}-${moduleCounter}.ts`);
  mkdirSync(dirname(file), { recursive: true });
  return file;
}

function isNonNullObject(value: unknown): value is object {
  return value !== null && Object(value) === value;
}

function isCallable(value: unknown): value is (...args: never[]) => void {
  return Object.prototype.toString.call(value) === "[object Function]";
}

function isVerdictModule(value: unknown): value is VerdictModule {
  if (!isNonNullObject(value)) return false;
  return (
    "ADVERSARIAL_VERDICTS" in value &&
    Array.isArray(value.ADVERSARIAL_VERDICTS) &&
    "parseFinalVerdict" in value &&
    isCallable(value.parseFinalVerdict) &&
    "parseAdversarialVerdict" in value &&
    isCallable(value.parseAdversarialVerdict) &&
    "failClosedAdversarialVerdict" in value &&
    isCallable(value.failClosedAdversarialVerdict)
  );
}

function isCouncilRuleModule(value: unknown): value is CouncilRuleModule {
  if (!isNonNullObject(value)) return false;
  return (
    "workerVeto" in value &&
    isCallable(value.workerVeto) &&
    "vetoRefusal" in value &&
    isCallable(value.vetoRefusal) &&
    "councilOutcome" in value &&
    isCallable(value.councilOutcome)
  );
}

async function loadVerdictModule(code: string, prefix: string): Promise<VerdictModule> {
  const file = nextScratchFile(verdictScratchDir, prefix);
  writeFileSync(file, code);
  const loaded: unknown = await import(pathToFileURL(file).href);
  if (!isVerdictModule(loaded)) throw new Error(`${file} did not export the expected src/verdict.ts surface`);
  return loaded;
}

async function loadCouncilModule(code: string, prefix: string): Promise<CouncilRuleModule> {
  const file = nextScratchFile(councilScratchDir, prefix);
  writeFileSync(file, code);
  const loaded: unknown = await import(pathToFileURL(file).href);
  if (!isCouncilRuleModule(loaded)) throw new Error(`${file} did not export the expected src/council/rule.ts surface`);
  return loaded;
}

async function evaluateMutants<M>(
  source: string,
  mutants: readonly Mutant[],
  load: (code: string, prefix: string) => Promise<M>,
  assertContract: (mod: M) => void,
  prefix: string,
): Promise<string[]> {
  const failures: string[] = [];
  for (const [index, mutant] of mutants.entries()) {
    const applied = applyMutant(source, mutant);
    if (!applied.ok) {
      failures.push(`${mutant.rule}: ${applied.reason}`);
      continue;
    }
    const mod = await load(applied.mutated, `${prefix}${index}`);
    let killed = false;
    try {
      assertContract(mod);
    } catch (error) {
      if (error instanceof ContractViolation) {
        killed = true;
      } else {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(`${mutant.rule}: unexpected non-contract error (${message})`);
        continue;
      }
    }
    if (!killed) failures.push(`${mutant.rule}: surviving mutant (no contract assertion failed)`);
  }
  return failures;
}

// ---------------------------------------------------------------------------
// 1. Contract & mutants for `src/verdict.ts`
// ---------------------------------------------------------------------------

const verdictSource = readNormalizedSource("src/verdict.ts");

function assertVerdictFail(result: VerdictParseResult, label: string, reasonFragment?: string): void {
  check(!result.ok, `${label}: expected ok=false`);
  if (result.ok) return;
  checkEqual(result.verdict, null, `${label} verdict`);
  check(result.reason.length > 0, `${label}: expected non-empty reason`);
  if (reasonFragment !== undefined) {
    check(
      result.reason.includes(reasonFragment),
      `${label}: expected reason to contain ${JSON.stringify(reasonFragment)}, got ${JSON.stringify(result.reason)}`,
    );
  }
}

function assertVerdictContract(mod: VerdictModule): void {
  checkStringArrayEqual(mod.ADVERSARIAL_VERDICTS, ["WORTHY", "REJECT"], "ADVERSARIAL_VERDICTS");

  // Empty allowed enum admits nothing and reports the empty-enum reason.
  assertVerdictFail(mod.parseFinalVerdict("VERDICT: WORTHY", []), "empty enum", "no verdict values are allowed");

  // Valid final verdict across LF, CRLF, bare CR, tabs, trailing spaces, and trailing blank lines.
  const worthyLf = mod.parseAdversarialVerdict("Summary looks clean.\nVERDICT: WORTHY");
  check(worthyLf.ok && worthyLf.verdict === "WORTHY", "valid LF WORTHY");
  checkEqual(mod.failClosedAdversarialVerdict("Summary looks clean.\nVERDICT: WORTHY"), "WORTHY", "failClosed WORTHY");

  const rejectWithEarlyWorthy = mod.parseAdversarialVerdict(
    "Initially looked WORTHY, but a blocking issue remains.\nVERDICT: REJECT",
  );
  check(rejectWithEarlyWorthy.ok && rejectWithEarlyWorthy.verdict === "REJECT", "early WORTHY prose + final REJECT");
  checkEqual(
    mod.failClosedAdversarialVerdict("Initially looked WORTHY, but a blocking issue remains.\nVERDICT: REJECT"),
    "REJECT",
    "failClosed REJECT",
  );

  const crlf = mod.parseAdversarialVerdict("Line 1\r\nVERDICT: WORTHY\r\n");
  check(crlf.ok && crlf.verdict === "WORTHY", "CRLF transcript");

  const bareCr = mod.parseAdversarialVerdict("Line 1\rVERDICT: WORTHY\r");
  check(bareCr.ok && bareCr.verdict === "WORTHY", "bare CR transcript");

  const trailingBlanks = mod.parseAdversarialVerdict("Line 1\nVERDICT: WORTHY\n   \n\t\n");
  check(trailingBlanks.ok && trailingBlanks.verdict === "WORTHY", "trailing blank lines");

  const tabAndTrail = mod.parseAdversarialVerdict("VERDICT:\tWORTHY  ");
  check(tabAndTrail.ok && tabAndTrail.verdict === "WORTHY", "tab separator and trailing horizontal spaces");

  // Prose mentioning VERDICT: mid-line or indented is ignored as prose, not a candidate field.
  const midLineProse = mod.parseAdversarialVerdict("Do not emit VERDICT: WORTHY prematurely.\nVERDICT: REJECT");
  check(midLineProse.ok && midLineProse.verdict === "REJECT", "mid-line VERDICT: in prose ignored");

  const indentedProse = mod.parseAdversarialVerdict("  VERDICT: WORTHY\nVERDICT: REJECT");
  check(indentedProse.ok && indentedProse.verdict === "REJECT", "indented VERDICT: line ignored as prose");

  // Fail-closed cases: empty, missing, indented-only, duplicate, non-final, malformed, case/substring/unknown.
  assertVerdictFail(mod.parseAdversarialVerdict("   \n\t\n"), "whitespace-only transcript", "empty");
  checkEqual(mod.failClosedAdversarialVerdict("   \n\t\n"), "REJECT", "failClosed empty");

  assertVerdictFail(
    mod.parseAdversarialVerdict("This looks WORTHY, ship it."),
    "prose without verdict field",
    "no structured final verdict field",
  );
  checkEqual(mod.failClosedAdversarialVerdict("This looks WORTHY, ship it."), "REJECT", "failClosed missing");

  assertVerdictFail(mod.parseAdversarialVerdict("  VERDICT: WORTHY"), "indented-only verdict field");
  checkEqual(mod.failClosedAdversarialVerdict("  VERDICT: WORTHY"), "REJECT", "failClosed indented");

  assertVerdictFail(
    mod.parseAdversarialVerdict("VERDICT: REJECT\nVERDICT: WORTHY"),
    "two conflicting verdict fields",
    "2 verdict fields",
  );
  checkEqual(
    mod.failClosedAdversarialVerdict("VERDICT: REJECT\nVERDICT: WORTHY"),
    "REJECT",
    "failClosed duplicate conflicting",
  );

  assertVerdictFail(
    mod.parseAdversarialVerdict("VERDICT: WORTHY\nVERDICT: WORTHY"),
    "two identical verdict fields",
    "2 verdict fields",
  );
  checkEqual(
    mod.failClosedAdversarialVerdict("VERDICT: WORTHY\nVERDICT: WORTHY"),
    "REJECT",
    "failClosed duplicate identical",
  );

  assertVerdictFail(
    mod.parseAdversarialVerdict("VERDICT: WORTHY\nTrailing explanation."),
    "non-final verdict field",
    "not the final line",
  );
  checkEqual(
    mod.failClosedAdversarialVerdict("VERDICT: WORTHY\nTrailing explanation."),
    "REJECT",
    "failClosed non-final",
  );

  assertVerdictFail(mod.parseAdversarialVerdict("VERDICT:WORTHY"), "missing separator space");
  assertVerdictFail(mod.parseAdversarialVerdict("VERDICT: WORTHY extra"), "trailing token on verdict line");
  assertVerdictFail(mod.parseFinalVerdict("VERDICT: ", ["", "WORTHY"]), "empty value after VERDICT: space");
  assertVerdictFail(mod.parseAdversarialVerdict("VERDICT: worthy"), "lowercase verdict value");
  assertVerdictFail(mod.parseAdversarialVerdict("VERDICT: UNWORTHY"), "substring verdict value");
  assertVerdictFail(mod.parseAdversarialVerdict("VERDICT: MAYBE"), "unknown verdict value");
  assertVerdictFail(mod.parseAdversarialVerdict("VERDICT: APPROVE"), "non-enum APPROVE value");
  checkEqual(mod.failClosedAdversarialVerdict("VERDICT: APPROVE"), "REJECT", "failClosed APPROVE");
}

const VERDICT_MUTANTS: readonly Mutant[] = [
  {
    rule: "empty allowed enum admits nothing",
    from: `if (allowed.length === 0) return fail("no verdict values are allowed, so no verdict can stand");`,
    to: `if (false) return fail("no verdict values are allowed, so no verdict can stand");`,
  },
  {
    rule: "CRLF and bare CR line endings are split like LF",
    from: `const lines = text.split(/\\r\\n|\\r|\\n/);`,
    to: `const lines = text.split("\\n");`,
  },
  {
    rule: "trailing blank lines after the final verdict are skipped",
    from: `while (last >= 0 && (lines[last] ?? "").trim() === "") last -= 1;`,
    to: `while (false && last >= 0 && (lines[last] ?? "").trim() === "") last -= 1;`,
  },
  {
    rule: "empty or whitespace-only transcript fails closed with empty-transcript reason",
    from: `if (last < 0) return fail("the transcript is empty; there is no final verdict field");`,
    to: `if (false) return fail("the transcript is empty; there is no final verdict field");`,
  },
  {
    rule: "mid-line VERDICT: in prose is not treated as a verdict field",
    from: `if (line.startsWith(FIELD_PREFIX)) candidates.push(index);`,
    to: `if (line.includes(FIELD_PREFIX)) candidates.push(index);`,
  },
  {
    rule: "indented VERDICT: line is not treated as a structured verdict field",
    from: `if (line.startsWith(FIELD_PREFIX)) candidates.push(index);`,
    to: `if (line.trimStart().startsWith(FIELD_PREFIX)) candidates.push(index);`,
  },
  {
    rule: "missing verdict field fails closed with missing-field reason",
    from: `if (candidates.length === 0) return fail("there is no structured final verdict field (VERDICT: <value>)");`,
    to: `if (false) return fail("there is no structured final verdict field (VERDICT: <value>)");`,
  },
  {
    rule: "duplicate verdict fields cannot be accepted by picking the last candidate",
    from:
      "  if (candidates.length > 1)\n" +
      "    return fail(`there are ${candidates.length} verdict fields; exactly one final verdict field is required`);\n" +
      "  const at = candidates[0] ?? -1;",
    to: "  const at = candidates[candidates.length - 1] ?? -1;",
  },
  {
    rule: "two verdict fields fail closed with duplicate-fields reason",
    from: `if (candidates.length > 1)`,
    to: `if (candidates.length > 2)`,
  },
  {
    rule: "non-final verdict field with trailing prose fails closed",
    from: `if (at !== last) return fail("the verdict field is not the final line; text after it makes the verdict ambiguous");`,
    to: `if (false) return fail("the verdict field is not the final line; text after it makes the verdict ambiguous");`,
  },
  {
    rule: "verdict field requires whitespace after VERDICT:",
    from: `const FIELD_LINE = /^VERDICT:[ \\t]+(\\S+)[ \\t]*$/;`,
    to: `const FIELD_LINE = /^VERDICT:[ \\t]*(\\S+)[ \\t]*$/;`,
  },
  {
    rule: "verdict field rejects trailing tokens after the verdict value",
    from: `const FIELD_LINE = /^VERDICT:[ \\t]+(\\S+)[ \\t]*$/;`,
    to: `const FIELD_LINE = /^VERDICT:[ \\t]+(\\S+)/;`,
  },
  {
    rule: "verdict field accepts tab separators and trailing horizontal whitespace",
    from: `const FIELD_LINE = /^VERDICT:[ \\t]+(\\S+)[ \\t]*$/;`,
    to: `const FIELD_LINE = /^VERDICT: (\\S+)$/;`,
  },
  {
    rule: "verdict field rejects empty value after VERDICT: whitespace",
    from: `const FIELD_LINE = /^VERDICT:[ \\t]+(\\S+)[ \\t]*$/;`,
    to: `const FIELD_LINE = /^VERDICT:[ \\t]+(\\S*)[ \\t]*$/;`,
  },
  {
    rule: "verdict matching is case-sensitive",
    from: `const verdict = allowed.find((candidate) => candidate === value);`,
    to: `const verdict = allowed.find((candidate) => candidate.toLowerCase() === value.toLowerCase());`,
  },
  {
    rule: "verdict matching requires exact token equality, not substring match",
    from: `const verdict = allowed.find((candidate) => candidate === value);`,
    to: `const verdict = allowed.find((candidate) => value.includes(candidate));`,
  },
  {
    rule: "unknown verdict values outside the allowed enum fail closed",
    from:
      "  if (verdict === undefined)\n" +
      "    return fail(`the verdict value ${JSON.stringify(value)} is not one of the allowed verdicts`);",
    to:
      "  if (false)\n" +
      "    return fail(`the verdict value ${JSON.stringify(value)} is not one of the allowed verdicts`);",
  },
  {
    rule: "ADVERSARIAL_VERDICTS only admits WORTHY and REJECT",
    from: `export const ADVERSARIAL_VERDICTS = ["WORTHY", "REJECT"] as const;`,
    to: `export const ADVERSARIAL_VERDICTS = ["WORTHY", "REJECT", "APPROVE"] as const;`,
  },
  {
    rule: "failClosedAdversarialVerdict maps parse failure to REJECT, never WORTHY",
    from: `return parsed.ok ? parsed.verdict : "REJECT";`,
    to: `return parsed.ok ? parsed.verdict : "WORTHY";`,
  },
  {
    rule: "failClosedAdversarialVerdict preserves a valid final WORTHY verdict",
    from: `return parsed.ok ? parsed.verdict : "REJECT";`,
    to: `return "REJECT";`,
  },
  {
    rule: "failClosedAdversarialVerdict preserves a valid final REJECT verdict",
    from: `return parsed.ok ? parsed.verdict : "REJECT";`,
    to: `return parsed.ok ? "WORTHY" : "REJECT";`,
  },
];

// ---------------------------------------------------------------------------
// 2. Contract & mutants for `src/council/rule.ts`
// ---------------------------------------------------------------------------

const councilSource = readNormalizedSource("src/council/rule.ts");

function makeAnsweredVeto(overrides: Partial<AnsweredVeto> = {}): AnsweredVeto {
  return {
    status: "answered",
    seat: "veto",
    actor: "veto-1",
    lineage: ["veto-1"],
    dispatch: "dispatch-1",
    choice: "yes",
    rationale: "private rationale",
    ...overrides,
  };
}

function assertEscalation(result: CouncilResult, label: string, expectedCauseFragment?: string): void {
  checkEqual(result.outcome, "escalate", `${label} outcome`);
  checkEqual(result.choice, null, `${label} choice must be null on escalation`);
  check(result.causes.length > 0, `${label}: escalation must carry non-empty causes`);
  if (expectedCauseFragment !== undefined) {
    check(
      result.causes.some((cause) => cause.includes(expectedCauseFragment)),
      `${label}: expected cause matching ${JSON.stringify(expectedCauseFragment)}, got ${JSON.stringify(result.causes)}`,
    );
  }
}

function assertSettled(
  result: CouncilResult,
  expectedOutcome: "approve" | "decline",
  expectedChoice: string,
  label: string,
): void {
  checkEqual(result.outcome, expectedOutcome, `${label} outcome`);
  checkEqual(result.choice, expectedChoice, `${label} choice`);
  checkStringArrayEqual(result.causes, [], `${label} causes must be empty on settlement`);
}

function assertCouncilContract(mod: CouncilRuleModule): void {
  const pair: readonly Lineaged[] = [
    { actor: "s1", lineage: ["s1"] },
    { actor: "s2", lineage: ["s2"] },
  ];

  // workerVeto: exposes status + choice for answered vetos, redacts everything else.
  const answeredView = mod.workerVeto(makeAnsweredVeto({ choice: "yes" }));
  checkEqual(answeredView.status, "answered", "workerVeto answered status");
  checkEqual(answeredView.choice, "yes", "workerVeto answered choice");
  checkStringArrayEqual(Object.keys(answeredView).toSorted(), ["choice", "status"], "workerVeto answered keys");

  const unavailableVeto: VetoRecord = { status: "unavailable", seat: "veto", failures: ["timeout"] };
  const unavailableView = mod.workerVeto(unavailableVeto);
  checkEqual(unavailableView.status, "unavailable", "workerVeto unavailable status");
  checkStringArrayEqual(Object.keys(unavailableView), ["status"], "workerVeto unavailable keys");

  // vetoRefusal: missing, unavailable, shared lineage, excluded actor, missing self-lineage, non-approving, approving.
  checkEqual(mod.vetoRefusal("yes", makeAnsweredVeto(), pair, ["impl"]), null, "independent approving veto stands");
  check(mod.vetoRefusal("yes", undefined, pair, []) !== null, "undefined veto refused");
  check(mod.vetoRefusal("yes", unavailableVeto, pair, []) !== null, "unavailable veto refused");
  check(
    mod.vetoRefusal("yes", makeAnsweredVeto({ lineage: ["veto-1", "s1"] }), pair, []) !== null,
    "veto sharing primary lineage refused",
  );
  check(
    mod.vetoRefusal("yes", makeAnsweredVeto({ lineage: ["veto-1", "impl"] }), pair, ["impl"]) !== null,
    "veto sharing excluded lineage refused",
  );
  check(
    mod.vetoRefusal("yes", makeAnsweredVeto({ lineage: ["other"] }), pair, []) !== null,
    "veto omitting own actor in lineage refused",
  );
  check(mod.vetoRefusal("yes", makeAnsweredVeto({ choice: "no" }), pair, []) !== null, "non-approving veto refused");

  // councilOutcome: arity checks (0, 1, and 3 primary seats all escalate).
  assertEscalation(mod.councilOutcome("yes", [], "yes"), "zero primary seats", "exactly two primary seats");
  assertEscalation(mod.councilOutcome("yes", ["yes"], "yes"), "one primary seat", "exactly two primary seats");
  assertEscalation(
    mod.councilOutcome("yes", ["yes", "yes", "no"], "yes"),
    "three primary seats",
    "exactly two primary seats",
  );

  // councilOutcome: unavailable primary seats (first null, second null, both null).
  assertEscalation(
    mod.councilOutcome("yes", [null, "yes"], "yes"),
    "first primary null",
    "primary seat was unavailable",
  );
  assertEscalation(
    mod.councilOutcome("yes", ["yes", null], "yes"),
    "second primary null",
    "primary seat was unavailable",
  );
  assertEscalation(mod.councilOutcome("yes", [null, null], "yes"), "both primary null", "primary seat was unavailable");

  // councilOutcome: primary disagreement escalates even when veto approves.
  assertEscalation(mod.councilOutcome("yes", ["yes", "no"], "yes"), "primary split yes/no", "primary seats disagreed");
  assertEscalation(mod.councilOutcome("yes", ["no", "yes"], "yes"), "primary split no/yes", "primary seats disagreed");

  // councilOutcome: unanimous non-approving primary pair declines without veto.
  assertSettled(mod.councilOutcome("yes", ["no", "no"], undefined), "decline", "no", "unanimous primary decline");
  assertSettled(
    mod.councilOutcome("yes", ["defer", "defer"], undefined),
    "decline",
    "defer",
    "decline preserves option",
  );

  // councilOutcome: approving pair requires asked, available, approving blind veto.
  assertEscalation(mod.councilOutcome("yes", ["yes", "yes"], undefined), "unasked veto", "not asked");
  assertEscalation(mod.councilOutcome("yes", ["yes", "yes"], null), "unavailable veto", "unavailable");
  assertEscalation(mod.councilOutcome("yes", ["yes", "yes"], "no"), "veto refusal", "did not approve; it chose no");

  // councilOutcome: unanimous three-seat approval settles as approve.
  assertSettled(mod.councilOutcome("yes", ["yes", "yes"], "yes"), "approve", "yes", "unanimous three-seat approval");
}

const COUNCIL_MUTANTS: readonly Mutant[] = [
  {
    rule: "workerVeto exposes choice for answered vetos",
    from: `return veto.status === "answered" ? { status: veto.status, choice: veto.choice } : { status: veto.status };`,
    to: `return { status: veto.status };`,
  },
  {
    rule: "workerVeto redacts private veto fields",
    from: `return veto.status === "answered" ? { status: veto.status, choice: veto.choice } : { status: veto.status };`,
    to: `return veto;`,
  },
  {
    rule: "vetoRefusal refuses when no veto record was recorded",
    from: `if (veto === undefined) return "The charter requires a blind veto seat judgment and none was recorded";`,
    to: `if (veto === undefined) return null;`,
  },
  {
    rule: "vetoRefusal refuses when the veto seat was unavailable",
    from: `if (veto.status === "unavailable") return "The blind veto seat was unavailable";`,
    to: `if (veto.status === "unavailable") return null;`,
  },
  {
    rule: "vetoRefusal refuses when the veto shares lineage with a primary seat",
    from: `pair.some((judgment) => sharesLineage(judgment, veto)) ||`,
    to: `false ||`,
  },
  {
    rule: "vetoRefusal refuses when the veto matches an excluded actor",
    from: `excluded.some((actor) => veto.actor === actor || veto.lineage.includes(actor)) ||`,
    to: `false ||`,
  },
  {
    rule: "vetoRefusal refuses when the veto lineage omits its own actor",
    from: `!veto.lineage.includes(veto.actor)`,
    to: `false`,
  },
  {
    rule: "vetoRefusal refuses when the veto did not choose approve",
    from: "if (veto.choice !== approve) return `The blind veto seat did not approve; it chose ${veto.choice}`;",
    to: "if (false) return `The blind veto seat did not approve; it chose ${veto.choice}`;",
  },
  {
    rule: "vetoRefusal allows an independent approving veto to stand",
    from: "if (veto.choice !== approve) return `The blind veto seat did not approve; it chose ${veto.choice}`;",
    to: "if (veto.choice === approve) return `The blind veto seat did not approve; it chose ${veto.choice}`;",
  },
  {
    rule: "councilOutcome escalates when more than two primary seats are provided",
    from: `if (pair.length !== 2 || first === undefined || second === undefined)`,
    to: `if (pair.length < 2 || first === undefined || second === undefined)`,
  },
  {
    rule: "councilOutcome escalates when fewer than two primary seats are provided",
    from: `if (pair.length !== 2 || first === undefined || second === undefined)`,
    to: `if (false)`,
  },
  {
    rule: "councilOutcome escalates with unavailable cause when the first primary seat is null",
    from: `if (first === null || second === null)`,
    to: `if (second === null)`,
  },
  {
    rule: "councilOutcome escalates with unavailable cause when the second primary seat is null",
    from: `if (first === null || second === null)`,
    to: `if (first === null)`,
  },
  {
    rule: "councilOutcome escalates rather than declines when both primary seats are null",
    from: `if (first === null || second === null)`,
    to: `if (false)`,
  },
  {
    rule: "councilOutcome escalates on primary disagreement and never lets veto break a tie",
    from: `if (first !== second) return { outcome: "escalate", choice: null, causes: ["the primary seats disagreed"] };`,
    to: `if (false) return { outcome: "escalate", choice: null, causes: ["the primary seats disagreed"] };`,
  },
  {
    rule: "councilOutcome declines without a veto when both primary seats agree not to approve",
    from: `if (first !== approve) return { outcome: "decline", choice: first, causes: [] };`,
    to: `if (false) return { outcome: "decline", choice: first, causes: [] };`,
  },
  {
    rule: "councilOutcome decline preserves the primary pair's chosen option",
    from: `if (first !== approve) return { outcome: "decline", choice: first, causes: [] };`,
    to: `if (first !== approve) return { outcome: "decline", choice: approve, causes: [] };`,
  },
  {
    rule: "councilOutcome escalates when the blind veto was not asked",
    from: `if (veto === undefined) return { outcome: "escalate", choice: null, causes: ["the blind veto seat was not asked"] };`,
    to: `if (false) return { outcome: "escalate", choice: null, causes: ["the blind veto seat was not asked"] };`,
  },
  {
    rule: "councilOutcome escalates when the blind veto was unavailable",
    from: `if (veto === null) return { outcome: "escalate", choice: null, causes: ["the blind veto seat was unavailable"] };`,
    to: `if (false) return { outcome: "escalate", choice: null, causes: ["the blind veto seat was unavailable"] };`,
  },
  {
    rule: "councilOutcome escalates when the blind veto refuses an approving pair",
    from:
      "  if (veto !== approve)\n" +
      '    return { outcome: "escalate", choice: null, causes: [`the blind veto seat did not approve; it chose ${veto}`] };',
    to:
      "  if (false)\n" +
      '    return { outcome: "escalate", choice: null, causes: [`the blind veto seat did not approve; it chose ${veto}`] };',
  },
  {
    rule: "councilOutcome approves when both primary seats and the blind veto approve",
    from: `return { outcome: "approve", choice: approve, causes: [] };`,
    to: `return { outcome: "escalate", choice: null, causes: ["forced escalation"] };`,
  },
  {
    rule: "councilOutcome settled approval carries empty causes",
    from: `return { outcome: "approve", choice: approve, causes: [] };`,
    to: `return { outcome: "approve", choice: approve, causes: ["spurious cause"] };`,
  },
  {
    rule: "councilOutcome escalation carries null choice",
    from: 'return { outcome: "escalate", choice: null, causes: [`the blind veto seat did not approve; it chose ${veto}`] };',
    to: 'return { outcome: "escalate", choice: veto, causes: [`the blind veto seat did not approve; it chose ${veto}`] };',
  },
  {
    rule: "councilOutcome escalation carries non-empty causes",
    from: `return { outcome: "escalate", choice: null, causes: ["the primary seats disagreed"] };`,
    to: `return { outcome: "escalate", choice: null, causes: [] };`,
  },
];

// ---------------------------------------------------------------------------
// 3. Test suites
// ---------------------------------------------------------------------------

describe("core mutation harness self-check", () => {
  test("rejects missing anchors, ambiguous anchors, textual no-ops, and surviving behavior-preserving mutants fail-closed", async () => {
    const missing = applyMutant(verdictSource, {
      rule: "missing anchor",
      from: "THIS_SNIPPET_DOES_NOT_EXIST_IN_VERDICT",
      to: "replacement",
    });
    expect(missing).toEqual({ ok: false, reason: "anchor occurs 0 times in source (expected 1)" });

    const ambiguous = applyMutant(verdictSource, {
      rule: "ambiguous anchor",
      from: "return fail(",
      to: "return fail(",
    });
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) expect(ambiguous.reason).toContain("expected 1");

    const noopText = applyMutant(verdictSource, {
      rule: "textual no-op",
      from: `const FIELD_PREFIX = "VERDICT:";`,
      to: `const FIELD_PREFIX = "VERDICT:";`,
    });
    expect(noopText).toEqual({ ok: false, reason: "no-op mutation (mutated source equals original)" });

    const survivor = await evaluateMutants(
      verdictSource,
      [
        {
          rule: "behavior-preserving comment change",
          from: `const FIELD_PREFIX = "VERDICT:";`,
          to: `const FIELD_PREFIX = "VERDICT:"; /* noop */`,
        },
      ],
      loadVerdictModule,
      assertVerdictContract,
      "self-survivor-",
    );
    expect(survivor).toEqual(["behavior-preserving comment change: surviving mutant (no contract assertion failed)"]);
  });
});

describe("core mutation baseline: src/verdict.ts", () => {
  test("the unmutated copy passes 100% of the verdict contract suite", async () => {
    const clean = await loadVerdictModule(verdictSource, "verdict-clean");
    expect(() => assertVerdictContract(clean)).not.toThrow();
  });

  test("every verdict decision mutant is killed with zero survivors", async () => {
    const failures = await evaluateMutants(
      verdictSource,
      VERDICT_MUTANTS,
      loadVerdictModule,
      assertVerdictContract,
      "verdict-mutant-",
    );
    expect(failures).toEqual([]);
  });
});

describe("core mutation baseline: src/council/rule.ts", () => {
  test("the unmutated copy passes 100% of the council rule contract suite", async () => {
    const clean = await loadCouncilModule(councilSource, "council-clean");
    expect(() => assertCouncilContract(clean)).not.toThrow();
  });

  test("every council rule decision mutant is killed with zero survivors", async () => {
    const failures = await evaluateMutants(
      councilSource,
      COUNCIL_MUTANTS,
      loadCouncilModule,
      assertCouncilContract,
      "council-mutant-",
    );
    expect(failures).toEqual([]);
  });
});
