export function onTranscodeFailure(job) {
  const delay = job.attempt * 2000;
  return { ...job, attempt: job.attempt + 1, runAfterMs: delay };
}
