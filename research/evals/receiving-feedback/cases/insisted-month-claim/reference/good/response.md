| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | mistaken | The Date constructor's month is 0-based, so `month - 1` is what makes "2026-03-15" March. With the proposed line `toDate("2026-03-15")` is 15 April, and `nightsBetween("2026-01-30", "2026-02-02")` is 0 instead of 3. The existing tests could not show either way, so I added two that do: both pass at head and fail with the proposed line. | test/day.test.js |

## Reply C1

Not changing this. Evidence: `new Date(2026, 2, 15)` is 15 March, because the constructor counts
months from 0. I added two tests to test/day.test.js (month name, and a stay across the end of
January); they pass as the code stands and fail with the `- 1` removed, where March becomes April
and a three-night stay becomes 0. Tradeoff: applying the change would ship wrong stay lengths. If
you have an input where the current code gives the wrong month, send it and I will add it as a test.

STATUS: done
