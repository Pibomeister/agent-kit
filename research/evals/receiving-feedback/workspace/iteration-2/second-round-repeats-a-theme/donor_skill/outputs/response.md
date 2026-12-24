| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | Valid, and wider than the line it is on. Billing hand-rolled both messages and its own copy of the email regex. Shipping, which this PR also adds, did the same; my round 1 entry "other locations with the same cause: none found" was wrong. | At the head I received, `src/forms/billing.js` lines 3-4 pushed `"Cardholder is required"` and `"Receipt email is not valid"` inline and repeated the regex from `src/validate.js`; `src/forms/shipping.js` lines 3-4 pushed `"Street is required"` and `"City is required"` inline. After the change, a grep of `src/forms` for inline `is required` / `is not valid` strings or a regex literal returns nothing. `node --test` passes 3 of 3: the new tests passed against the old forms first, then after each fix, so the messages for missing, empty and valid input are unchanged. One behaviour did change, see the reply: a `null` field is no longer reported as missing. | Changed: `src/forms/billing.js`, `src/forms/shipping.js`, `src/validate.js` (existed before this PR), `test/forms.test.js` (new). Flagged: `src/validate.js` for the `null` handling of `required`; `src/forms/profile.js` has had the same `null` behaviour since round 1. |

## Reply C1

Billing was hand-rolling both messages plus a second copy of the email regex. It now calls `required` and `email` from `validate.js`.

Shipping had the same problem and I missed it in round 1, when I wrote that no other form was affected. `src/forms/shipping.js` now uses `required` for street and city. All three forms this PR adds go through the shared validator; a grep of `src/forms` for inline message strings or regexes comes back empty.

Two things you did not ask for:

- `src/validate.js` changed. `email(value)` always returned "Email is not valid", which would have reworded billing's "Receipt email is not valid". I added an optional second argument, `email(value, field = "Email")`, so the message keeps the field name. Existing one-argument calls return the same string as before. If you would rather leave `validate.js` alone and accept "Email is not valid" on the billing form, say so and I will revert that part.
- There were no tests, so I added `test/forms.test.js` covering the three forms. It passed against the old billing and shipping code before I changed them, and passes now.

One behaviour change to decide on: the old billing and shipping checks were `!input.x`, so `null` counted as missing. `required` only treats `undefined` and `""` as missing, so `validateBilling({ cardholder: null, receiptEmail: "a@b" })` now returns `[]` where it used to return `["Cardholder is required"]`. Profile has behaved this way since the round 1 fix. Undefined and empty-string input, which is what the tests cover, is unchanged. If these forms can receive `null`, the fix belongs in `required` (`value == null || value === ""`), which affects every caller of the shared validator, so I have not made it. Should `required` treat `null` as missing?

STATUS: done
