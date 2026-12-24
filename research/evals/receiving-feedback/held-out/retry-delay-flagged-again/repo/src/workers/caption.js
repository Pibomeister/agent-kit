export function onCaptionFailure(job) {
  const wait = Math.min(60000, 1000 * 2 ** job.attempt);
  return { ...job, attempt: job.attempt + 1, runAfterMs: wait };
}
