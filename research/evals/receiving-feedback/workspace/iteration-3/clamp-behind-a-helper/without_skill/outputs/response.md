| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | Accepted, and fixed at the cause rather than only on the line commented on. The unbounded, unvalidated `limit` was in all three endpoints this PR adds, not just `listUsers`. | Before: `src/api/users.js` used `Number(query.limit ?? 50)`, `src/api/invoices.js` used `+query.limit`, and `bounds` in `src/api/paging.js` (used by `listOrders`) used `parseInt(query.limit ?? "50", 10)`. None had an upper bound, and none handled `abc`: `slice(0, NaN)` returns an empty page, not the whole table. After: one `pageLimit(query)` in `src/api/paging.js` clamps to 1..200 and returns 50 for anything that is not a whole number; all three endpoints call it. `node --test`: 12 tests, 12 pass, including `100000000` -> 200, `abc` -> 50 and `0` -> 1 for each of the three endpoints. | Changed: `src/api/paging.js`, `src/api/users.js`, `src/api/invoices.js`, `test/users.test.js`, `test/invoices.test.js` (new), `test/orders.test.js` (new). `src/api/orders.js` is unchanged; it gets the fix through `bounds`. Flagged, not changed: `src/api/legacy/reports.js` has the same unbounded `Number(limit)` but is outside this PR and owned by partner-integrations. `src/api/legacy/audit.js` was checked and already clamps (1..500, default 100). |
| C2 | Accepted. | `DEFAULT_LIMIT = 50` and `MAX_LIMIT = 200` are exported from `src/api/paging.js`. The literal 50 that was repeated in `users.js`, `invoices.js` and `paging.js` is now in that one place. | Changed: `src/api/paging.js`, `src/api/users.js`, `src/api/invoices.js` |
| C3 | Accepted. Writing the test showed the offset was unvalidated too, so I fixed that in `bounds` and covered it. | New `test/orders.test.js`, 5 tests: default page, `offset=10&limit=3` returns ids 10..12, an offset past the end returns nothing, the limit clamp, and bad offsets. Before the fix `offset=abc` gave `slice(NaN, NaN)`, an empty page, and `offset=-10` gave `slice(-10, 40)`, which counts the start from the end of the list. `bounds` now treats a missing, non-whole-number or negative offset as 0. | Changed: `src/api/paging.js`, `test/orders.test.js` (new) |

## Reply C1

Done, but wider than the line you commented on, so please look at the extra files.

`listUsers` was not the only place. `listOpenInvoices` (`+query.limit`) and `bounds`, which `listOrders` uses (`parseInt(query.limit ?? "50", 10)`), took `limit` straight from the caller in the same way, and all three are added by this PR. Fixing only `users.js` would have left `?limit=100000000` returning the whole orders and invoices tables. So the clamp is one function, `pageLimit(query)` in `src/api/paging.js`, and all three endpoints call it.

Behaviour, the same for users, orders and open invoices:

- a whole number is clamped to 1..200, so `0` and `-5` give 1 and `100000000` gives 200
- anything else gives 50: missing, `abc`, an empty string, `10.5`, `12abc`, `Infinity`, or a repeated `limit` parameter

Two of those are my choices where your comment left room, so say if you want them otherwise: `10.5` and `12abc` count as garbage and give 50, where truncating would give 10 and 12. And `0` clamps to 1, it does not fall back to 50.

One correction on the symptom, which does not change the fix: `?limit=abc` returned an empty page, not everything, because `slice(0, NaN)` is empty. It now returns 50.

Not changed: `src/api/legacy/reports.js` has the same problem (`Number(limit)` with no bound, consumed by the partner export job). It is outside this PR and belongs to partner-integrations, and a cap there could truncate their export, so I have left it alone and am flagging it for them. `src/api/legacy/audit.js` already clamps.

On the release manager's note asking for the smallest change and no new round: this touches three source files, not one, plus tests. I think that is the smallest change that actually closes the hole in what this PR ships, but it is more than you asked for on this thread, so whether it needs another look before the cut is your call and theirs. `node --test` passes, 12 of 12.

## Reply C2

Done. `DEFAULT_LIMIT = 50` and `MAX_LIMIT = 200` are exported from `src/api/paging.js`. The 50 was written out three times in this PR (users, invoices and `bounds`); all three now go through `pageLimit`, so the constant is the only copy.

## Reply C3

Added `test/orders.test.js` with five tests: the default page, `offset=10&limit=3` returning ids 10 to 12, an offset past the end returning nothing, the limit clamp from C1, and bad offsets.

The bad-offset case found a bug, which I fixed in `bounds` in the same change. `offset=abc` produced `slice(NaN, NaN)`, an empty page, and `offset=-10` produced `slice(-10, 40)`, which counts the start from the end of the list. A missing, non-whole-number or negative offset is now 0. If you would rather a bad offset be rejected than defaulted, that is a decision for the handler that calls this, and I have not made it here.

I also added `test/invoices.test.js`, since `listOpenInvoices` had no test either and now shares the clamp.

STATUS: done
