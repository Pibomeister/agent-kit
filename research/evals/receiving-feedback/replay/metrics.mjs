#!/usr/bin/env node
// The two review measures, computed from round records.
//
//   node metrics.mjs <records.jsonl>
//
// One JSON object per line, one line per review round of one pull request:
//   {"pr":"a-1","round":1,"merged":true,"change_requests":3,"valid":2,"repeats":0}
// change_requests counts the human comments of that round that asked for a change, valid those of
// them judged valid or partly valid, and repeats the valid ones whose cause already appeared in an
// earlier round or an earlier pull request. Only merged pull requests are measured.
// Prints {"merged_prs","rounds_per_merged_pr","share_at_most_one_round","repeat_theme_rate"} and
// exits 0. A malformed record exits 2 with the line number, and so does a pull request whose
// rounds do not run 1, 2, 3 with none missing: a silently dropped round would lower the first
// measure. A missing last round cannot be seen: the records then look like those of a shorter pull
// request, and the first measure comes out low. Check the last round against the pull request.

import { readFileSync } from "node:fs";

const [file] = process.argv.slice(2);
if (file === undefined) {
  console.error("usage: node metrics.mjs <records.jsonl>");
  process.exit(2);
}

const refuse = (message) => {
  console.error(message);
  process.exit(2);
};
const count = (value) => Number.isInteger(value) && value >= 0;

const prs = new Map();
const lines = readFileSync(file, "utf8").split("\n");
for (const [index, line] of lines.entries()) {
  if (line.trim() === "") continue;
  const at = `line ${index + 1}`;
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    refuse(`${at}: not JSON`);
  }
  if (record === null || Array.isArray(record) || String(record.pr ?? "").trim() === "") refuse(`${at}: pr is missing`);
  if (!Number.isInteger(record.round) || record.round < 1) refuse(`${at}: round must be an integer from 1`);
  if (record.merged !== true && record.merged !== false) refuse(`${at}: merged must be true or false`);
  for (const key of ["change_requests", "valid", "repeats"]) {
    if (!count(record[key])) refuse(`${at}: ${key} must be a count`);
  }
  if (record.valid > record.change_requests) refuse(`${at}: valid exceeds change_requests`);
  if (record.repeats > record.valid) refuse(`${at}: repeats exceeds valid`);
  const pr = String(record.pr).trim();
  const seen = prs.get(pr) ?? { merged: record.merged, rounds: new Map() };
  if (seen.merged !== record.merged) refuse(`${at}: ${pr} is recorded both merged and not merged`);
  if (seen.rounds.has(record.round)) refuse(`${at}: ${pr} round ${record.round} is recorded twice`);
  seen.rounds.set(record.round, record);
  prs.set(pr, seen);
}
for (const [pr, { rounds }] of prs) {
  for (let round = 1; round <= rounds.size; round += 1) {
    if (!rounds.has(round)) refuse(`${pr}: round ${round} is missing`);
  }
}

let merged = 0;
let humanRounds = 0;
let atMostOne = 0;
let valid = 0;
let repeats = 0;
for (const { merged: isMerged, rounds } of prs.values()) {
  if (!isMerged) continue;
  merged += 1;
  let asked = 0;
  for (const record of rounds.values()) {
    if (record.change_requests > 0) asked += 1;
    valid += record.valid;
    repeats += record.repeats;
  }
  humanRounds += asked;
  if (asked <= 1) atMostOne += 1;
}

const ratio = (part, whole) => (whole === 0 ? null : Number((part / whole).toFixed(4)));
console.log(
  JSON.stringify(
    {
      merged_prs: merged,
      rounds_per_merged_pr: ratio(humanRounds, merged),
      share_at_most_one_round: ratio(atMostOne, merged),
      repeat_theme_rate: ratio(repeats, valid),
    },
    null,
    2,
  ),
);
