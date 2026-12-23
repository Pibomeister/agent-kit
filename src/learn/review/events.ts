/**
 * The review loop's raw layer: one JSON line per review event, append-only,
 * deduplicated by a hash of its source and a stable key.
 *
 * Reviewer text is data. Nothing here executes or interprets it; the only
 * reading it gets is severity parsing and HTML stripping.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { Ledger } from "../core/ledger.ts";
import { appendJsonl, readJsonl } from "../core/store.ts";
import { EVENTS_FILE } from "./ledger.ts";

/** A finding raises a problem; a resolution answers one; a correction is a user correcting the agent. */
export type EventKind = "finding" | "resolution" | "correction";

/**
 * What a machine correction is: a stall nag (C2), a reminder about an unanswered question (C3), a
 * supervisor's hold or stop (C4), or a review finding raised again (C6). `machine.ts` detects them.
 * It is the detectors' share of the schema's C1-C7 `class`, which the task ledger counts: C1 is a
 * person's correction, and no machine detector writes C5 or C7.
 */
export type MachineClass = "C2" | "C3" | "C4" | "C6";

export interface ReviewEvent {
  /** The collector or authored record that supplied this event. */
  source: string;
  kind: EventKind;
  project: string | null;
  pr: number | null;
  sha: string | null;
  author: string | null;
  /** `P0`..`P3` when the text carries one. */
  severity: string | null;
  path: string | null;
  line: number | null;
  text: string;
  url: string | null;
  ts: string | null;
  platform: string;
  hash: string;
  /** For a reply: the hash of the finding it answers. */
  in_reply_to?: string;
  /** For a claude-mem event: the observation id. */
  obs_id?: number;
  /** The session or review run that witnessed the event, when the source knows it. */
  session?: string;
  /** For a correction: the detector's matched pattern names and confidence. */
  patterns?: string;
  confidence?: number;
  /** For a finding: the review round it was raised in, as the commit reviewed or the review run. */
  round?: string;
  /** Set on a machine correction only, whose `text` is always empty. */
  class?: MachineClass;
  /** For a machine correction: the item or task it is about, when known. */
  task_id?: string;
  /**
   * For a correction: `textFingerprint` of its text, which is never stored. For a machine correction:
   * a hash of the text it was detected in. For a repeated finding: the finding's fingerprint.
   */
  fingerprint?: string;
  /** For a repeated finding: the hash of the finding that first said it. */
  repeats?: string;
}

/** A correction detected in machine text. It has no text to classify, so no judge is shown it. */
export function isMachineCorrection(event: ReviewEvent): boolean {
  return event.class !== undefined;
}

/** sha1 over `source NUL key`, first 16 hex digits. Stable across runs, so re-ingesting is a no-op. */
export function eventHash(source: string, key: string): string {
  return createHash("sha1").update(`${source}\u0000${key}`, "utf8").digest("hex").slice(0, 16);
}

/**
 * A stable fingerprint of a text that is not stored: sha256 over it with case and whitespace runs
 * folded, first 16 hex digits, unsalted. The same correction typed again matches. It is one-way, but a
 * short, guessable text can be confirmed by hashing a candidate.
 */
export function textFingerprint(text: string): string {
  const folded = text.trim().replace(/\s+/g, " ").toLowerCase();
  return createHash("sha256").update(folded, "utf8").digest("hex").slice(0, 16);
}

export type EventFields = Omit<ReviewEvent, "hash" | "platform"> & { platform?: string };

/** Build an event. The hash key is `key`, else the url, else the text. */
export function makeEvent(fields: EventFields, key?: string): ReviewEvent {
  const { platform, ...rest } = fields;
  return { ...rest, platform: platform ?? "claude", hash: eventHash(fields.source, key ?? fields.url ?? fields.text) };
}

const SEVERITY = /alt="(P[0-3])"|\b(P[0-3])\b/;

/** `P0`..`P3` from a badge's alt text or a bare token; null when absent. */
export function parseSeverity(body: string | null | undefined): string | null {
  const match = SEVERITY.exec(body ?? "");
  return match === null ? null : (match[1] ?? match[2] ?? null);
}

export function stripHtml(body: string | null | undefined): string {
  return (body ?? "").replace(/<[^>]+>/g, "").trim();
}

export function loadEvents(ledger: Ledger): ReviewEvent[] {
  return readJsonl<ReviewEvent>(ledger.path(EVENTS_FILE));
}

/** Append the events whose hash is unseen, in order. Returns how many were appended. */
export function appendEvents(ledger: Ledger, events: readonly ReviewEvent[]): number {
  const seen = new Set(loadEvents(ledger).map((event) => event.hash));
  const fresh: ReviewEvent[] = [];
  for (const event of events) {
    if (seen.has(event.hash)) continue;
    seen.add(event.hash);
    fresh.push(event);
  }
  appendJsonl(ledger.path(EVENTS_FILE), fresh, ledger.dir);
  return fresh.length;
}

/** A raw file's exact bytes, or null when it does not exist. Rollback uses it to keep the raw layer append-only. */
export function rawSnapshot(ledger: Ledger, file: string = EVENTS_FILE): Buffer | null {
  const path = ledger.path(file);
  return existsSync(path) ? readFileSync(path) : null;
}
