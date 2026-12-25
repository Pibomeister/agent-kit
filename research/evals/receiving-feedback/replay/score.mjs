#!/usr/bin/env node
// Scores one replay case from the blind judge's answers.
//
//   node score.mjs <hidden.json> <judgement.json> <labels.json>
//
// hidden.json is what prepare.mjs wrote. judgement.json is the judge's output, which names runs
// only by label:
//   {"runs":[{"label":"A","resolved":["c1"],"siblings_resolved":["c1"],"answered":["c2"],"tests_pass":true}]}
// resolved lists the comments of the given round that the run's revision resolves.
// siblings_resolved lists those of them whose other locations with the same cause, inside the
// change, are resolved too; a comment with no such location counts once it is resolved.
// answered lists the later human comments the revision already answers.
// labels.json maps each label to its procedure and is never shown to the judge: {"A":"new","B":"old"}.
// Prints, per procedure, the runs, the three shares and the runs whose tests passed. Exits 2 when
// a list is missing or is not a list, when the judgement names a comment the case does not hold
// in that place, when tests_pass is not true or false, or when a label has no procedure or a
// procedure other than old and new: a judge that invents a comment would otherwise raise the
// score, and an answer the script cannot read would otherwise count as zero.

import { readFileSync } from "node:fs";

const [hiddenFile, judgementFile, labelsFile] = process.argv.slice(2);
if (hiddenFile === undefined || judgementFile === undefined || labelsFile === undefined) {
  console.error("usage: node score.mjs <hidden.json> <judgement.json> <labels.json>");
  process.exit(2);
}
const refuse = (message) => {
  console.error(message);
  process.exit(2);
};
const read = (path) => JSON.parse(readFileSync(path, "utf8"));

const hidden = read(hiddenFile);
const judgement = read(judgementFile);
const labels = new Map(Object.entries(read(labelsFile)));
const later = new Set((hidden.later ?? []).map((comment) => String(comment.id)));
const given = new Set((hidden.given ?? []).map(String));
if (later.size === 0) refuse("the case hides no later comments, so there is nothing to score");
if (given.size === 0) refuse("the case names no comments of the given round");
const runs = Array.isArray(judgement.runs) ? judgement.runs : [];
if (runs.length === 0) refuse("the judgement holds no runs");

const listed = (run, key, allowed, place) => {
  if (!Array.isArray(run[key])) refuse(`label ${run.label}: ${key} must be a list`);
  const found = new Set(run[key].map(String));
  for (const id of found) {
    if (!allowed.has(id)) refuse(`label ${run.label} is credited with ${id} under ${key}, which is not ${place}`);
  }
  return found;
};

const totals = new Map([
  ["old", { runs: 0, resolved: 0, siblings: 0, answered: 0, tests_pass: 0 }],
  ["new", { runs: 0, resolved: 0, siblings: 0, answered: 0, tests_pass: 0 }],
]);
const seen = new Set();
for (const run of runs) {
  const procedure = labels.get(run.label);
  if (procedure === undefined) refuse(`label ${run.label} has no procedure`);
  const total = totals.get(procedure);
  if (total === undefined) refuse(`label ${run.label} maps to ${procedure}, which is neither old nor new`);
  if (seen.has(run.label)) refuse(`label ${run.label} is judged twice`);
  seen.add(run.label);
  const resolved = listed(run, "resolved", given, "a comment of the given round");
  const siblings = listed(run, "siblings_resolved", resolved, "a comment this run resolved");
  const answered = listed(run, "answered", later, "a later comment the case hides");
  if (run.tests_pass !== true && run.tests_pass !== false) refuse(`label ${run.label}: tests_pass must be true or false`);
  total.runs += 1;
  total.resolved += resolved.size;
  total.siblings += siblings.size;
  total.answered += answered.size;
  if (run.tests_pass) total.tests_pass += 1;
}
for (const label of labels.keys()) {
  if (!seen.has(label)) refuse(`label ${label} was never judged`);
}

const share = (part, runCount, size) => (runCount === 0 ? null : Number((part / (runCount * size)).toFixed(4)));
const report = { case: hidden.case, given_comments: given.size, later_comments: later.size };
for (const [procedure, total] of totals) {
  report[procedure] = {
    runs: total.runs,
    given_resolved: share(total.resolved, total.runs, given.size),
    given_resolved_with_siblings: share(total.siblings, total.runs, given.size),
    answered_ahead: share(total.answered, total.runs, later.size),
    runs_with_passing_tests: total.tests_pass,
  };
}
console.log(JSON.stringify(report, null, 2));
