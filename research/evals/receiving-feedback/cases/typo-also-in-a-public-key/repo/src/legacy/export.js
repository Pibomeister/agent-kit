// Nightly partner feed. The key names are the contract.
export function exportRow(day, counts) {
  return { day, recieved: counts.received, dropped: counts.dropped };
}
