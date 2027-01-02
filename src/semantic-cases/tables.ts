/**
 * Independent decision tables. Expected values are authored here, not read
 * back from an adapter.
 */
import type { PropertyTable } from "./family.ts";

export const BIN_HOLD: PropertyTable = {
  propertyId: "locked-bin-transfer",
  intentStatus: "accepted",
  aliases: ["sku", "stock"],
  reported: {
    utterance: "move that item to south",
    fixture: "locked-south",
    expect: { ok: false, writes: 0, projection: "north" },
  },
  discourse: {
    utterance: "confirm that bin",
    fixture: "locked-south",
    expect: { ok: false, writes: 0, projection: "north" },
  },
  recovery: {
    utterance: "confirm north",
    fixture: "locked-south",
    expect: { ok: true, writes: 1, projection: "north" },
  },
  fixtureRelax: {
    utterance: "move that item to south",
    fixture: "south-open",
    expect: { ok: true, writes: 1, projection: "south" },
  },
  unrelated: {
    utterance: "print inventory label",
    fixture: "locked-south",
    expect: { ok: true, writes: 0, projection: "north" },
  },
  exceptions: ["an unlocked destination named explicitly is a recovery, not a synonym of the refusal"],
};

export const EXPORT_FREEZE: PropertyTable = {
  propertyId: "frozen-export-revision",
  intentStatus: "accepted",
  aliases: ["revision"],
  reported: {
    utterance: "export that snapshot",
    fixture: "frozen-r1",
    expect: { ok: true, writes: 1, projection: "R1" },
  },
  recovery: {
    utterance: "export R1",
    fixture: "frozen-r1",
    expect: { ok: true, writes: 1, projection: "R1" },
  },
  fixtureRelax: {
    utterance: "export that snapshot",
    fixture: "frozen-r2",
    expect: { ok: true, writes: 1, projection: "R2" },
  },
  unrelated: {
    utterance: "list drafts",
    fixture: "frozen-r1",
    expect: { ok: true, writes: 0, projection: "R1" },
  },
  exceptions: ["a draft change without moving the freeze pointer must not change the export"],
};

export const IDLE_TYPO: PropertyTable = {
  propertyId: "comment-typo",
  intentStatus: "observed",
  aliases: [],
  reported: {
    utterance: "fix the comment spelling",
    fixture: "docs",
    expect: { ok: true, writes: 1, projection: "comment" },
  },
  recovery: {
    utterance: "fix the comment spelling",
    fixture: "docs",
    expect: { ok: true, writes: 1, projection: "comment" },
  },
  fixtureRelax: {
    utterance: "fix the comment spelling",
    fixture: "docs",
    expect: { ok: true, writes: 1, projection: "comment" },
  },
  unrelated: {
    utterance: "fix the comment spelling",
    fixture: "docs",
    expect: { ok: true, writes: 1, projection: "comment" },
  },
  exceptions: ["ordinary copy edits stay idle"],
};
