const MAX_DELAY_MS = 30000;
const BASE_DELAY_MS = 250;

export const delayFor = (attempt) => Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** attempt);

export async function withBackoff(run, attempts = 4) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, delayFor(attempt)));
    }
  }
  throw lastError;
}
