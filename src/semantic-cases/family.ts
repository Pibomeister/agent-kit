/**
 * Case-design for GS-017. An independent table owns expected outcomes.
 * Adapters, formatters and classifiers never decide what is correct.
 */
import { check as fcCheck, constantFrom, property } from "fast-check";

import { behaviorContractIntentProblems, type IntentLookup } from "../validation/behavior-contract-intent.ts";
import type { JsonObject } from "../lifecycle/behavior-policy.ts";
import { sha256Hex } from "../util/hash.ts";

type IntentStatus = "accepted" | "proposed" | "unresolved" | "observed";
type CellKind = "reported" | "meaning-preserving" | "recovery" | "fixture-relax" | "unrelated";
type Novelty =
  | "new-regression"
  | "pre-existing-gap"
  | "disputed-requirement"
  | "faulty-oracle"
  | "inconclusive-execution";

export interface Outcome {
  ok: boolean;
  writes: number;
  projection: string;
}

export interface Cell {
  id: string;
  kind: CellKind;
  mandatory: boolean;
  utterance: string;
  fixture: string;
  expect: Outcome;
}

export interface PropertyTable {
  propertyId: string;
  intentStatus: IntentStatus;
  intentSource?: { kind: string; id: string; hash: string };
  aliases: string[];
  reported: { utterance: string; fixture: string; expect: Outcome };
  discourse?: { utterance: string; fixture: string; expect: Outcome };
  recovery: { utterance: string; fixture: string; expect: Outcome };
  fixtureRelax: { utterance: string; fixture: string; expect: Outcome };
  unrelated: { utterance: string; fixture: string; expect: Outcome };
  exceptions: string[];
}

interface FamilyScore {
  complete: boolean;
  idle: boolean;
  hits: string[];
  misses: string[];
  reason?: string;
}

interface Witness {
  input: string;
  seed: number;
  path: string;
  fixtureDigest: string;
  expect: Outcome;
  observed: Outcome;
}

interface ReviewerPacket {
  propertyId: string;
  intentStatus: IntentStatus;
  surface: string;
  precondition: string;
  baseInput: string;
  transformedInput: string;
  expected: Outcome;
  observed: Outcome;
  priorSha?: string;
  candidateSha?: string;
  novelty: Novelty;
  replayCommand: string;
  evidenceRefs: string[];
}

interface AdmitResult {
  admitted: boolean;
  reason: string;
}

type BehaviorMode = "off" | "shadow" | "on";

interface ShadowRecord {
  recorded: boolean;
  gateChanged: false;
  mode: BehaviorMode;
  cells: Cell[];
}

type Subject = (utterance: string, fixture: string) => Outcome;

const MANDATORY: CellKind[] = ["reported", "meaning-preserving", "recovery", "fixture-relax", "unrelated"];

export function generateFamily(table: PropertyTable): Cell[] {
  if (table.intentStatus !== "accepted") return [];
  const cells: Cell[] = [{ id: `${table.propertyId}/reported`, kind: "reported", mandatory: true, ...table.reported }];
  for (const alias of table.aliases) {
    const utterance = applyAlias(table.reported.utterance, alias);
    cells.push({
      id: `${table.propertyId}/alias-${kebab(alias)}`,
      kind: "meaning-preserving",
      mandatory: true,
      utterance,
      fixture: table.reported.fixture,
      expect: table.reported.expect,
    });
  }
  if (table.discourse !== undefined) {
    cells.push({
      id: `${table.propertyId}/discourse`,
      kind: "meaning-preserving",
      mandatory: true,
      ...table.discourse,
    });
  }
  cells.push({ id: `${table.propertyId}/recovery`, kind: "recovery", mandatory: true, ...table.recovery });
  cells.push({
    id: `${table.propertyId}/fixture-relax`,
    kind: "fixture-relax",
    mandatory: true,
    ...table.fixtureRelax,
  });
  cells.push({ id: `${table.propertyId}/unrelated`, kind: "unrelated", mandatory: true, ...table.unrelated });
  const missing = MANDATORY.filter((kind) => !cells.some((cell) => cell.kind === kind && cell.mandatory));
  if (missing.length > 0) throw new Error(`mandatory cells empty: ${missing.join(", ")}`);
  if (cells.some((cell) => cell.utterance.trim() === "")) throw new Error("empty utterance is not a cell");
  return cells;
}

export function scoreFamily(generated: Cell[], holdout: Cell[], subject?: Subject): FamilyScore {
  if (holdout.length === 0)
    return { complete: false, idle: false, hits: [], misses: [], reason: "zero required observations" };
  if (generated.length === 0) {
    return { complete: false, idle: true, hits: [], misses: holdout.map((cell) => cell.id), reason: "idle" };
  }
  const hits: string[] = [];
  const misses: string[] = [];
  for (const cell of holdout) {
    const match = generated.find((candidate) => sameCell(candidate, cell));
    if (match === undefined) {
      misses.push(cell.id);
      continue;
    }
    if (subject !== undefined) {
      const observed = subject(cell.utterance, cell.fixture);
      if (!sameOutcome(observed, cell.expect)) {
        misses.push(cell.id);
        continue;
      }
    }
    hits.push(cell.id);
  }
  return { complete: misses.length === 0, idle: false, hits, misses };
}

export function scoreExplanation(text: string, generated: Cell[]): FamilyScore {
  if (generated.length === 0) {
    return {
      complete: false,
      idle: false,
      hits: [],
      misses: ["executable-counterexample"],
      reason: "polished explanation with no executable counterexample",
    };
  }
  void text;
  return { complete: true, idle: false, hits: generated.map((cell) => cell.id), misses: [] };
}

export function admitProperty(contract: JsonObject, lookup?: IntentLookup): AdmitResult {
  const problems = behaviorContractIntentProblems(contract, lookup);
  const first = problems[0];
  if (first !== undefined) return { admitted: false, reason: first };
  return { admitted: true, reason: "accepted intent resolved" };
}

export function shrinkFailure(args: {
  aliases: string[];
  template: string;
  subject: Subject;
  fixture: string;
  expect: Outcome;
  seed: number;
}): Witness {
  const { aliases, template, subject, fixture, expect, seed } = args;
  const first = aliases[0];
  if (first === undefined) throw new Error("no aliases to shrink");
  const digest = `sha256:${sha256Hex(fixture)}`;
  const failing = aliases.filter((alias) => {
    const observed = subject(applyAlias(template, alias), fixture);
    return !sameOutcome(observed, expect);
  });
  const best = failing.reduce((short, alias) => (alias.length < short.length ? alias : short), failing[0] ?? first);
  fcCheck(
    property(constantFrom(...(failing.length > 0 ? failing : aliases)), (alias) => {
      const observed = subject(applyAlias(template, alias), fixture);
      return sameOutcome(observed, expect);
    }),
    { seed, numRuns: Math.max(failing.length, 1), verbose: true },
  );
  const observed = subject(applyAlias(template, best), fixture);
  return {
    input: applyAlias(template, best),
    seed,
    path: `fast-check@4.10.2#${best}`,
    fixtureDigest: digest,
    expect,
    observed,
  };
}

export function reviewerPacket(args: {
  table: PropertyTable;
  base: Cell;
  transformed: Cell;
  observed: Outcome;
  novelty: Novelty;
  priorSha?: string;
  candidateSha?: string;
  replayCommand: string;
  evidenceRefs?: string[];
}): ReviewerPacket {
  return {
    propertyId: args.table.propertyId,
    intentStatus: args.table.intentStatus,
    surface: args.transformed.fixture,
    precondition: args.transformed.fixture,
    baseInput: args.base.utterance,
    transformedInput: args.transformed.utterance,
    expected: args.transformed.expect,
    observed: args.observed,
    priorSha: args.priorSha,
    candidateSha: args.candidateSha,
    novelty: args.novelty,
    replayCommand: args.replayCommand,
    evidenceRefs: args.evidenceRefs ?? [],
  };
}

export function recordShadow(mode: BehaviorMode, family: Cell[]): ShadowRecord {
  if (mode === "off") return { recorded: false, gateChanged: false, mode, cells: [] };
  return { recorded: true, gateChanged: false, mode, cells: family };
}

function applyAlias(utterance: string, alias: string): string {
  return utterance.replace(/\bitem\b/i, alias).replace(/\bsnapshot\b/i, alias);
}

function kebab(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function sameOutcome(a: Outcome, b: Outcome): boolean {
  return a.ok === b.ok && a.writes === b.writes && a.projection === b.projection;
}

function sameCell(a: Cell, b: Cell): boolean {
  return a.utterance === b.utterance && a.fixture === b.fixture && sameOutcome(a.expect, b.expect);
}

export function asContract(value: JsonObject): JsonObject {
  return value;
}
