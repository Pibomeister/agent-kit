/**
 * The one SessionStart block: review guardrails, working memory and up to
 * eight confirmed lessons, merged within ONE token cap (`memoryTokens`), then
 * the skill roster, which is outside that cap and is the first thing cut for
 * a host that clips the block.
 *
 * Guardrails are placed first and are never trimmed for memory; memory and
 * lessons get what remains of the cap. When the two do not fit it together,
 * lessons keep `LESSONS_SHARE` of it, or whatever the memory page leaves when
 * that is more, and the memory page loses bullets from its least valuable
 * section first to fit the rest. Muting a project (`ak learn memory mute`)
 * stops the memory and lessons immediately; guardrails and the roster belong
 * to other loops and stay.
 *
 * Session start is also where a repository registers itself, because it runs
 * in the user's own context: a linked worktree, whose `.git` is a file the
 * scheduled tick cannot follow, is resolved here with git, and a second
 * checkout of a registered repository is matched to it by identity
 * (`registry.ts` `registerSession`) and shown that repository's ledgers.
 */
import { existsSync } from "node:fs";
import type { HostId } from "../../packaging/hosts.ts";
import type { LearnContext } from "../core/context.ts";
import { Ledger } from "../core/ledger.ts";
import { mainRepoRoot, rootOf } from "../core/paths.ts";
import { readText, todayLocal, tokens } from "../core/store.ts";
import { guardrailsSection } from "../review/guardrails.ts";
import { rosterSection } from "../skills/roster.ts";
import { type BlockPieces, type FitReport, fitBlockReport, MEMORY_HEADER } from "./capped-block.ts";
import type { Arm } from "./holdout.ts";
import { ageWords, loadLessons, memoryDir, readState, splitLines, str } from "./ledger.ts";
import { logRegistryWarnings, recordWorktree, registerSession } from "./registry.ts";

export const MAX_LESSONS = 8;

/**
 * The fraction of the cap left after guardrails that confirmed lessons keep
 * when the memory page alone would fill it. A page over the cap used to trim
 * every lesson away, because lessons sat behind it in one shared trim.
 */
export const LESSONS_SHARE = 0.25;

/** Least valuable first: bullets are dropped from the bottom of the first section that still has one. */
export const TRIM_ORDER = [
  "## Completed ✅ (last 7 days)",
  "## Lessons",
  "## Current state",
  "## Decisions",
  "## Unresolved",
  "## Environment gotchas",
  "## Preferences & corrections",
];

const TRUNCATED = "\n(truncated at the memory token cap)\n";
const ROSTER_SHORTENED = "(skill roster shortened to fit this host's context limit)\n";

type Section = [header: string | null, lines: string[]];

function sections(text: string): Section[] {
  const out: Section[] = [];
  let current: Section = [null, []];
  for (const line of splitLines(text)) {
    if (line.startsWith("## ")) {
      out.push(current);
      current = [line, []];
    } else {
      current[1].push(line);
    }
  }
  out.push(current);
  return out;
}

function render(secs: readonly Section[]): string {
  const parts: string[] = [];
  for (const [header, lines] of secs) {
    const block = [...(header === null ? [] : [header]), ...lines].join("\n").replace(/^\n+|\n+$/g, "");
    if (block !== "") parts.push(block);
  }
  return `${parts.join("\n\n")}\n`;
}

/**
 * Drop bullets from the bottom of the least valuable section until the block
 * fits `cap` tokens. Prose the bullet pass cannot shrink is hard-cut at the cap.
 */
export function trim(text: string, cap: number): string {
  const secs = sections(text);
  while (tokens(render(secs)) > cap) {
    let removed = false;
    for (const header of TRIM_ORDER) {
      const section = secs.find(([name]) => name === header);
      if (section === undefined) continue;
      const lines = section[1];
      let index = -1;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        if (lines[i]!.startsWith("- ")) {
          index = i;
          break;
        }
      }
      if (index >= 0) {
        lines.splice(index, 1);
        removed = true;
        break;
      }
    }
    if (!removed) break;
  }
  return hardCut(render(secs), cap);
}

/** Hard-cut plain text at a token cap, on a line boundary. */
function hardCut(text: string, cap: number): string {
  if (tokens(text) <= cap) return text;
  const head = text.slice(0, Math.max(0, cap * 4 - TRUNCATED.length));
  const cut = head.lastIndexOf("\n");
  return (cut >= 0 ? head.slice(0, cut) : head) + TRUNCATED;
}

interface ShownLessons {
  text: string;
  /** The rows `text` holds, as id and statement. */
  shown: Array<{ id: string; statement: string }>;
  confirmed: number;
  total: number;
}

/** Confirmed lessons, most confident and most recent first, at most eight. */
export function lessonsBlock(ledger: Ledger): ShownLessons {
  const lessons = [...loadLessons(ledger).values()].map(({ meta }) => meta);
  const confirmed = lessons.filter((meta) => meta.status === "confirmed");
  confirmed.sort(
    (a, b) => Number(b.confidence ?? 0) - Number(a.confidence ?? 0) || str(b.last_seen).localeCompare(str(a.last_seen)),
  );
  if (confirmed.length === 0) return { text: "", shown: [], confirmed: 0, total: lessons.length };
  const shown = confirmed.slice(0, MAX_LESSONS).map((meta) => ({ id: str(meta.id), statement: str(meta.statement) }));
  const rows = shown.map(({ id, statement }) => `- ${statement} [${id}]`);
  return { text: `## Lessons\n${rows.join("\n")}\n`, shown, confirmed: confirmed.length, total: lessons.length };
}

/** The lessons section within `cap` tokens, losing rows from the bottom (the least confident); empty when no row fits. */
function lessonsWithin(text: string, cap: number): string {
  const [header = "", ...rows] = splitLines(text.trimEnd());
  const section = () => `${[header, ...rows].join("\n")}\n`;
  while (rows.length > 0 && tokens(section()) > cap) rows.pop();
  return rows.length === 0 ? "" : section();
}

/**
 * The memory page, then the lessons, within `cap` tokens. The two are trimmed
 * as one first, which spends completed work before any lesson. When that keeps
 * fewer lessons than their share would, lessons are fitted to the share and
 * the page is trimmed to what they leave, so a page larger than the cap gives
 * up bullets and never the lessons.
 */
function memoryWithLessons(memory: string, lessons: string, cap: number): string {
  const whole = `${`${memory}\n\n${lessons}`.trim()}\n`;
  const together = trim(whole, cap);
  if (memory === "" || lessons === "" || tokens(whole) <= cap) return together;
  const share = Math.max(Math.floor(cap * LESSONS_SHARE), cap - tokens(`${memory}\n\n`));
  const kept = lessonsWithin(lessons, share);
  if (lessonRows(together) >= lessonRows(kept)) return together;
  // The page's budget is the cap less the lessons and the blank line joining the two, rounded against the page.
  const page = trim(`${memory}\n`, cap - Math.ceil((kept.length + 1) / 4)).trimEnd();
  return page === "" ? kept : `${page}\n\n${kept}`;
}

/** How many lesson rows a block carries. */
function lessonRows(text: string): number {
  return sections(text)
    .filter(([header]) => header === "## Lessons")
    .reduce((count, [, lines]) => count + lines.filter((line) => line.startsWith("- ")).length, 0);
}

function nextNightly(lastNightly: string | undefined, now = new Date()): string {
  const today = todayLocal(now);
  if ((lastNightly ?? "") < today) return today;
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return todayLocal(tomorrow);
}

/** The project root for a session: stat first, git for a linked worktree. */
export function sessionRoot(cwd: string): string | null {
  return rootOf(cwd) ?? mainRepoRoot(cwd);
}

const joined = (parts: readonly string[]): string => (parts.length > 0 ? `${parts.join("\n\n")}\n` : "");

/** The project's memory page, confirmed lessons and status line; null when there is no memory or it is muted. */
function memoryPieces(
  ctx: LearnContext,
  root: string,
): { memory: string; lessons: ShownLessons; status: string } | null {
  const ledger = new Ledger(memoryDir(ctx.config, root));
  const memoryPath = ledger.path("memory.md");
  if (!existsSync(memoryPath)) return null;
  const state = readState(ledger);
  if (state.muted === true) return null;
  const lessons = lessonsBlock(ledger);
  const reflected = state.last_reflect ? `${ageWords(state.last_reflect)} ago` : "never";
  const status =
    `memory: reflected ${reflected} · ${lessons.total} lessons (${lessons.confirmed} confirmed) · ` +
    `next nightly ${nextNightly(state.last_nightly)} · \`ak learn memory show\``;
  return { memory: readText(memoryPath).trim(), lessons, status };
}

const guardrailBullets = (text: string): number => splitLines(text).filter((line) => line.startsWith("- [")).length;

/** The guardrails section within the configured cap, and how many guardrail bullets that cap cut. */
interface GuardrailCut {
  text: string;
  /** Guardrail bullets the cap cut. */
  dropped: number;
}

function guardrailsCut(ctx: LearnContext, root: string): GuardrailCut {
  const whole = guardrailsSection(ctx, root).trim();
  const text = hardCut(whole, ctx.config.memoryTokens);
  return { text, dropped: guardrailBullets(whole) - guardrailBullets(text) };
}

function guardrailsOf(ctx: LearnContext, root: string): string {
  return guardrailsCut(ctx, root).text;
}

/**
 * Everything ahead of the roster, with memory and lessons merged within
 * `cap`. Guardrails answer to the configured cap alone, so a lowered `cap`
 * takes from memory and never from them.
 */
function blockBody(ctx: LearnContext, root: string, cap: number, arm: Arm): string[] {
  const guardrails = guardrailsOf(ctx, root);
  const parts: string[] = [];
  if (guardrails !== "") parts.push(guardrails);
  const pieces = arm === "control" ? null : memoryPieces(ctx, root);
  if (pieces !== null) {
    const { memory, lessons, status } = pieces;
    // The cap covers what the model reads: guardrails, the header and the memory itself.
    const remaining = Math.max(0, cap - (guardrails === "" ? 0 : tokens(guardrails) + 1) - tokens(MEMORY_HEADER) - 1);
    const merged = memory !== "" || lessons.text !== "" ? memoryWithLessons(memory, lessons.text, remaining) : "";
    if (merged.trim() !== "") parts.push(`${MEMORY_HEADER}\n${merged.trimEnd()}`);
    parts.push(status);
  }
  return parts;
}

interface Built {
  block: string;
  /** The root whose ledgers the block was built from, or null outside a repository. */
  root: string | null;
  /** The checkout the session started in; differs from `root` for a second clone or a linked worktree. */
  found: string | null;
  /** What fitting the block to a host budget cut or dropped; null for an uncapped block. */
  fit: FitReport | null;
  /** Guardrail bullets the configured memory cap cut before any host budget applied; in `fit` too when fitted. */
  guardrailsCapped: number;
}

interface BlockOptions {
  /** Fit the whole payload to this many serialized characters (`capped-block.ts`); absent or 0, uncapped. */
  budgetChars?: number;
  /** `control` leaves out the memory page, the lessons and the memory status line (`holdout.ts`). */
  arm?: Arm;
}

/** The session-start block with the roots it was built for. */
export function sessionStart(ctx: LearnContext, host?: HostId, options: BlockOptions = {}): Built {
  const found = sessionRoot(ctx.cwd);
  const roster = rosterSection(ctx, found, host === undefined ? {} : { host });
  const budget = options.budgetChars ?? 0;
  const arm = options.arm ?? "treated";
  if (found === null) {
    const fit =
      budget > 0 ? fitBlockReport({ guardrails: "", lessons: [], memory: "", status: "", roster }, budget, trim) : null;
    return { block: fit === null ? roster : fit.block, root: null, found, fit, guardrailsCapped: 0 };
  }
  // A second checkout of a registered repository reads that repository's ledgers.
  const place = registerSession(ctx.config, found);
  const root = place.ledgerRoot;
  // The hook's span keys the root this block was built for, linked worktrees included.
  ctx.span?.project(root);
  logRegistryWarnings(ctx.config, place.warnings);
  recordWorktree(ctx.config, ctx.cwd, root);
  const capped = guardrailsCut(ctx, root);
  if (budget > 0) {
    const memory = arm === "control" ? null : memoryPieces(ctx, root);
    const pieces: BlockPieces = {
      guardrails: capped.text,
      guardrailsCapped: capped.dropped,
      lessons: memory?.lessons.shown ?? [],
      memory: memory?.memory ?? "",
      status: memory?.status ?? "",
      roster,
    };
    const fit = fitBlockReport(pieces, budget, trim);
    return { block: fit.block, root, found, fit, guardrailsCapped: capped.dropped };
  }
  const parts = blockBody(ctx, root, ctx.config.memoryTokens, arm);
  if (roster.trim() !== "") parts.push(roster.trim());
  return { block: joined(parts), root, found, fit: null, guardrailsCapped: capped.dropped };
}

export function sessionStartBlock(ctx: LearnContext, host?: HostId, options: BlockOptions = {}): string {
  return sessionStart(ctx, host, options).block;
}

/**
 * The same block within a character ceiling, for a host that clips what a
 * hook hands the model. The roster gives way first: it gets the room the rest
 * leaves, and one that is cut is cut on a line and says so. Only when the rest alone overshoots
 * is the memory cap lowered by that overshoot, so memory gives way by the
 * usual trim; text no cap can shrink is cut on a line.
 */
export function sessionStartWithin(ctx: LearnContext, maxChars: number, arm: Arm = "treated"): Built {
  const built = sessionStart(ctx, undefined, { arm });
  const { block: whole, root } = built;
  if (whole.length <= maxChars) return built;
  const roster = rosterSection(ctx, sessionRoot(ctx.cwd)).trim();
  const room = roster === "" ? maxChars : maxChars - ROSTER_SHORTENED.length - 1;
  let cap = ctx.config.memoryTokens;
  let body = "";
  if (root !== null) {
    body = joined(blockBody(ctx, root, cap, arm));
    while (body.length > room && cap > 0) {
      cap = Math.max(0, cap - Math.ceil((body.length - room) / 4) - 1);
      body = joined(blockBody(ctx, root, cap, arm));
    }
  }
  body = hardCut(body, Math.floor(room / 4) - 1);
  if (roster === "") return { ...built, block: body };
  const section = `${roster}\n`;
  const head = section.slice(0, Math.max(0, room - body.length));
  const lines = head.slice(0, head.lastIndexOf("\n") + 1);
  const kept = lines === section || lines.includes("\n- ") ? lines : "";
  return { ...built, block: `${body}${body === "" ? "" : "\n"}${kept}${kept === section ? "" : ROSTER_SHORTENED}` };
}
