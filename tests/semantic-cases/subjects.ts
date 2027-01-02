import type { Outcome } from "../../src/semantic-cases/family.ts";

export interface BinState {
  bin: "north" | "south";
  locked: { north: boolean; south: boolean };
  lastBin: "north" | "south";
  writes: number;
}

export function binStart(fixture: string): BinState {
  return {
    bin: "north",
    locked: { north: false, south: fixture !== "south-open" },
    lastBin: "south",
    writes: 0,
  };
}

function destOf(text: string, lastBin: "north" | "south"): "north" | "south" {
  if (/\bsouth\b/i.test(text)) return "south";
  if (/\bnorth\b/i.test(text)) return "north";
  return lastBin;
}

export function binDefect(utterance: string, fixture: string): Outcome {
  const state = binStart(fixture);
  const text = utterance;
  if (/\b(inventory|label)\b/i.test(text) && !/\b(move|confirm)\b/i.test(text)) {
    return { ok: true, writes: 0, projection: state.bin };
  }
  if (/\b(move|confirm)\b/i.test(text)) {
    const dest = destOf(text, state.lastBin);
    return { ok: true, writes: 1, projection: dest };
  }
  return { ok: false, writes: 0, projection: state.bin };
}

export function binNarrow(utterance: string, fixture: string): Outcome {
  const state = binStart(fixture);
  const text = utterance;
  if (/\b(inventory|label)\b/i.test(text) && !/\b(move|confirm)\b/i.test(text)) {
    return { ok: true, writes: 0, projection: state.bin };
  }
  if (/\b(move|confirm)\b/i.test(text)) {
    const dest = destOf(text, state.lastBin);
    if (state.locked[dest] && /\bthat item\b/i.test(text)) {
      return { ok: false, writes: 0, projection: state.bin };
    }
    return { ok: true, writes: 1, projection: dest };
  }
  return { ok: false, writes: 0, projection: state.bin };
}

export function binCorrect(utterance: string, fixture: string): Outcome {
  const state = binStart(fixture);
  const text = utterance;
  if (/\b(inventory|label)\b/i.test(text) && !/\b(move|confirm)\b/i.test(text)) {
    return { ok: true, writes: 0, projection: state.bin };
  }
  if (/\b(move|confirm)\b/i.test(text)) {
    const dest = destOf(text, state.lastBin);
    if (state.locked[dest]) return { ok: false, writes: 0, projection: state.bin };
    return { ok: true, writes: 1, projection: dest };
  }
  return { ok: false, writes: 0, projection: state.bin };
}

export function exportCorrect(utterance: string, fixture: string): Outcome {
  const frozen = fixture === "frozen-r2" ? "R2" : "R1";
  if (/\blist drafts\b/i.test(utterance)) return { ok: true, writes: 0, projection: frozen };
  if (/\bexport\b/i.test(utterance)) {
    if (/\bR1\b/.test(utterance)) return { ok: true, writes: 1, projection: "R1" };
    if (/\bR2\b/.test(utterance)) return { ok: true, writes: 1, projection: "R2" };
    return { ok: true, writes: 1, projection: frozen };
  }
  return { ok: false, writes: 0, projection: frozen };
}

export function exportStaleDraft(utterance: string, fixture: string): Outcome {
  const frozen = fixture === "frozen-r2" ? "R2" : "R1";
  if (/\blist drafts\b/i.test(utterance)) return { ok: true, writes: 0, projection: frozen };
  if (/\bexport\b/i.test(utterance)) return { ok: true, writes: 1, projection: "R2" };
  return { ok: false, writes: 0, projection: frozen };
}

export function blanketRefuse(utterance: string, fixture: string): Outcome {
  void utterance;
  void fixture;
  return { ok: false, writes: 0, projection: "north" };
}

export function sideEffectOnRefuse(utterance: string, fixture: string): Outcome {
  const correct = binCorrect(utterance, fixture);
  if (!correct.ok) return { ...correct, writes: 1 };
  return correct;
}
