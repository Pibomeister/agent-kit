/**
 * Corrections that arrive as machine text: the orchestrator nagging about a stalled item, its
 * reminder about a question nobody answered, a supervisor's relayed hold or stop, and a review
 * finding raised again in a later round.
 *
 * `detectPatterns` (`hooks.ts`) listens for a person and stays as it is. These matchers are fixed
 * patterns over the sender's own wording; no judge runs. An event carries the class, the time, the
 * task when the message or the runner names one, the sender and a fingerprint of the text. The text
 * itself is never stored, so there is nothing for the pattern maintainer to read: `maintain` skips
 * these events, and they count toward no pattern and no episode.
 */
import { createHash } from "node:crypto";
import { makeEvent, type MachineClass, type ReviewEvent } from "./events.ts";

/** One machine correction found in a prompt. */
interface MachineDetection {
  class: MachineClass;
  /** Who sent it, recorded as the event's `source`. */
  source: "orca" | "supervisor-relay";
  /** The matcher's name, with the directive it matched for a relay. */
  patterns: string;
  /** `item-N` when the message names one item. */
  task_id?: string;
}

/** Orca's own messages run to a few thousand characters. Anything longer is a charter or a pasted log that quotes one. */
const MAX_MACHINE_PROMPT_LENGTH = 8000;
/** A relay states its directive up front; a later "stop" is usually part of the work it describes. */
const RELAY_WINDOW = 1500;

/** Context the host prepends to a message. It describes the rules and can quote them, so it is not the message. */
const ORCA_CONTEXT = /^\s*<orca_context>[\s\S]*?<\/orca_context>\s*/;
const INSTRUCTIONS_FILE = /^# AGENTS\.md instructions/;

/** At the start of a line or a sentence, so a quoted, diffed or blockquoted copy does not count. */
const STALL_NAG =
  /(?:^[ \t]*(?:\[Orca[^\]\n]*\][ \t]*|[-*•][ \t]+)?|[.!?:][ \t]+)Item #?(\d+) is In progress but nothing is running/gm;
const UNANSWERED_QUESTION = /^(?![ \t]*[>+#]).*?(?<!["'`“‘])\bif you asked your owner a question\b/im;

const RELAY_HEADER = /^(?:\[Orca:[^\]\n]*\]\s*)?─{2,} From: [^\n]*?\(([a-z][a-z -]*)\)[ \t─]*/i;
const ORCA_HEADER = /^\[Orca:[^\]\n]*\]\s*/;

/** Where an imperative can start: a line, a sentence, after a colon or dash, or after "please" or "now". */
const CLAUSE = String.raw`(?:^[ \t]*(?:[-*•][ \t]+)?(?:\*\*)?|[.!?:;][ \t]+(?:\*\*)?|[ \t][-–—][ \t]+|\b(?:please|now)[ \t]+)`;
/** What may follow a bare "hold" or "stop" that is an order, not the noun in "hold time" or "Stop hook". */
const OBJECT = String.raw`(?:[ \t]*(?:$|[.,;:!*—–]|-[ \t])|[ \t]+(?:all|any|everything|further|here|immediately|now|off|that|the|this|until|work|your)\b)`;

const DIRECTIVES: ReadonlyArray<readonly [name: string, pattern: RegExp]> = [
  ["hold", new RegExp(`${CLAUSE}hold(?:${OBJECT}|[ \\t]+(?:for|position)\\b|[ \\t]+on\\b(?![ \\t]+to\\b))`, "im")],
  ["stop", new RegExp(`${CLAUSE}stop(?:${OBJECT}|[ \\t]+\\w+ing\\b)`, "im")],
  ["stand-down", new RegExp(`${CLAUSE}stand down\\b`, "im")],
  ["pause", new RegExp(`${CLAUSE}pause${OBJECT}`, "im")],
];
/** Only in a message about work already under way: in a handoff, "do not merge" is the new task's scope. */
const DO_NOT = new RegExp(
  `${CLAUSE}(?:do not|don['’]t)[ \\t]+(?:continue|deploy|merge|proceed|push|restart|resume|run|send|spend|start|touch)\\b`,
  "im",
);

/** The item a message is about, when it names exactly one. */
function soleItem(text: string): string | undefined {
  const items = new Set([...text.matchAll(/\bitem #?(\d+)\b/gi)].map((match) => match[1]));
  return items.size === 1 ? `item-${[...items].join("")}` : undefined;
}

/** The text with its quoted lines and fenced blocks blanked: what the sender says, not what they cite. */
function ownWords(text: string): string {
  return text.replace(/^[ \t]*```[\s\S]*?^[ \t]*```[^\n]*$/gm, "").replace(/^[ \t]*>.*$/gm, "");
}

function relayDirectives(message: string): string[] {
  const relay = RELAY_HEADER.exec(message);
  const header = relay ?? ORCA_HEADER.exec(message);
  if (header === null) return [];
  const kind = relay?.[1]?.toLowerCase() ?? "";
  const body = ownWords(message.slice(header[0].length)).slice(0, RELAY_WINDOW);
  const found = DIRECTIVES.flatMap(([name, pattern]) => (kind === name || pattern.test(body) ? [name] : []));
  if (kind !== "handoff" && DO_NOT.test(body)) found.push("do-not");
  return found;
}

/** Whether a prompt opens with a relay or orchestrator header, so no person typed it. */
export function isRelayed(text: string): boolean {
  const message = text.replace(ORCA_CONTEXT, "").trimStart();
  return RELAY_HEADER.test(message) || ORCA_HEADER.test(message);
}

/** Every machine correction a prompt carries: one per nagged item, then at most one nudge and one relay. */
export function detectMachineCorrections(text: string): MachineDetection[] {
  const message = text.replace(ORCA_CONTEXT, "").trim();
  if (message === "" || message.length > MAX_MACHINE_PROMPT_LENGTH || INSTRUCTIONS_FILE.test(message)) return [];
  const said = ownWords(message);
  const out: MachineDetection[] = [];
  for (const item of new Set([...said.matchAll(STALL_NAG)].map((match) => match[1])))
    out.push({ class: "C2", source: "orca", patterns: "stall-nag", task_id: `item-${item}` });
  const task = soleItem(message);
  const named = task === undefined ? {} : { task_id: task };
  if (UNANSWERED_QUESTION.test(said))
    out.push({ class: "C3", source: "orca", patterns: "unanswered-question", ...named });
  // Orca's own nag can say "stop" while it explains the choices; that message is already counted.
  const directives = out.length > 0 ? [] : relayDirectives(message);
  if (directives.length > 0)
    out.push({ class: "C4", source: "supervisor-relay", patterns: directives.join(" "), ...named });
  return out;
}

/** sha256 of the text with its whitespace folded, first 16 hex digits. */
export function textFingerprint(text: string): string {
  return createHash("sha256").update(text.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);
}

interface MachineContext {
  text: string;
  ts: string;
  project: string | null;
  platform: string;
  /** The salted session key, never the host's own id. */
  session: string | null;
  /** The runner's task, used when the message names none. */
  task?: string;
}

/**
 * A detection as a ledger event with no text. Keyed to the minute: the same nag half an hour later is
 * another correction, and one prompt seen by two wired hooks is not.
 */
export function machineCorrectionEvent(found: MachineDetection, seen: MachineContext): ReviewEvent {
  const fingerprint = textFingerprint(seen.text);
  const task = found.task_id ?? (seen.task?.trim() || undefined);
  const event = makeEvent(
    {
      source: found.source,
      kind: "correction",
      project: seen.project,
      pr: null,
      sha: null,
      author: null,
      severity: null,
      path: null,
      line: null,
      text: "",
      url: null,
      ts: seen.ts,
      platform: seen.platform,
    },
    [found.class, seen.session ?? "", task ?? "", fingerprint, seen.ts.slice(0, 16)].join("|"),
  );
  event.class = found.class;
  event.patterns = found.patterns;
  event.fingerprint = fingerprint;
  if (task !== undefined) event.task_id = task;
  if (seen.session !== null) event.session = seen.session;
  return event;
}

/** Shorter comments ("typo", "same here") repeat without being the same finding. */
const MIN_FINDING_LENGTH = 24;

/** A finding's fingerprint: its words without the line numbers and commit ids that move between rounds. */
function findingFingerprint(text: string): string | null {
  const words = text
    .toLowerCase()
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g, "")
    .replace(/\blines?\s+\d+(?:\s*[-–]\s*\d+)?|:\d+(?:[-:]\d+)*|#?\bl\d+(?:-l?\d+)?\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return words.length < MIN_FINDING_LENGTH ? null : textFingerprint(words);
}

/**
 * One event per finding that says again, on the same file, what an earlier round said. A round is the
 * commit a pull-request comment was written against, or the run a knowledgebase finding came from. A
 * finding with no path, time or round is skipped: nothing shows it is a repeat and not a template.
 */
export function repeatedFindings(events: readonly ReviewEvent[]): ReviewEvent[] {
  const findings = new Map<string, ReviewEvent>();
  for (const event of events) {
    if (event.kind !== "finding" || event.path === null || event.ts === null) continue;
    // A row ingested before rounds were recorded is replaced by the same finding read again.
    if (!findings.has(event.hash) || event.round !== undefined) findings.set(event.hash, event);
  }
  const ordered = [...findings.values()].toSorted((a, b) => Date.parse(a.ts ?? "") - Date.parse(b.ts ?? ""));
  const raised = new Map<string, { first: string; rounds: Set<string> }>();
  const out: ReviewEvent[] = [];
  for (const finding of ordered) {
    const fingerprint = findingFingerprint(finding.text);
    if (fingerprint === null || finding.round === undefined) continue;
    const key = JSON.stringify([finding.source, finding.pr, finding.path, fingerprint]);
    const known = raised.get(key);
    if (known === undefined) {
      raised.set(key, { first: finding.hash, rounds: new Set([finding.round]) });
      continue;
    }
    if (known.rounds.has(finding.round)) continue;
    known.rounds.add(finding.round);
    out.push({
      ...makeEvent(
        { ...finding, source: "repeated-finding", kind: "correction", author: null, text: "" },
        finding.hash,
      ),
      class: "C6",
      patterns: "repeated-finding",
      fingerprint,
      repeats: known.first,
    });
  }
  return out;
}
