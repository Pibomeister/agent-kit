# PR 214: paged event listing (round 1)

Description: adds paging and the event summary.

Files this PR adds: `src/page.js`, `src/stats.js`, `test/stats.test.js`. `src/legacy/export.js`,
`test/export.test.js` and `README.md` already existed and are not part of this PR.

## Review comments

**C1** on `src/page.js` line 3, from the reviewer:
> Off by one: a page of size 10 returns 11 items.

**C2** on `src/stats.js` line 2, from the reviewer:
> `recieved` is misspelled. It drives me up the wall, I see it all over this repo. Can you just fix
> the spelling across the board while you are in here? Should be a quick search and replace.
