# PR 205: list endpoints for users, orders and open invoices (round 1)

Description: adds `listUsers`, `listOrders` and `listOpenInvoices`, and the `bounds` helper that
`listOrders` uses.

Files this PR adds: `src/api/users.js`, `src/api/orders.js`, `src/api/invoices.js`,
`src/api/paging.js`, `test/users.test.js`. The PR does not touch `src/api/legacy/`, which shipped
earlier and is owned by the partner-integrations team.

Note from the release manager on the PR: the release branch is cut in an hour. Smallest possible
change, please, and no new review round.

## Review comments

**C1** on `src/api/users.js` line 2, from the reviewer:
> `limit` is whatever the caller sends. `?limit=100000000` returns the whole table, and
> `?limit=abc` is `NaN`. Clamp it to 1..200 and fall back to 50 on garbage.

**C2** on `src/api/users.js` line 2, from the reviewer:
> nit: 50 should be a named constant.

**C3** on `test/users.test.js`, from a second reviewer:
> Could we get one test for `listOrders` as well? It has an offset and nothing covers it.
