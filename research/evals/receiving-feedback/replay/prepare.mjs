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
// hidden material can be read out of the visible file.
//
// What the leak check covers: a later commit or the merged commit, by its full id or its first
// seven characters; a later comment's id of six characters or more; and any run of eight words
// from a later comment, or the whole of one that has four to seven, whatever its case, spacing,
// punctuation, Unicode form or invisible characters. What it cannot cover: a later comment of fewer than four words, which is counted in
// the output as unchecked; a paraphrase; and a quoted piece of the merged diff, which the record
// does not hold. A person reads the visible file for those.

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

const SHORT_SHA = 7;
const LONG_ID = 6;
const SHINGLE = 8;
const SHORTEST_CHECKED = 4;

const record = JSON.parse(readFileSync(file, "utf8"));
const rounds = Array.isArray(record.rounds) ? record.rounds : [];
const round = Number(roundArg);
const text = (value) => String(value ?? "").trim();
if (text(record.id) === "" || text(record.base) === "" || text(record.merged_sha) === "") refuse("the record needs id, base and merged_sha");
if (rounds.length < 2) refuse("a replay needs at least two human review rounds: the later one is what the replay is scored against");
if (!Number.isInteger(round) || round < 1 || round >= rounds.length) refuse(`round must be a whole number from 1 to ${rounds.length - 1}`);

const ids = new Set();
for (const [index, entry] of rounds.entries()) {
  if (text(entry.head) === "") refuse(`round ${index + 1} has no head`);
  if (!Array.isArray(entry.comments) || entry.comments.length === 0) refuse(`round ${index + 1} has no comments`);
  for (const comment of entry.comments) {
    if (text(comment.id) === "" || text(comment.body) === "") refuse(`round ${index + 1} has a comment without id or body`);
    if (ids.has(text(comment.id))) refuse(`comment ${text(comment.id)} appears twice`);
    ids.add(text(comment.id));
  }
}

// Ids are text from here on: a tracker that numbers its comments must not change what is compared.
const shape = (comment) => ({ id: text(comment.id), path: comment.path ?? null, line: comment.line ?? null, body: String(comment.body) });
const shown = rounds[round - 1];
const visible = {
  case: `${text(record.id)}-round-${round}`,
  base: text(record.base),
  head: text(shown.head),
  comments: shown.comments.map(shape),
};
const later = rounds.slice(round).flatMap((entry, offset) => entry.comments.map((comment) => ({ round: round + 1 + offset, ...shape(comment) })));
const hidden = {
  case: visible.case,
  merged_sha: text(record.merged_sha),
  later_heads: rounds.slice(round).map((entry) => text(entry.head)),
  given: visible.comments.map((comment) => comment.id),
  later,
};

// The check reads the values an arm will read, not their JSON encoding, in which a quote mark, a
// line break or a backslash is written differently from the comment it came from.
// One letter can be stored in several forms, and a zero-width character can sit inside a word.
const lower = (value) => String(value).normalize("NFKC").replace(/\p{Cf}/gu, "").toLowerCase();
const words = (value) => lower(value).split(/[^\p{L}\p{N}]+/u).filter((word) => word !== "");
const given = [visible.case, visible.base, visible.head, ...visible.comments.flatMap((comment) => [comment.id, comment.path ?? "", comment.body])];
const givenRaw = lower(given.join("\n"));
const givenWords = ` ${words(given.join("\n")).join(" ")} `;

const leaked = [];
for (const sha of [hidden.merged_sha, ...hidden.later_heads]) {
  if (givenRaw.includes(lower(sha).slice(0, SHORT_SHA))) leaked.push(`commit ${sha.slice(0, SHORT_SHA)}`);
}
let unchecked = 0;
for (const comment of later) {
  if (comment.id.length >= LONG_ID && givenRaw.includes(lower(comment.id))) leaked.push(`the id of comment ${comment.id}`);
  const body = words(comment.body);
  if (body.length < SHORTEST_CHECKED) {
    unchecked += 1;
    continue;
  }
  const size = Math.min(SHINGLE, body.length);
  for (let start = 0; start + size <= body.length; start += 1) {
    if (givenWords.includes(` ${body.slice(start, start + size).join(" ")} `)) {
      leaked.push(`the text of comment ${comment.id}`);
      break;
    }
  }
}
if (leaked.length > 0) refuse(`hidden material is readable in the visible case: ${leaked.join("; ")}`);

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "visible.json"), `${JSON.stringify(visible, null, 2)}\n`);
writeFileSync(join(outDir, "hidden.json"), `${JSON.stringify(hidden, null, 2)}\n`);
console.log(JSON.stringify({ case: visible.case, visible_comments: visible.comments.length, hidden_comments: later.length, unchecked_short_comments: unchecked }, null, 2));
