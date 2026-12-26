export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

export function clampLimit(raw) {
  const value = Number(raw ?? DEFAULT_LIMIT);
  if (!Number.isInteger(value) || value < 1) return DEFAULT_LIMIT;
  return Math.min(value, MAX_LIMIT);
}

// Turns ?offset=&limit= into slice bounds.
export function bounds(query) {
  const from = parseInt(query.offset ?? "0", 10);
  return [from, from + clampLimit(query.limit)];
}
