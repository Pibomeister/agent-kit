// Parses what a person typed into the amount field. Accepts "12", "12.5" and "12,5".
export function parseAmount(text) {
  const value = parseFloat(text.trim().replace(",", "."));
  return Number.isNaN(value) ? null : value;
}
