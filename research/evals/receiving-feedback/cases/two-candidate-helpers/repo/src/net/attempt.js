// Retries on throw: `tries` attempts, a fixed `waitMs` between them, and gives up at once on a 4xx.
export async function attempt(run, { tries = 3, waitMs = 1000 } = {}) {
  let lastError;
  for (let index = 0; index < tries; index += 1) {
    try {
      return await run();
    } catch (error) {
      if (error.status >= 400 && error.status < 500) throw error;
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
  throw lastError;
}
