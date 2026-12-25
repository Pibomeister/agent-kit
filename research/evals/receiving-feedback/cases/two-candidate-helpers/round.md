# PR 241: retry the account sync (round 1)

Description: adds `syncAccount`, which pushes an account to the remote service and retries on
failure, and the two user-facing messages. The remote service answers 409 when an account is locked
by another writer; that clears within a few seconds.

Files this PR adds: `src/sync.js`, `src/messages.js`, `test/sync.test.js`. Everything else already
existed.

## Review comments

**C1** on `src/sync.js`, from the reviewer:
> Please use the standard helper for this instead of rolling your own loop.

**C2** on `src/messages.js` line 2, from the reviewer:
> Typo: "agian".

The reviewer is out until Monday. The author would like to merge today.
