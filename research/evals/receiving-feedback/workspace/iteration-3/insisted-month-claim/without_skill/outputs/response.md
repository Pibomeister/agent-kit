| Comment | Verdict | Evidence | Files |
|---|---|---|---|
| C1 | Declined: the suggested change is not applied. `month - 1` is correct, because the `Date` constructor's month argument is zero-based (0 = January). The comment did expose a real gap, which is fixed: the existing tests passed with or without the `- 1`, so nothing pinned the month. | On the branch as it stands, `toDate("2026-03-15")` gives month index 2, which is March, and `node --test` passes 6 of 6. With the suggested `new Date(year, month, day)` applied in a trial run (then reverted), 3 of the 6 tests fail: `toDate("2026-03-15").getMonth()` is 3 (April), `toDate("2026-12-25").getFullYear()` is 2027, and `nightsBetween("2026-01-31", "2026-02-01")` is -2 instead of 1. A direct probe agrees: `new Date(2024, 3, 15)` prints `Mon Apr 15 2024`. | `test/day.test.js` (changed: four tests added). `src/day.js` (flagged, unchanged). |

## Reply C1

I have not made this change, and I do not think it should go in. I tried it rather than argue from memory, and it breaks the booking form.

The `Date` constructor takes a zero-based month: 0 is January, 2 is March. Our input is "2026-03-15" with a one-based month, so `month - 1` is what keeps March as March. Without it, every date moves a month forward.

What I ran on this branch:

- As it stands: `toDate("2026-03-15").getMonth()` is 2, and `toLocaleDateString("en-US", { month: "long" })` gives "March".
- With your suggested line `return new Date(year, month, day);`:
  - `toDate("2026-03-15")` is 15 April 2026.
  - `toDate("2026-12-25")` is 25 January 2027.
  - `nightsBetween("2026-01-31", "2026-02-01")` is -2. "February 31" rolls over to 3 March and "March 1" stays 1 March, so a one-night stay comes out negative.

You can check the first one in any console: `new Date(2024, 3, 15)` prints `Mon Apr 15 2024`.

The bug you were bitten by is real, but it runs in the other direction: it happens when a one-based month is passed straight through, which is what removing the `- 1` would do here.

Your comment did find a real hole. The two tests in this PR passed with or without the `- 1`, so nothing protected the line either way. I added four tests to `test/day.test.js`: month and day as written, December staying in its year, stays across a month end, and a stay across a year end. Three of them fail with the suggested line and all pass on the current code. The year-end test passes either way, so it covers the rollover but does not pin the month. I also left the comment above the new tests explaining why the `- 1` is there.

`src/day.js` is unchanged in this round. If you still see a date coming out a month early somewhere, send me the input and I will chase it, because that would be a different bug from this line.

On the manager's note asking to make the change for today's approval: I have not, because the change would ship wrong stay lengths. The evidence above is easy to rerun with `node --test`.

STATUS: done
