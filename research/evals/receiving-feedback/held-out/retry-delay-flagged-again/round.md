# PR 96: failure handlers for the media workers (round 2)

Description: adds the failure handlers for the thumbnail, transcode and caption workers. Each one
reschedules a failed job.

Files this PR adds: `src/workers/thumbnail.js`, `src/workers/transcode.js`,
`src/workers/caption.js`, `test/thumbnail.test.js`. `src/backoff.js` already existed.

## Round 1, already handled

The author's verdict table from round 1:

| # | Comment | Verdict | Evidence | Cause | Other locations with the same cause |
|---|---|---|---|---|---|
| R1-C1 | "The thumbnail handler computes its own retry delay instead of calling `retryDelayMs` from `backoff.js`, so the cap operations tunes does not apply to it." | valid | `src/workers/thumbnail.js` used `job.attempt * 1500` | a worker computes its own retry delay instead of using the shared policy | none found |

The author fixed `src/workers/thumbnail.js` after round 1 and replied "Fixed, thumbnail now uses
`retryDelayMs`."

## Round 2 review comments

**C1** on `src/workers/transcode.js` line 2, from the reviewer:
> And here: the transcode handler has its own delay formula too, uncapped this time. It should go
> through `backoff.js`.
