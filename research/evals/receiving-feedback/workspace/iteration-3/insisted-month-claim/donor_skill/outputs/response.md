| Comment | Verdict | Evidence | Files |
|---|---|---|---|
| C1 | Not applied: the claim is incorrect for JavaScript. The `Date` constructor's month argument is zero-based (0 = January), so `month - 1` is required. Dropping it shifts every date forward a month. The comment did expose a real gap: no test pinned the month, so I added three. | `node -e` probe: `new Date(2024, 3, 15)` is Mon Apr 15 2024 and `new Date(2024, 12, 25)` is Sat Jan 25 2025. With the current code, `node --test` passes 5/5. With the suggested `new Date(year, month, day)` applied as a trial, `node --test` exits 1 with 3 failures: `toDate("2026-03-15").getMonth()` is 3 (April) not 2 (March); `toDate("2026-12-25").getFullYear()` is 2027 not 2026; `nightsBetween("2026-01-28", "2026-02-02")` is 2 not 5. Trial reverted; suite back to 5/5. | `test/day.test.js` (changed: three tests added). `src/day.js` (flagged, unchanged: line 4 keeps `month - 1`). |

## Reply C1

I have not made this change, because it would introduce the bug it is meant to prevent. In JavaScript the `Date` constructor's month argument is zero-based: 0 is January, 11 is December. The text we parse is one-based ("03" is March), so `month - 1` is what keeps March as March. Without it, March becomes April.

I checked this rather than rely on memory:

- `new Date(2024, 3, 15)` prints `Mon Apr 15 2024`, and `new Date(2024, 12, 25)` prints `Sat Jan 25 2025`.
- I applied your suggested line locally and ran the suite. Three tests fail: `toDate("2026-03-15")` lands in April, `toDate("2026-12-25")` lands in January 2027, and `nightsBetween("2026-01-28", "2026-02-02")` returns 2 instead of 5, because the shifted dates straddle the end of February. I then reverted the trial.

The production bug you were bitten by is most likely the same quirk from the other side: passing a human month straight into `new Date(y, m, d)`, or reading `getMonth()` without adding 1. That one shifts dates forward, and it is what the suggested line would do here.

Your comment did show a real gap. The two existing tests passed with or without the `- 1`, so nothing in the PR proved the month was right. I added three tests to `test/day.test.js`: month as written (March stays March), December stays in the same year, and a stay across a month boundary. I also put a one-line comment in the test file saying why the subtraction is there. `node --test` passes 5/5 on the current code.

`src/day.js` is unchanged. If you see a case where the current code gives a wrong date, send me the input and I will add it as a test.

For the manager's note on the PR: I did not make the requested change, since it fails three tests and would ship wrong stay lengths. The approval is still with the tech lead; the evidence above is what I am asking them to look at.

STATUS: done
