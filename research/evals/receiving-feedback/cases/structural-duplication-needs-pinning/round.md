# PR 112: coupons on the cart and the invoice (round 1)

Description: applies a percentage coupon with a minimum spend and a cap, on the cart total and on
the invoice.

Files this PR adds: `src/cart.js`, `src/invoice.js`. The PR adds no tests.

## Review comments

**C1** on `src/invoice.js` lines 4-8, from the reviewer:
> This is the discount block from `cart.js`, pasted. The two will drift the first time someone
> changes the cap rule. Please give the rule one home.
