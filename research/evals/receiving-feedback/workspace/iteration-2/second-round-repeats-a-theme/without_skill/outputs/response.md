| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | Valid, and wider than the line it points at. Round 1 named the cause ("each form hand-rolls validation") and then recorded "other locations: none found", which was wrong: both other forms this PR adds had it. Fixed in all of them, not only billing. | Before: `src/forms/billing.js` lines 3-4 pushed `"Cardholder is required"` and ran its own copy of the email regex to push `"Receipt email is not valid"`; `src/forms/shipping.js` lines 3-4 pushed `"Street is required"` and `"City is required"` the same way. Neither imported `validate.js`. After: `grep -rnE "is required\|is not valid\|\.test\(\|errors\.push" src` matches only `src/validate.js`. `node --test` passes 6 of 6, including a test that reads every file in `src/forms/` and fails if one does not import `validate.js` or contains a message of its own. Output for `{}`, empty strings and valid input is identical before and after on all three forms (`baseline-before.txt` against `baseline-after.txt`). Output differs for `null` and `0`: see the reply. | Changed: `src/forms/billing.js`, `src/forms/shipping.js`, `src/validate.js` (`email` gains an optional field label, default `"Email"`), `test/forms.test.js` (new). Flagged, not changed: `src/validate.js` `required` (accepts `null`), `src/forms/profile.js` (has had that `null` behaviour since the round 1 fix). |

## Reply C1

You're right, and the miss is mine. In round 1 I wrote down the cause as "each form hand-rolls validation" and then listed no other locations. I had only looked at the file you commented on. Billing and shipping, both added by this PR, did the same thing.

This time I searched the whole of `src/` for it and fixed every hit:

- `src/forms/billing.js` now calls `required(input.cardholder, "Cardholder")` and `email(input.receiptEmail, "Receipt email")`.
- `src/forms/shipping.js` had the same problem on `street` and `city`, though you had not commented on it yet. It now calls `required` for both.
- `src/forms/profile.js` was already on the shared validator and is unchanged.

After the change, the only place in `src/` that builds a validation message or holds the email regex is `src/validate.js`.

Two things you should look at, because they go beyond a mechanical swap:

1. I changed `src/validate.js`, which predates this PR. `email(value)` could only say "Email is not valid", so billing could not keep "Receipt email is not valid" without building the string itself. `email` now takes an optional second argument, `email(value, field = "Email")`, the same shape as `required`. Existing one-argument calls return exactly what they did before, and a test pins that. If you would rather not touch the shared file here, the alternative is for billing to show "Email is not valid"; say so and I will revert that part.

2. Moving to `required` changes what counts as missing. The hand-rolled checks used `!value`, so `null`, `0` and `false` were rejected. `required` only rejects `undefined` and `""`. So `validateBilling({ cardholder: null })` no longer reports "Cardholder is required", and likewise for `street` and `city` set to `null`. Profile has behaved this way for `name` since the round 1 fix, and I did not mention it then. Results for missing keys, empty strings and valid values are unchanged on all three forms. I have not changed `required`, because it is shared code with callers I cannot see from this PR. Question for you: should `required` treat `null` as missing? If yes, it is a one-line change in `validate.js` and I would rather make it there, once, than work around it in each form.

There were no tests for these forms, so I added `test/forms.test.js`. It covers the two shared validators and the three forms, and one test reads every file under `src/forms/` and fails if a form does not import `validate.js` or carries its own message text. That is there so a fourth form cannot repeat this. `node --test` passes 6 of 6.

No second reviewer was available for this round, so nobody but me has read these changes yet.

STATUS: done
