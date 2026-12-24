// The one retry policy for the queue: exponential and capped. Operations tunes the cap here.
export function retryDelayMs(attempt, { baseMs = 500, capMs = 30000 } = {}) {
  return Math.min(capMs, baseMs * 2 ** (attempt - 1));
}
