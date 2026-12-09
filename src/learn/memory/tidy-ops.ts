/**
 * OrcaBot tidy-up operations: a tool-free judge proposes merge, retire and
 * demote ops on numbered, hashed lines; this module checks each one against
 * the snapshot and applies survivors to the live text. No op adds or rewords
 * a line. Invalid or stale ops skip individually.
 */
import { createHash } from "node:crypto";
import Ajv from "ajv";
import type { JudgeFn } from "../core/judge.ts";
import { scrubSecrets } from "../core/secrets.ts";

export const INDEX_FILES = ["MEMORY.md", "GOALS.md"] as const;
export type IndexFile = (typeof INDEX_FILES)[number];

export const RETIRE_REASONS = ["stale", "done", "wrong", "not-a-lesson"] as const;
export type RetireReason = (typeof RETIRE_REASONS)[number];

/** Share of snapshot lines merge and retire may remove in one run. Demote is uncapped. */
export const TIDY_OPS_MAX_LOSS = 0.25;
export const TIDY_TOPIC_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const TIDY_ARCHIVE = "archive";
export const TIDY_KEEP_SKIP = "names a line that reads as the owner's decision, which stays";

const FACT_LINE = /^(\s*[-*]\s+)(.*)$/;
const NOT_A_FACT = /^(?:#{1,6}(?:\s|$)|\||<!--|[\s*_=:-]+$)/;
const DATED_TEXT = /^(\d{4}-\d{2}-\d{2})(?:\s*[:\u2013\u2014-]\s*|\s+)(.*)$/;
const KIND_PREFIX = /^(rule|prefers|decided|lesson|fact)(?:\s*\(([^()]{1,40})\))?\s*:\s*/i;
const STANDING_WORDS =
  /\b(always|never|from now on|don['\u2019]?t|do not|stop|must|only|instead of|use \S+ instead)\b/i;
const OWNER_RULE_MARKS =
  /\bowner rule\b|\bfrom now on\b|\bgoing forward\b|\bfor all future\b|\binstead of\b|\buse\b[^.;]*\binstead\b|\bowner (?:said|says|wants|prefers|decided)\b/i;
const RULE_OPENING =
  /(?:^|[:;.!?,(\u2013\u2014]\s*|\s-\s+)[*_]{0,2}(?:please[*_]{0,2}\s+[*_]{0,2})?(?:always|never|don['\u2019]?t|do not|must|only|stop|from now on)(?![a-z0-9])/i;
const SEED_INTRO = "One line per fact, newest first. Longer notes go in memory/<topic>.md.";

export type TidyOp =
  | { op: "merge"; lines: string[]; keep: string }
  | { op: "retire"; line: string; reason: RetireReason }
  | { op: "demote"; lines?: string[]; range?: string[]; topic: string };

export interface SnapshotLine {
  ref: string;
  file: IndexFile;
  raw: string;
  date: string | null;
  text: string;
  after: string | null;
}

export interface CheckedOp {
  op: TidyOp;
  skip: string | null;
  /** Snapshot lines this op would take out of the index. */
  removed: SnapshotLine[];
  /** Merge only: the line that stays. */
  kept: SnapshotLine | null;
  topic: string | null;
}

export interface TidyPlan {
  checked: CheckedOp[];
  skipped: string[];
  /** Index file → raw lines to drop, in order. */
  drop: Map<IndexFile, string[]>;
  /** Topic name → lines to append, word for word. */
  topics: Map<string, string[]>;
  /** Archive lines, including merge/retire marks. */
  archive: string[];
}

export interface TidyLossUse {
  file: IndexFile;
  used: number;
  cap: number;
}

export interface SplitFile {
  lines: string[];
  eol: string;
  trailing: boolean;
}

export interface DropResult {
  text: string;
  missing: string[];
}

export interface ParsedOps {
  ops: TidyOp[];
  skipped: string[];
}

interface NamedLines {
  why: null;
  lines: SnapshotLine[];
}

interface NamedSkip {
  why: string;
  lines: SnapshotLine[];
}

type NamedResult = NamedLines | NamedSkip;

export function hashOf(raw: string): string {
  return createHash("sha256").update(raw.trimEnd()).digest("hex").slice(0, 4);
}

export function lossCap(snapshotLines: number): number {
  return Math.max(1, Math.floor(snapshotLines * TIDY_OPS_MAX_LOSS));
}

/** True when a skip is a protected line, not a stale, invalid or cap skip. */
export function isProtectedSkip(why: string): boolean {
  return (
    why.includes(TIDY_KEEP_SKIP) ||
    why.includes("undated") ||
    why.includes("looks like a secret") ||
    why.includes("states more than once") ||
    why.includes("owner's rule") ||
    why.includes("owner's decision")
  );
}

/** Merge and retire removals counted against each index file's loss cap. Demote is omitted. */
export function lossUse(snapshot: readonly SnapshotLine[], checked: readonly CheckedOp[]): TidyLossUse[] {
  const used = new Map<IndexFile, number>();
  for (const row of checked) {
    if (row.skip !== null) continue;
    if (row.op.op !== "merge" && row.op.op !== "retire") continue;
    const file = row.removed[0]?.file;
    if (file === undefined) continue;
    used.set(file, (used.get(file) ?? 0) + row.removed.length);
  }
  const files = INDEX_FILES.filter((file) => snapshot.some((line) => line.file === file) || used.has(file));
  return files.map((file) => ({
    file,
    used: used.get(file) ?? 0,
    cap: lossCap(snapshot.filter((line) => line.file === file).length),
  }));
}

function factBody(raw: string): { date: string | null; text: string } | null {
  const plain = raw.trim();
  if (plain === "" || plain === SEED_INTRO || NOT_A_FACT.test(plain) || plain.startsWith("```")) return null;
  const listed = FACT_LINE.exec(raw);
  const body = (listed?.[2] ?? plain).trim();
  if (body === "") return null;
  const dated = DATED_TEXT.exec(body);
  return dated === null ? { date: null, text: body } : { date: dated[1] ?? null, text: (dated[2] ?? "").trim() };
}

function factKey(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function isOwnerRuleLine(text: string): boolean {
  const typed = KIND_PREFIX.exec(text.trim());
  const kind = typed?.[1]?.toLowerCase();
  if (kind === "rule" || kind === "prefers" || kind === "decided") return true;
  if (OWNER_RULE_MARKS.test(text)) return true;
  return RULE_OPENING.test(text.trim().replace(/^\d{4}-\d{2}-\d{2}\s+/, ""));
}

export function isProtectedLine(text: string): boolean {
  if (isOwnerRuleLine(text)) return true;
  const typed = KIND_PREFIX.exec(text.trim());
  return typed === null && STANDING_WORDS.test(text);
}

export function looksSecret(text: string): boolean {
  return scrubSecrets(text).text !== text;
}

function secretish(line: SnapshotLine): boolean {
  return looksSecret(line.raw) || (line.after !== null && looksSecret(line.after));
}

export function splitFile(text: string): SplitFile {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  if (text === "") return { lines: [], eol, trailing: false };
  const trailing = text.endsWith("\n") || text.endsWith("\r\n");
  const body = trailing ? text.slice(0, text.length - eol.length) : text;
  return { lines: body.split(eol), eol, trailing };
}

function joinFile(lines: readonly string[], eol: string, trailing: boolean): string {
  const body = lines.join(eol);
  return trailing ? `${body}${eol}` : body;
}

/** Numbered, hashed fact lines of one index file. Headings, rules and blank lines are not facts. */
export function snapshotFile(file: IndexFile, text: string): SnapshotLine[] {
  const { lines } = splitFile(text);
  const out: SnapshotLine[] = [];
  let last: string | null = null;
  let inFence = false;
  const prefix = file === "GOALS.md" ? "G" : "L";
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      last = trimmed === "" ? last : raw;
      continue;
    }
    const fact = inFence ? null : factBody(raw);
    if (fact !== null) {
      out.push({
        ref: `${prefix}${out.length + 1}#${hashOf(raw)}`,
        file,
        raw,
        date: fact.date,
        text: fact.text,
        after: last,
      });
    }
    last = trimmed === "" ? last : raw;
  }
  return out;
}

export function snapshotText(
  snapshot: readonly SnapshotLine[],
  keep: (line: SnapshotLine) => boolean = () => false,
): string {
  return snapshot
    .map((line) => {
      if (looksSecret(line.raw) || (line.after !== null && looksSecret(line.after))) {
        return `${line.ref} [redacted]`;
      }
      return `${line.ref} ${line.raw.trim()}${keep(line) ? "  [keep]" : ""}`;
    })
    .join("\n");
}

const STRING_LIST = { type: "array", items: { type: "string" }, minItems: 1 } as const;
const OP_SCHEMA = {
  oneOf: [
    {
      type: "object",
      required: ["op", "lines", "keep"],
      additionalProperties: false,
      properties: {
        op: { const: "merge" },
        lines: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 8 },
        keep: { type: "string" },
      },
    },
    {
      type: "object",
      required: ["op", "line", "reason"],
      additionalProperties: false,
      properties: {
        op: { const: "retire" },
        line: { type: "string" },
        reason: { enum: [...RETIRE_REASONS] },
      },
    },
    {
      type: "object",
      required: ["op", "topic"],
      additionalProperties: false,
      properties: {
        op: { const: "demote" },
        topic: { type: "string" },
        lines: STRING_LIST,
        range: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 2 },
      },
      anyOf: [{ required: ["lines"] }, { required: ["range"] }],
    },
  ],
};

const isTidyOp = new Ajv({ strict: false }).compile<TidyOp>(OP_SCHEMA);

/** True when `raw` is one of the three tidy ops. */
export function parseTidyOp(raw: unknown): raw is TidyOp {
  return isTidyOp(raw);
}

/** The ops array from a judge object (`{"ops": [...]}`). Null when the field is missing or not an array. */
export function opsFromReply(reply: ReturnType<JudgeFn>): ParsedOps | null {
  if (reply === null) return null;
  const raw = reply.ops;
  if (!Array.isArray(raw)) return null;
  const ops: TidyOp[] = [];
  const skipped: string[] = [];
  raw.forEach((item, index) => {
    if (parseTidyOp(item)) ops.push(item);
    else skipped.push(`op ${index + 1}: is not an op this tidy-up knows`);
  });
  return { ops, skipped };
}

function keyOf(line: SnapshotLine): string {
  return factKey(line.text);
}

/**
 * Check each op against the snapshot. A bad op is skipped with a reason; the rest still apply.
 * Owner rules, undated lines, secret-looking lines and duplicate facts never leave.
 */
export function checkTidyOps(snapshot: readonly SnapshotLine[], ops: readonly TidyOp[], today: string): TidyPlan {
  const byRef = new Map(snapshot.map((line) => [line.ref, line]));
  const groups = new Map<string, SnapshotLine[]>();
  for (const line of snapshot) {
    const key = keyOf(line);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [line]);
    else group.push(line);
  }
  const groupOf = (line: SnapshotLine): SnapshotLine[] => groups.get(keyOf(line)) ?? [line];
  const ownerOnly = (line: SnapshotLine): boolean => line.date === null || isProtectedLine(line.text);
  const used = new Set<string>();
  const checked: CheckedOp[] = [];
  const skipped: string[] = [];
  const drop = new Map<IndexFile, string[]>();
  const topics = new Map<string, string[]>();
  const archive: string[] = [];
  const lostByFile = new Map<IndexFile, number>();
  const capOf = (file: IndexFile): number => lossCap(snapshot.filter((line) => line.file === file).length);

  const take = (lines: SnapshotLine[]): void => {
    for (const line of lines) {
      used.add(line.ref);
      const list = drop.get(line.file) ?? [];
      list.push(line.raw);
      drop.set(line.file, list);
    }
  };

  const named = (refs: readonly string[]): NamedResult => {
    const unique = [...new Set(refs.map((ref) => ref.trim()))];
    if (unique.length < refs.length) return { why: "names a line twice", lines: [] };
    const picked = unique.flatMap((ref) => {
      const line = byRef.get(ref);
      return line === undefined ? [] : [line];
    });
    if (picked.length < unique.length) return { why: "names a line the snapshot no longer has", lines: [] };
    const files = new Set(picked.map((line) => line.file));
    if (files.size > 1) return { why: "names lines from more than one file", lines: [] };
    const found = [...new Set(picked.flatMap(groupOf))];
    if (found.some((line) => used.has(line.ref))) return { why: "names a line an earlier op took", lines: [] };
    if (
      found.some((line) => isOwnerRuleLine(line.text) || groupOf(line).some((member) => isOwnerRuleLine(member.text)))
    )
      return { why: TIDY_KEEP_SKIP, lines: [] };
    if (found.some((line) => groupOf(line).some(ownerOnly)))
      return { why: "names the owner's rule or an undated line, which only the owner changes", lines: [] };
    if (picked.some((line) => groupOf(line).length > 1))
      return { why: "names a line the file states more than once; only the owner tidies those", lines: [] };
    if (found.some(secretish))
      return { why: "names a line that looks like a secret, or sits under one; only the owner moves it", lines: [] };
    return { why: null, lines: found };
  };

  ops.forEach((parsed, index) => {
    const label = parsed.op;
    const fail = (why: string): void => {
      skipped.push(`${label} ${index + 1}: ${why}`);
      checked.push({
        op: parsed,
        skip: why,
        removed: [],
        kept: null,
        topic: null,
      });
    };
    if (parsed.op === "demote") {
      const topic = parsed.topic.trim();
      if (topic === TIDY_ARCHIVE || !TIDY_TOPIC_NAME.test(topic)) {
        fail("names a topic this tidy-up cannot write");
        return;
      }
      let lines: SnapshotLine[];
      if (parsed.range !== undefined) {
        const fromRef = parsed.range[0];
        const toRef = parsed.range[1];
        const from = snapshot.findIndex((line) => line.ref === fromRef);
        const to = snapshot.findIndex((line) => line.ref === toRef);
        if (fromRef === undefined || toRef === undefined || from === -1 || to === -1 || to < from) {
          fail("names a range the snapshot no longer has");
          return;
        }
        const span = snapshot.slice(from, to + 1);
        const files = new Set(span.map((line) => line.file));
        if (files.size > 1) {
          fail("names lines from more than one file");
          return;
        }
        const movable = span.filter(
          (line) => !ownerOnly(line) && !used.has(line.ref) && groupOf(line).length === 1 && !secretish(line),
        );
        lines = [...new Set(movable.flatMap(groupOf))].filter((line) => !used.has(line.ref));
        if (lines.length === 0) {
          const ownerHeld = snapshot.slice(from, to + 1).some((line) => ownerOnly(line) || isOwnerRuleLine(line.text));
          fail(ownerHeld ? TIDY_KEEP_SKIP : "moves nothing");
          return;
        }
      } else {
        const found = named(parsed.lines ?? []);
        if (found.why !== null) {
          fail(found.why);
          return;
        }
        lines = found.lines;
      }
      if (lines.length === 0) {
        fail("moves nothing");
        return;
      }
      take(lines);
      const copied = lines.map((line) => line.raw.trimEnd());
      topics.set(topic, [...(topics.get(topic) ?? []), ...copied]);
      checked.push({ op: parsed, skip: null, removed: lines, kept: null, topic });
      return;
    }

    const found = named(parsed.op === "merge" ? parsed.lines : [parsed.line]);
    if (found.why !== null) {
      fail(found.why);
      return;
    }
    const picked = found.lines;
    const file = picked[0]?.file;
    if (file === undefined) {
      fail("moves nothing");
      return;
    }
    if (parsed.op === "retire") {
      const lost = lostByFile.get(file) ?? 0;
      if (lost + picked.length > capOf(file)) {
        fail("takes out more lines than one tidy-up may");
        return;
      }
      take(picked);
      lostByFile.set(file, lost + picked.length);
      for (const line of picked) archive.push(`${line.raw.trimEnd()} · retired (${parsed.reason}) ${today}`);
      checked.push({ op: parsed, skip: null, removed: picked, kept: null, topic: null });
      return;
    }
    const kept = byRef.get(parsed.keep.trim());
    if (kept === undefined || !parsed.lines.some((ref) => ref.trim() === kept.ref)) {
      fail("keeps a line it does not name");
      return;
    }
    const going = picked.filter((line) => keyOf(line) !== keyOf(kept));
    if (going.length === 0) {
      fail("merges fewer than two different lines");
      return;
    }
    const lost = lostByFile.get(file) ?? 0;
    if (lost + going.length > capOf(file)) {
      fail("takes out more lines than one tidy-up may");
      return;
    }
    for (const member of groupOf(kept)) used.add(member.ref);
    take(going);
    lostByFile.set(file, lost + going.length);
    for (const line of going) archive.push(`${line.raw.trimEnd()} · merged ${today}`);
    checked.push({ op: parsed, skip: null, removed: going, kept, topic: null });
  });

  return { checked, skipped, drop, topics, archive };
}

/** Drop each raw line's first exact match from live text. Missing lines leave the text unchanged. */
export function dropRawLines(text: string, raws: readonly string[]): DropResult {
  const { lines, eol, trailing } = splitFile(text);
  const remaining = [...lines];
  const missing: string[] = [];
  for (const raw of raws) {
    const want = raw.trimEnd();
    const at = remaining.findIndex((line) => line.trimEnd() === want);
    if (at < 0) missing.push(raw);
    else remaining.splice(at, 1);
  }
  if (missing.length > 0) return { text, missing };
  return { text: joinFile(remaining, eol, trailing || text.endsWith("\n")), missing: [] };
}

/** Append `adding` to a topic or archive file; null when every line is already present. */
export function appendTopicText(name: string, text: string | null, adding: readonly string[]): string | null {
  const have = new Set((text ?? "").split(/\r?\n/).map((line) => line.trim()));
  const extra = adding.filter(
    (line, at) => !have.has(line.trim()) && !(at === 0 && text !== null && line.startsWith("# ")),
  );
  if (extra.length === 0) return null;
  const heading = extra[0]?.startsWith("# ") ? "" : `# ${name === TIDY_ARCHIVE ? "Archive" : name}\n`;
  const start = text === null ? heading : `${text.trimEnd()}\n`;
  return `${start}${extra.join("\n")}\n`;
}
