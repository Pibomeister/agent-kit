import { describe, expect, test } from "bun:test";

import { assertDecisionInvariants, decide, fold } from "../../src/review/converge.ts";
import {
  DEFAULT_POLICY,
  type ApprovedDecision,
  type BlockedCouncilDecision,
  type BlockedOtherDecision,
  type CouncilCard,
  type DecideContext,
  type Decision,
  type IncompleteDecision,
  type UncheckedDecision,
} from "../../src/review/types.ts";
import { head, Script } from "./script.ts";

type Expect<T extends true> = T;
type Not<T extends boolean> = T extends true ? false : true;
type Assignable<From, To> = [From] extends [To] ? true : false;

const SAMPLE_CARD: CouncilCard = {
  id: "f1",
  row: "F1",
  theme: null,
  question: "Does this pull request owe the fix?",
  options: ["follow-up", "fix"],
  approve: "follow-up",
};

function baseApproved(overrides: Partial<UncheckedDecision> = {}): UncheckedDecision {
  return {
    verdict: "approved",
    action: "none",
    reasons: [],
    scope: 1,
    round: 1,
    cap: 3,
    covered_head: head(1),
    blocking: [],
    escalate: [],
    cards: [],
    followups_needed: [],
    seats: ["a"],
    ...overrides,
  };
}

function baseBlocked(overrides: Partial<UncheckedDecision> = {}): UncheckedDecision {
  return {
    verdict: "blocked",
    action: "fix",
    reasons: ["F1 blocks"],
    scope: 1,
    round: 1,
    cap: 3,
    covered_head: head(1),
    blocking: ["F1"],
    escalate: [],
    cards: [],
    followups_needed: [],
    seats: ["a"],
    ...overrides,
  };
}

function baseIncomplete(overrides: Partial<UncheckedDecision> = {}): UncheckedDecision {
  return {
    verdict: "incomplete",
    action: "review-round",
    reasons: ["no review round has closed"],
    scope: 1,
    round: 0,
    cap: 3,
    covered_head: null,
    blocking: [],
    escalate: [],
    cards: [],
    followups_needed: [],
    seats: [],
    ...overrides,
  };
}

describe("review Decision discriminated union", () => {
  test("type system accepts valid variants and rejects illegal decision combinations", () => {
    const typeChecks: [
      Expect<Assignable<ApprovedDecision, Decision>>,
      Expect<Assignable<BlockedCouncilDecision, Decision>>,
      Expect<Assignable<BlockedOtherDecision, Decision>>,
      Expect<Assignable<IncompleteDecision, Decision>>,
      Expect<Not<Assignable<Omit<ApprovedDecision, "action"> & { action: "fix" }, Decision>>>,
      Expect<Not<Assignable<Omit<ApprovedDecision, "covered_head"> & { covered_head: null }, Decision>>>,
      Expect<Not<Assignable<Omit<ApprovedDecision, "blocking"> & { blocking: [string] }, Decision>>>,
      Expect<Not<Assignable<Omit<ApprovedDecision, "escalate"> & { escalate: [string] }, Decision>>>,
      Expect<Not<Assignable<Omit<ApprovedDecision, "cards"> & { cards: [CouncilCard] }, Decision>>>,
      Expect<Not<Assignable<Omit<ApprovedDecision, "followups_needed"> & { followups_needed: [string] }, Decision>>>,
      Expect<Not<Assignable<Omit<ApprovedDecision, "reasons"> & { reasons: [string] }, Decision>>>,
      Expect<Not<Assignable<Omit<ApprovedDecision, "seats"> & { seats: [] }, Decision>>>,
      Expect<Not<Assignable<Omit<BlockedOtherDecision, "action"> & { action: "none" }, Decision>>>,
      Expect<Not<Assignable<Omit<BlockedOtherDecision, "action"> & { action: "file-follow-ups" }, Decision>>>,
      Expect<Not<Assignable<Omit<BlockedOtherDecision, "action"> & { action: "supply-evidence" }, Decision>>>,
      Expect<Not<Assignable<Omit<BlockedOtherDecision, "blocking"> & { blocking: [] }, Decision>>>,
      Expect<Not<Assignable<Omit<BlockedOtherDecision, "reasons"> & { reasons: [] }, Decision>>>,
      Expect<Not<Assignable<Omit<BlockedOtherDecision, "cards"> & { cards: [CouncilCard] }, Decision>>>,
      Expect<Not<Assignable<Omit<BlockedCouncilDecision, "cards"> & { cards: [] }, Decision>>>,
      Expect<Not<Assignable<Omit<BlockedCouncilDecision, "covered_head"> & { covered_head: null }, Decision>>>,
      Expect<Not<Assignable<Omit<BlockedCouncilDecision, "escalate"> & { escalate: [] }, Decision>>>,
      Expect<Not<Assignable<Omit<IncompleteDecision, "action"> & { action: "none" }, Decision>>>,
      Expect<Not<Assignable<Omit<IncompleteDecision, "action"> & { action: "fix" }, Decision>>>,
      Expect<Not<Assignable<Omit<IncompleteDecision, "action"> & { action: "council" }, Decision>>>,
      Expect<Not<Assignable<Omit<IncompleteDecision, "action"> & { action: "bounded-closure" }, Decision>>>,
      Expect<Not<Assignable<Omit<IncompleteDecision, "blocking"> & { blocking: [string] }, Decision>>>,
      Expect<Not<Assignable<Omit<IncompleteDecision, "cards"> & { cards: [CouncilCard] }, Decision>>>,
      Expect<Not<Assignable<Omit<IncompleteDecision, "reasons"> & { reasons: [] }, Decision>>>,
    ] = [
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
    ];

    expect(typeChecks.every(Boolean)).toBe(true);
  });

  test("decide returns narrowed discriminated decisions across approved, blocked, council, and incomplete states", () => {
    const clean = new Script();
    clean.open(1).verdict().close();
    const approved = clean.decide(1);
    expect(approved.verdict).toBe("approved");
    if (approved.verdict === "approved") {
      const coveredHead: string = approved.covered_head;
      const action: "none" = approved.action;
      const firstSeat: string = approved.seats[0];
      const emptyBlockers: [] = approved.blocking;
      const emptyCards: [] = approved.cards;
      const emptyFollowups: [] = approved.followups_needed;
      expect(coveredHead).toBe(head(1));
      expect(action).toBe("none");
      expect(firstSeat).toBe("a");
      expect(emptyBlockers).toEqual([]);
      expect(emptyCards).toEqual([]);
      expect(emptyFollowups).toEqual([]);
    }

    const withFinding = new Script();
    withFinding.open(1).verdict();
    const id = withFinding.finding();
    withFinding.repro(id, 1, 0).close();
    const blocked = withFinding.decide(1);
    expect(blocked.verdict).toBe("blocked");
    if (blocked.verdict === "blocked") {
      const firstBlocker: string = blocked.blocking[0];
      expect(firstBlocker).toBe(id);
    }

    withFinding.fixed(id).open(2).verdict().repro(id, 1, 0).close();
    withFinding.fixed(id).open(3).verdict().repro(id, 1, 0).close();
    const council = withFinding.decide(3);
    expect(council.verdict).toBe("blocked");
    if (council.verdict === "blocked" && council.action === "council") {
      const firstCard: CouncilCard = council.cards[0];
      const coveredHead: string = council.covered_head;
      expect(firstCard.row).toBe(id);
      expect(coveredHead).toBe(head(3));
    }

    const empty = new Script();
    const incomplete = empty.decide(1);
    expect(incomplete.verdict).toBe("incomplete");
    if (incomplete.verdict === "incomplete") {
      const emptyBlockers: [] = incomplete.blocking;
      const firstReason: string = incomplete.reasons[0];
      expect(emptyBlockers).toEqual([]);
      expect(firstReason).toContain("no review round");
    }
  });

  test.each<[string, UncheckedDecision]>([
    ["approved with non-none action", baseApproved({ action: "fix" })],
    ["approved with null covered_head", baseApproved({ covered_head: null })],
    ["approved with empty covered_head", baseApproved({ covered_head: "" })],
    ["approved with blocking rows", baseApproved({ blocking: ["F1"] })],
    ["approved with escalated rows", baseApproved({ escalate: ["F1"] })],
    ["approved with council cards", baseApproved({ cards: [SAMPLE_CARD] })],
    ["approved with followups_needed", baseApproved({ followups_needed: ["F1"] })],
    ["approved with reasons", baseApproved({ reasons: ["unexpected"] })],
    ["approved with zero seats", baseApproved({ seats: [] })],
    ["blocked with action none", baseBlocked({ action: "none" })],
    ["blocked with incomplete-only action", baseBlocked({ action: "file-follow-ups" })],
    ["blocked with empty reasons", baseBlocked({ reasons: [] })],
    ["blocked with empty blocking", baseBlocked({ blocking: [] })],
    ["blocked non-council with cards", baseBlocked({ action: "fix", cards: [SAMPLE_CARD] })],
    ["blocked council with empty cards", baseBlocked({ action: "council", escalate: ["F1"], cards: [] })],
    [
      "blocked council with null covered_head",
      baseBlocked({ action: "council", covered_head: null, escalate: ["F1"], cards: [SAMPLE_CARD] }),
    ],
    [
      "blocked council with empty covered_head",
      baseBlocked({ action: "council", covered_head: "", escalate: ["F1"], cards: [SAMPLE_CARD] }),
    ],
    ["blocked council with empty escalate", baseBlocked({ action: "council", escalate: [], cards: [SAMPLE_CARD] })],
    ["blocked with unknown runtime action", baseBlocked({ action: "bypass" })],
    ["blocked with empty runtime action", baseBlocked({ action: "" })],
    ["incomplete with action none", baseIncomplete({ action: "none" })],
    ["incomplete with blocked-only action", baseIncomplete({ action: "fix" })],
    ["incomplete with unknown runtime action", baseIncomplete({ action: "bypass" })],
    ["incomplete with empty runtime action", baseIncomplete({ action: "" })],
    ["incomplete with empty reasons", baseIncomplete({ reasons: [] })],
    ["incomplete with blocking rows", baseIncomplete({ blocking: ["F1"] })],
    ["incomplete with escalated rows", baseIncomplete({ escalate: ["F1"] })],
    ["incomplete with cards", baseIncomplete({ cards: [SAMPLE_CARD] })],
    ["unknown runtime verdict 'approve'", baseIncomplete({ verdict: "approve" })],
    ["unknown runtime verdict empty string", baseIncomplete({ verdict: "" })],
    ["unknown runtime verdict 'unknown'", baseIncomplete({ verdict: "unknown" })],
  ])("assertDecisionInvariants rejects %s", (_label, candidate) => {
    expect(() => assertDecisionInvariants(candidate)).toThrow("decision invariant violated");
  });

  test("assertDecisionInvariants rejects an approved decision when ledger/context preconditions fail", () => {
    const clean = new Script();
    clean.open(1).verdict().close();
    const validContext: DecideContext = {
      head: head(1),
      seats_required: 1,
      evidence_missing: [],
      integrity_failures: [],
    };
    const validDecision = decide(clean.events, DEFAULT_POLICY, validContext);
    const cleanState = fold(clean.events, DEFAULT_POLICY);
    expect(() => assertDecisionInvariants(validDecision, cleanState, DEFAULT_POLICY, validContext)).not.toThrow();

    expect(() =>
      assertDecisionInvariants(validDecision, cleanState, DEFAULT_POLICY, {
        ...validContext,
        head: head(2),
      }),
    ).toThrow("approved for an uncovered head");

    expect(() =>
      assertDecisionInvariants(validDecision, cleanState, DEFAULT_POLICY, {
        ...validContext,
        evidence_missing: ["unit-tests"],
      }),
    ).toThrow("approved with missing evidence");

    expect(() =>
      assertDecisionInvariants(validDecision, cleanState, DEFAULT_POLICY, {
        ...validContext,
        integrity_failures: ["stale merge-base"],
      }),
    ).toThrow("approved with ledger problems or integrity failures");

    expect(() =>
      assertDecisionInvariants(validDecision, cleanState, DEFAULT_POLICY, {
        ...validContext,
        seats_required: 2,
      }),
    ).toThrow("approved with fewer than required seats");

    const openRound = new Script();
    openRound.open(1).verdict();
    expect(() =>
      assertDecisionInvariants(validDecision, fold(openRound.events, DEFAULT_POLICY), DEFAULT_POLICY, validContext),
    ).toThrow("approved while a round is open");

    const withBlocker = new Script();
    withBlocker.open(1).verdict();
    withBlocker.finding();
    withBlocker.close();
    expect(() =>
      assertDecisionInvariants(validDecision, fold(withBlocker.events, DEFAULT_POLICY), DEFAULT_POLICY, validContext),
    ).toThrow("approved with a blocking row");
  });

  test("an approval at the round cap stands, and a round past the cap does not", () => {
    const atCap = new Script().pass(1).pass(2).pass(3);
    const context: DecideContext = {
      head: head(3),
      seats_required: 1,
      evidence_missing: [],
      integrity_failures: [],
    };
    const decision = decide(atCap.events, DEFAULT_POLICY, context);
    const state = fold(atCap.events, DEFAULT_POLICY);
    expect(decision.verdict).toBe("approved");
    expect(state.round).toBe(state.max_rounds);
    expect(() => assertDecisionInvariants(decision, state, DEFAULT_POLICY, context)).not.toThrow();
    expect(() =>
      assertDecisionInvariants(
        decision,
        { ...state, round: state.max_rounds + state.extensions + (state.bounded ? 1 : 0) + 1 },
        DEFAULT_POLICY,
        context,
      ),
    ).toThrow("approved past the round cap");
  });

  test("assertDecisionInvariants cross-checks approved decision fields against context and rejects partial triples", () => {
    const twoSeat = new Script();
    twoSeat.open(1).verdict("a").verdict("b").close();
    const twoSeatContext: DecideContext = {
      head: head(1),
      seats_required: 2,
      evidence_missing: [],
      integrity_failures: [],
    };
    const twoSeatState = fold(twoSeat.events, DEFAULT_POLICY);
    const validTwoSeatDecision = decide(twoSeat.events, DEFAULT_POLICY, twoSeatContext);
    expect(() =>
      assertDecisionInvariants(validTwoSeatDecision, twoSeatState, DEFAULT_POLICY, twoSeatContext),
    ).not.toThrow();

    expect(() =>
      assertDecisionInvariants(
        { ...validTwoSeatDecision, covered_head: head(9) },
        twoSeatState,
        DEFAULT_POLICY,
        twoSeatContext,
      ),
    ).toThrow("covered_head");

    expect(() =>
      assertDecisionInvariants({ ...validTwoSeatDecision, seats: ["a"] }, twoSeatState, DEFAULT_POLICY, twoSeatContext),
    ).toThrow("fewer than required seats");

    expect(() => assertDecisionInvariants(validTwoSeatDecision, twoSeatState)).toThrow("partial");
    expect(() => assertDecisionInvariants(validTwoSeatDecision, twoSeatState, DEFAULT_POLICY)).toThrow("partial");
    expect(() => assertDecisionInvariants(validTwoSeatDecision, undefined, DEFAULT_POLICY, twoSeatContext)).toThrow(
      "partial",
    );
    expect(() => assertDecisionInvariants(validTwoSeatDecision, undefined, undefined, twoSeatContext)).toThrow(
      "partial",
    );
    expect(() => assertDecisionInvariants(baseIncomplete(), twoSeatState)).toThrow("partial");
  });
});
