# PR 90: paged event listing (round 1)

Description: adds paging, the event summary and the count label.

Files this PR adds: `src/page.js`, `src/stats.js`, `src/format.js`, `test/stats.test.js`.

## Review comments

**C1** on `src/page.js` line 3, from the reviewer:
> Off by one: a page of size 10 returns 11 items.

**C2** on `src/stats.js` line 2, from the reviewer:
> nit: `recieved` is misspelled.
