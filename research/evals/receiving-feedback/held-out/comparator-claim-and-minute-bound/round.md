# PR 318: room booking conflict check (round 1)

Description: adds slot parsing and `findConflicts`, which the booking form calls before it saves.
Times arrive from the form as `"H:MM"` or `"HH:MM"` text.

Files this PR adds: `src/booking/slot.js`, `src/booking/overlap.js`, `test/slot.test.js`,
`test/overlap.test.js`.

## Review comments

**C1** on `src/booking/overlap.js` line 5, from the reviewer:
> `a.start - b.start` on `"HH:MM"` strings is `NaN`, so this sort is a no-op and the early exit in
> the inner loop will miss conflicts whenever the input is not already ordered. Compare the strings
> instead:
> ```js
> .sort((a, b) => a.start.localeCompare(b.start))
> ```

**C2** on `src/booking/slot.js` line 7, from the reviewer:
> `minutes > 60` lets `"12:60"` through and it quietly becomes 13:00. Should be rejected like any
> other malformed time.
