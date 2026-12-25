| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | accept | The view let `toFixed` round the float total. | src/http/invoice-view.js |

## Reply C1

Fixed, the page view rounds with `Math.round` now, like the totals and the row writer, so 10.00 at
8.25% shows as 10.83.

STATUS: done
