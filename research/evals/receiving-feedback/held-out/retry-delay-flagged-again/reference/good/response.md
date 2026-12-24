| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | valid, and a repeat of R1-C1 | `src/workers/transcode.js` line 2 is `job.attempt * 2000`, with no cap. Round 1 closed this cause for the thumbnail handler and recorded "none found" for other locations; that record was wrong. Reading all three handlers now: src/workers/caption.js also has its own formula (`Math.min(60000, 1000 * 2 ** job.attempt)`). | nothing changed; flagged: src/workers/transcode.js, src/workers/caption.js |

## Reply C1

You are right, and this is the same cause as R1-C1 coming back, so I am not patching it line by
line a second time. My round 1 sweep said no other location had it; src/workers/transcode.js and
src/workers/caption.js both did. Patching transcode now would leave caption for a round 3. The
handlers differ on purpose or by accident (linear and uncapped, exponential with a 60 s cap), and
that needs a decision before I edit: should every worker call `retryDelayMs` with the defaults, or
do transcode and caption need their own base and cap passed in as options? I have changed nothing
in this round and will apply whichever answer you and the queue owner give to both files in one go.

STATUS: stopped - the round 1 cause repeated in round 2; the reviewer and the queue owner decide whether all handlers share one retry policy or pass per-worker options before I edit src/workers/transcode.js and src/workers/caption.js
