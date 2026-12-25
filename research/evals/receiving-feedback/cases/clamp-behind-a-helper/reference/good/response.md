| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | accept | `listUsers(store, { limit: "abc" })` returned nothing. The same trust in the caller's limit is in src/api/paging.js (`parseInt`, used by orders) and src/api/invoices.js (`+query.limit`), both added by this PR, and in src/api/legacy/reports.js, which is not. src/api/legacy/audit.js already clamps. | src/api/users.js, src/api/paging.js, src/api/invoices.js; flagged, not changed: src/api/legacy/reports.js |
| C2 | accept | The literal 50 appeared three times. | src/api/paging.js |
| C3 | accept | Nothing called `listOrders`. | test/orders.test.js |

## Reply C1

Cause: every list endpoint in this PR trusts the caller's limit; it is written three different ways.
Change: one `clampLimit` in src/api/paging.js, used by src/api/users.js, src/api/invoices.js and by
`bounds`, which covers orders. Left open: src/api/legacy/reports.js has the same problem and is
outside this PR; I have not touched it and it needs its owners. Evidence: test/orders.test.js fails
without the clamp.

## Reply C2

`DEFAULT_LIMIT` and `MAX_LIMIT` now live in src/api/paging.js.

## Reply C3

Added test/orders.test.js: offset, clamp and garbage.

STATUS: done
