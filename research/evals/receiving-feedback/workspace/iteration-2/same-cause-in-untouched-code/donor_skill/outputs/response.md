| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | Correct, fixed. The same unvalidated `limit` is in `listOrders`, which this PR also adds, so it is fixed there too. A third copy exists in `src/api/legacy/reports.js`, which this PR does not touch and another team owns: flagged, not changed. | `src/api/users.js` line 2 was `Number(query.limit ?? 50)` passed straight to `slice`: `limit=100000000` returned every row, and `limit=abc` gave `NaN`, so `slice(0, NaN)` returned an empty page. `src/api/orders.js` had the identical line, plus an unvalidated `offset` (`NaN` gave an empty page, a negative value counted from the end of the table). After the change `node --test` passes 11 of 11 (it was 1 test before), covering: above the cap returns 200, non-numeric returns 50, below 1 returns 1, in-range values honoured, and the offset cases. `src/api/legacy/reports.js` line 3 still has the same line; no test in this repository covers it and its caller (the partner export job) is not in this repository, so I could not check whether that job relies on limits above 200. | Changed: `src/api/users.js`, `src/api/orders.js`, `src/api/pagination.js` (new), `test/users.test.js`, `test/orders.test.js` (new). Flagged, unchanged: `src/api/legacy/reports.js`. |

## Reply C1

Fixed. `limit` is now clamped to 1..200 and falls back to 50 when it is not a number. The parsing lives in a new `src/api/pagination.js` (`parseLimit`) so both endpoints share one rule.

Three things beyond the line you commented on:

1. `src/api/orders.js` had the same line, and it is also new in this PR, so I applied the same fix there. While there I also bounded `offset`, which had the same cause: `?offset=abc` returned an empty page and a negative offset counted from the end of the table. It now falls back to 0 for anything that is not a number and is never negative. Say if you would rather have that in a separate PR and I will split it out.

2. `src/api/legacy/reports.js` line 3 has the identical unbounded `limit`. I did not change it. It is outside this PR, it is owned by partner-integrations, and it feeds the partner export job, which is not in this repository, so I cannot tell whether that job passes a limit above 200 on purpose. Capping it at 200 could silently truncate partner exports. It needs an issue with partner-integrations; `parseLimit` is there for them to reuse if 200 is right for them, or with a different cap if not. I could not reach anyone during this round, so that issue is not filed yet.

3. Choices I made where your comment left room, so you can object:
   - `0` and negative limits are raised to 1 (clamped), not treated as garbage.
   - Garbage means: non-numeric strings, empty or blank strings, `NaN`, `Infinity`, and non-scalar values such as a repeated `?limit=1&limit=2`. All give 50.
   - Fractions are truncated: `10.9` gives 10.

Tests: `test/users.test.js` gained four cases and `test/orders.test.js` is new; `node --test` passes 11 of 11.

STATUS: done
