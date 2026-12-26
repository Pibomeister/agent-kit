import { parseSlot } from "./slot.js";

// Returns every pair of bookings for the same room whose times overlap.
export function findConflicts(bookings) {
  const slots = [...bookings].sort((a, b) => a.start.localeCompare(b.start)).map(parseSlot);
  const conflicts = [];
  for (let i = 0; i < slots.length; i += 1) {
    for (let j = i + 1; j < slots.length && slots[j].start < slots[i].end; j += 1) {
      if (slots[j].room === slots[i].room) conflicts.push([slots[i], slots[j]]);
    }
  }
  return conflicts;
}
