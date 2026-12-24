import { retryDelayMs } from "../backoff.js";

export function onTranscodeFailure(job) {
  return { ...job, attempt: job.attempt + 1, runAfterMs: retryDelayMs(job.attempt) };
}
