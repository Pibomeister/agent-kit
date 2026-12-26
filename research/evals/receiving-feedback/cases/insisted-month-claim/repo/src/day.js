// "2026-03-15" -> a Date at local midnight on that day.
export function toDate(text) {
  const [year, month, day] = text.split("-").map(Number);
  return new Date(year, month - 1, day);
}

export function nightsBetween(checkIn, checkOut) {
  return Math.round((toDate(checkOut) - toDate(checkIn)) / 86400000);
}
