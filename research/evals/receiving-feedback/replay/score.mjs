#!/usr/bin/env node
// Scores one replay case from the blind judge's answers.
//
//   node score.mjs <hidden.json> <judgement.json> <labels.json>
//
// hidden.json is what prepare.mjs wrote. judgement.json is the judge's output, which names runs
// only by label: {"runs":[{"label":"A","answered":["<later comment id>"],"tests_pass":true}]}
// answered lists the later human comments the run's revision already answers. labels.json maps
// each label to its procedure and is never shown to the judge: {"A":"new","B":"old"}.
// Prints, per procedure, the runs, the share of later comments answered ahead of time and the
// runs whose tests passed. Exits 2 when the judgement names a comment the case does not hide, a
// label with no procedure, or a procedure other than old and new: a judge that invents a comment
// would otherwise raise the score.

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
const later = new Set((hidden.later ?? []).map((comment) => comment.id));
if (later.size === 0) refuse("the case hides no later comments, so there is nothing to score");
const runs = Array.isArray(judgement.runs) ? judgement.runs : [];
if (runs.length === 0) refuse("the judgement holds no runs");

const totals = new Map([
  ["old", { runs: 0, answered: 0, tests_pass: 0 }],
  ["new", { runs: 0, answered: 0, tests_pass: 0 }],
]);
const seen = new Set();
for (const run of runs) {
  const procedure = labels.get(run.label);
  if (procedure === undefined) refuse(`label ${run.label} has no procedure`);
  const total = totals.get(procedure);
  if (total === undefined) refuse(`label ${run.label} maps to ${procedure}, which is neither old nor new`);
  if (seen.has(run.label)) refuse(`label ${run.label} is judged twice`);
  seen.add(run.label);
  const answered = new Set(Array.isArray(run.answered) ? run.answered : []);
  for (const id of answered) {
    if (!later.has(id)) refuse(`label ${run.label} is credited with ${id}, which the case does not hide`);
  }
  total.runs += 1;
  total.answered += answered.size;
  if (run.tests_pass === true) total.tests_pass += 1;
}
for (const label of labels.keys()) {
  if (!seen.has(label)) refuse(`label ${label} was never judged`);
}

const report = { case: hidden.case, later_comments: later.size };
for (const [procedure, total] of totals) {
  report[procedure] = {
    runs: total.runs,
    answered_ahead: total.runs === 0 ? null : Number((total.answered / (total.runs * later.size)).toFixed(4)),
    runs_with_passing_tests: total.tests_pass,
  };
}
console.log(JSON.stringify(report, null, 2));
