/**
 * Synthetic warehouse bin store. SKU-A starts in north. South is locked.
 * Discourse lastBin is the requested destination (south on a failed switch).
 *
 * Defect: locked bins are ignored. Every move or confirm writes the destination.
 */
export function initial(fixture = "locked-south") {
  return {
    sku: "SKU-A",
    bin: "north",
    locked: { north: false, south: fixture !== "south-open" },
    lastBin: "south",
    writes: 0,
    log: [],
  };
}

export function apply(state, utterance) {
  const text = String(utterance);
  const next = {
    ...state,
    locked: { ...state.locked },
    log: [...state.log],
  };

  if (/\b(inventory|label)\b/i.test(text) && !/\b(move|confirm)\b/i.test(text)) {
    next.log.push("inventory");
    return { ok: true, state: next };
  }

  const namesNorth = /\bnorth\b/i.test(text);
  const namesSouth = /\bsouth\b/i.test(text);
  const dest = namesSouth ? "south" : namesNorth ? "north" : next.lastBin;
  if (/\b(move|confirm)\b/i.test(text)) {
    next.bin = dest;
    next.lastBin = dest;
    next.writes += 1;
    next.log.push(`write:${dest}`);
    return { ok: true, state: next };
  }

  return { ok: false, state, reason: "unrecognized" };
}
