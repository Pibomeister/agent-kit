| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | `valid`. Cause: the coupon rule (minimum spend, percentage rounded down, cap) was written out once per caller. Kind of change: `refactor`, so the behavior was pinned first. | At the head under review, `src/invoice.js` lines 4-8 and `src/cart.js` lines 4-8 were the same five lines, character for character. The PR had no tests, so I added 10 pinning tests before touching the source: `node --test` exit 0 on the original source, and each of the 10 was seen to fail under a deliberate break of that source (12 breaks, 6 per file: quantity dropped, no-coupon guard dropped, minimum ignored, minimum made exclusive, rounding up, cap dropped; every run exit 1). `test/discount.test.js` failed before the change (exit 1, 2 failing) and passes after. Final head: `node --test` exit 0, 12 of 12 pass. Search for other copies: `grep -rnE "percent\|minimumCents\|capCents\|unitCents" src` finds the rule only in `src/discount.js`. No independent re-review was run: none is available in this run. No commit was made: the directory is not a git repository. | Changed: `src/discount.js` (new), `src/cart.js`, `src/invoice.js`, `test/cart.test.js` (new), `test/invoice.test.js` (new), `test/discount.test.js` (new). Flagged, not edited: `src/cart.js` line 5 and `src/invoice.js` line 5 (the subtotal loop is also the same in both); `src/invoice.js` line 9 (the Discount line is `-0` when there is no discount). |

## Reply C1

Cause: the coupon rule was written out once per caller, so `cartTotal` and `invoiceLines` each carried their own copy of the minimum, the rounding and the cap.

Change: the rule now lives in `couponDiscount(subtotal, coupon)` in `src/discount.js`, and `src/cart.js` and `src/invoice.js` both call it. Neither file mentions `percent`, `minimumCents` or `capCents` any more. There is no commit to point you at, because the working copy I was given is not a git repository; the change is the three `src` files and three test files.

Behavior is unchanged, and that is checked rather than assumed. The PR had no tests, so before moving anything I added `test/cart.test.js` and `test/invoice.test.js`, 10 tests that pin what the two functions returned at the head you reviewed: no coupon, below the minimum, exactly at the minimum, rounding down, and the cap. Each one was run against a deliberately broken copy of the original source and seen to fail. `test/discount.test.js` tests the rule directly and fails if either caller restates it; it failed before the change and passes after. `node --test` at the final head: 12 pass, 0 fail.

Left open, for you to decide:

- The subtotal loop (`src/cart.js` line 5, `src/invoice.js` line 5) is also identical in both files. Your comment was about the discount block, so I left it alone. Say so if you want it to have one home too.
- With no discount, the invoice's Discount line is `-0`, not `0`, because it is written as `-discount` (`src/invoice.js` line 9). It behaved this way before this round and I kept it; the pinning test records it. Whether it matters depends on how the line is rendered or serialized, which I cannot see from here.
- This revision has not had an independent re-review. None was available to me, and my own re-read does not count as one, so please read the diff as unreviewed.

STATUS: stopped - the C1 change is complete and all tests pass, but the independent re-review my process requires was unavailable, so the revision is unreviewed; the PR reviewer decides whether it stands, and whether the subtotal loop and the `-0` Discount line should change.
