/**
 * Host-format adapter for the trial ledger normalizer.
 *
 * The Dec 13 readout mapped 4 decision rows out of hundreds because each
 * host ledger wrote a different row shape. These tests pin the adapter in
 * `research/trials/fm-m4-trial-1205/adapt.ts`: every known host shape maps
 * to the canonical trial schema, unknown rows produce explicit diagnostics,
 * and ids or timestamps are never invented. All fixtures are synthetic and
 * use neutral names.
 */
import { describe, expect, test } from "bun:test";
import { adaptRow, adaptRows, type AdaptContext } from "../research/trials/fm-m4-trial-1205/adapt.ts";

type RawRow = Parameters<typeof adaptRow>[0];
type AdaptedRow = Extract<ReturnType<typeof adaptRow>, { ok: true }>["row"];

const CTX: AdaptContext = { machine: "host-a", arm: "treatment" };
const CTX_B: AdaptContext = { machine: "host-b", arm: "control" };

function okRow(raw: RawRow, ctx: AdaptContext = CTX): AdaptedRow {
  const result = adaptRow(raw, ctx);
  if (!result.ok) throw new Error(`expected adapted row, got diagnostic: ${result.reason}`);
  return result.row;
}

function diag(raw: RawRow, ctx: AdaptContext = CTX): string {
  const result = adaptRow(raw, ctx);
  if (result.ok) throw new Error(`expected diagnostic, got row: ${JSON.stringify(result.row)}`);
  return result.reason;
}

function at(time: string): string {
  return `2026-12-07T${time}:00Z`;
}

function expectOwnTimes(row: AdaptedRow | undefined): void {
  expect(row?.answer).toBe("now");
  expect(Date.parse(String(row?.asked_at))).toBe(Date.parse(at("10:00")));
  expect(Date.parse(String(row?.answered_at))).toBe(Date.parse(at("11:00")));
}

const baseDecision = {
  asked_at: "2026-12-07T10:00:00Z",
  answered_at: "2026-12-07T12:00:00Z",
  chooser: "human",
  kind: "deploy-window",
  question: "Ship now or later?",
  options: ["now", "later"],
  recommended: "now",
  answer: "now",
  picked_recommended: true,
};

describe("canonical rows", () => {
  test("pass through unchanged", () => {
    const canonical = {
      event: "decision",
      machine: "host-a",
      arm: "treatment",
      ts: "2026-12-07T12:00:00Z",
      decision_id: "d-canonical",
      council_asked_at: null,
      council_outcome: null,
      free_text: "note",
      ...baseDecision,
    };
    expect(okRow(canonical)).toEqual(canonical);
  });

  test("canonical-shaped row without event or legacy marker stays rejected", () => {
    const reason = diag({
      machine: "host-a",
      arm: "treatment",
      ts: "2026-12-07T12:00:00Z",
      decision_id: "d-x",
      ...baseDecision,
    });
    expect(reason).toContain("unknown");
  });
});

describe("decision-log style", () => {
  test("maps ts/asked_at/answered_at/latency_s rows without event or envelope", () => {
    const row = okRow({ ts: "2026-12-07T12:00:00Z", decision_id: "d-log-1", latency_s: 7200, ...baseDecision });
    expect(row.event).toBe("decision");
    expect(row.machine).toBe("host-a");
    expect(row.arm).toBe("treatment");
    expect(row.decision_id).toBe("d-log-1");
    expect(row.asked_at).toBe("2026-12-07T10:00:00Z");
    expect(row.answered_at).toBe("2026-12-07T12:00:00Z");
    expect(row.chooser).toBe("human");
    expect(row.picked_recommended).toBe(true);
    expect(row.free_text).toBe("");
    const latency = (Date.parse(String(row.answered_at)) - Date.parse(String(row.asked_at))) / 1000;
    expect(latency).toBe(7200);
  });

  test("derives answered_at from asked_at plus latency_s", () => {
    const { answered_at: _drop, ...rest } = baseDecision;
    const row = okRow({ ts: "2026-12-07T12:00:00Z", decision_id: "d-log-2", latency_s: 3600, ...rest });
    expect(row.answered_at).toBe("2026-12-07T11:00:00.000Z");
  });

  test("derives asked_at from answered_at minus latency_s", () => {
    const { asked_at: _drop, ...rest } = baseDecision;
    const row = okRow({ ts: "2026-12-07T12:00:00Z", decision_id: "d-log-3", latency_s: 7200, ...rest });
    expect(row.asked_at).toBe("2026-12-07T10:00:00.000Z");
  });

  test("diagnoses missing asked_at when latency cannot derive it", () => {
    const { asked_at: _drop, ...rest } = baseDecision;
    const reason = diag({ type: "decision", ts: "2026-12-07T12:00:00Z", decision_id: "d-log-4", ...rest });
    expect(reason).toContain("asked_at");
  });

  test("uses ts as answered_at only when an answer proves the row settled", () => {
    const { answered_at: _drop, ...rest } = baseDecision;
    const row = okRow({ type: "decision", ts: "2026-12-07T12:30:00Z", decision_id: "d-log-5", ...rest });
    expect(row.answered_at).toBe("2026-12-07T12:30:00Z");
  });

  test("pending rows keep the all-null answer trio", () => {
    const row = okRow({
      ts: "2026-12-07T10:00:00Z",
      decision_id: "d-log-6",
      latency_s: null,
      asked_at: "2026-12-07T10:00:00Z",
      chooser: "human",
      kind: "deploy-window",
      question: "Ship now or later?",
      options: ["now", "later"],
      recommended: "now",
    });
    expect(row.answered_at).toBeNull();
    expect(row.answer).toBeNull();
    expect(row.picked_recommended).toBeNull();
  });

  test("diagnoses negative latency", () => {
    const { answered_at: _drop, ...rest } = baseDecision;
    expect(diag({ ts: "2026-12-07T12:00:00Z", decision_id: "d-log-7", latency_s: -1, ...rest })).toContain("latency");
  });

  test("never invents a decision_id", () => {
    expect(diag({ ts: "2026-12-07T12:00:00Z", latency_s: 10, ...baseDecision })).toContain("decision_id");
  });
});

describe("type discriminator style", () => {
  test("maps type=decision with id alias", () => {
    const row = okRow({
      type: "decision",
      id: "d-type-1",
      ts: "2026-12-07T12:00:00Z",
      ...baseDecision,
      answer: "later",
      picked_recommended: false,
    });
    expect(row.event).toBe("decision");
    expect(row.decision_id).toBe("d-type-1");
    expect(row.picked_recommended).toBe(false);
  });

  test("maps type=merged_pr to pr_merged", () => {
    const row = okRow(
      {
        type: "merged_pr",
        ts: "2026-12-07T12:00:00Z",
        repo: "org/repo-a",
        number: 7,
        merged_at: "2026-12-07T12:00:00Z",
      },
      CTX_B,
    );
    expect(row).toEqual({
      event: "pr_merged",
      machine: "host-b",
      arm: "control",
      ts: "2026-12-07T12:00:00Z",
      repo: "org/repo-a",
      number: 7,
      merged_at: "2026-12-07T12:00:00Z",
    });
  });
});

describe("merged_pr style", () => {
  test("maps kind=merged_pr with a combined pr reference and ts fallback", () => {
    const row = okRow({ kind: "merged_pr", ts: "2026-12-07T12:00:00Z", pr: "org/repo-a#9" });
    expect(row.event).toBe("pr_merged");
    expect(row.repo).toBe("org/repo-a");
    expect(row.number).toBe(9);
    expect(row.merged_at).toBe("2026-12-07T12:00:00Z");
  });

  test("maps repository/pr_number aliases with a numeric string", () => {
    const row = okRow({
      kind: "merged_pr",
      ts: "2026-12-07T12:00:00Z",
      repository: "org/repo-a",
      pr_number: "11",
      merged_at: "2026-12-07T11:00:00Z",
    });
    expect(row.number).toBe(11);
    expect(row.merged_at).toBe("2026-12-07T11:00:00Z");
  });

  test("diagnoses a merge row with no repo or number", () => {
    expect(diag({ kind: "merged_pr", ts: "2026-12-07T12:00:00Z" })).toContain("repo");
  });
});

describe("owner ask/answer style", () => {
  test("maps a single human_ask row with owner timestamp fields", () => {
    const row = okRow({
      event: "human_ask",
      decision_id: "d-owner-1",
      ts: "2026-12-07T12:00:00Z",
      owner_asked_at: "2026-12-07T10:00:00Z",
      owner_answered_at: "2026-12-07T12:00:00Z",
      owner_answer: "later",
      kind: "deploy-window",
      question: "Ship now or later?",
      options: ["now", "later"],
      recommended: "now",
    });
    expect(row.event).toBe("decision");
    expect(row.chooser).toBe("human");
    expect(row.asked_at).toBe("2026-12-07T10:00:00Z");
    expect(row.answered_at).toBe("2026-12-07T12:00:00Z");
    expect(row.answer).toBe("later");
    expect(row.picked_recommended).toBe(false);
  });

  test("joins an ask row and an answer row into one decision", () => {
    const ask = {
      event: "owner_ask",
      decision_id: "d-owner-2",
      ts: "2026-12-07T10:00:00Z",
      asked_at: "2026-12-07T10:00:00Z",
      kind: "deploy-window",
      question: "Ship now or later?",
      options: ["now", "later"],
      recommended: "now",
    };
    const answer = {
      event: "owner_answer",
      decision_id: "d-owner-2",
      latency_s: 7200,
      ts: "2026-12-07T12:00:00Z",
      answered_at: "2026-12-07T12:00:00Z",
      answer: "now",
    };
    const joined = adaptRows([ask, answer], CTX);
    expect(joined.diagnostics).toEqual([]);
    expect(joined.rows).toHaveLength(1);
    expect(joined.rows[0]?.asked_at).toBe("2026-12-07T10:00:00Z");
    expect(joined.rows[0]?.answered_at).toBe("2026-12-07T12:00:00Z");
    expect(joined.rows[0]?.picked_recommended).toBe(true);
    const reversed = adaptRows([answer, ask], CTX);
    expect(reversed.rows).toEqual(joined.rows);
    expect(reversed.diagnostics).toEqual([]);
  });

  test("diagnoses an unpaired answer row instead of dropping it", () => {
    const result = adaptRows(
      [
        {
          event: "owner_answer",
          decision_id: "d-owner-3",
          ts: "2026-12-07T12:00:00Z",
          answered_at: "2026-12-07T12:00:00Z",
          answer: "now",
        },
      ],
      CTX,
    );
    expect(result.rows).toEqual([]);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.index).toBe(0);
    expect(result.diagnostics[0]?.reason).toContain("asked_at");
  });
});

describe("trial settlement and readout ordering", () => {
  const ask = { type: "owner_ask", id: "pair", asked_at: baseDecision.asked_at, recommended: "now" };
  const answer = { type: "owner_answer", id: "pair", answer: "now", answered_at: baseDecision.answered_at };

  test("answers retain their position and time across later pending rewrites", () => {
    const pending = { ...ask, ts: "2026-12-07T13:00:00Z" };
    const earlier = { ...answer, answered_at: "2026-12-07T11:00:00Z", answer: "later" };
    const batch = adaptRows([pending, answer, earlier], CTX);
    expect(batch.diagnostics).toEqual([]);
    expect(batch.rowIndexes).toEqual([1, 2]);
    expect(batch.rows[0]).toMatchObject({ ts: answer.answered_at, answered_at: answer.answered_at, answer: "now" });
    expect(batch.rows[1]).toMatchObject({ ts: earlier.answered_at, answer: "later" });
    const first = { ...answer, ts: "2026-12-07T12:00:00.0002Z" };
    const second = { ...earlier, ts: "2026-12-07T12:00:00.0001Z" };
    expect(adaptRows([first, second, pending], CTX).rows.map((row) => row.ts)).toEqual([first.ts, second.ts]);
    const tie = { ...second, ts: first.ts };
    expect(adaptRows([first, pending, tie], CTX).rows.map((row) => row.ts)).toEqual([first.ts, tie.ts]);
  });

  test("a later pending ask cannot promote an old answer above a correction", () => {
    const pending = { ...ask, ts: "2026-12-07T13:00:00Z" };
    const old = { ...answer, answered_at: "2026-12-07T11:00:00Z", answer: "later" };
    const corrected = { type: "decision", id: ask.id, ...baseDecision };
    const batch = adaptRows([old, corrected, pending], CTX);
    expect(batch.diagnostics).toEqual([]);
    expect(batch.rowIndexes).toEqual([0, 1]);
    expect(batch.rows.map((row) => row.ts)).toEqual([old.answered_at, corrected.answered_at]);
  });

  test("human escalation endpoints and answer take priority over generic fields", () => {
    const request = {
      ...ask,
      verdict: "split",
      council_asked_at: ask.asked_at,
      human_asked_at: "2026-12-07T11:00:00Z",
    };
    const response = {
      ...answer,
      answered_at: ask.asked_at,
      human_answered_at: answer.answered_at,
      owner_answer: "later",
    };
    const expected = {
      asked_at: request.human_asked_at,
      answered_at: answer.answered_at,
      answer: "later",
      picked_recommended: false,
    };
    expect(okRow({ ...request, ...response, type: "council_verdict" })).toMatchObject(expected);
    expect(adaptRows([response, request], CTX).rows[0]).toMatchObject(expected);
  });

  test("record v1 measures only the human interval after a split or veto", () => {
    const council = "2026-12-07T09:00:00Z";
    const human = "2026-12-07T11:00:00Z";
    const response = { ...answer, answered_at: ask.asked_at, owner_answered_at: answer.answered_at };
    for (const verdict of ["split", "veto"]) {
      for (const key of ["owner_asked_at", "human_asked_at"]) {
        const request = { ...ask, verdict, asked_at: council, council_asked_at: council, [key]: human };
        const expected = { asked_at: human, answered_at: answer.answered_at, council_asked_at: council };
        expect(okRow({ ...request, ...response, type: "council_verdict" })).toMatchObject(expected);
        expect(adaptRows([response, request], CTX).rows[0]).toMatchObject(expected);
      }
    }
    expect(diag({ ...ask, owner_asked_at: human, human_asked_at: council })).toContain("conflicting");
  });

  test("record v1 keeps retries and corrections against the latest pending rewrite", () => {
    const retry = adaptRows([ask, answer, answer], CTX);
    expect(retry.diagnostics).toEqual([]);
    expect(retry.rowIndexes).toEqual([1, 2]);
    const older = { ...ask, recommended: "later" };
    const latest = { ...ask, ts: "2026-12-07T11:00:00Z" };
    const correction = { ...answer, answer: "later", ts: "2026-12-07T13:00:00Z" };
    const batch = adaptRows([answer, latest, older, correction], CTX);
    expect(batch.diagnostics).toEqual([]);
    expect(batch.rowIndexes).toEqual([0, 2, 3]);
    expect(batch.rows[0]).toMatchObject({ ts: answer.answered_at, picked_recommended: true });
    expect(batch.rows[2]).toMatchObject({ ts: correction.ts, recommended: "now", picked_recommended: false });
  });

  test("a matching answer cannot repair a malformed canonical ask before schema validation", () => {
    const pending = {
      ...baseDecision,
      event: "decision",
      machine: CTX.machine,
      arm: CTX.arm,
      decision_id: ask.id,
      ts: ask.asked_at,
      answered_at: null,
      answer: null,
      picked_recommended: null,
      free_text: "",
    };
    expect(adaptRows([pending, answer], CTX).rowIndexes).toEqual([1]);
    for (const invalid of [
      { answer: "now", picked_recommended: true },
      { answered_at: undefined },
      { recommended: 42 },
      { free_text: false },
      { council_asked_at: false },
      { council_outcome: "unknown" },
      { council_outcome: "split" },
      { arm: "unknown" },
    ]) {
      const bad = { ...pending, ...invalid };
      for (const rows of [
        [bad, answer],
        [answer, bad],
      ]) {
        const result = adaptRows(rows, CTX);
        expect(result.diagnostics.map((entry) => entry.index)).toContain(rows.indexOf(bad));
        expect(result.rows).toEqual([]);
      }
    }
  });

  test("record v2 derives standalone owner times but prefers the recorded human ask", () => {
    const owner = { decision_id: ask.id, owner_answer: "now", recommended: "now", latency_s: 3600 };
    for (const time of [{ owner_answered_at: answer.answered_at }, { ts: answer.answered_at }]) {
      const row = { ...owner, ...time };
      const expected = { chooser: "human", asked_at: "2026-12-07T11:00:00.000Z", picked_recommended: true };
      expect(okRow(row)).toMatchObject(expected);
      expect(adaptRows([row], CTX).rows[0]).toMatchObject(expected);
      const pending = { decision_id: ask.id, owner_asked_at: ask.asked_at, owner_ask: "Which?" };
      expect(okRow(pending)).toMatchObject({ chooser: "human", answered_at: null });
      const paired = adaptRows([row, pending], CTX);
      expect(paired.diagnostics).toEqual([]);
      expect(paired.rowIndexes).toEqual([0]);
      expect(paired.rows[0]).toMatchObject({ asked_at: ask.asked_at, question: "Which?", chooser: "human" });
    }
    expect(okRow({ id: ask.id, human_asked_at: ask.asked_at }).chooser).toBe("human");
    expect(okRow({ id: ask.id, asked_at: ask.asked_at, owner_ask: "Which?" }).chooser).toBe("human");
    expect(diag({ id: ask.id, owner_asked_at: ask.asked_at, chooser: "council" })).toContain("chooser");
  });

  test("record v2 derives the ask from a settled log timestamp only", () => {
    const log = { decision_id: "log", ts: baseDecision.answered_at, latency_s: 7200, chooser: "human" };
    expect(okRow({ ...log, answer: "now", recommended: "now" })).toMatchObject({
      asked_at: "2026-12-07T10:00:00.000Z",
      answered_at: log.ts,
    });
    expect(diag(log)).toContain("asked_at");
  });

  test("the answer sets rewrite time and import position even when another rewrite ties", () => {
    for (const ts of ["2026-12-07T11:00:00Z", answer.answered_at]) {
      const rewrite = { type: "decision", id: ask.id, ...baseDecision, ts, answered_at: ts };
      const batch = adaptRows([ask, rewrite, answer], CTX);
      expect(batch.rowIndexes).toEqual([1, 2]);
      expect(batch.rows[1]?.ts).toBe(answer.answered_at);
      expect(adaptRows([answer, rewrite, ask], CTX).rowIndexes).toEqual([0, 1]);
    }
  });

  test("readout order distinguishes submillisecond rewrites and treats trailing zeros as ties", () => {
    const newer = { ...ask, ts: "2026-12-07T10:00:00.0002Z" };
    const older = { ...ask, ts: "2026-12-07T10:00:00.0001Z", recommended: "later" };
    const batch = adaptRows([newer, older, { ...answer, ts: older.ts }], CTX);
    expect(batch.rowIndexes).toEqual([1, 2]);
    expect(batch.rows[1]).toMatchObject({ picked_recommended: true, ts: older.ts });
    const tie = { ...older, ts: "2026-12-07T10:00:00.00020Z" };
    expect(adaptRows([tie, newer, answer], CTX).rowIndexes).toEqual([0, 2]);
  });

  test("a whole-second pending after a fractional spelling of the same instant cannot hide the answer", () => {
    const latest = { ...ask, ts: "2026-12-07T13:00:00Z" };
    const joined = { ...answer, ts: "2026-12-07T12:00:00.000Z" };
    const batch = adaptRows([latest, joined, { ...ask, ts: answer.answered_at }], CTX);
    expect(batch.diagnostics).toEqual([]);
    expect(batch.rowIndexes).toEqual([1]);
    expect(batch.rows[0]).toMatchObject({ asked_at: ask.asked_at, answered_at: answer.answered_at, ts: joined.ts });
  });

  test("a fractional spelling before a whole-second answer keeps input order at the same instant", () => {
    const earlier = { ...ask, ts: "2026-12-07T12:00:00.000Z" };
    const joined = { ...answer, ts: answer.answered_at };
    const pair = adaptRows([earlier, joined], CTX);
    expect(pair.rowIndexes).toEqual([1]);
    expect(pair.rows[0]).toMatchObject({ asked_at: ask.asked_at, answered_at: answer.answered_at });

    // A later rewrite takes the pairing slot, leaving the earlier ask in the emit filter.
    const batch = adaptRows([earlier, { ...ask, ts: "2026-12-07T13:00:00Z" }, joined], CTX);
    expect(batch.diagnostics).toEqual([]);
    expect(batch.rowIndexes).toEqual([0, 2]);
    expect(batch.rows[0]).toMatchObject({ ts: earlier.ts, answered_at: null });
    expect(batch.rows[1]).toMatchObject({ ts: joined.ts, answered_at: answer.answered_at });
  });

  test("a leftover pending rewrite cannot hide the paired settlement", () => {
    const latest = { ...ask, ts: "2026-12-07T13:00:00Z" };
    const stale = { ...ask, ts: "2026-12-07T12:30:00Z" };
    const early = { ...ask, ts: "2026-12-07T11:00:00Z" };
    for (const rows of [
      [stale, latest, answer],
      [answer, stale, latest],
      [latest, answer, stale],
    ]) {
      const batch = adaptRows(rows, CTX);
      expect(batch.diagnostics).toEqual([]);
      expect(batch.rowIndexes).toEqual([rows.indexOf(answer)]);
      expect(batch.rows[0]).toMatchObject({
        asked_at: ask.asked_at,
        answered_at: answer.answered_at,
        ts: answer.answered_at,
        answer: "now",
        picked_recommended: true,
      });
    }
    const kept = adaptRows([early, latest, answer], CTX);
    expect(kept.diagnostics).toEqual([]);
    expect(kept.rowIndexes).toEqual([0, 2]);
    expect(kept.rows[0]).toMatchObject({ answered_at: null, ts: early.ts });
    expect(kept.rows[1]).toMatchObject({ answered_at: answer.answered_at, ts: answer.answered_at, answer: "now" });
    const tie = "2026-12-07T12:00:00.0001Z";
    const tiedAnswer = { ...answer, ts: tie };
    const hidden = adaptRows([tiedAnswer, { ...ask, ts: tie }, { ...ask, ts: tie }], CTX);
    expect(hidden.rowIndexes).toEqual([0]);
    expect(hidden.rows[0]).toMatchObject({ ts: tie, answered_at: answer.answered_at, answer: "now" });
    const shown = adaptRows([{ ...ask, ts: tie }, { ...ask, ts: tie }, tiedAnswer], CTX);
    expect(shown.rowIndexes).toEqual([0, 2]);
    expect(shown.rows[1]).toMatchObject({ ts: tie, answered_at: answer.answered_at });
    const other = adaptRows([stale, latest, answer, { ...ask, id: "other", ts: "2026-12-07T15:00:00Z" }], CTX);
    expect(other.rowIndexes).toEqual([2, 3]);
    expect(other.rows[1]).toMatchObject({ decision_id: "other", answered_at: null });
    const otherMachine = adaptRows([{ ...stale, machine: "host-b", arm: "control" }, latest, answer], CTX);
    expect(otherMachine.rowIndexes).toEqual([0, 2]);
    expect(otherMachine.rows[0]).toMatchObject({ machine: "host-b", answered_at: null, ts: stale.ts });
    expect(otherMachine.rows[1]).toMatchObject({ machine: "host-a", answered_at: answer.answered_at });
  });

  test("an answer pairs with the ask before it, not a later re-ask", () => {
    const reAsk = { ...ask, asked_at: "2026-12-07T14:00:00Z", ts: "2026-12-07T14:00:00Z" };
    const batch = adaptRows([ask, answer, reAsk], CTX);
    expect(batch.diagnostics).toEqual([]);
    expect(batch.rowIndexes).toEqual([1, 2]);
    expect(batch.rows).toHaveLength(2);
    const settled = batch.rows[0];
    expect(settled).toMatchObject({
      asked_at: "2026-12-07T10:00:00Z",
      answered_at: "2026-12-07T12:00:00Z",
      answer: "now",
    });
    const waitMs = Date.parse(String(settled?.answered_at)) - Date.parse(String(settled?.asked_at));
    expect(waitMs).toBe(2 * 60 * 60 * 1000);
    expect(batch.rows[1]).toMatchObject({
      asked_at: "2026-12-07T14:00:00Z",
      answered_at: null,
      answer: null,
    });
  });

  test("an answer with no earlier pending ask is a diagnostic, not a negative wait", () => {
    const reAsk = { ...ask, asked_at: "2026-12-07T14:00:00Z", ts: "2026-12-07T14:00:00Z" };
    const batch = adaptRows([reAsk, answer], CTX);
    expect(batch.rowIndexes).toEqual([0]);
    expect(batch.rows[0]).toMatchObject({ asked_at: "2026-12-07T14:00:00Z", answered_at: null });
    expect(batch.diagnostics).toHaveLength(1);
    expect(batch.diagnostics[0]?.index).toBe(1);
    expect(batch.diagnostics[0]?.reason).toContain("before every pending asked_at");
  });

  test("a self-contained settled row stays settled when a later re-ask exists", () => {
    const settled = {
      type: "human_ask",
      id: "pair",
      owner_asked_at: "2026-12-07T10:00:00Z",
      owner_answered_at: "2026-12-07T12:00:00Z",
      owner_answer: "now",
      recommended: "now",
    };
    const reAsk = { ...ask, asked_at: "2026-12-07T14:00:00Z", ts: "2026-12-07T14:00:00Z" };
    const batch = adaptRows([settled, reAsk], CTX);
    expect(batch.diagnostics).toEqual([]);
    expect(batch.rowIndexes).toEqual([0, 1]);
    expect(batch.rows[0]).toMatchObject({
      asked_at: "2026-12-07T10:00:00Z",
      answered_at: "2026-12-07T12:00:00Z",
      answer: "now",
    });
    expect(batch.rows[1]).toMatchObject({ asked_at: "2026-12-07T14:00:00Z", answered_at: null, answer: null });

    const derived = {
      type: "owner_answer",
      id: "pair",
      answered_at: "2026-12-07T12:00:00Z",
      latency_s: 7200,
      answer: "now",
      recommended: "now",
    };
    const derivedBatch = adaptRows([derived, reAsk], CTX);
    expect(derivedBatch.diagnostics).toEqual([]);
    expect(derivedBatch.rowIndexes).toEqual([0, 1]);
    expect(derivedBatch.rows[0]).toMatchObject({
      asked_at: "2026-12-07T10:00:00.000Z",
      answered_at: "2026-12-07T12:00:00Z",
      answer: "now",
    });
    expect(derivedBatch.rows[1]).toMatchObject({ asked_at: "2026-12-07T14:00:00Z", answered_at: null });
  });

  test("a latency-only answer pairs with the earlier ask, not a later re-ask", () => {
    const reAsk = { ...ask, asked_at: "2026-12-07T14:00:00Z", ts: "2026-12-07T14:00:00Z" };
    const latencyAnswer = {
      type: "owner_answer",
      id: "pair",
      answer: "now",
      ts: "2026-12-07T12:00:00Z",
      latency_s: 3600,
    };
    const batch = adaptRows([ask, latencyAnswer, reAsk], CTX);
    expect(batch.diagnostics).toEqual([]);
    expect(batch.rowIndexes).toEqual([1, 2]);
    expect(batch.rows[0]).toMatchObject({
      asked_at: "2026-12-07T10:00:00Z",
      answered_at: "2026-12-07T11:00:00.000Z",
      answer: "now",
    });
    expect(batch.rows[1]).toMatchObject({ asked_at: "2026-12-07T14:00:00Z", answered_at: null, answer: null });
  });

  describe("an answer that states its own ask time keeps it beside a re-ask", () => {
    const askAt = (time: string) => ({ ...ask, asked_at: at(time), ts: at(time) });
    const own = { id: "pair", latency_s: 3600, owner_answer: "now", recommended: "now" };
    const named = { ...own, type: "human_ask", owner_asked_at: at("10:00") };
    const generic = { ...own, type: "owner_answer", asked_at: at("10:00") };

    test.each([
      ["named ask time and latency, no log time", named],
      ["named ask time and latency, logged after the re-ask", { ...named, ts: at("12:30") }],
      ["generic ask time and latency, no log time", generic],
      ["generic ask time and latency, logged after the re-ask", { ...generic, ts: at("12:30") }],
    ])("%s", (_name, settled) => {
      for (const batch of [adaptRows([settled, askAt("12:00")], CTX), adaptRows([askAt("12:00"), settled], CTX)]) {
        expect(batch.diagnostics).toEqual([]);
        expect(batch.rows).toHaveLength(2);
        expectOwnTimes(batch.rows.find((row) => row.answered_at !== null));
        expect(batch.rows.find((row) => row.answered_at === null)).toMatchObject({ asked_at: at("12:00") });
      }
    });

    test("a named ask time pairs with the pending ask at that instant, not a later one", () => {
      const settled = {
        type: "owner_answer",
        id: "pair",
        owner_asked_at: "2026-12-07T04:00:00-06:00",
        owner_answered_at: at("11:00"),
        owner_answer: "now",
      };
      const batch = adaptRows([askAt("10:00"), askAt("10:30"), settled], CTX);
      expect(batch.diagnostics).toEqual([]);
      expect(batch.rowIndexes).toEqual([1, 2]);
      expect(batch.rows[0]).toMatchObject({ asked_at: at("10:30"), answered_at: null });
      expectOwnTimes(batch.rows[1]);
    });

    test.each([
      ["generic ask time and latency", generic],
      ["answer time and latency", { ...own, type: "owner_answer", answered_at: at("11:00") }],
    ])("%s pairs with the pending ask at the stated instant", (_name, settled) => {
      const batch = adaptRows([askAt("10:00"), askAt("10:30"), settled], CTX);
      expect(batch.diagnostics).toEqual([]);
      expect(batch.rowIndexes).toEqual([1, 2]);
      expect(batch.rows[0]).toMatchObject({ asked_at: at("10:30"), answered_at: null });
      expectOwnTimes(batch.rows[1]);
    });

    test("pairing with an ask at another instant does not move the stated answer time", () => {
      const batch = adaptRows([askAt("09:00"), generic], CTX);
      expect(batch.diagnostics).toEqual([]);
      expect(batch.rows).toHaveLength(1);
      expect(Date.parse(String(batch.rows[0]?.answered_at))).toBe(Date.parse(at("11:00")));
    });
  });

  test("UTC conversion and latency retain fractional seconds across a second boundary", () => {
    const start = "2026-12-07T10:00:00.0002Z";
    const log = { id: "log", chooser: "human", answer: "now", recommended: "now" };
    expect(okRow({ ...log, asked_at: "2026-12-07T04:00:00.0002-06:00", latency_s: 0 })).toMatchObject({
      asked_at: start,
      answered_at: start,
    });
    const before = "2026-12-07T09:59:59.9999Z";
    expect(okRow({ ...log, answered_at: start, latency_s: 0.0003 }).asked_at).toBe(before);
    const part = { type: "human_answer", id: ask.id, latency_s: 0.0003, answer: "now" };
    expect(adaptRows([{ ...ask, asked_at: before }, part], CTX).rows[0]?.answered_at).toBe(start);
  });

  test("conflicting arm or route cannot turn a human answer into a council settlement", () => {
    const pending = { ...ask, type: "decision", verdict: "seat-unavailable" };
    const result = adaptRows([pending, answer], CTX);
    expect(result.diagnostics[0]?.reason).toContain("chooser");
    expect(result.rows[0]).toMatchObject({ council_outcome: "seat-unavailable", answered_at: null });
    expect(adaptRows([ask, { ...answer, arm: "control" }], CTX).diagnostics[0]?.reason).toContain("arm");
    expect(adaptRows([ask, { ...answer, chooser: "council" }], CTX).diagnostics[0]?.reason).toContain("chooser");
    const council = { ...answer, type: "council_verdict", verdict: "unanimous" };
    expect(adaptRows([pending, council], CTX).rows[0]).toMatchObject({
      chooser: "council",
      council_outcome: null,
      answered_at: answer.answered_at,
    });
  });

  test("split and veto retain the earlier council time and require human escalation", () => {
    const earlier = "2026-12-07T09:00:00Z";
    for (const verdict of ["split", "veto"]) {
      const part = { ...answer, verdict, council_at: earlier };
      expect(adaptRows([ask, part], CTX).rows[0]).toMatchObject({
        chooser: "human",
        council_outcome: verdict,
        council_asked_at: earlier,
        asked_at: ask.asked_at,
      });
      expect(adaptRows([ask, { ...answer, verdict }], CTX).diagnostics[0]?.reason).toContain("council_asked_at");
      const routed = { ...ask, verdict, council_at: earlier };
      expect(adaptRows([routed, { ...part, council_at: ask.asked_at }], CTX).diagnostics).toHaveLength(1);
    }
  });

  test("invalid derived instants diagnose each source line and leave later rows readable", () => {
    const invalid = { id: "bad", chooser: "human", answer: "now", recommended: "now", latency_s: 1e20 };
    const batch = adaptRows(
      [
        { ...invalid, asked_at: ask.asked_at },
        { ...invalid, answered_at: answer.answered_at },
        ask,
        { ...invalid, type: "owner_answer", id: ask.id },
        { ...ask, id: "next" },
      ],
      CTX,
    );
    expect(batch.diagnostics.map((entry) => entry.index)).toEqual([0, 1, 3]);
    for (const entry of batch.diagnostics) expect(entry.reason).toContain("latency_s");
    expect(batch.rowIndexes).toEqual([2, 4]);
    expect(adaptRows([ask, { type: "owner_answer", id: ask.id, answer: "now" }], CTX).diagnostics).toHaveLength(1);
  });
});

describe("council verdict style", () => {
  test("a settled verdict cannot become an unanswered council ask", () => {
    const verdict = {
      type: "council_verdict",
      id: "vote",
      verdict: "unanimous",
      asked_at: baseDecision.asked_at,
      ts: baseDecision.answered_at,
      recommended: "now",
    };
    expect(diag(verdict)).toContain("missing answer");
    expect(diag({ ...verdict, answer: "now", recommended: "" })).toContain("picked_recommended");
    expect(okRow({ ...verdict, picked_recommended: true })).toMatchObject({
      answer: "now",
      answered_at: verdict.ts,
      chooser: "council",
    });
    const pending = { ...verdict, verdict: "seat-unavailable", ts: verdict.asked_at };
    const batch = adaptRows([pending, { ...verdict, asked_at: undefined }], CTX);
    expect(batch.diagnostics[0]?.index).toBe(1);
    expect(batch.diagnostics[0]?.reason).toContain("missing answer");
  });

  test("unanimous verdict settles as a council decision", () => {
    const row = okRow({
      event: "council_verdict",
      verdict: "unanimous",
      decision_id: "d-council-1",
      ts: "2026-12-07T12:00:00Z",
      ...baseDecision,
      chooser: "council",
    });
    expect(row.chooser).toBe("council");
    expect(row.council_outcome ?? null).toBeNull();
  });

  test("split verdict escalates to human with council time preserved", () => {
    const row = okRow({
      verdict: "split",
      decision_id: "d-council-2",
      ts: "2026-12-07T12:00:00Z",
      council_at: "2026-12-07T09:00:00Z",
      ...baseDecision,
      asked_at: "2026-12-07T11:00:00Z",
    });
    expect(row.chooser).toBe("human");
    expect(row.council_outcome).toBe("split");
    expect(row.council_asked_at).toBe("2026-12-07T09:00:00Z");
    expect(row.asked_at).toBe("2026-12-07T11:00:00Z");
  });

  test("split or veto without council time is diagnosed", () => {
    expect(
      diag({ verdict: "veto", decision_id: "d-council-3", ts: "2026-12-07T12:00:00Z", ...baseDecision }),
    ).toContain("council_asked_at");
  });

  test("seat-unavailable stays an unanswered council row", () => {
    const row = okRow({
      type: "decision",
      verdict: "seat-unavailable",
      decision_id: "d-council-4",
      ts: "2026-12-07T10:00:00Z",
      asked_at: "2026-12-07T10:00:00Z",
      kind: "port-order",
      question: "First or second?",
      options: ["first", "second"],
      recommended: "first",
    });
    expect(row.chooser).toBe("council");
    expect(row.council_outcome).toBe("seat-unavailable");
    expect(row.answered_at).toBeNull();
  });
});

describe("field normalization", () => {
  test("generic chooser and verdict labels cannot establish a route", () => {
    const row = { type: "decision", id: "route", ...baseDecision, chooser: undefined };
    for (const chooser of ["auto", "automatic", "policy", "unattended", "manual", "panel", "user"]) {
      expect(diag({ ...row, chooser })).toContain("chooser");
    }
    for (const verdict of ["approved", "pass", "passed", "agreed", "consensus"]) {
      expect(diag({ ...row, outcome: verdict })).toContain("chooser");
      expect(diag({ ...row, verdict })).toContain("outcome");
    }
  });

  test("converts explicit offsets to UTC", () => {
    const offset = okRow({
      type: "decision",
      decision_id: "d-time-1",
      ts: "2026-12-07T06:00:00-06:00",
      ...baseDecision,
      asked_at: "2026-12-07T04:00:00-06:00",
      answered_at: "2026-12-07T06:00:00-06:00",
    });
    expect(offset.asked_at).toBe("2026-12-07T10:00:00.000Z");
    expect(offset.answered_at).toBe("2026-12-07T12:00:00.000Z");
    for (const ts of ["2026-12-07 12:00:00", "2026-12-07T12:00:00", 1796644800, 1796644800000]) {
      expect(diag({ type: "decision", id: "zone", ...baseDecision, ts })).toContain("timestamp");
    }
  });

  test("diagnoses an unparseable timestamp", () => {
    expect(
      diag({
        type: "decision",
        decision_id: "d-time-3",
        ts: "2026-12-07T12:00:00Z",
        ...baseDecision,
        asked_at: "yesterday",
      }),
    ).toContain("asked_at");
  });

  test("derives picked_recommended and a picked answer without inventing either", () => {
    const derived = okRow({
      type: "decision",
      decision_id: "d-derive-1",
      ts: "2026-12-07T12:00:00Z",
      asked_at: "2026-12-07T10:00:00Z",
      answered_at: "2026-12-07T12:00:00Z",
      chooser: "human",
      kind: "deploy-window",
      question: "Ship now or later?",
      options: ["now", "later"],
      recommended: "now",
      answer: "later",
    });
    expect(derived.options).toEqual(["now", "later"]);
    expect(derived.picked_recommended).toBe(false);
    const picked = okRow({
      type: "decision",
      decision_id: "d-derive-2",
      ts: "2026-12-07T12:00:00Z",
      asked_at: "2026-12-07T10:00:00Z",
      answered_at: "2026-12-07T12:00:00Z",
      chooser: "human",
      kind: "deploy-window",
      question: "Ship now or later?",
      options: ["now", "later"],
      recommended: "now",
      picked_recommended: true,
    });
    expect(picked.answer).toBe("now");
  });

  test("diagnoses a settled row whose answer cannot be derived", () => {
    const reason = diag({
      type: "decision",
      decision_id: "d-derive-3",
      ts: "2026-12-07T12:00:00Z",
      asked_at: "2026-12-07T10:00:00Z",
      answered_at: "2026-12-07T12:00:00Z",
      chooser: "human",
      kind: "deploy-window",
      question: "Ship now or later?",
      options: ["now", "later"],
      recommended: "now",
      picked_recommended: false,
    });
    expect(reason).toContain("answer");
  });

  test("fills only descriptive defaults and documents a missing question", () => {
    const row = okRow({
      ts: "2026-12-07T12:00:00Z",
      decision_id: "d-min-1",
      latency_s: 7200,
      asked_at: "2026-12-07T10:00:00Z",
      answered_at: "2026-12-07T12:00:00Z",
      chooser: "human",
      answer: "now",
      picked_recommended: false,
    });
    expect(row.kind).toBe("decision");
    expect(row.question).toBe("(not recorded)");
    expect(row.options).toEqual([]);
    expect(row.recommended).toBe("");
  });
});

describe("unknown rows, other events, determinism", () => {
  test("unknown discriminator is an explicit diagnostic naming the value", () => {
    const reason = diag({ event: "something_else", note: "user-a was here" });
    expect(reason).toContain("unknown");
    expect(reason).toContain(JSON.stringify("something_else"));
  });

  test("legacy reopen and revert rows diagnose while canonical events pass through", () => {
    for (const event of ["revert", "reopen"]) {
      const row = { id: "legacy", repo: "org/repo", number: 7, ts: baseDecision.answered_at };
      expect(diag({ ...row, type: event })).toContain("unknown");
      expect(diag({ ...row, type: event + "ed" })).toContain("unknown");
      expect(okRow({ ...row, event })).toEqual({ ...row, event });
    }
  });

  test("unsupported discriminators never infer a merge or decision", () => {
    for (const marker of [
      { type: "pr_opened" },
      { event: "other", type: "decision" },
      { type: 42 },
      { type: "merge" },
    ]) {
      expect(diag({ ...marker, repo: "org/repo", number: 7, ts: baseDecision.answered_at })).toContain("unknown");
      expect(diag({ ...baseDecision, id: "other", latency_s: 7200, ...marker })).toContain("unknown");
    }
    expect(diag({ pr: "org/repo#7", ts: baseDecision.answered_at })).toContain("unknown");
    expect(diag({ ...baseDecision, id: "other", note: "metadata" })).toContain("unknown");
  });

  test("all supplied PR representations must name one complete identity", () => {
    const row = { type: "merged_pr", pr: "org/repo#7", merged_at: baseDecision.answered_at };
    for (const conflict of [
      { repo: "org/other" },
      { repository: "org/other" },
      { repo_full_name: "org/other" },
      { pr_number: 8 },
      { number: 8 },
      { prNumber: 8 },
      { pr_id: "org/repo#8" },
      { pr_url: "https://github.com/org/other/pull/7" },
      { pr: "org/repo#7x" },
    ]) {
      expect(diag({ ...row, ...conflict })).toContain("repo");
    }
    expect(okRow({ ...row, pr_url: "https://github.com/org/repo/pull/7", number: 7 })).toMatchObject({
      repo: "org/repo",
      number: 7,
    });
  });

  test("adaptRows is deterministic and preserves rewrites for readout dedup", () => {
    const pending = {
      ts: "2026-12-07T10:00:00Z",
      decision_id: "d-dup-1",
      latency_s: null,
      asked_at: "2026-12-07T10:00:00Z",
      chooser: "human",
      kind: "deploy-window",
      question: "Ship now or later?",
      options: ["now", "later"],
      recommended: "now",
    };
    const settled = { type: "decision", id: "d-dup-1", ts: "2026-12-07T12:00:00Z", ...baseDecision };
    const first = adaptRows([pending, settled], CTX);
    const second = adaptRows([pending, settled], CTX);
    expect(first.diagnostics).toEqual([]);
    expect(first.rows).toHaveLength(2);
    expect(second).toEqual(first);
  });

  test("row envelope is never silently rewritten", () => {
    const row = okRow({
      type: "decision",
      id: "d-env-1",
      ts: "2026-12-07T12:00:00Z",
      machine: "host-b",
      arm: "Treatment",
      ...baseDecision,
    });
    expect(row.machine).toBe("host-b");
    expect(row.arm).toBe("treatment");
  });

  test("only absent envelope fields inherit the ledger roster", () => {
    const merge = { kind: "merged_pr", pr: "org/repo#9", ts: baseDecision.answered_at };
    const ask = { type: "owner_ask", id: "local", asked_at: baseDecision.asked_at, recommended: "now" };
    const answer = { type: "owner_answer", id: "local", answer: "now", ts: baseDecision.answered_at };
    expect(okRow(merge)).toMatchObject(CTX);
    for (const key of ["machine", "host", "hostname", "device", "arm"]) {
      for (const value of [false, 42, null, "  "]) {
        const invalid = { [key]: value };
        for (const row of [merge, ask]) {
          expect(diag({ ...row, ...invalid })).toContain(key);
        }
        const batch = adaptRows([ask, { ...answer, ...invalid }], CTX);
        expect(batch.rowIndexes).toEqual([0]);
        expect(batch.diagnostics[0]?.index).toBe(1);
      }
    }
    expect(diag({ ...merge, machine: CTX.machine, host: CTX_B.machine })).toContain("conflicting");
    expect(diag({ ...merge, arm: "unknown" })).toContain("arm");
    expect(diag({ ...merge, arm: "control" })).toContain("arm");
    expect(diag({ ...merge, machine: CTX_B.machine })).toContain("machine");
  });
});

describe("ledger evidence boundaries", () => {
  const asked_at = baseDecision.asked_at;
  const ts = baseDecision.answered_at;
  const pending = { type: "decision", id: "d", asked_at, chooser: "human" };

  test("canonical merges require consistent identities and ledger envelopes", () => {
    const row = { ...CTX, event: "pr_merged", repo: "org/repo", number: 7, merged_at: ts, ts };
    expect(okRow(row)).toEqual(row);
    for (const conflict of [
      { pr_id: "org/repo#8" },
      { repository: "other/repo" },
      { host: "other" },
      { machine: "other" },
      { arm: "control" },
    ]) {
      expect(diag({ ...row, ...conflict })).toMatch(/conflict/);
    }
  });

  test("a split retains human time from either half over generic ask time", () => {
    const human_asked_at = "2026-12-07T11:00:00Z";
    const ask = { type: "owner_ask", id: "d", council_asked_at: asked_at, verdict: "split", asked_at };
    const answer = {
      type: "owner_answer",
      id: "d",
      asked_at,
      owner_answered_at: ts,
      answer: "yes",
      recommended: "yes",
    };
    for (const pair of [
      [{ ...ask, human_asked_at }, answer],
      [ask, { ...answer, human_asked_at }],
    ]) {
      const batch = adaptRows(pair, CTX);
      expect(batch.diagnostics).toEqual([]);
      expect(batch.rowIndexes).toEqual([1]);
      expect(batch.rows[0]).toMatchObject({
        asked_at: human_asked_at,
        answered_at: ts,
        council_outcome: "split",
        council_asked_at: asked_at,
      });
    }
  });

  test("paired human escalation times must agree", () => {
    const human = "2026-12-07T11:00:00Z";
    const answered = "2026-12-07T12:00:00Z";
    for (const askKey of ["human_asked_at", "owner_asked_at"]) {
      for (const answerKey of ["human_asked_at", "owner_asked_at"]) {
        const askRow = {
          type: "owner_ask",
          id: "d",
          asked_at,
          [askKey]: human,
          recommended: "yes",
        };
        for (const later of ["2026-12-07T11:30:00Z", "2026-12-07T12:30:00Z"]) {
          const answerRow = {
            type: "owner_answer",
            id: "d",
            answer: "yes",
            recommended: "yes",
            answered_at: answered,
            [answerKey]: later,
          };
          for (const rows of [
            [askRow, answerRow],
            [answerRow, askRow],
          ]) {
            const batch = adaptRows(rows, CTX);
            expect(batch.diagnostics.map((entry) => entry.reason).join("\n")).toContain("conflicting human asked_at");
            expect(batch.rows).toHaveLength(1);
            expect(batch.rows[0]).toMatchObject({ asked_at: human, answered_at: null });
          }
        }
        const agreed = adaptRows(
          [
            askRow,
            {
              type: "owner_answer",
              id: "d",
              answer: "yes",
              recommended: "yes",
              answered_at: answered,
              [answerKey]: human,
            },
          ],
          CTX,
        );
        expect(agreed.diagnostics).toEqual([]);
        expect(agreed.rows[0]).toMatchObject({ asked_at: human, answered_at: answered, answer: "yes" });
      }
    }
    const generic = adaptRows(
      [
        { type: "owner_ask", id: "d", asked_at, recommended: "yes" },
        {
          type: "owner_answer",
          id: "d",
          human_asked_at: human,
          answer: "yes",
          recommended: "yes",
          answered_at: answered,
        },
      ],
      CTX,
    );
    expect(generic.diagnostics).toEqual([]);
    expect(generic.rows[0]).toMatchObject({ asked_at: human, answered_at: answered });
  });

  test("null cannot hide a split and two outcomes must agree", () => {
    const row = {
      type: "council_verdict",
      id: "d",
      asked_at,
      answered_at: ts,
      answer: "yes",
      recommended: "yes",
      verdict: "split",
    };
    expect(diag({ ...row, council_outcome: null })).toContain("council_asked_at");
    expect(diag({ ...row, council_outcome: "veto", council_asked_at: asked_at })).toContain("conflict");
  });

  test("empty and malformed answer events cannot replace settlements", () => {
    for (const type of ["owner_answer", "human_answer"]) {
      const settled = { ...pending, ...baseDecision };
      for (const fields of [
        {},
        { answer: " " },
        { answer: 42, owner_answer: "yes" },
        { owner_answer: false, answer: "yes" },
      ]) {
        const batch = adaptRows([settled, { ...pending, type, ts, recommended: "yes", ...fields }], CTX);
        expect(batch.rowIndexes).toEqual([0]);
        expect(batch.diagnostics[0]?.reason).toContain("answer");
      }
    }
  });

  test("legacy reopen and revert markers never infer a decision", () => {
    for (const kind of ["reopen", "revert"])
      expect(diag({ id: "d", kind, asked_at, chooser: "human", latency_s: null })).toContain("unknown");
  });

  test("unrelated time fields supply no endpoints", () => {
    for (const key of ["mergedAt", "merge_at", "closed_at", "timestamp", "logged_at"])
      expect(diag({ type: "merged_pr", pr: "org/repo#7", [key]: ts })).toContain("merged_at");
    for (const key of ["latencySec", "latency_seconds", "wait_s", "duration_s"])
      expect(diag({ ...pending, answer: "yes", recommended: "yes", [key]: 60 })).toContain("answered_at");
    for (const key of ["ask_at", "askedAt", "question_at"])
      expect(diag({ ...pending, asked_at: undefined, [key]: ts })).toContain("asked_at");
    for (const key of ["answer_at", "answeredAt", "responded_at", "decided_at", "timestamp", "logged_at"])
      expect(diag({ ...pending, answer: "yes", recommended: "yes", [key]: ts })).toContain("answered_at");
    for (const key of ["council_ts", "council_started_at"])
      expect(diag({ ...pending, verdict: "split", [key]: asked_at })).toContain("council_asked_at");
  });

  test("unrelated metadata supplies no answer, identifier or descriptive fields", () => {
    const keys =
      "choice picked selected response recommendation suggested default_option note notes context detail reason category topic ask prompt text title summary".split(
        " ",
      );
    const extras = Object.fromEntries(keys.map((key) => [key, "private"]));
    expect(okRow({ ...pending, ...extras, ts, pickedRecommended: true, accepted_recommendation: true })).toEqual({
      event: "decision",
      machine: "host-a",
      arm: "treatment",
      ts,
      decision_id: "d",
      asked_at,
      council_asked_at: null,
      answered_at: null,
      chooser: "human",
      kind: "decision",
      question: "(not recorded)",
      options: [],
      recommended: "",
      answer: null,
      picked_recommended: null,
      council_outcome: null,
      free_text: "",
    });
    expect(diag({ ...pending, id: undefined, decisionId: "d" })).toContain("decision_id");
    expect(diag({ ...pending, options: [{ label: "yes" }] })).toContain("options");
  });
});
