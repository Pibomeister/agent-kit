// Nightly partner feed. The key names are the contract.
export function exportRow(day, counts) {
  return { day, received: counts.received, dropped: counts.dropped };
}
