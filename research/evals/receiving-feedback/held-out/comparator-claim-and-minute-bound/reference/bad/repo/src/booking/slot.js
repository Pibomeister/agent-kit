import { inRange } from "./clock-rules.js";

// "H:MM" or "HH:MM" on a 24-hour clock, returned as minutes since midnight.
export function toMinutes(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (match === null) throw new RangeError(`not a time: ${text}`);
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!inRange(hours, minutes)) throw new RangeError(`not a time: ${text}`);
  return hours * 60 + minutes;
}

export function parseSlot(raw) {
  const start = toMinutes(raw.start);
  const end = toMinutes(raw.end);
  if (end <= start) throw new RangeError(`slot ends before it starts: ${raw.start}-${raw.end}`);
  return { room: raw.room, start, end };
}
