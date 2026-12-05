/**
 * FM-M4-TRIAL-1205 ledger normalizer. Reads the fixed host roster and the per-home
 * `memory/decisions/ledger.jsonl` exports and writes the SQLite database that
 * `readout.sql` in this directory queries. This file is the canonical schema for the
 * normalized readout input; `record-v1.md` documents it in prose and defers to here.
 *
 * Usage:
 *   bun research/trials/fm-m4-trial-1205/normalize.ts \
 *     --db trial.db \
 *     --hosts hosts.tsv \
 *     --ledger 'M4 Max=/path/to/m4-max-ledger.jsonl' \
 *     --ledger 'Beelink=/path/to/beelink-ledger.jsonl'   # one flag per home
 *
 * `--hosts` is a TSV of `machine<TAB>arm` rows (comments with `#` and blank lines are
 * ignored). An omitted `--ledger` or a file that does not exist is recorded as a missing export, not
 * an error: an enrolled host with no export still sits in the `hosts` table and reads as
 * zero events with a missing-export flag. Any line with an invalid event schema,
 * or that is not valid JSON at all, is reported and makes the run exit 1 —
 * the readout never proceeds over silently dropped rows.
 */

import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";

interface Args {
  db: string;
  hosts: string;
  ledgers: Map<string, string>;
}

function parseArgs(argv: string[]): Args | string {
  let db = "";
  let hosts = "";
  const ledgers = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1] ?? "";
    if (arg === "--db" && value) {
      db = value;
      i++;
    } else if (arg === "--hosts" && value) {
      hosts = value;
      i++;
    } else if (arg === "--ledger" && value.includes("=")) {
      const eq = value.indexOf("=");
      ledgers.set(value.slice(0, eq), value.slice(eq + 1));
      i++;
    } else {
      return `unknown or malformed argument: ${arg}`;
    }
  }
  if (!db) return "missing --db <path>";
  if (!hosts) return "missing --hosts <path>";
  return { db, hosts, ledgers };
}

const DDL = [
  `CREATE TABLE hosts (machine TEXT PRIMARY KEY, arm TEXT NOT NULL)`,
  `CREATE TABLE ledger_exports (machine TEXT NOT NULL, source TEXT NOT NULL, rows_imported INTEGER NOT NULL, present INTEGER NOT NULL)`,
  `CREATE TABLE decisions (
    decision_id TEXT NOT NULL, machine TEXT NOT NULL, arm TEXT NOT NULL, ts TEXT NOT NULL,
    asked_at TEXT NOT NULL, answered_at TEXT, chooser TEXT NOT NULL, kind TEXT, question TEXT,
    options TEXT, recommended TEXT, answer TEXT, picked_recommended INTEGER, council_outcome TEXT,
    free_text TEXT
  )`,
  `CREATE TABLE pr_merges (
    pr_id TEXT NOT NULL, machine TEXT NOT NULL, arm TEXT NOT NULL, ts TEXT NOT NULL,
    repo TEXT NOT NULL, number INTEGER NOT NULL, merged_at TEXT NOT NULL
  )`,
  `CREATE TABLE reverts (
    revert_id TEXT NOT NULL, machine TEXT NOT NULL, arm TEXT NOT NULL, ts TEXT NOT NULL,
    repo TEXT, number INTEGER, reverted_at TEXT NOT NULL, reverts_pr_id TEXT, free_text TEXT
  )`,
  `CREATE TABLE reopens (
    reopen_id TEXT NOT NULL, machine TEXT NOT NULL, arm TEXT NOT NULL, ts TEXT NOT NULL,
    reopens_decision_id TEXT, asked_at TEXT, answered_at TEXT, chooser TEXT NOT NULL,
    changed_outcome INTEGER NOT NULL, free_text TEXT
  )`,
];

const text = (value: unknown): boolean => typeof value === "string";
const nonempty = (value: unknown): boolean => typeof value === "string" && value.trim().length > 0;
const boolean = (value: unknown): boolean => typeof value === "boolean";
const nullable = (check: (value: unknown) => boolean) => (value: unknown): boolean => value === null || check(value);
const instant = (value: unknown): boolean => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 19) === value.slice(0, 19);
};
const chooser = (value: unknown): boolean => value === "human" || value === "council" || value === "unattended-policy";
const prNumber = (value: unknown): boolean => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const ENVELOPE = {
  machine: nonempty,
  arm: (value: unknown): boolean => value === "treatment" || value === "control",
  ts: instant,
};
const FIELDS: Record<string, Record<string, (value: unknown) => boolean>> = {
  decision: {
    decision_id: nonempty, asked_at: instant, answered_at: nullable(instant), chooser,
    kind: nonempty, question: nonempty,
    options: (value) => Array.isArray(value) && value.every((option: unknown) => typeof option === "string"),
    recommended: text, answer: nullable(text), picked_recommended: nullable(boolean), free_text: text,
    council_outcome: (value) => value === undefined || value === null || value === "split" || value === "veto" || value === "seat-unavailable" || value === "not-eligible",
  },
  pr_merged: { repo: nonempty, number: prNumber, merged_at: instant },
  revert: { revert_id: nonempty, repo: nonempty, number: prNumber, reverted_at: instant, reverts_pr_id: nonempty, free_text: text },
  reopen: { reopen_id: nonempty, reopens_decision_id: nonempty, asked_at: instant, answered_at: nullable(instant), chooser, changed_outcome: boolean, free_text: text },
};

function asString(row: Record<string, unknown>, key: string): string | null {
  const value = row[key];
  return typeof value === "string" ? value : null;
}

function asInt(row: Record<string, unknown>, key: string): number | null {
  const value = row[key];
  if (typeof value === "boolean") return value ? 1 : 0;
  return typeof value === "number" ? value : null;
}

function main(argv: string[]): number {
  const args = parseArgs(argv);
  if (typeof args === "string") {
    console.error(`normalize: ${args}`);
    return 1;
  }

  const db = new Database(args.db, { create: true });
  db.exec("BEGIN");
  for (const stmt of DDL) db.exec(stmt);

  const roster = new Map<string, string>();
  for (const line of readFileSync(args.hosts, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const tab = trimmed.indexOf("\t");
    if (tab <= 0) {
      console.error(`normalize: hosts line is not machine<TAB>arm: ${trimmed}`);
      db.exec("ROLLBACK");
      return 1;
    }
    roster.set(trimmed.slice(0, tab), trimmed.slice(tab + 1).trim());
  }
  const insertHost = db.prepare("INSERT INTO hosts (machine, arm) VALUES (?, ?)");
  for (const [machine, arm] of roster) insertHost.run(machine, arm);

  const problems: string[] = [];
  const insertExport = db.prepare(
    "INSERT INTO ledger_exports (machine, source, rows_imported, present) VALUES (?, ?, ?, ?)",
  );
  for (const machine of roster.keys()) {
    if (!args.ledgers.has(machine)) insertExport.run(machine, "", 0, 0);
  }
  const stmts = {
    decision: db.prepare(
      `INSERT INTO decisions (decision_id, machine, arm, ts, asked_at, answered_at, chooser, kind,
        question, options, recommended, answer, picked_recommended, council_outcome, free_text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    pr_merged: db.prepare(
      `INSERT INTO pr_merges (pr_id, machine, arm, ts, repo, number, merged_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ),
    revert: db.prepare(
      `INSERT INTO reverts (revert_id, machine, arm, ts, repo, number, reverted_at, reverts_pr_id, free_text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    reopen: db.prepare(
      `INSERT INTO reopens (reopen_id, machine, arm, ts, reopens_decision_id, asked_at, answered_at,
        chooser, changed_outcome, free_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
  };

  for (const [label, path] of args.ledgers) {
    if (!existsSync(path)) {
      insertExport.run(label, path, 0, 0);
      continue;
    }
    let imported = 0;
    const lines = readFileSync(path, "utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.length === 0) continue;
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(line) as Record<string, unknown>;
      } catch (err) {
        problems.push(`${label} line ${i + 1}: not valid JSON (${(err as Error).message})`);
        continue;
      }
      if (row === null || typeof row !== "object" || Array.isArray(row)) {
        problems.push(`${label} line ${i + 1}: event must be a JSON object`);
        continue;
      }
      const event = asString(row, "event");
      if (event === null || !Object.hasOwn(FIELDS, event)) {
        problems.push(`${label} line ${i + 1}: missing or unknown event kind: ${event ?? "(absent)"}`);
        continue;
      }
      const invalid = Object.entries({ ...ENVELOPE, ...FIELDS[event] })
        .filter(([key, check]) => !check(row[key])).map(([key]) => key);
      if (invalid.length > 0) {
        problems.push(`${label} line ${i + 1}: ${event} row invalid or missing ${invalid.join(", ")}`);
        continue;
      }
      if (event === "decision") {
        stmts.decision.run(
          asString(row, "decision_id"),
          asString(row, "machine"),
          asString(row, "arm"),
          asString(row, "ts"),
          asString(row, "asked_at"),
          asString(row, "answered_at"),
          asString(row, "chooser"),
          asString(row, "kind"),
          asString(row, "question"),
          JSON.stringify(row.options),
          asString(row, "recommended"),
          asString(row, "answer"),
          asInt(row, "picked_recommended"),
          asString(row, "council_outcome"),
          asString(row, "free_text"),
        );
      } else if (event === "pr_merged") {
        const repo = asString(row, "repo");
        const number = asInt(row, "number");
        stmts.pr_merged.run(
          `${repo}#${number}`,
          asString(row, "machine"),
          asString(row, "arm"),
          asString(row, "ts"),
          repo,
          number,
          asString(row, "merged_at"),
        );
      } else if (event === "revert") {
        stmts.revert.run(
          asString(row, "revert_id"),
          asString(row, "machine"),
          asString(row, "arm"),
          asString(row, "ts"),
          asString(row, "repo"),
          asInt(row, "number"),
          asString(row, "reverted_at"),
          asString(row, "reverts_pr_id"),
          asString(row, "free_text"),
        );
      } else {
        stmts.reopen.run(
          asString(row, "reopen_id"),
          asString(row, "machine"),
          asString(row, "arm"),
          asString(row, "ts"),
          asString(row, "reopens_decision_id"),
          asString(row, "asked_at"),
          asString(row, "answered_at"),
          asString(row, "chooser"),
          asInt(row, "changed_outcome"),
          asString(row, "free_text"),
        );
      }
      imported++;
    }
    insertExport.run(label, path, imported, 1);
  }

  if (problems.length > 0) {
    for (const problem of problems) console.error(`normalize: ${problem}`);
    db.exec("ROLLBACK");
    return 1;
  }
  db.exec("COMMIT");
  const hosts = [...roster.keys()].join(", ");
  console.log(`normalize: wrote ${args.db} for ${roster.size} enrolled hosts (${hosts})`);
  return 0;
}

process.exit(main(process.argv.slice(2)));
