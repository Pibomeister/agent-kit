/**
 * FM-M4-TRIAL-1205 ledger normalizer. Loads the per-home
 * `memory/decisions/ledger.jsonl` exports and writes the SQLite database that
 * `readout.sql` in this directory queries. This file is the canonical schema and fixed
 * six-host roster for the normalized readout input; `record-v1.md` documents both in prose.
 *
 * Usage:
 *   bun research/trials/fm-m4-trial-1205/normalize.ts \
 *     --db "$HOME/.fm-m4-trial-1205-private/trial.db" \
 *     --ledger 'M4 Max=/path/to/m4-max-ledger.jsonl' \
 *     --ledger 'Beelink=/path/to/beelink-ledger.jsonl'   # one flag per enrolled home
 *
 * An omitted `--ledger` or a file that does not exist is recorded as a missing export, not
 * an error; any other read error fails the run. An enrolled host with no export still sits
 * in the `hosts` table and reads as zero events with a missing-export flag. Repeated `--db` options or repeated `--ledger`
 * hosts are errors. For a human row, `asked_at` is when Eduardo was actually asked; split
 * or veto rows also carry `council_asked_at` at or before `asked_at` for the earlier
 * council entry. Main-side seat unavailability stays an unanswered council row. Timestamp fields
 * accept UTC ISO 8601 with any fractional precision. Stored instants have a normalized fraction;
 * comparisons omit the final Z to retain every digit. Diagnostics are JSON-serialized. Any line with
 * an invalid event schema or route, or that is not valid JSON at all, is reported and makes
 * the run exit 1 — the readout never proceeds over silently dropped rows.
 *
 * Host ledgers wrote heterogeneous row shapes during the trial (see
 * `readout-2026-12-13.md`), so each parsed line first passes through the
 * adapter in `adapt.ts`, which maps known host shapes to canonical rows and
 * passes canonical rows through unchanged. Adaptation never invents an id,
 * a timestamp it cannot derive, or a chooser; an unmappable row is a
 * diagnostic like any other invalid line. Validation, insertion,
 * deduplication (latest `ts` per event id, in `readout.sql`) and the
 * fail-closed exit are unchanged.
 */

import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { adaptRows } from "./adapt.ts";

const ROSTER = [
  ["M4 Max", "treatment"],
  ["M4 Pro", "treatment"],
  ["ZFlow", "treatment"],
  ["Beelink", "control"],
  ["M3 Max", "control"],
  ["Mac Studio", "control"],
] as const;

interface Args {
  db: string;
  ledgers: Map<string, string>;
}

function parseArgs(argv: string[]): Args | string {
  let db = "";
  const ledgers = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1] ?? "";
    if (arg === "--db" && value) {
      if (db) return "repeated --db option";
      db = value;
      i++;
    } else if (arg === "--ledger" && value.includes("=")) {
      const eq = value.indexOf("=");
      const machine = value.slice(0, eq);
      if (!ROSTER.some(([enrolled]) => enrolled === machine)) return `unknown ledger host: ${machine}`;
      if (ledgers.has(machine)) return `repeated ledger host: ${machine}`;
      ledgers.set(machine, value.slice(eq + 1));
      i++;
    } else {
      return `unknown or malformed argument: ${arg}`;
    }
  }
  if (!db) return "missing --db <path>";
  return { db, ledgers };
}

const DDL = [
  `CREATE TABLE hosts (machine TEXT PRIMARY KEY, arm TEXT NOT NULL)`,
  `CREATE TABLE ledger_exports (machine TEXT NOT NULL, rows_imported INTEGER NOT NULL, present INTEGER NOT NULL)`,
  `CREATE TABLE decisions (
    decision_id TEXT NOT NULL, machine TEXT NOT NULL, arm TEXT NOT NULL, ts TEXT NOT NULL,
    asked_at TEXT NOT NULL, council_asked_at TEXT, answered_at TEXT, chooser TEXT NOT NULL,
    kind TEXT, question TEXT, options TEXT, recommended TEXT, answer TEXT,
    picked_recommended INTEGER, council_outcome TEXT,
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
const nullable =
  (check: (value: unknown) => boolean) =>
  (value: unknown): boolean =>
    value === null || check(value);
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
    decision_id: nonempty,
    asked_at: instant,
    council_asked_at: (value) => value === undefined || nullable(instant)(value),
    answered_at: nullable(instant),
    chooser,
    kind: nonempty,
    question: nonempty,
    options: (value) => Array.isArray(value) && value.every((option: unknown) => typeof option === "string"),
    recommended: text,
    answer: nullable(text),
    picked_recommended: nullable(boolean),
    free_text: text,
    council_outcome: (value) =>
      value === undefined ||
      value === null ||
      value === "split" ||
      value === "veto" ||
      value === "seat-unavailable" ||
      value === "not-eligible",
  },
  pr_merged: { repo: nonempty, number: prNumber, merged_at: instant },
  revert: {
    revert_id: nonempty,
    repo: nonempty,
    number: prNumber,
    reverted_at: instant,
    reverts_pr_id: nonempty,
    free_text: text,
  },
  reopen: {
    reopen_id: nonempty,
    reopens_decision_id: nonempty,
    asked_at: instant,
    answered_at: nullable(instant),
    chooser,
    changed_outcome: boolean,
    free_text: text,
  },
};

function canonicalInstant(value: string): string {
  const fraction = value.slice(19, -1).replace(/^\./, "").replace(/0+$/, "") || "0";
  return `${value.slice(0, 19)}.${fraction}Z`;
}

function decisionRouteProblem(row: Record<string, unknown>): string | null {
  const pending = row.answered_at === null;
  if (
    pending
      ? row.answer !== null || row.picked_recommended !== null
      : row.answer === null || row.picked_recommended === null
  ) {
    return "answered_at, answer and picked_recommended must be all null or all populated";
  }
  const outcome = row.council_outcome ?? null;
  const councilAskedAt = row.council_asked_at;
  if (outcome === "split" || outcome === "veto") {
    const validTimes =
      typeof councilAskedAt === "string" &&
      typeof row.asked_at === "string" &&
      instant(councilAskedAt) &&
      canonicalInstant(councilAskedAt).slice(0, -1) <= canonicalInstant(row.asked_at).slice(0, -1);
    return row.chooser === "human" && validTimes
      ? null
      : `${outcome} requires chooser=human and council_asked_at at or before asked_at`;
  }
  if (councilAskedAt !== undefined && councilAskedAt !== null) {
    return "council_asked_at is only valid for split or veto";
  }
  if (outcome === "seat-unavailable") {
    return row.chooser === "council" && row.answered_at === null
      ? null
      : "seat-unavailable requires an unanswered council-routed row";
  }
  if (outcome === "not-eligible" && row.chooser !== "human") {
    return "not-eligible requires chooser=human";
  }
  return null;
}

function asString(row: Record<string, unknown>, key: string): string | null {
  const value = row[key];
  if (typeof value !== "string") return null;
  return key === "ts" || key.endsWith("_at") ? canonicalInstant(value) : value;
}

function asInt(row: Record<string, unknown>, key: string): number | null {
  const value = row[key];
  if (typeof value === "boolean") return value ? 1 : 0;
  return typeof value === "number" ? value : null;
}

function main(argv: string[]): number {
  const args = parseArgs(argv);
  if (typeof args === "string") {
    console.error(`normalize: ${JSON.stringify(args)}`);
    return 1;
  }

  const db = new Database(args.db, { create: true });
  db.exec("BEGIN");
  for (const stmt of DDL) db.exec(stmt);

  const insertHost = db.prepare("INSERT INTO hosts (machine, arm) VALUES (?, ?)");
  for (const [machine, arm] of ROSTER) insertHost.run(machine, arm);

  const problems: string[] = [];
  const insertExport = db.prepare("INSERT INTO ledger_exports (machine, rows_imported, present) VALUES (?, ?, ?)");
  for (const [machine] of ROSTER) {
    if (!args.ledgers.has(machine)) insertExport.run(machine, 0, 0);
  }
  const stmts = {
    decision: db.prepare(
      `INSERT INTO decisions (decision_id, machine, arm, ts, asked_at, council_asked_at, answered_at,
        chooser, kind, question, options, recommended, answer, picked_recommended, council_outcome, free_text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    let content: string;
    try {
      content = readFileSync(path, "utf8");
    } catch (error) {
      if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        insertExport.run(label, 0, 0);
      } else {
        problems.push(`${label}: cannot read export ${path}: ${String(error)}`);
      }
      continue;
    }
    let imported = 0;
    const lines = content.split("\n");
    const parsed: { line: number; row: Record<string, unknown> }[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.length === 0) continue;
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse(line) as Record<string, unknown>;
      } catch (err) {
        problems.push(`${label} line ${i + 1}: not valid JSON (${(err as Error).message})`);
        continue;
      }
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        problems.push(`${label} line ${i + 1}: event must be a JSON object`);
        continue;
      }
      parsed.push({ line: i + 1, row: raw });
    }
    const arm = ROSTER.find(([enrolled]) => enrolled === label)?.[1] ?? "treatment";
    const adapted = adaptRows(
      parsed.map((entry) => entry.row),
      { machine: label, arm },
    );
    for (const diagnostic of adapted.diagnostics) {
      problems.push(`${label} line ${parsed[diagnostic.index]?.line}: ${diagnostic.reason}`);
    }
    for (let r = 0; r < adapted.rows.length; r++) {
      const row = adapted.rows[r] as Record<string, unknown>;
      const line = parsed[adapted.rowIndexes[r] as number]?.line;
      const event = asString(row, "event");
      if (event === null || !Object.hasOwn(FIELDS, event)) {
        problems.push(
          `${label} line ${line}: missing or unknown event kind: ${event === null ? "(absent)" : JSON.stringify(event)}`,
        );
        continue;
      }
      const invalid = Object.entries({ ...ENVELOPE, ...FIELDS[event] })
        .filter(([key, check]) => !check(row[key]))
        .map(([key]) => key);
      if (invalid.length > 0) {
        problems.push(`${label} line ${line}: ${event} row invalid or missing ${invalid.join(", ")}`);
        continue;
      }
      if (event === "decision") {
        const routeProblem = decisionRouteProblem(row);
        if (routeProblem !== null) {
          problems.push(`${label} line ${line}: ${routeProblem}`);
          continue;
        }
      }
      if (event === "decision") {
        stmts.decision.run(
          asString(row, "decision_id"),
          asString(row, "machine"),
          asString(row, "arm"),
          asString(row, "ts"),
          asString(row, "asked_at"),
          asString(row, "council_asked_at"),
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
    insertExport.run(label, imported, 1);
  }

  if (problems.length > 0) {
    for (const problem of problems) console.error(`normalize: ${JSON.stringify(problem)}`);
    db.exec("ROLLBACK");
    return 1;
  }
  db.exec("COMMIT");
  const hosts = ROSTER.map(([machine]) => machine).join(", ");
  console.log(`normalize: wrote ${JSON.stringify(args.db)} for ${ROSTER.length} enrolled hosts (${hosts})`);
  return 0;
}

process.exit(main(process.argv.slice(2)));
