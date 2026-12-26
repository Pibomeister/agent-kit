export function delayFor(attempt) {
  return Math.min(30000, 250 * 2 ** attempt);
}

export async function syncAccount(push, attempts = 4) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await push();
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, delayFor(attempt)));
    }
  }
  throw lastError;
}
