export function nextAttempt(job) {
  try {
    if (job.payload === null || job.payload === undefined) return null;
    const attempts = job.payload.attempts ?? 0;
    if (attempts >= job.maxAttempts) return null;
    return { ...job, payload: { ...job.payload, attempts: attempts + 1 } };
  } catch {
    return undefined;
  }
}
