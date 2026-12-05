import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";

const root = import.meta.dir;
const workspace = process.argv[2];
const hostsFile = process.argv[3];
let sequence = 0;

const decision = (changes: Record<string, unknown> = {}) => ({
  event: "decision", machine: "M4 Max", arm: "treatment", ts: "2026-12-07T12:00:00Z",
  decision_id: "1", asked_at: "2026-12-07T10:00:00Z", answered_at: "2026-12-07T12:00:00Z",
  chooser: "human", kind: "choice", question: "Which?", options: ["a", "b"],
  recommended: "a", answer: "a", picked_recommended: true, council_outcome: null,
  free_text: "", ...changes,
});
const merge = (changes: Record<string, unknown> = {}) => ({
  event: "pr_merged", machine: "M4 Max", arm: "treatment", ts: "2026-12-07T12:00:00Z",
  repo: "acme/api", number: 1, merged_at: "2026-12-07T12:00:00Z", ...changes,
});
const revert = (changes: Record<string, unknown> = {}) => ({
  event: "revert", machine: "M4 Max", arm: "treatment", ts: "2026-12-07T12:00:00Z",
  revert_id: "1", repo: "acme/api", number: 2, reverted_at: "2026-12-07T12:00:00Z",
  reverts_pr_id: "acme/api#1", free_text: "", ...changes,
});
const reopen = (changes: Record<string, unknown> = {}) => ({
  event: "reopen", machine: "M4 Max", arm: "treatment", ts: "2026-12-07T12:00:00Z",
  reopen_id: "1", reopens_decision_id: "1", asked_at: "2026-12-07T10:00:00Z",
  answered_at: "2026-12-07T12:00:00Z", chooser: "human", changed_outcome: true,
  free_text: "", ...changes,
});

function normalize(rows: unknown[], includeMissing = false) {
  const prefix = join(workspace, `regression-${sequence++}`);
  const ledger = `${prefix}.jsonl`;
  const db = `${prefix}.db`;
  writeFileSync(ledger, rows.map((row) => JSON.stringify(row)).join("\n"));
  const result = spawnSync("bun", [join(root, "normalize.ts"), "--db", db, "--hosts", hostsFile,
    "--ledger", `M4 Max=${ledger}`,
    ...(includeMissing ? ["--ledger", `Mac Studio=${prefix}-missing.jsonl`] : []),
  ], { encoding: "utf8" });
  assert.ifError(result.error);
  return { ...result, db };
}

function readout(rows: unknown[]) {
  const imported = normalize(rows);
  assert.equal(imported.status, 0, imported.stderr);
  const result = spawnSync("sqlite3", ["-json", imported.db], {
    input: readFileSync(join(root, "readout.sql"), "utf8"), encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(`[${result.stdout.trim().replace(/\]\s*\[/g, "],[")}]`);
}

const identities = readout([
  ...["M4 Max", "Beelink"].flatMap((machine) => {
    const host = { machine, arm: machine === "Beelink" ? "control" : "treatment" };
    return [decision(host), decision({ ...host, ts: "2026-12-07T13:00:00Z" }),
      revert(host), revert({ ...host, ts: "2026-12-07T13:00:00Z" }),
      reopen(host), reopen({ ...host, ts: "2026-12-07T13:00:00Z" })];
  }),
  merge(), merge({ machine: "Beelink", arm: "control", ts: "2026-12-07T13:00:00Z" }),
]);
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
  decision({ ts: "2026-12-07T12:00:00.500Z" }), decision({ chooser: "council" }),
  merge({ ts: "2026-12-07T12:00:00.500Z" }), merge({ merged_at: "2026-12-13T06:00:00Z" }),
  revert({ ts: "2026-12-07T12:00:00.500Z" }), revert({ reverted_at: "2026-12-13T06:00:00Z" }),
  reopen({ ts: "2026-12-07T12:00:00.500Z" }), reopen({ changed_outcome: false }),
]);
const orderedHost = ordering[0].find((row: { machine: string }) => row.machine === "M4 Max");
assert.equal(orderedHost.human_asks, 1);
assert.equal(orderedHost.council_decisions, 0);
assert.equal(orderedHost.merged_prs, 1);
assert.equal(orderedHost.reverts, 1);
assert.equal(orderedHost.owner_overturns, 1);

const times = ["2026-12-06T05:59:59.999Z", "2026-12-06T06:00:00.000Z",
  "2026-12-13T06:00:00Z", "2026-12-13T06:00:00.500Z"];
const window = readout(times.flatMap((time, index) => [
  decision({ decision_id: `human-${index}`, asked_at: time, answered_at: time }),
  decision({ decision_id: `council-${index}`, chooser: "council", asked_at: time, answered_at: time }),
  decision({ decision_id: `policy-${index}`, chooser: "unattended-policy", asked_at: time, answered_at: time }),
  merge({ number: index + 1, merged_at: time }),
  revert({ revert_id: String(index), reverted_at: time }),
  reopen({ reopen_id: String(index), asked_at: time, answered_at: time }),
]));
const windowHost = window[0].find((row: { machine: string }) => row.machine === "M4 Max");
for (const field of ["human_asks", "council_decisions", "unattended_decisions", "merged_prs", "reverts", "owner_overturns"]) {
  assert.equal(windowHost[field], 1, `half-open numeric window: ${field}`);
}
assert.equal(window[2][0].outside_window_rows, 18);

const boundary = readout([
  ...[null, "2026-12-13T06:00:00Z", "2026-12-13T06:00:00.500Z", "2026-12-13T05:00:00Z"]
    .map((answer, index) => decision({ decision_id: String(index), asked_at: "2026-12-13T04:00:00Z", answered_at: answer })),
  decision({ decision_id: "mixed-latency", asked_at: "2026-12-07T12:00:00.500Z", answered_at: "2026-12-07T12:00:00Z" }),
]);
assert.equal(boundary[0].find((row: { machine: string }) => row.machine === "M4 Max").unresolved_asks_at_bound, 3);
assert.equal(boundary[1].find((row: { arm: string }) => row.arm === "treatment").unresolved_asks_at_bound, 3);
assert.equal(boundary[0].find((row: { machine: string }) => row.machine === "M4 Max").human_wait_hours, 7);
assert.equal(boundary[2][0].negative_latency_rows, 1);

const exports = normalize([], true);
assert.equal(exports.status, 0, exports.stderr);
const exportDb = new Database(exports.db);
assert.equal(exportDb.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM ledger_exports").get()?.n, 6);
assert.deepEqual(exportDb.query("SELECT machine, present, rows_imported FROM ledger_exports WHERE machine IN ('M4 Pro', 'Mac Studio') ORDER BY machine").all(), [
  { machine: "M4 Pro", present: 0, rows_imported: 0 },
  { machine: "Mac Studio", present: 0, rows_imported: 0 },
]);
exportDb.close();

for (const factory of [decision, merge, revert, reopen]) {
  const valid: Record<string, unknown> = factory();
  for (const field of Object.keys(valid)) {
    const row = { ...valid };
    delete row[field];
    if (field === "council_outcome") {
      assert.equal(normalize([row]).status, 0);
      continue;
    }
    const result = normalize([factory(), row]);
    assert.equal(result.status, 1, `${valid.event}: missing ${field}`);
    assert.match(result.stderr, /M4 Max line 2:/);
    const rejected = new Database(result.db);
    assert.equal(rejected.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get()?.n, 0);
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
for (const row of [null, [], 1, "event", { event: "constructor" }, { event: "__proto__" },
  decision({ chooser: "Human" }), decision({ arm: "Treatment" }),
  decision({ options: [1] }), decision({ council_outcome: "unanimous" }),
  decision({ asked_at: "2026-02-30T12:00:00Z" }), decision({ answered_at: "yesterday" }),
  merge({ number: 1.5 }), merge({ number: 0 }), merge({ number: "1" }),
  reopen({ changed_outcome: "true" }), decision({ picked_recommended: "true" }),
]) {
  assert.equal(normalize([row]).status, 1, `reject malformed event: ${JSON.stringify(row)}`);
}
assert.equal(normalize([decision({ answered_at: null, answer: null, picked_recommended: null }),
  reopen({ answered_at: null }), decision({ decision_id: "fraction", ts: "2026-12-07T12:00:00.500Z", picked_recommended: false }),
]).status, 0);
console.log("regressions: identity, time, inventory and schema checks passed");
