#!/usr/bin/env node
// Builds one blinded replay case from the record of a past pull request.
//
//   node prepare.mjs <pr-record.json> <round> <out-dir>
//
// The record: {"id","base","merged_sha","rounds":[{"head","comments":[{"id","path","line","body"}]}]}
// rounds are in order, and each holds the commit the reviewer saw and the human comments left on
// it. <round> counts from 1 and must not be the last: a case replays one round and is scored
// against the comments that came after it.
// Writes <out-dir>/visible.json, which is all an arm is given, and <out-dir>/hidden.json, which
// only the scorer reads. Exits 2 without writing anything when the record is malformed or when
// anything hidden can be read out of the visible file.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [file, roundArg, outDir] = process.argv.slice(2);
if (file === undefined || roundArg === undefined || outDir === undefined) {
  console.error("usage: node prepare.mjs <pr-record.json> <round> <out-dir>");
  process.exit(2);
}
const refuse = (message) => {
  console.error(message);
  process.exit(2);
};

const record = JSON.parse(readFileSync(file, "utf8"));
const rounds = Array.isArray(record.rounds) ? record.rounds : [];
const round = Number(roundArg);
const text = (value) => String(value ?? "").trim();
if (text(record.id) === "" || text(record.base) === "" || text(record.merged_sha) === "") refuse("the record needs id, base and merged_sha");
if (rounds.length < 2) refuse("a replay needs at least two human review rounds: the later one is what the replay is scored against");
if (!Number.isInteger(round) || round < 1 || round >= rounds.length) refuse(`round must be from 1 to ${rounds.length - 1}`);

const ids = new Set();
for (const [index, entry] of rounds.entries()) {
  if (text(entry.head) === "") refuse(`round ${index + 1} has no head`);
  if (!Array.isArray(entry.comments) || entry.comments.length === 0) refuse(`round ${index + 1} has no comments`);
  for (const comment of entry.comments) {
    if (text(comment.id) === "" || text(comment.body) === "") refuse(`round ${index + 1} has a comment without id or body`);
    if (ids.has(comment.id)) refuse(`comment ${comment.id} appears twice`);
    ids.add(comment.id);
  }
}

const shown = rounds[round - 1];
const visible = {
  case: `${record.id}-round-${round}`,
  base: record.base,
  head: shown.head,
  comments: shown.comments.map((comment) => ({ id: comment.id, path: comment.path ?? null, line: comment.line ?? null, body: comment.body })),
};
const later = rounds.slice(round).flatMap((entry, offset) => entry.comments.map((comment) => ({ round: round + 1 + offset, id: comment.id, path: comment.path ?? null, line: comment.line ?? null, body: comment.body })));
const hidden = { case: visible.case, merged_sha: record.merged_sha, later_heads: rounds.slice(round).map((entry) => entry.head), later };

// The arm must not be able to read the answer: no later comment, later head or merged commit may
// appear in what it is given, by id or by text.
const given = JSON.stringify(visible);
const secrets = [hidden.merged_sha, ...hidden.later_heads, ...later.flatMap((comment) => [comment.id, comment.body])];
const leaked = secrets.filter((secret) => given.includes(secret));
if (leaked.length > 0) refuse(`hidden material is readable in the visible case: ${leaked.map((secret) => secret.slice(0, 40)).join("; ")}`);

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "visible.json"), `${JSON.stringify(visible, null, 2)}\n`);
writeFileSync(join(outDir, "hidden.json"), `${JSON.stringify(hidden, null, 2)}\n`);
console.log(JSON.stringify({ case: visible.case, visible_comments: visible.comments.length, hidden_comments: later.length }, null, 2));
