# PR 151: amount field parser (round 1)

Description: adds `parseAmount` for the amount field. The field's help text tells people they may
type a decimal comma or a decimal point. Amounts never carry a thousands separator: the field
rejects input longer than six characters before this function is called.

Files this PR adds: `src/amount.js`, `test/amount.test.js`.

## Review comments

**C1** on `src/amount.js` line 3, from the reviewer:
> `parseAmount("12,5")` returns 12, so anyone typing a decimal comma is silently undercharged.
> Suggested change:
> ```js
> const value = parseFloat(text.trim().replace(",", ""));
> ```
