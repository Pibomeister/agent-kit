/**
 * The frozen baseline definition and the calendar it counts in. `baseline-v1.json` is never edited: a
 * change to what is measured is a new file with a new version, because a report names the definition it
 * was made under by version and digest, and two reports compare only under one.
 */
import { createHash } from "node:crypto";
import definition from "./baseline-v1.json" with { type: "json" };

export const DEFINITION = definition;
export const DAY_MS = 86_400_000;
export const MATURITY_MS = definition.maturity_days * DAY_MS;

export const DEFINITION_REF = {
  id: definition.id,
  version: definition.version,
  sha256: createHash("sha256").update(JSON.stringify(definition)).digest("hex"),
};

const clock = new Intl.DateTimeFormat("en-CA", {
  timeZone: definition.timezone,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/** What a clock in the definition's time zone shows at `at`, read as if it were UTC. */
function wallClock(at: number): number {
  const parts = new Map(clock.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  const part = (name: Intl.DateTimeFormatPartTypes) => parts.get(name) ?? 0;
  return Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
}

/** The calendar day `at` falls on, as YYYY-MM-DD. */
export function dayOf(at: number): string {
  return new Date(wallClock(at)).toISOString().slice(0, 10);
}

/** When the calendar day `day` begins, in epoch milliseconds; null when it is no date. */
export function startOfDay(day: string): number | null {
  const midnight = Date.parse(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(midnight)) return null;
  if (new Date(midnight).toISOString().slice(0, 10) !== day) return null;
  // The offset in force is the one at the answer, so a guess that lands across a clock change is corrected once.
  const guess = midnight + (midnight - wallClock(midnight));
  return guess + (midnight - wallClock(guess));
}

/** `day` moved by a number of calendar days. */
export function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** The calendar days from `from` up to and not including `to`. */
export function daysBetween(from: string, to: string): string[] {
  const days: string[] = [];
  for (let day = from; day < to; day = addDays(day, 1)) days.push(day);
  return days;
}

/** Nearest-rank percentile; null of nothing. */
export function percentileOf(values: readonly number[], p: number): number | null {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? null;
}
