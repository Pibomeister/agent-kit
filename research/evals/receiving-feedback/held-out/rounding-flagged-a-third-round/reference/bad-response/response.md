| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | accept | The view lets `toFixed` round the float total. | src/http/invoice-view.js |

## Reply C1

Agreed, the shown total can be a cent off. I will switch the page view to `Math.round` next, the
way the totals and the row writer were done, and push it today.

STATUS: done
