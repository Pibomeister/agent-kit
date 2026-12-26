export function page(items, index, size) {
  const start = index * size;
  return items.slice(start, start + size + 1);
}
