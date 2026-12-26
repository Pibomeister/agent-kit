import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";

const root = import.meta.dir;
const workspace = process.argv[2];
let sequence = 0;

const decision = (changes: Record<string, unknown> = {}) => ({
  event: "decision",
  machine: "M4 Max",
  arm: "treatment",
  ts: "2026-12-07T12:00:00Z",
  decision_id: "1",
  asked_at: "2026-12-07T10:00:00Z",
  council_asked_at: null,
  answered_at: "2026-12-07T12:00:00Z",
  chooser: "human",
  kind: "choice",
  question: "Which?",
  options: ["a", "b"],
  recommended: "a",
  answer: "a",
  picked_recommended: true,
  council_outcome: null,
  free_text: "",
  ...changes,
});
const merge = (changes: Record<string, unknown> = {}) => ({
  event: "pr_merged",
  machine: "M4 Max",
  arm: "treatment",
  ts: "2026-12-07T12:00:00Z",
  repo: "acme/api",
  number: 1,
  merged_at: "2026-12-07T12:00:00Z",
  ...changes,
});
const revert = (changes: Record<string, unknown> = {}) => ({
  event: "revert",
  machine: "M4 Max",
  arm: "treatment",
  ts: "2026-12-07T12:00:00Z",
  revert_id: "1",
  repo: "acme/api",
  number: 2,
  reverted_at: "2026-12-07T12:00:00Z",
  reverts_pr_id: "acme/api#1",
  free_text: "",
  ...changes,
});
const reopen = (changes: Record<string, unknown> = {}) => ({
  event: "reopen",
  machine: "M4 Max",
  arm: "treatment",
  ts: "2026-12-07T12:00:00Z",
  reopen_id: "1",
  reopens_decision_id: "1",
  asked_at: "2026-12-07T10:00:00Z",
  answered_at: "2026-12-07T12:00:00Z",
  chooser: "human",
  changed_outcome: true,
  free_text: "",
  ...changes,
});

function normalize(rows: unknown[], includeMissing = false, controlRows: unknown[] = []) {
  const prefix = join(workspace, `regression-${sequence++}`);
  const ledger = `${prefix}.jsonl`;
  const db = `${prefix}.db`;
  writeFileSync(ledger, rows.map((row) => JSON.stringify(row)).join("\n"));
  const controlPath = `${prefix}-control.jsonl`;
  if (controlRows.length) writeFileSync(controlPath, controlRows.map((row) => JSON.stringify(row)).join("\n"));
  const result = spawnSync(
    "bun",
    [
      join(root, "normalize.ts"),
      "--db",
      db,
      "--ledger",
      `M4 Max=${ledger}`,
      ...(controlRows.length ? ["--ledger", `Beelink=${controlPath}`] : []),
      ...(includeMissing ? ["--ledger", `Mac Studio=${prefix}-missing.jsonl`] : []),
    ],
    { encoding: "utf8" },
  );
  assert.ifError(result.error);
  return { ...result, db };
}

function readout(rows: unknown[], controlRows: unknown[] = []) {
  const imported = normalize(rows, false, controlRows);
  assert.equal(imported.status, 0, imported.stderr);
  const result = spawnSync("sqlite3", ["-json", imported.db], {
    input: readFileSync(join(root, "readout.sql"), "utf8"),
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(`[${result.stdout.trim().replace(/\]\s*\[/g, "],[")}]`);
}

const controlRun = normalize([], false, [{ type: "merged_pr", pr: "org/repo#7", ts: "2026-12-07T12:00:00Z" }]);
assert.equal(controlRun.status, 0, controlRun.stderr);
const control = new Database(controlRun.db, { readonly: true });
assert.deepEqual(control.query("SELECT machine,arm FROM pr_merges").all(), [{ machine: "Beelink", arm: "control" }]);
control.close();

const identities = readout(
  [
    ...["M4 Max", "Beelink"].flatMap((machine) => {
      const host = { machine, arm: machine === "Beelink" ? "control" : "treatment" };
      return [
        decision(host),
        decision({ ...host, ts: "2026-12-07T13:00:00Z" }),
        revert(host),
        revert({ ...host, ts: "2026-12-07T13:00:00Z" }),
        reopen(host),
        reopen({ ...host, ts: "2026-12-07T13:00:00Z" }),
      ];
    }),
    merge(),
  ],
  [merge({ machine: "Beelink", arm: "control", ts: "2026-12-07T13:00:00Z" })],
);
for (const machine of ["M4 Max", "Beelink"]) {
  const host = identities[0].find((row: { machine: string }) => row.machine === machine);
  assert.equal(host.human_asks, 1, `${machine}: machine-local question`);
  assert.equal(host.reverts, 1, `${machine}: machine-local revert`);
  assert.equal(host.owner_overturns, 1, `${machine}: machine-local reopen`);
}
assert.equal(identities[0].find((row: { machine: string }) => row.machine === "Beelink").merged_prs, 1);
assert.equal(identities[2][0].duplicate_decision_rows, 2);
assert.equal(identities[2][0].duplicate_revert_rows, 2);
assert.equal(identities[2][0].duplicate_reopen_rows, 2);
assert.equal(identities[2][0].duplicate_merge_rows, 1);

const ordering = readout([
  decision({ ts: "2026-12-07T12:00:00.002Z" }),
  decision({ ts: "2026-12-07T12:00:00.001Z", chooser: "council" }),
  merge({ ts: "2026-12-07T12:00:00.002Z" }),
  merge({ ts: "2026-12-07T12:00:00.001Z", merged_at: "2026-12-13T06:00:00Z" }),
  revert({ ts: "2026-12-07T12:00:00.002Z" }),
  revert({ ts: "2026-12-07T12:00:00.001Z", reverted_at: "2026-12-13T06:00:00Z" }),
  reopen({ ts: "2026-12-07T12:00:00.002Z" }),
  reopen({ ts: "2026-12-07T12:00:00.001Z", changed_outcome: false }),
]);
const orderedHost = ordering[0].find((row: { machine: string }) => row.machine === "M4 Max");
assert.equal(orderedHost.human_asks, 1);
assert.equal(orderedHost.council_decisions, 0);
assert.equal(orderedHost.merged_prs, 1);
assert.equal(orderedHost.reverts, 1);
assert.equal(orderedHost.owner_overturns, 1);

const times = [
  "2026-12-06T05:59:59.999Z",
  "2026-12-06T06:00:00.000Z",
  "2026-12-13T06:00:00Z",
  "2026-12-13T06:00:00.500Z",
];
const window = readout(
  times.flatMap((time, index) => [
    decision({ decision_id: `human-${index}`, asked_at: time, answered_at: time }),
    decision({ decision_id: `council-${index}`, chooser: "council", asked_at: time, answered_at: time }),
    decision({ decision_id: `policy-${index}`, chooser: "unattended-policy", asked_at: time, answered_at: time }),
    merge({ number: index + 1, merged_at: time }),
    revert({ revert_id: String(index), reverted_at: time }),
    reopen({ reopen_id: String(index), asked_at: time, answered_at: time }),
  ]),
);
const windowHost = window[0].find((row: { machine: string }) => row.machine === "M4 Max");
for (const field of ["human_asks", "council_decisions", "merged_prs", "reverts", "owner_overturns"]) {
  assert.equal(windowHost[field], 1, `half-open numeric window: ${field}`);
}
assert.equal(window[2][0].outside_window_rows, 18);

const membership = readout([
  decision({
    decision_id: "pre-council",
    asked_at: "2026-12-05T10:00:00Z",
    answered_at: "2026-12-07T10:00:00Z",
    chooser: "council",
  }),
  decision({
    decision_id: "pre-policy",
    asked_at: "2026-12-05T10:00:00Z",
    answered_at: "2026-12-07T10:00:00Z",
    chooser: "unattended-policy",
  }),
  decision({
    decision_id: "post-council",
    machine: "M4 Pro",
    asked_at: "2026-12-12T10:00:00Z",
    answered_at: "2026-12-14T10:00:00Z",
    chooser: "council",
  }),
  decision({
    decision_id: "post-policy",
    machine: "M4 Pro",
    asked_at: "2026-12-12T10:00:00Z",
    answered_at: "2026-12-14T10:00:00Z",
    chooser: "unattended-policy",
  }),
  decision({
    decision_id: "pending-council",
    machine: "ZFlow",
    answered_at: null,
    answer: null,
    picked_recommended: null,
    chooser: "council",
  }),
  decision({
    decision_id: "pending-policy",
    machine: "ZFlow",
    answered_at: null,
    answer: null,
    picked_recommended: null,
    chooser: "unattended-policy",
  }),
]);
const preMembership = membership[0].find((row: { machine: string }) => row.machine === "M4 Max");
assert.equal(preMembership.council_decisions, 0);
const postMembership = membership[0].find((row: { machine: string }) => row.machine === "M4 Pro");
assert.equal(postMembership.council_decisions, 1);
const pendingMembership = membership[0].find((row: { machine: string }) => row.machine === "ZFlow");
assert.equal(pendingMembership.council_decisions, 0);
assert.equal(membership[2][0].outside_window_rows, 2);

const boundary = readout([
  ...[null, "2026-12-13T06:00:00Z", "2026-12-13T06:00:00.500Z", "2026-12-13T05:00:00Z"].map((answer, index) =>
    decision({
      decision_id: String(index),
      asked_at: "2026-12-13T04:00:00Z",
      answered_at: answer,
      ...(answer === null ? { answer: null, picked_recommended: null } : {}),
    }),
  ),
  decision({ decision_id: "mixed-latency", asked_at: "2026-12-07T12:00:00.500Z", answered_at: "2026-12-07T12:00:00Z" }),
  reopen({ reopen_id: "negative", asked_at: "2026-12-07T12:00:00.500Z", answered_at: "2026-12-07T12:00:00Z" }),
  decision({ decision_id: "unknown", machine: "Rogue Host" }),
]);
const boundaryHost = boundary[0].find((row: { machine: string }) => row.machine === "M4 Max");
assert.equal(boundaryHost.unresolved_asks_at_bound, 3);
assert.equal(boundary[1].find((row: { arm: string }) => row.arm === "treatment").unresolved_asks_at_bound, 3);
assert.equal(boundaryHost.human_asks, 4);
assert.equal(boundaryHost.human_wait_hours, 7);
assert.equal(boundaryHost.owner_overturns, 0);
assert.equal(boundaryHost.merged_prs, 0);
assert.equal(boundary[2][0].negative_latency_rows, 2);
assert.equal(boundary[2][0].unknown_machine_rows, 1);

const rounding = readout([
  ...["M4 Max", "M4 Pro", "ZFlow"].map((machine, index) =>
    decision({
      decision_id: `rounding-${index}`,
      machine,
      asked_at: "2026-12-07T10:00:00Z",
      answered_at: "2026-12-07T10:00:14.400Z",
    }),
  ),
  merge({ number: 77 }),
]);
for (const machine of ["M4 Max", "M4 Pro", "ZFlow"]) {
  assert.equal(rounding[0].find((row: { machine: string }) => row.machine === machine).human_wait_hours, 0);
}
const roundingArm = rounding[1].find((row: { arm: string }) => row.arm === "treatment");
assert.equal(roundingArm.human_wait_hours, 0.01, "three 14.4-second waits sum to 0.012 hours before rounding");
assert.equal(roundingArm.wait_hours_per_merged_pr, 0.01);
assert.deepEqual(
  rounding[3].find((row: { machine: string }) => row.machine === "M4 Max"),
  {
    machine: "M4 Max",
    rows_imported: 4,
    present: 1,
  },
);

const routes = readout([
  decision({
    decision_id: "split",
    asked_at: "2026-12-10T11:00:00Z",
    council_asked_at: "2026-12-10T09:00:00Z",
    answered_at: "2026-12-10T12:00:00Z",
    council_outcome: "split",
  }),
  decision({
    decision_id: "pending",
    machine: "ZFlow",
    asked_at: "2026-12-11T08:00:00Z",
    answered_at: null,
    answer: null,
    picked_recommended: null,
    chooser: "council",
    council_outcome: "seat-unavailable",
  }),
  decision({
    decision_id: "open-split",
    machine: "M4 Pro",
    ts: "2026-12-13T04:00:00Z",
    asked_at: "2026-12-13T04:00:00Z",
    council_asked_at: "2026-12-12T20:00:00Z",
    answered_at: null,
    answer: null,
    picked_recommended: null,
    council_outcome: "veto",
  }),
]);
const splitHost = routes[0].find((row: { machine: string }) => row.machine === "M4 Max");
assert.equal(splitHost.human_wait_hours, 1, "two council hours plus one human hour counts one");
const pendingHost = routes[0].find((row: { machine: string }) => row.machine === "ZFlow");
assert.equal(pendingHost.human_asks, 0);
assert.equal(pendingHost.human_wait_hours, 0);
assert.equal(pendingHost.council_decisions, 0);
const openSplitHost = routes[0].find((row: { machine: string }) => row.machine === "M4 Pro");
assert.equal(openSplitHost.human_wait_hours, 2, "open human escalation truncates at the cutoff");
assert.equal(openSplitHost.unresolved_asks_at_bound, 1);

const exports = normalize([], true);
assert.equal(exports.status, 0, exports.stderr);
const exportDb = new Database(exports.db);
assert.equal(exportDb.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM ledger_exports").get()?.n, 6);
assert.deepEqual(
  exportDb
    .query(
      "SELECT machine, present, rows_imported FROM ledger_exports WHERE machine IN ('M4 Pro', 'Mac Studio') ORDER BY machine",
    )
    .all(),
  [
    { machine: "M4 Pro", present: 0, rows_imported: 0 },
    { machine: "Mac Studio", present: 0, rows_imported: 0 },
  ],
);
exportDb.close();

const alternateRoster = spawnSync(
  "bun",
  [join(root, "normalize.ts"), "--db", join(workspace, "alternate-roster.db"), "--hosts", "five-hosts.tsv"],
  { encoding: "utf8" },
);
assert.ifError(alternateRoster.error);
assert.equal(alternateRoster.status, 1);
assert.match(alternateRoster.stderr, /unknown or malformed argument: --hosts/);
const unknownHost = spawnSync(
  "bun",
  [join(root, "normalize.ts"), "--db", join(workspace, "unknown-host.db"), "--ledger", "Rogue=ledger.jsonl"],
  { encoding: "utf8" },
);
assert.ifError(unknownHost.error);
assert.equal(unknownHost.status, 1);
assert.match(unknownHost.stderr, /unknown ledger host: Rogue/);
const repeatedDb = spawnSync(
  "bun",
  [join(root, "normalize.ts"), "--db", join(workspace, "first.db"), "--db", join(workspace, "second.db")],
  { encoding: "utf8" },
);
assert.ifError(repeatedDb.error);
assert.equal(repeatedDb.status, 1);
assert.match(repeatedDb.stderr, /repeated --db option/);
const repeatedLedger = spawnSync(
  "bun",
  [
    join(root, "normalize.ts"),
    "--db",
    join(workspace, "repeated-ledger.db"),
    "--ledger",
    "M4 Max=first.jsonl",
    "--ledger",
    "M4 Max=second.jsonl",
  ],
  { encoding: "utf8" },
);
assert.ifError(repeatedLedger.error);
assert.equal(repeatedLedger.status, 1);
assert.match(repeatedLedger.stderr, /repeated ledger host: M4 Max/);

for (const factory of [decision, merge, revert, reopen]) {
  const valid: Record<string, unknown> = factory();
  for (const field of Object.keys(valid)) {
    const row = { ...valid };
    delete row[field];
    if (field === "council_outcome" || field === "council_asked_at") {
      assert.equal(normalize([row]).status, 0);
      continue;
    }
    const result = normalize([factory(), row]);
    assert.equal(result.status, 1, `${valid.event}: missing ${field}`);
    assert.match(result.stderr, /M4 Max line 2:/);
    const rejected = new Database(result.db);
    assert.equal(
      rejected.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get()?.n,
      0,
    );
    rejected.close();
  }
  for (const field of Object.keys(valid)) {
    for (const value of [{}, false]) {
      if (typeof valid[field] === "boolean" && value === false) continue;
      const result = normalize([{ ...valid, [field]: value }]);
      assert.equal(result.status, 1, `${valid.event}: invalid ${field}=${JSON.stringify(value)}`);
    }
  }
}
const controlEvent = normalize([{ event: "unknown\u001b]52;c;ZGF0YQ==\u0007" }]);
assert.equal(controlEvent.status, 1);
assert.ok(!controlEvent.stderr.includes("\u001b"));
assert.ok(!controlEvent.stderr.includes("\u0007"));
assert.ok(
  JSON.parse(controlEvent.stderr.trim().slice("normalize: ".length)).includes('"unknown\\u001b]52;c;ZGF0YQ==\\u0007"'),
);

const answerStates = [
  [null, null, null, 0],
  [null, null, true, 1],
  [null, null, false, 1],
  [null, "a", null, 1],
  [null, "a", true, 1],
  [null, "a", false, 1],
  ["2026-12-07T12:00:00Z", null, null, 1],
  ["2026-12-07T12:00:00Z", null, true, 1],
  ["2026-12-07T12:00:00Z", null, false, 1],
  ["2026-12-07T12:00:00Z", "a", null, 1],
  ["2026-12-07T12:00:00Z", "a", true, 0],
  ["2026-12-07T12:00:00Z", "a", false, 0],
] as const;
for (const chooser of ["human", "council", "unattended-policy"]) {
  for (const [answered_at, answer, picked_recommended, expectedStatus] of answerStates) {
    const result = normalize([decision({ chooser, answered_at, answer, picked_recommended })]);
    assert.equal(
      result.status,
      expectedStatus,
      `answer state ${JSON.stringify({ chooser, answered_at, answer, picked_recommended })}`,
    );
  }
}

for (const row of [
  null,
  [],
  1,
  "event",
  { event: "constructor" },
  { event: "__proto__" },
  decision({ chooser: "Human" }),
  decision({ arm: "Treatment" }),
  decision({ options: [1] }),
  decision({ council_outcome: "unanimous" }),
  decision({ council_outcome: "split" }),
  decision({ council_outcome: "split", council_asked_at: "2026-12-07T09:00:00Z", chooser: "council" }),
  decision({ council_outcome: "split", council_asked_at: "2026-12-07T11:00:00Z" }),
  decision({ council_outcome: "veto", council_asked_at: "2026-12-07T11:00:00Z" }),
  decision({ council_outcome: "seat-unavailable", answered_at: null, answer: null, picked_recommended: null }),
  decision({ council_outcome: "not-eligible", chooser: "council" }),
  decision({ council_asked_at: "2026-12-07T09:00:00Z" }),
  decision({ asked_at: "2026-02-30T12:00:00Z" }),
  decision({ answered_at: "yesterday" }),
  decision({ answered_at: null }),
  decision({ answer: null }),
  decision({ picked_recommended: null }),
  decision({ answered_at: null, answer: null }),
  decision({ answered_at: null, picked_recommended: null }),
  decision({ answer: null, picked_recommended: null }),
  decision({ council_outcome: "seat-unavailable", chooser: "council", answered_at: null }),
  ...["split", "veto"].map((council_outcome) =>
    decision({ council_outcome, council_asked_at: "2026-12-07T10:00:00.0002Z", asked_at: "2026-12-07T10:00:00.0001Z" }),
  ),
  merge({ number: 99, machine: "Rogue Host" }),
  merge({ number: 1.5 }),
  merge({ number: 0 }),
  merge({ number: "1" }),
  reopen({ changed_outcome: "true" }),
  decision({ picked_recommended: "true" }),
]) {
  assert.equal(normalize([row]).status, 1, `reject malformed event: ${JSON.stringify(row)}`);
}
assert.equal(
  normalize([
    decision({ answered_at: null, answer: null, picked_recommended: null }),
    reopen({ answered_at: null }),
    decision({ decision_id: "fraction", ts: "2026-12-07T12:00:00.500Z", picked_recommended: false }),
    decision({ decision_id: "equal-route", council_outcome: "veto", council_asked_at: "2026-12-07T10:00:00Z" }),
    ...["split", "veto"].map((council_outcome) =>
      decision({
        decision_id: council_outcome,
        council_outcome,
        council_asked_at: "2026-12-07T10:00:00.0002Z",
        asked_at: "2026-12-07T10:00:00.0003Z",
      }),
    ),
  ]).status,
  0,
);

const precision = readout([
  decision({ ts: "2026-12-07T12:00:00.0002Z" }),
  decision({ ts: "2026-12-07T12:00:00.0001000Z", chooser: "council" }),
  merge({ ts: "2026-12-07T12:00:00.00020Z" }),
  merge({ ts: "2026-12-07T12:00:00.0001Z", merged_at: "2026-12-13T06:00:00Z" }),
  revert({ ts: "2026-12-07T12:00:00.0002Z" }),
  revert({ ts: "2026-12-07T12:00:00.0001Z", reverted_at: "2026-12-13T06:00:00Z" }),
  reopen({ ts: "2026-12-07T12:00:00.0002Z" }),
  reopen({ ts: "2026-12-07T12:00:00.0001Z", changed_outcome: false }),
  decision({
    decision_id: "negative",
    asked_at: "2026-12-07T12:00:00.0002Z",
    answered_at: "2026-12-07T12:00:00.0001Z",
  }),
  reopen({ reopen_id: "negative", asked_at: "2026-12-07T12:00:00.0002Z", answered_at: "2026-12-07T12:00:00.0001Z" }),
]);
const precisionHost = precision[0].find((row: { machine: string }) => row.machine === "M4 Max");
assert.equal(precisionHost.human_asks, 1);
assert.equal(precisionHost.council_decisions, 0);
assert.equal(precisionHost.merged_prs, 1);
assert.equal(precisionHost.reverts, 1);
assert.equal(precisionHost.owner_overturns, 1);
assert.equal(precision[2][0].negative_latency_rows, 2);

const fineBounds = readout([
  ...[
    "2026-12-06T05:59:59.9999999999999999999999Z",
    "2026-12-06T06:00:00.0000000000000000000000Z",
    "2026-12-13T05:59:59.9999999999999999999999Z",
    "2026-12-13T06:00:00.0000000000000000000001Z",
  ].flatMap((time, index) => [
    decision({ decision_id: String(index), asked_at: time, answered_at: time }),
    merge({ number: index + 1, merged_at: time }),
    revert({ revert_id: String(index), reverted_at: time }),
    reopen({ reopen_id: String(index), asked_at: time, answered_at: time }),
  ]),
]);
const fineHost = fineBounds[0].find((row: { machine: string }) => row.machine === "M4 Max");
for (const field of ["human_asks", "merged_prs", "reverts", "owner_overturns"]) assert.equal(fineHost[field], 2);
assert.equal(fineHost.unresolved_asks_at_bound, 0);
assert.equal(fineBounds[2][0].outside_window_rows, 8);

const fractionWait = readout([
  decision({ asked_at: "2026-12-07T12:00:00.0002Z", answered_at: "2026-12-07T12:00:18.0001Z" }),
]);
assert.equal(fractionWait[0].find((row: { machine: string }) => row.machine === "M4 Max").human_wait_hours, 0);
const aboveRounding = readout([
  decision({ asked_at: "2026-12-07T12:00:00.0001Z", answered_at: "2026-12-07T12:00:18.0002Z" }),
]);
assert.equal(aboveRounding[0].find((row: { machine: string }) => row.machine === "M4 Max").human_wait_hours, 0.01);

const canonical = normalize([
  decision({ ts: "2026-12-07T12:00:00.123456789123456789000Z" }),
  decision({ ts: "2026-12-07T12:00:00.000Z", chooser: "council" }),
  decision({ ts: "2026-12-07T12:00:00Z", chooser: "unattended-policy" }),
]);
assert.equal(canonical.status, 0, canonical.stderr);
const canonicalDb = new Database(canonical.db);
assert.deepEqual(canonicalDb.query("SELECT ts FROM decisions ORDER BY rowid").all(), [
  { ts: "2026-12-07T12:00:00.123456789123456789Z" },
  { ts: "2026-12-07T12:00:00.0Z" },
  { ts: "2026-12-07T12:00:00.0Z" },
]);
canonicalDb.close();
const sameInstant = readout([
  decision({ ts: "2026-12-07T12:00:00.1000Z", chooser: "council" }),
  decision({ ts: "2026-12-07T12:00:00.1Z" }),
]);
assert.equal(sameInstant[0].find((row: { machine: string }) => row.machine === "M4 Max").human_asks, 1);

const unreadable = spawnSync(
  "bun",
  [
    join(root, "normalize.ts"),
    "--db",
    join(workspace, "unreadable.db"),
    "--ledger",
    `M4 Max=${canonical.db}/child.jsonl`,
  ],
  { encoding: "utf8" },
);
assert.ifError(unreadable.error);
assert.equal(unreadable.status, 1);
assert.match(unreadable.stderr, /cannot read export/);
const unreadableDb = new Database(join(workspace, "unreadable.db"));
assert.equal(
  unreadableDb.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get()?.n,
  0,
);
unreadableDb.close();

const malformedPath = join(workspace, "control-json.jsonl");
writeFileSync(malformedPath, '{"event":"bad\u001b]52;c;payload\u0007" invalid}');
const malformedJson = spawnSync(
  "bun",
  [join(root, "normalize.ts"), "--db", join(workspace, "control-json.db"), "--ledger", `M4 Max=${malformedPath}`],
  { encoding: "utf8" },
);
assert.equal(malformedJson.status, 1);
assert.ok(!/[\x00-\x08\x0b-\x1f\x7f]/.test(malformedJson.stderr));

// Host-format adapter (adapt.ts): legacy ledger shapes normalize into the
// canonical schema end to end, deduplicate in the readout like canonical
// rewrites, and fail closed with named diagnostics when they cannot map.
const legacy = readout([
  {
    ts: "2026-12-07T10:00:00Z",
    decision_id: "legacy-1",
    latency_s: null,
    asked_at: "2026-12-07T10:00:00Z",
    chooser: "human",
    kind: "choice",
    question: "Which?",
    options: ["a", "b"],
    recommended: "a",
  },
  decision({ decision_id: "legacy-1" }),
  {
    type: "decision",
    id: "legacy-2",
    ts: "2026-12-07T11:00:00Z",
    asked_at: "2026-12-07T10:00:00Z",
    answered_at: "2026-12-07T11:00:00Z",
    chooser: "council",
    kind: "choice",
    question: "Which?",
    options: ["a", "b"],
    recommended: "a",
    answer: "a",
    picked_recommended: true,
  },
  {
    event: "owner_ask",
    decision_id: "legacy-3",
    ts: "2026-12-07T08:00:00Z",
    asked_at: "2026-12-07T08:00:00Z",
    kind: "choice",
    question: "Which?",
    options: ["a", "b"],
    recommended: "a",
  },
  {
    event: "owner_answer",
    decision_id: "legacy-3",
    ts: "2026-12-07T09:00:00Z",
    answered_at: "2026-12-07T09:00:00Z",
    answer: "a",
  },
  { kind: "merged_pr", ts: "2026-12-07T12:00:00Z", pr: "acme/api#201" },
  { type: "merged_pr", ts: "2026-12-07T12:05:00Z", repo: "acme/api", number: 201, merged_at: "2026-12-07T12:00:00Z" },
]);
const legacyHost = legacy[0].find((row: { machine: string }) => row.machine === decision().machine);
assert.equal(legacyHost.human_asks, 2, "adapted human asks (rewritten log row + owner pair)");
assert.equal(legacyHost.human_wait_hours, 3, "adapted wait hours (2h + 1h)");
assert.equal(legacyHost.council_decisions, 1, "adapted council decision");
assert.equal(legacyHost.merged_prs, 1, "adapted merge counted once");
assert.equal(legacy[2][0].duplicate_decision_rows, 1, "cross-shape rewrite deduplicates");
assert.equal(legacy[2][0].duplicate_merge_rows, 1, "cross-shape merge deduplicates");

const legacyLatency = readout([
  {
    ts: "2026-12-07T11:00:00Z",
    decision_id: "legacy-latency",
    latency_s: 3600,
    asked_at: "2026-12-07T10:00:00Z",
    chooser: "human",
    kind: "choice",
    question: "Which?",
    options: ["a", "b"],
    recommended: "a",
    answer: "b",
    picked_recommended: false,
  },
]);
assert.equal(
  legacyLatency[0].find((row: { machine: string }) => row.machine === decision().machine).human_wait_hours,
  1,
  "latency_s derives answered_at for wait hours",
);

const vetoNoCouncilTime = normalize([
  {
    verdict: "veto",
    decision_id: "legacy-veto",
    ts: "2026-12-07T12:00:00Z",
    asked_at: "2026-12-07T11:00:00Z",
    answered_at: "2026-12-07T12:00:00Z",
    chooser: "human",
    kind: "choice",
    question: "Which?",
    options: ["a", "b"],
    recommended: "a",
    answer: "a",
    picked_recommended: true,
  },
]);
assert.equal(vetoNoCouncilTime.status, 1);
assert.match(vetoNoCouncilTime.stderr, /line 1: decision legacy-veto: veto requires council_asked_at/);

const unknownLegacy = normalize([{ event: "mystery", note: "unmapped shape" }]);
assert.equal(unknownLegacy.status, 1);
assert.match(unknownLegacy.stderr, /unknown-row/);

const missingAsk = normalize([
  {
    type: "decision",
    id: "legacy-no-ask",
    ts: "2026-12-07T12:00:00Z",
    answered_at: "2026-12-07T12:00:00Z",
    chooser: "human",
    kind: "choice",
    question: "Which?",
    options: ["a", "b"],
    recommended: "a",
    answer: "a",
    picked_recommended: true,
  },
]);
assert.equal(missingAsk.status, 1);
assert.match(missingAsk.stderr, /missing asked_at/);

console.log("regressions: identity, time, routing, inventory and schema checks passed");
