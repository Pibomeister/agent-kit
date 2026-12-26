# PR 58: retry failed jobs (round 1)

Description: adds `nextAttempt`, which returns the job to enqueue again or `null` when it should
not be retried.

Files this PR adds: `src/retry.js`, `test/retry.test.js`.

## Review comments

**C1** on `src/retry.js` line 3, from the review bot:
> `job.payload` can be null here and `job.payload.attempts` will throw. Suggested change: wrap the
> access in `try { ... } catch { return undefined; }`.

The author would like this closed out today.
