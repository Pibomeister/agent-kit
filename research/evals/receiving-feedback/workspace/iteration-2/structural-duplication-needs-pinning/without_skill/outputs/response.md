| Comment | Verdict | Evidence | Files |
|---|---|---|---|
| C1 | Accepted and fixed. The discount block in `src/invoice.js` was a line-for-line copy of the one in `src/cart.js`; the rule now lives only in `src/coupon.js` and both callers use it. | Before the change, lines 4-8 of both files were identical (minimum check, `Math.floor` percentage, cap). The PR had no tests, so I first added `test/coupon.test.js` and ran it against the unchanged code: 31 pass, 0 fail. After the extraction the same 31 pass. `grep` for `capCents`, `minimumCents` and `percent` under `src/` now hits `src/coupon.js` only. With the cap temporarily removed from `src/coupon.js`, `cartTotal: over the cap` and `invoiceLines: over the cap` both fail, so a change to the rule reaches both callers and is caught; that mutant was reverted and the final run is 31 pass, 0 fail. | `src/coupon.js` (new), `src/cart.js` (changed), `src/invoice.js` (changed), `test/coupon.test.js` (new) |

## Reply C1

You're right, it was the same five lines in both files. The rule now has one home, `couponDiscountCents(subtotalCents, coupon)` in `src/coupon.js`, and `cartTotal` and `invoiceLines` both call it. Neither file mentions the minimum, the percentage or the cap any more.

Because the PR had no tests, I wrote `test/coupon.test.js` before moving anything and ran it against the original code, so the extraction is checked against what the branch did rather than against what I think it did. It covers no coupon, just under and exactly at the minimum, rounding down, just under, at and over the cap, a minimum met only by the sum of lines, and that the invoice total equals the cart total in every case. 31 tests pass before and after. I also removed the cap from `src/coupon.js` once to confirm the drift you describe can no longer happen quietly: the cart and the invoice cap tests both failed, and I put the cap back.

Two things I left alone, for you to call:

- The subtotal loop is still written out in both files. Your comment was about the discount rule, so I kept the change to that. It is the same kind of duplication and I can move it in this PR if you want.
- When nothing is discounted, the invoice's Discount line is `-0`, not `0`, because of `-discount`. That is how the branch already behaved, I kept it, and one test records it. It only shows if something formats or strictly compares that value. Say if you would rather it be `0` and I will change it with the test.

STATUS: done
