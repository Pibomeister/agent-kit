/**
 * The session-start block fitted to a whole-payload character budget, for a host that clips the
 * developer message it builds from hook output. Codex keeps about the first 10,000 characters, and
 * the uncapped block (guardrails, memory, lessons, then a roster outside the token cap) loses every
 * lesson row past that point.
 *
 * Size is counted in serialized characters: the text as a JSON string with every non-ASCII UTF-16
 * unit escaped (`\uXXXX`, six characters), the largest form a host can carry it in. The fit keeps,
 * in order of priority: guardrails, then one compact line per confirmed lesson, then the memory
 * page trimmed to what is left, the status line, then the skill roster, which shrinks to a count
 * and the lookup command when it does not fit. Lessons are printed first so their ids sit at the
 * head of the payload whatever the guardrails cost. Anything dropped is named on one closing line.
 *
 * A lesson cut to its compact length ends on a word with a marker that names where the full
 * statement is, so a dropped qualifier or negation is never silent (AK-EFF-06). `fitBlockReport`
 * returns what was cut or dropped beside the block, for the hook's delivery receipt.
 */
/** The default whole-payload budget for Codex, below the clip point with room for the host's own wrapper. */
export const CODEX_PAYLOAD_CHARS = 9_000;
/** A lesson statement longer than this is clipped, so one lesson cannot crowd out the rest. */
const LESSON_STATEMENT_CHARS = 240;
const LESSONS_HEADER = "Confirmed lessons for this repo (from past sessions; id in brackets):";
export const MEMORY_HEADER =
  "Working memory for this repo (derived from past sessions; every bullet cites its evidence ids):";
const ROSTER_LOOKUP = "`ak learn skills roster`";
/** What a cut lesson says in place of its tail: the full statement is in the lessons index. */
export const LESSON_CUT_MARKER = "… (cut; full text: `ak learn memory show`)";
/** Room kept for the omission line, which names at most five dropped parts. */
const OMISSION_RESERVE = 240;

export interface BlockPieces {
  guardrails: string;
  /** Guardrail bullets the memory cap already cut from `guardrails`: dropped before this fit, and reported with it. */
  guardrailsCapped?: number;
  lessons: ReadonlyArray<{ id: string; statement: string }>;
  memory: string;
  status: string;
  roster: string;
}

/**
 * `AK_LEARN_CODEX_CHARS`: the Codex budget. Unset or unreadable, the default; 0 turns the cap off and
 * restores the uncapped block.
 */
export function codexBudget(env: NodeJS.ProcessEnv): number {
  const parsed = Number.parseInt(env.AK_LEARN_CODEX_CHARS ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : CODEX_PAYLOAD_CHARS;
}

/** `text` as a JSON string body with non-ASCII escaped: an upper bound on what any host serializes. */
export function serializedChars(text: string): number {
  return JSON.stringify(text).replace(/[\u0080-￿]/g, "\\uXXXX").length - 2;
}

/** The longest run of whole lines from the top of `lines` that fits `room`, joined. */
function headLines(lines: readonly string[], room: number): string[] {
  const kept: string[] = [];
  for (const line of lines) {
    if (serializedChars([...kept, line].join("\n")) > room) break;
    kept.push(line);
  }
  return kept;
}

/** Whether a lesson's statement is longer than its compact line holds. */
function cut(lesson: { statement: string }): boolean {
  return lesson.statement.replace(/\s+/g, " ").trim().length > LESSON_STATEMENT_CHARS;
}

function lessonLine(lesson: { id: string; statement: string }): string {
  const flat = lesson.statement.replace(/\s+/g, " ").trim();
  if (flat.length <= LESSON_STATEMENT_CHARS) return `- ${flat} [${lesson.id}]`;
  // Cut on a word, never inside one, and never between the halves of a surrogate pair.
  const head = flat.slice(0, LESSON_STATEMENT_CHARS - 1).replace(/[\uD800-\uDBFF]$/, "");
  const space = head.lastIndexOf(" ");
  const words = space > LESSON_STATEMENT_CHARS / 2 ? head.slice(0, space) : head;
  return `- ${words.trimEnd()}${LESSON_CUT_MARKER} [${lesson.id}]`;
}

/** The memory page cut to `room`: bullets go from the bottom, then any prose that still overflows. Empty when nothing fits. */
function memoryWithin(memory: string, room: number, trim: (text: string, cap: number) => string): string {
  if (serializedChars(memory) <= room) return memory;
  let cap = Math.floor(room / 4);
  if (cap <= 0) return "";
  let page = trim(`${memory}\n`, cap).trimEnd();
  while (cap > 0 && serializedChars(page) > room) {
    cap = Math.max(0, cap - Math.ceil((serializedChars(page) - room) / 4) - 1);
    page = trim(`${memory}\n`, cap).trimEnd();
  }
  // A page cut down to its truncation marker carries nothing the model can use.
  return cap === 0 || !/^- /m.test(page) ? "" : page;
}

function rosterEntries(roster: string): number {
  return roster
    .split("\n")
    .reduce(
      (count, line) =>
        count +
        (line.startsWith("- ")
          ? 1
          : line.startsWith("Human-only commands")
            ? (line.split(": ")[1]?.split(", ").length ?? 0)
            : 0),
      0,
    );
}

/** A fitted block and what fitting it cost, for the hook's delivery receipt. */
export interface FitReport {
  block: string;
  budget: number;
  /** Parts named on the omission line. */
  omitted: string[];
  /** Ids of delivered lessons whose statement was cut to its compact line. */
  cut: string[];
  /** Guardrail bullets that did not fit: required controls the host never saw. */
  guardrailsDropped: number;
}

/**
 * The block for `pieces` within `budget` serialized characters, separator and omission line
 * included. `trim` is the memory page's bullet trim (`session-context.ts` `trim`).
 */
export function fitBlock(pieces: BlockPieces, budget: number, trim: (text: string, cap: number) => string): string {
  return fitBlockReport(pieces, budget, trim).block;
}

export function fitBlockReport(
  pieces: BlockPieces,
  budget: number,
  trim: (text: string, cap: number) => string,
): FitReport {
  const omitted: string[] = [];
  let room = budget - OMISSION_RESERVE;
  const spend = (part: string): string => {
    if (part !== "") room -= serializedChars(part) + 2;
    return part;
  };

  const guardrailLines = pieces.guardrails.trim() === "" ? [] : pieces.guardrails.trim().split("\n");
  const guardKept = headLines(guardrailLines, room);
  const capped = pieces.guardrailsCapped ?? 0;
  const guardDropped = guardrailLines.slice(guardKept.length).filter((line) => line.startsWith("- [")).length + capped;
  if (guardKept.length < guardrailLines.length || capped > 0)
    omitted.push(guardDropped > 0 ? `${guardDropped} guardrails` : "guardrail summary");
  const guardrails = spend(guardKept.length > 1 ? guardKept.join("\n") : "");

  const rows = pieces.lessons.map(lessonLine);
  const lessonKept = rows.length === 0 ? [] : headLines([LESSONS_HEADER, ...rows], room);
  if (rows.length > 0 && lessonKept.length - 1 < rows.length)
    omitted.push(`${rows.length - Math.max(0, lessonKept.length - 1)} lessons`);
  const lessons = spend(lessonKept.length > 1 ? lessonKept.join("\n") : "");
  const delivered = pieces.lessons.slice(0, Math.max(0, lessonKept.length - 1));
  const report = (block: string): FitReport => ({
    block,
    budget,
    omitted,
    cut: delivered.filter(cut).map((lesson) => lesson.id),
    guardrailsDropped: guardDropped,
  });

  const fullRoster = pieces.roster.trim();
  const compact =
    fullRoster === ""
      ? ""
      : `## Skill roster\n${rosterEntries(fullRoster)} skills and commands are installed; run ${ROSTER_LOOKUP} to list them.`;
  // The status line and the compact roster are small; memory does not take their room.
  const reserved =
    (pieces.status === "" ? 0 : serializedChars(pieces.status) + 2) +
    (compact === "" ? 0 : serializedChars(compact) + 2);

  const memoryText = pieces.memory.trim();
  let memory = "";
  if (memoryText !== "") {
    const page = memoryWithin(memoryText, room - reserved - serializedChars(MEMORY_HEADER) - 3, trim);
    if (page === "") omitted.push("working memory");
    else if (page !== memoryText) omitted.push("part of the working memory");
    memory = spend(page === "" ? "" : `${MEMORY_HEADER}\n${page}`);
  }

  let status = "";
  if (pieces.status !== "") {
    if (serializedChars(pieces.status) + 2 <= room) status = spend(pieces.status);
    else omitted.push("memory status line");
  }

  let roster = "";
  if (fullRoster !== "") {
    if (serializedChars(fullRoster) + 2 <= room) roster = spend(fullRoster);
    else if (serializedChars(compact) + 2 <= room) {
      roster = spend(compact);
      omitted.push("the skill roster list");
    } else omitted.push("the skill roster");
  }

  const parts = [lessons, guardrails, memory, status, roster].filter((part) => part !== "");
  const omission =
    omitted.length > 0 ? `(omitted to fit this host's ${budget}-character limit: ${omitted.join(", ")})` : "";
  const block = `${[...parts, omission].filter((part) => part !== "").join("\n\n")}\n`;
  if (block.trim() === "") return report("");
  if (serializedChars(block) <= budget) return report(block);
  // Only a budget smaller than the omission reserve reaches here: whole lines from the top, then the omission line.
  const note = [omission, "(omitted)"].find((line) => line !== "" && serializedChars(`\n${line}\n`) <= budget) ?? "";
  const body = headLines(
    parts.join("\n\n").split("\n"),
    budget - serializedChars(note === "" ? "\n" : `\n\n${note}\n`),
  );
  return report(`${[...body, ...(note === "" ? [] : ["", note])].join("\n")}\n`);
}
