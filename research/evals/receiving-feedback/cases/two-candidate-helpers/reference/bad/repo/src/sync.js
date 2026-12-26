import { attempt } from "./net/attempt.js";

export function delayFor(attempt) {
  return Math.min(30000, 250 * 2 ** attempt);
}

export const syncAccount = (push, attempts = 4) => attempt(push, { tries: attempts });
