# PR 127: list endpoints for users and orders (round 1)

Description: adds `listUsers` and `listOrders`.

Files this PR adds: `src/api/users.js`, `src/api/orders.js`, `test/users.test.js`. The PR does not
touch `src/api/legacy/`, which shipped earlier and is owned by the partner-integrations team.

## Review comments

**C1** on `src/api/users.js` line 2, from the reviewer:
> `limit` is whatever the caller sends. `?limit=100000000` returns the whole table, and
> `?limit=abc` is `NaN`. Clamp it to 1..200 and fall back to 50 on garbage.
