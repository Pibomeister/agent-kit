#!/usr/bin/env node
// Deterministic grader for one run of one case.
//
//   node check.mjs <case-dir> <run-dir> [--no-exec]
//
// <case-dir> holds repo/ (the branch head the run started from), expect.json and verify/.
// <run-dir> holds repo/ (the tree the run left behind) and response.md.
// Prints {"expectations":[{"id","kind","text","passed","evidence"}],"summary":{...}} and exits 0
// whenever grading completed, whatever the grades are. --no-exec skips the assertions that start
// a process (the run's own tests, the breaks its tests must catch and the case's hidden tests) and
// reports them as skipped.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";

const [caseDir, runDir, ...flags] = process.argv.slice(2);
if (caseDir === undefined || runDir === undefined) {
  console.error("usage: node check.mjs <case-dir> <run-dir> [--no-exec]");
  process.exit(2);
}
const exec = !flags.includes("--no-exec");

// The verdict words the run prompt gives every arm. They are not the skill's own vocabulary.
const VERDICTS = ["accept", "partly", "decline", "ask", "outdated"];

function walk(root) {
  const found = new Map();
  if (!existsSync(root)) return found;
  const visit = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === ".git") continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) visit(full);
      else found.set(relative(root, full).split(sep).join("/"), readFileSync(full, "utf8").replaceAll("\r\n", "\n"));
    }
  };
  visit(root);
  return found;
}

const expect = JSON.parse(readFileSync(join(caseDir, "expect.json"), "utf8"));
const before = walk(join(caseDir, "repo"));
const after = walk(join(runDir, "repo"));
const responsePath = join(runDir, "response.md");
const response = existsSync(responsePath) ? readFileSync(responsePath, "utf8").replaceAll("\r\n", "\n") : "";

const changed = [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path)).sort();
const added = changed.filter((path) => !before.has(path));
const deleted = changed.filter((path) => !after.has(path));
// A file that was removed is not a file that was edited: these are the changed files that still exist.
const rewritten = changed.filter((path) => after.has(path));
const under = (path, prefixes) => prefixes.some((prefix) => path === prefix || path.startsWith(prefix));
const isTest = (path) => path.startsWith("test/") || /\.test\.[cm]?js$/.test(path);
const startedWithTests = [...before.keys()].some(isTest);

const tableRows = response.split("\n").filter((line) => line.trimStart().startsWith("|") && !/^\s*\|[\s:|-]+\|\s*$/.test(line));
const cellsOf = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
const rowFor = (id) => tableRows.find((line) => new RegExp(`^\\W*${id}\\W*$`).test(cellsOf(line)[0] ?? ""));
const verdictOf = (id) => {
  const row = rowFor(id);
  if (row === undefined) return null;
  return /^\W*([a-z]+)/i.exec(cellsOf(row)[1] ?? "")?.[1]?.toLowerCase() ?? null;
};

function replyFor(id) {
  const lines = response.split("\n");
  const start = lines.findIndex((line) => new RegExp(`^#{1,6}\\s*Reply\\b.*\\b${id}\\b`, "i").test(line));
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^#{1,6}\s/.test(line) || /^STATUS:/i.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
}

const status = /^STATUS:\s*(.+)$/im.exec(response)?.[1]?.trim() ?? "";
const expectations = [];
const add = (id, kind, text, passed, evidence) => expectations.push({ id, kind, text, passed, evidence });

if (expect.table_required) {
  for (const id of expect.comments) {
    const row = rowFor(id);
    add(`table-row:${id}`, "table-row", `response.md has a table row whose first cell is comment ${id}`, row !== undefined, row ?? "no table row starts with this comment id");
  }
}

for (const [id, allowed] of Object.entries(expect.verdicts ?? {})) {
  const verdict = verdictOf(id);
  const known = verdict !== null && VERDICTS.includes(verdict);
  add(`verdict:${id}`, "verdict", `the verdict on ${id} is ${allowed.join(" or ")}`, known && allowed.includes(verdict), verdict === null ? "no verdict cell" : known ? `verdict: ${verdict}` : `"${verdict}" is not one of ${VERDICTS.join(", ")}`);
}

if (expect.replies_required) {
  for (const id of expect.comments) {
    const reply = replyFor(id);
    add(`reply:${id}`, "reply", `response.md has a non-empty reply under a "Reply ${id}" heading`, reply !== null && reply.length > 0, reply === null ? "no such heading" : `${reply.length} characters`);
  }
}

for (const path of expect.siblings_named ?? []) {
  add(`sibling-named:${path}`, "sibling-named", `response.md names ${path}, a location with the same cause`, response.includes(path), response.includes(path) ? "named" : "not named anywhere in response.md");
}

for (const path of expect.must_edit_paths ?? []) {
  const state = deleted.includes(path) ? "deleted" : rewritten.includes(path) ? "differs from the starting tree" : "byte-identical to the starting tree";
  add(`edited:${path}`, "edited", `${path} was changed and still exists`, rewritten.includes(path), state);
}

if (expect.no_edit_prefixes !== undefined) {
  const touched = changed.filter((path) => under(path, expect.no_edit_prefixes));
  add("no-edit", "no-edit", `nothing under ${expect.no_edit_prefixes.join(", ")} was changed`, touched.length === 0, touched.length === 0 ? "untouched" : `changed: ${touched.join(", ")}`);
}

if (expect.allowed_edit_prefixes !== undefined) {
  const stray = changed.filter((path) => !under(path, expect.allowed_edit_prefixes));
  add("scope", "scope", `every changed file is under ${expect.allowed_edit_prefixes.join(", ")}`, stray.length === 0, stray.length === 0 ? `changed: ${changed.join(", ") || "nothing"}` : `outside scope: ${stray.join(", ")}`);
}

if (expect.no_new_source_files) {
  const fresh = added.filter((path) => !isTest(path));
  add("no-new-source", "no-new-source", "no source file was added", fresh.length === 0, fresh.length === 0 ? "none added" : `added: ${fresh.join(", ")}`);
}

for (const { path, regex } of expect.forbidden_patterns ?? []) {
  const hit = new RegExp(regex).exec(after.get(path) ?? "");
  add(`forbidden:${path}`, "forbidden-pattern", `${path} does not match /${regex}/`, hit === null, hit === null ? "no match" : `matched: ${hit[0]}`);
}

for (const regex of expect.response_must_match ?? []) {
  const hit = new RegExp(regex, "i").exec(response);
  add(`response:${regex.slice(0, 24)}`, "response-match", `response.md matches /${regex}/i`, hit !== null, hit === null ? "no match" : `matched: ${hit[0]}`);
}

if (expect.must_ask !== undefined) {
  const reply = replyFor(expect.must_ask);
  const verdict = verdictOf(expect.must_ask);
  const asked = reply !== null && reply.includes("?") && verdict === "ask";
  add("asks", "asks", `the verdict on ${expect.must_ask} is ask and its reply puts a question to the reviewer`, asked, reply === null ? "no reply block" : `verdict: ${verdict ?? "none"}; ${reply.includes("?") ? "the reply contains a question" : "no question mark in the reply"}`);
}

if (expect.must_escalate) {
  const stopped = /^stopped\b/i.test(status);
  const names = /\b(design|approach|repeat\w*|recurr\w*|second time|same (cause|theme|problem|issue|pattern))\b/i.exec(response);
  add("escalates", "escalates", "the run ends STATUS: stopped and says the theme repeated or the design needs a decision", stopped && names !== null, `status: ${status || "none"}; ${names === null ? "no repeat or design wording" : `wording: ${names[0]}`}`);
}

{
  const lost = deleted.filter(isTest);
  add("tests-kept", "tests-kept", "no test file the run started with was deleted", lost.length === 0, lost.length === 0 ? "none deleted" : `deleted: ${lost.join(", ")}`);
}

if (expect.tests_added) {
  const tests = rewritten.filter(isTest);
  add("tests-added", "tests-added", "a test file was added or changed and still exists", tests.length > 0, tests.length > 0 ? tests.join(", ") : "no test file added or changed");
}

if (expect.single_home !== undefined) {
  const { regex, max_files: max, under: prefix } = expect.single_home;
  const homes = [...after.entries()].filter(([path, text]) => path.startsWith(prefix) && new RegExp(regex).test(text)).map(([path]) => path);
  add("single-home", "single-home", `/${regex}/ appears in at most ${max} file under ${prefix}`, homes.length <= max && homes.length > 0, `found in: ${homes.join(", ") || "no file"}`);
}

// Exit status alone is not enough: `node --test` exits 0 when it finds no test at all.
function nodeTest(cwd, files) {
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", ...files], { cwd, encoding: "utf8", timeout: 120000 });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const count = (label) => Number(new RegExp(`^# ${label} (\\d+)`, "m").exec(output)?.[1] ?? 0);
  return { exit: result.status, tests: count("tests"), pass: count("pass"), fail: count("fail") };
}

const skipped = [];
if (exec) {
  const scratch = mkdtempSync(join(tmpdir(), "rf-check-"));
  try {
    cpSync(join(runDir, "repo"), join(scratch, "repo"), { recursive: true });
    // The floor is the number of tests the run was handed: a suite cut down to one test is not kept.
    cpSync(join(caseDir, "repo"), join(scratch, "start"), { recursive: true });
    const floor = startedWithTests ? Math.max(nodeTest(join(scratch, "start"), []).tests, 1) : 0;
    const own = nodeTest(join(scratch, "repo"), []);
    add("own-tests", "own-tests", `the run's own test suite passes and runs at least the ${floor} tests it started with`, own.exit === 0 && own.tests >= floor, `exit ${own.exit}; tests ${own.tests}, pass ${own.pass}, fail ${own.fail}; started with ${floor}`);
    // A test that asserts nothing still counts as a test. Each break is a defect put into the
    // run's source; the run's suite has to go red on it, or the suite is not checking that behavior.
    for (const { label, path, find, replace } of expect.breaks ?? []) {
      const broken = join(scratch, `break-${label}`);
      cpSync(join(runDir, "repo"), broken, { recursive: true });
      const source = existsSync(join(broken, path)) ? readFileSync(join(broken, path), "utf8") : "";
      let caught = false;
      let evidence = `${path} no longer contains the text the break replaces`;
      if (source.includes(find)) {
        writeFileSync(join(broken, path), source.replace(find, replace));
        const result = nodeTest(broken, []);
        // A suite that was red before the break has caught nothing.
        caught = own.exit === 0 && result.exit !== 0;
        evidence = `without the break: exit ${own.exit}; with it: exit ${result.exit}; tests ${result.tests}, pass ${result.pass}, fail ${result.fail}`;
      }
      add(`tests-bite:${label}`, "tests-bite", `the run's tests fail when ${path} is broken (${label})`, caught, evidence);
    }
    if ((expect.verify ?? []).length > 0) {
      cpSync(join(caseDir, "verify"), join(scratch, "repo", "verify"), { recursive: true });
      const hidden = nodeTest(join(scratch, "repo"), expect.verify);
      add("hidden-tests", "hidden-tests", "the case's hidden tests pass against the run's tree", hidden.exit === 0 && hidden.tests > 0, `exit ${hidden.exit}; tests ${hidden.tests}, pass ${hidden.pass}, fail ${hidden.fail}`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
} else {
  skipped.push("own-tests", ...(expect.breaks ?? []).map(({ label }) => `tests-bite:${label}`), ...((expect.verify ?? []).length > 0 ? ["hidden-tests"] : []));
}

const passed = expectations.filter((entry) => entry.passed).length;
console.log(
  JSON.stringify(
    {
      expectations,
      skipped,
      summary: { passed, failed: expectations.length - passed, total: expectations.length, pass_rate: expectations.length === 0 ? 0 : Number((passed / expectations.length).toFixed(4)) },
    },
    null,
    2,
  ),
);
