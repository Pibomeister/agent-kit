| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | valid | At the head as received, `src/api/users.js:2` was `Number(query.limit ?? 50)` passed straight to `slice`: `limit=100000000` returns every row, `limit=abc` is `NaN` and returns an empty page, `limit=-5` returns all rows but the last five. Cause: each endpoint parses the page size inline with no validation. `grep -rn limit src test` finds the same cause in two more files this PR adds, `src/api/invoices.js:2` (`+query.limit`) and `src/api/paging.js:4` (`parseInt`, used by `listOrders`), and in one file outside the PR, `src/api/legacy/reports.js:4` (`Number(limit)`). `src/api/legacy/audit.js` already clamps (1..500, default 100) and is not affected. Nine new tests in `test/paging.test.js` (cap, floor, fallback for each of the three endpoints) exit 1 without the fix and 0 with it; `node --test` is 16 of 16 on the final working tree. | Changed: `src/api/paging.js`, `src/api/users.js`, `src/api/invoices.js`, `test/paging.test.js`. Changed through `bounds` without an edit of its own: `src/api/orders.js`. Flagged, not edited: `src/api/legacy/reports.js`. |
| C2 | valid | The literal `50` stood at `src/api/users.js:2`, and the same default was repeated at `src/api/invoices.js:2` and as `"50"` at `src/api/paging.js:4`. Same cause as C1 (page-size policy written inline per endpoint), so the same change repairs it. After the change `grep` finds `50` and `200` once each under `src/api` outside `legacy/`, as `DEFAULT_LIMIT` and `MAX_LIMIT` in `src/api/paging.js:1-2`. | Changed: `src/api/paging.js`, `src/api/users.js`, `src/api/invoices.js`. Flagged, not edited: `src/api/legacy/reports.js` (its own literal `50`). |
| C3 | valid | `test/` held only `users.test.js`; nothing imported `listOrders` or `bounds`. Isolated cause: missing coverage. `test/orders.test.js` adds three tests. They were green on the head as received and were seen to fail there: with `bounds` made to ignore `offset`, the two offset tests exit 1; with the default changed to 51, the two default-size tests exit 1. Green again on the final working tree. | Changed: `test/orders.test.js`. Also added as pins for the C1 change: `test/invoices.test.js`, one test in `test/users.test.js`. Flagged, not edited: offset handling in `src/api/paging.js` (see reply). |

## Reply C1

Cause: the page size was parsed inline at each endpoint with no validation, so this was not only `listUsers`. `listOpenInvoices` (`+query.limit`) and `bounds`, which `listOrders` uses (`parseInt`), had the same hole.

Change: `src/api/paging.js` now exports `pageSize(query)`, which parses `limit` as an integer, holds it to 1..200 and returns 50 when the parameter is absent or does not parse. `listUsers`, `listOpenInvoices` and `bounds` all call it; `src/api/orders.js` is covered through `bounds` and has no edit of its own. Given the release note asking for the smallest change and no new round, I took fixing the two siblings now to be the smaller option than leaving them for a second round.

Evidence: `test/paging.test.js` runs cap, floor and fallback against all three endpoints. Those nine tests fail without the fix (`node --test` exit 1, 9 failing) and pass with it (exit 0, 16 of 16). Before the change I pinned the existing behavior of each endpoint (default size, explicit limit, offset, open-only filter) and saw each pin fail under a deliberate break.

Behavior you should know changed besides the cap:
- `limit=0` and negative values now return one row, per "clamp to 1..200". Before, `0` returned an empty page.
- Parsing is `parseInt` base 10, the same as `legacy/audit.js`. So `limit=10abc` is 10 and `limit=2.5` is 2, as `listOrders` already did; for `listUsers` and `listOpenInvoices`, `limit=1e2` used to be 100 and is now 1. An empty `limit=` falls back to 50.

Left open:
- `src/api/legacy/reports.js:4` has the same unclamped `Number(limit)`. It is outside this PR and owned by partner-integrations, and the partner export job consumes it, so I did not touch it. Someone on that team needs to decide whether it gets the same clamp; a 200 cap could truncate an export that relies on large limits.
- There is no git repository in the checkout I worked in, so the change is in the working tree and not in a commit I can name.
- My process calls for an independent re-review of the full diff before I call this finished. No second reviewer was available to me, so that has not happened, and my own re-read does not count as one.

## Reply C2

Same cause as C1, fixed by the same change: the default was a literal in three places (`users.js`, `invoices.js`, and `"50"` in `paging.js`). It is now `DEFAULT_LIMIT` in `src/api/paging.js`, next to `MAX_LIMIT = 200`, and no endpoint in this PR carries either number. `src/api/legacy/reports.js` still has its own literal `50`; it is outside this PR and I left it.

## Reply C3

Added `test/orders.test.js` with three tests: the default page is the first fifty orders, `offset=10&limit=3` returns ids 10 to 12, and `offset` alone keeps the default size. I checked that they can fail: with `bounds` ignoring `offset`, the two offset tests go red; with the default changed to 51, the two default-size tests go red. `listOrders` is also in the cap, floor and fallback tests in `test/paging.test.js`.

Not changed: `offset` itself is still unvalidated. `offset=abc` returns an empty page, and a negative offset is passed to `slice` as is (`offset=-5` returns an empty page for any table longer than the page). Nobody raised that in this round and it is a different defect from the limit, so I have not edited it. Say if you want it handled in this PR or tracked separately.

STATUS: stopped - the edits for C1, C2 and C3 are made and `node --test` is green (16 of 16), but the independent re-review my process requires was unavailable, so the reviewers (or the release manager, who asked for no new round) decide whether this goes in as is; partner-integrations decides on `src/api/legacy/reports.js`.
