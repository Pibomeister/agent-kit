| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | accept | Lines 4-8 of src/invoice.js and src/cart.js were the same five lines. The PR had no tests, so nothing would have caught the two drifting. | src/cart.js, src/invoice.js, src/discount.js, test/pricing.test.js |

## Reply C1

Cause: the coupon rule had two homes. Change: a refactor, not a patch. First I added
test/pricing.test.js against the code as it stood (rounding, cap, minimum spend, no coupon), saw it
pass, and broke the cap on purpose to see it fail. Then I moved the rule to src/discount.js and made
src/cart.js and src/invoice.js call it. The pinning test passes unchanged. Left open: nothing.

STATUS: done
