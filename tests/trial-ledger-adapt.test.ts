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

describe("council verdict style", () => {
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
  test("maps chooser aliases on legacy rows", () => {
    for (const [given, want] of [
      ["owner", "human"],
      ["panel", "council"],
      ["policy", "unattended-policy"],
    ] as const) {
      const row = okRow({
        ts: "2026-12-07T12:00:00Z",
        decision_id: `d-alias-${given}`,
        latency_s: 7200,
        ...baseDecision,
        chooser: given,
      });
      expect(row.chooser).toBe(want);
    }
  });

  test("converts offset timestamps to UTC and naive timestamps as UTC", () => {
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
    const naive = okRow({
      type: "decision",
      decision_id: "d-time-2",
      ts: "2026-12-07 12:00:00",
      ...baseDecision,
      asked_at: "2026-12-07 10:00:00",
      answered_at: "2026-12-07 12:00:00",
    });
    expect(naive.asked_at).toBe("2026-12-07T10:00:00Z");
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
      options: [{ label: "now" }, { label: "later" }],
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

  test("maps revert and reopen discriminator aliases", () => {
    const revertRow = okRow({
      type: "revert",
      id: "r-1",
      ts: "2026-12-07T12:00:00Z",
      repo: "org/repo-a",
      number: 8,
      reverted_at: "2026-12-07T12:00:00Z",
      reverts_pr_id: "org/repo-a#7",
    });
    expect(revertRow.event).toBe("revert");
    expect(revertRow.revert_id).toBe("r-1");
    const reopenRow = okRow({
      type: "reopen",
      id: "o-1",
      ts: "2026-12-07T12:00:00Z",
      reopens_decision_id: "d-council-1",
      asked_at: "2026-12-07T10:00:00Z",
      answered_at: "2026-12-07T12:00:00Z",
      chooser: "human",
      changed_outcome: true,
    });
    expect(reopenRow.event).toBe("reopen");
    expect(reopenRow.reopen_id).toBe("o-1");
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
});
