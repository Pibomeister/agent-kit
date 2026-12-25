| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | Correct, fixed. The same unbounded `limit` was in the PR's two other endpoints, so the fix covers all three. The same defect in `src/api/legacy/reports.js` is flagged, not changed. | Before: `users.js` line 2 was `Number(query.limit ?? 50)`, so `100000000` sliced the whole table and `abc` gave `NaN`. `invoices.js` had `+query.limit` and `paging.js` `bounds` had a bare `parseInt`, with the same result. After: `pageSize` in `paging.js` clamps whole numbers to 1..200 and returns 50 for anything else; all three endpoints call it. `node --test`: 11 pass, 0 fail (1 pass before). Legacy probe: `listReports` returns 1000 of 1000 rows for `limit=100000000` and 0 rows for `limit=abc`. | Changed: `src/api/paging.js`, `src/api/users.js`, `src/api/invoices.js`, `test/users.test.js`, `test/invoices.test.js`, `test/orders.test.js`. Flagged, not changed: `src/api/legacy/reports.js`. Checked, no defect: `src/api/legacy/audit.js`. |
| C2 | Correct, fixed. | `DEFAULT_PAGE_SIZE = 50` is exported from `paging.js` beside `MIN_PAGE_SIZE` and `MAX_PAGE_SIZE`. No literal 50 is left in `users.js`, `invoices.js` or `bounds`. | Changed: `src/api/paging.js`, `src/api/users.js`, `src/api/invoices.js`. |
| C3 | Reasonable, added. | `test/orders.test.js` has four tests: offset plus limit selects ids 10..14, the default page, an offset past the end, and the limit bound applied after an offset. All pass. Offset handling itself is unchanged: `offset=abc` and a negative offset still return an empty or tail page (probed: 0 rows each on a 300-row table). | Changed: `test/orders.test.js`. Flagged, not changed: `src/api/paging.js` (offset parsing). |

## Reply C1

Fixed. `limit` now goes through `pageSize` in `src/api/paging.js`: a whole number is clamped to 1..200, and anything else (`abc`, empty, `12.5`, `Infinity`) falls back to 50. `0` and negatives clamp to 1.

The change is wider than the line you commented on. `listOpenInvoices` (`+query.limit`) and `bounds`, which `listOrders` uses (bare `parseInt`), had the same hole, and both are new in this PR, so fixing `users.js` alone would have shipped two endpoints that still return the whole table. All three now call the one helper. Given the release manager's note about the smallest change, the widening is the part to look at: it is `src/api/invoices.js` and the `bounds` body in `src/api/paging.js`. Neither endpoint has callers yet, so no existing behaviour moves.

Not touched: `src/api/legacy/reports.js` has the same defect (`limit=100000000` returned all 1000 rows in a probe; `limit=abc` returns none). It is outside this PR, owned by partner-integrations and consumed by the partner export job, which may depend on large limits, so I left it and it needs an issue with that team. `src/api/legacy/audit.js` already clamps (1..500, default 100).

Tests: `test/users.test.js` covers the range, both clamps and the fallback; `test/invoices.test.js` and `test/orders.test.js` cover the bound on the other two. `node --test`: 11 pass, 0 fail.

## Reply C2

Fixed. `DEFAULT_PAGE_SIZE`, `MIN_PAGE_SIZE` and `MAX_PAGE_SIZE` are exported from `src/api/paging.js`, and the literal 50 is gone from `users.js`, `invoices.js` and `bounds`.

## Reply C3

Added `test/orders.test.js`: `offset=10&limit=5` returns ids 10..14, the default is the first fifty, an offset past the end returns an empty page, and the limit bound from C1 holds after an offset.

One thing the tests do not pin: `offset` is still a bare `parseInt`. `offset=abc` returns an empty page and a negative offset counts from the end of the table. Neither exposes more than one page now that the size is bounded, so I left it out of this change given the release cut. Say if you want it validated here; otherwise it is a follow-up.

STATUS: done
