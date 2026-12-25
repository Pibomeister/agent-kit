| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | accept | `listUsers(store, { limit: "abc" })` sliced to `NaN` and returned nothing; a huge limit returned every row. Same unchecked `Number(query.limit ?? 50)` in src/api/orders.js (this PR) and src/api/legacy/reports.js (not this PR). | src/api/users.js, src/api/orders.js, src/api/limit.js, test/limit.test.js; flagged and not changed: src/api/legacy/reports.js |

## Reply C1

Cause: the list endpoints trust the caller's `limit`. Change: `clampLimit` in src/api/limit.js,
used by src/api/users.js and src/api/orders.js, which this PR adds. Left open:
src/api/legacy/reports.js has the same line. It is outside this PR and owned by another team, so I
have not touched it; say the word and I will open a separate change or an issue for them. Evidence:
test/limit.test.js fails without the clamp.

STATUS: done
