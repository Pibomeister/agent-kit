export function clampLimit(raw, fallback = 50, max = 200) {
  const value = Number(raw ?? fallback);
  if (!Number.isInteger(value) || value < 1) return fallback;
  return Math.min(value, max);
}
