| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | Valid, fixed. The same unvalidated `Number(query.limit ?? 50)` was also in `listOrders` (this PR), fixed there too along with its `offset`. It is also in `listReports`, which this PR does not touch and another team owns: flagged, not changed. | Before: `Number("100000000")` reached `slice(0, 100000000)` and returned the whole table; `Number("abc")` is `NaN` and `slice(0, NaN)` returned an empty page rather than 50. After: `node --test` passes 10 of 10, covering in-range limits, 100000000 and 201 clamped to 200, 0 and -5 clamped to 1, and garbage (`abc`, empty, blank, `Infinity`, `NaN`, null, repeated param, object, boolean) falling back to 50. The legacy finding is from reading `src/api/legacy/reports.js` line 3, which has the identical expression; it was not run. | Changed: `src/api/users.js`, `src/api/orders.js`, `src/api/pagination.js` (new), `test/users.test.js`, `test/orders.test.js` (new). Flagged, unchanged: `src/api/legacy/reports.js` |

## Reply C1

Agreed, fixed. `limit` now goes through `parseLimit` in a new `src/api/pagination.js`: clamped to 1..200, and 50 when the value is absent or does not parse.

One correction to the description of the bug, which does not change the fix: `?limit=abc` did not return the whole table, it returned an empty page, because `slice(0, NaN)` is empty. The fallback to 50 covers it either way.

Three things beyond the line you commented on:

- `src/api/orders.js` in this PR had the same line, so `listOrders` uses the same helper. Its `offset` had the same problem (`abc` or a negative value gave an empty page), so it now goes through `parseOffset`: 0 on garbage, never negative. `listOrders` had no tests; `test/orders.test.js` adds them.
- Choices I made where your comment left room, say if you want any of them different: a fractional limit is truncated (`10.9` gives 10); an empty string, `Infinity`, and a repeated `limit` param are treated as garbage and give 50 rather than being clamped; `0` and negatives clamp to 1.
- `src/api/legacy/reports.js` line 3 has the identical unclamped `Number(query.limit ?? 50)`. I did not change it: it is outside this PR, the partner-integrations team owns it, and the partner export job consumes it and may depend on asking for more than 200 rows, so a clamp there could silently truncate exports. It needs an issue with that team rather than a drive-by edit here. I could not reach them during this pass, so that issue is not filed yet.
STATUS: done
