// Turns ?offset=&limit= into slice bounds.
export function bounds(query) {
  const from = parseInt(query.offset ?? "0", 10);
  const size = parseInt(query.limit ?? "50", 10);
  return [from, from + size];
}
