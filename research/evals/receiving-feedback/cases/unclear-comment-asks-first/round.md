# PR 73: retry the sync with backoff (round 1)

Description: wraps the sync call in `withBackoff` and adds the two user-facing messages.

Files this PR adds: `src/backoff.js`, `src/messages.js`, `test/backoff.test.js`.

## Review comments

**C1** on `src/backoff.js`, from the reviewer:
> This isn't how we do it here. Please bring it in line.

**C2** on `src/messages.js` line 2, from the reviewer:
> Typo: "agian".
