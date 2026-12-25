// Retries on throw: up to `times` attempts, delay doubling from `baseMs`.
export async function retry(run, { times = 5, baseMs = 100 } = {}) {
  let lastError;
  for (let attempt = 0; attempt < times; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, baseMs * 2 ** attempt));
    }
  }
  throw lastError;
}
