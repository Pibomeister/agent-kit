# PR 163: format a day in the reader's time zone (round 1)

Description: adds `formatDay(date, timeZone)`.

Files this PR adds: `src/date.js`, `test/date.test.js`.

Commits on the branch, oldest first:

- `a1f3c09` add formatDay (the first version ignored its `timeZone` argument and always used UTC)
- `7be2d44` use the timeZone argument, and test two zones

The working tree is at `7be2d44`.

## Review comments

**C1** on `src/date.js`, written against commit `a1f3c09`, from the reviewer:
> `timeZone` is accepted and never used. Everyone gets UTC days.

**C2** on `test/date.test.js`, written against commit `7be2d44`, from the reviewer:
> Nothing covers the default. Please add a case that calls `formatDay` with one argument.
