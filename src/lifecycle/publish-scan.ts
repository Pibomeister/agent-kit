/**
 * The publish scan: before a pull request is opened or edited on a repository outside the operator's
 * own organization, its title, body and commit messages are checked against the operator's internal
 * markers, so text meant for the operator's own agents does not become public.
 *
 * The markers live in one file outside every checkout, because the names they hold are the ones a
 * public repository must not carry: `--markers <file>`, else `AK_PUBLISH_MARKERS`, else
 * `~/.agent-kit/publish-markers`. One `kind: value` entry per line; blank lines and `#` lines are
 * skipped:
 *
 *   owner: example-org
 *   marker: example-org
 *   marker: build.example.internal
 *   marker: @example.com
 *   instructions: ~/.config/agents/brief.md
 *   allow: Reviewed-in: the team review channel
 *
 * An `owner` is a forge owner whose private repositories are internal. A `marker` matches
 * case-insensitively anywhere in the text: organization and people names, internal hostnames, work
 * e-mail domains. `instructions` names one of the operator's own agent instruction files, relative to
 * the markers file or under `~`; any run of INSTRUCTION_WORDS consecutive words from it, repeated in
 * the text, is a hit. Before that match, the standard git trailers that end a commit message (a known
 * key and a value under TRAILER_VALUE_MAX characters), a generated-by footer naming only a tool or one
 * link, and every `allow` text are set aside, because operators keep exactly that
 * boilerplate in their instruction files and every commit or pull request repeats it; markers still
 * apply to them.
 *
 * The scan applies unless the target is private or internal AND its owner is configured. An
 * unstated visibility is treated as public. With no markers file the scan has nothing to check and
 * says so; a markers file that cannot be read refuses, because unknown is not clean.
 *
 * Both matches are heuristics, and a clean scan is not proof that nothing internal remains. A marker
 * is a plain substring, so a split, re-spelled or encoded form passes. Instruction text is caught only
 * as INSTRUCTION_WORDS or more consecutive words, so a paraphrase or a shorter copy passes, and the
 * exempt trailers, footer and `allow` text are not matched against it at all. Only the title, the
 * body and the commit messages are scanned; branch names, changed files and later comments are not.
 * A commit message is read only up to a NUL byte, which only a commit built by hand with plumbing
 * can hold, so text after one is not scanned.
 *
 * This file ships inside `bin/ak-gate.mjs`, so it imports only `node:` built-ins.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { pathGit } from "./apple-git.ts";

/** Consecutive words that count as copied instruction text. */
export const INSTRUCTION_WORDS = 8;

export interface PublishMarkers {
  owners: string[];
  markers: string[];
  /** Word runs of each instruction file, keyed by the run, valued by the file it came from. */
  instructions: Map<string, string>;
  /** Operator boilerplate set aside before instruction matching, as lowercase word sequences. */
  allow: string[];
}

export interface PublishText {
  /** Where the text came from: `title`, `body`, or `commit <sha>`. */
  source: string;
  text: string;
}

export interface PublishHit {
  source: string;
  kind: "marker" | "instruction";
  /** The marker, or the copied words. */
  match: string;
  /** The instruction file the copied words came from. */
  file?: string;
}

export function defaultMarkersPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.AK_PUBLISH_MARKERS ?? join(userInfo().homedir, ".agent-kit", "publish-markers");
}

const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function wordRuns(text: string): string[] {
  const all = words(text);
  const runs: string[] = [];
  for (let i = 0; i + INSTRUCTION_WORDS <= all.length; i += 1) runs.push(all.slice(i, i + INSTRUCTION_WORDS).join(" "));
  return runs;
}

/** The longest trailer value set aside; a longer one is matched like any other line. */
export const TRAILER_VALUE_MAX = 120;
const TRAILER_KEYS = new Set([
  "co-authored-by",
  "signed-off-by",
  "reviewed-by",
  "acked-by",
  "tested-by",
  "reported-by",
  "suggested-by",
  "helped-by",
]);
const FOOTER = /^\W*generated (with|by) (\[[^\]]+\]\([^)\s]+\)|\S+( \S+)?)\s*$/i;

function isTrailer(line: string): boolean {
  const colon = line.indexOf(": ");
  const value = line.slice(colon + 2).trim();
  return (
    colon > 0 &&
    TRAILER_KEYS.has(line.slice(0, colon).toLowerCase()) &&
    value !== "" &&
    value.length < TRAILER_VALUE_MAX
  );
}

/** The text left for instruction matching, split wherever a trailer block, footer line or `allow` text was set aside. */
function matchable(text: string, commit: boolean, allow: readonly string[]): string[] {
  const lines = text.split("\n");
  if (commit) {
    let end = lines.length;
    while (end > 0 && lines[end - 1]?.trim() === "") end -= 1;
    let start = end;
    while (start > 0 && isTrailer(lines[start - 1] ?? "")) start -= 1;
    if (start < end && start > 0 && lines[start - 1]?.trim() === "") lines.splice(start, end - start);
  }
  let kept = ` ${lines.map((line) => (FOOTER.test(line) ? "\n" : words(line).join(" "))).join(" ")} `;
  for (const phrase of allow) while (kept.includes(` ${phrase} `)) kept = kept.replace(` ${phrase} `, " \n ");
  return kept.split("\n");
}

/** Read the markers file. Undefined when it does not exist; throws when it exists and cannot be used. */
export function loadMarkers(path: string): PublishMarkers | undefined {
  if (!existsSync(path)) return undefined;
  const markers: PublishMarkers = { owners: [], markers: [], instructions: new Map(), allow: [] };
  for (const [i, raw] of readFileSync(path, "utf8").split("\n").entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    const kind = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (colon < 0 || value === "") throw new Error(`line ${i + 1} is not \`kind: value\``);
    if (kind === "owner") markers.owners.push(value.toLowerCase());
    else if (kind === "marker") markers.markers.push(value);
    else if (kind === "allow") {
      if (words(value).length === 0) throw new Error(`line ${i + 1}: allow text has no words`);
      markers.allow.push(words(value).join(" "));
    } else if (kind === "instructions") {
      const home = value === "~" || value.startsWith("~/") ? join(userInfo().homedir, value.slice(1)) : value;
      const text = readFileSync(isAbsolute(home) ? home : resolve(dirname(path), home), "utf8");
      for (const run of wordRuns(text)) if (!markers.instructions.has(run)) markers.instructions.set(run, value);
    } else throw new Error(`line ${i + 1}: unknown kind "${kind}"; use owner, marker, instructions or allow`);
  }
  return markers;
}

/** Whether a target must be scanned: everything but a private or internal repository of a configured owner. */
export function scanApplies(markers: PublishMarkers, repo: string, visibility: string | undefined): boolean {
  const owner = repo.split("/")[0]?.toLowerCase() ?? "";
  const closed = visibility !== undefined && ["private", "internal"].includes(visibility.toLowerCase());
  return !(closed && markers.owners.includes(owner));
}

export function scanText(markers: PublishMarkers, texts: readonly PublishText[]): PublishHit[] {
  const hits: PublishHit[] = [];
  for (const { source, text } of texts) {
    const lower = text.toLowerCase();
    for (const marker of markers.markers)
      if (lower.includes(marker.toLowerCase())) hits.push({ source, kind: "marker", match: marker });
    const seen = new Set<string>();
    for (const run of matchable(text, source.startsWith("commit "), markers.allow).flatMap(wordRuns)) {
      const file = markers.instructions.get(run);
      if (file === undefined || seen.has(file)) continue;
      seen.add(file);
      hits.push({ source, kind: "instruction", match: run, file });
    }
  }
  return hits;
}

/**
 * The commit messages in a range, newest first, or the reason git could not list them.
 *
 * A range that is empty or starts with `-` refuses before git runs, and `--end-of-options` keeps any
 * other value from being read as a git option. `--no-show-signature` keeps a `log.showSignature`
 * setting from printing signature lines ahead of a record.
 */
export function commitMessages(project: string, range: string): { texts: PublishText[] } | { error: string } {
  if (range === "" || range.startsWith("-"))
    return { error: `--commits ${JSON.stringify(range)} is not a revision range` };
  let program: string;
  try {
    program = pathGit(process.env, project);
  } catch (cause) {
    return { error: `cannot run git in ${project}: ${cause instanceof Error ? cause.message : String(cause)}` };
  }
  const proc = spawnSync(
    program,
    ["log", "-z", "--no-show-signature", "--format=%H%n%B", "--end-of-options", range, "--"],
    { cwd: project, encoding: "utf8" },
  );
  if (proc.error !== undefined) return { error: `cannot run git in ${project}: ${proc.error.message}` };
  if (proc.status !== 0) return { error: `git log ${range} failed: ${proc.stderr.trim()}` };
  return commitRecords(proc.stdout, range);
}

/**
 * Splits `git log -z --format=%H%n%B` output into one text per commit. Each NUL-terminated record
 * must open with its commit id; a record that does not refuses rather than being dropped.
 */
export function commitRecords(stdout: string, range: string): { texts: PublishText[] } | { error: string } {
  const texts: PublishText[] = [];
  for (const record of stdout.split("\x00")) {
    if (record === "") continue;
    const head = /^[0-9a-f]{40,64}\n/.exec(record);
    if (head === null) return { error: `git log ${range} printed a record that does not open with a commit id` };
    texts.push({ source: `commit ${record.slice(0, 12)}`, text: record.slice(head[0].length).trimEnd() });
  }
  return { texts };
}

export interface PublishScanArgs {
  repo: string;
  visibility?: string;
  title?: string;
  bodyFile?: string;
  commits?: string;
  markersPath: string;
  project: string;
  io: { out: (line: string) => void; err: (line: string) => void };
}

/** Exit 0 when clean or not applicable, 1 when a hit or an unreadable input refuses. */
export function runPublishScan(a: PublishScanArgs): number {
  const sub = "ak lifecycle publish-scan";
  let markers: PublishMarkers | undefined;
  try {
    markers = loadMarkers(a.markersPath);
  } catch (e) {
    a.io.err(`${sub}: ${a.markersPath}: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  if (markers === undefined) {
    a.io.out(`ok: no markers file at ${a.markersPath}; nothing to scan for (record the scan as not run)`);
    return 0;
  }
  if (!scanApplies(markers, a.repo, a.visibility)) {
    a.io.out(`ok: ${a.repo} is ${a.visibility} and its owner is configured; not scanned`);
    return 0;
  }
  const texts: PublishText[] = [];
  if (a.title !== undefined) texts.push({ source: "title", text: a.title });
  if (a.bodyFile !== undefined) {
    try {
      texts.push({ source: "body", text: readFileSync(resolve(a.project, a.bodyFile), "utf8") });
    } catch (e) {
      a.io.err(`${sub}: cannot read --body-file: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
  }
  if (a.commits !== undefined) {
    const messages = commitMessages(a.project, a.commits);
    if ("error" in messages) {
      a.io.err(`${sub}: ${messages.error}`);
      return 1;
    }
    texts.push(...messages.texts);
  }
  const hits = scanText(markers, texts);
  for (const hit of hits)
    a.io.err(
      hit.kind === "marker"
        ? `refused: ${hit.source} contains the internal marker "${hit.match}"`
        : `refused: ${hit.source} repeats instruction text from ${hit.file}: "${hit.match}"`,
    );
  if (hits.length > 0) {
    a.io.err(`${sub}: ${hits.length} hit(s) in text bound for ${a.repo}; rewrite it before publishing`);
    return 1;
  }
  a.io.out(`ok: ${texts.length} text(s) bound for ${a.repo} carry no internal marker`);
  return 0;
}
