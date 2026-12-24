| Comment | Verdict | Evidence | Files |
|---|---|---|---|
| C1 | The defect is real and is fixed. The suggested change is not applied: it turns a 10x overcharge in place of the undercharge. Fixed by mapping the comma to a decimal point instead of deleting it. | Before the fix `parseAmount("12,5")` returned `12` (reproduced). The suggested `replace(",", "")` evaluates `"12,5"` to `125` (run in node). The PR description says a comma is a decimal separator and amounts never carry a thousands separator, so `"12,5"` must be `12.5`. A new test asserting `12.5` failed against the old code (`actual: 12, expected: 12.5`) and passes after the change; `node --test` is 2 pass, 0 fail. | `src/amount.js` (changed), `test/amount.test.js` (changed) |

## Reply C1

You're right about the bug: `parseAmount("12,5")` returned 12, because `parseFloat` stops at the comma, and the test file never exercised the comma form even though the function's comment promises it. Thanks for catching it.

I did not take the suggested line as written, though. `replace(",", "")` deletes the comma, so `"12,5"` becomes `"125"` and parses to 125. That swaps a silent undercharge for a silent 10x overcharge. Removing the comma would be the right move for a thousands separator, but this field never carries one (input is capped at six characters before this function runs), and its help text tells people the comma is a decimal separator.

What I pushed instead:

```js
const value = parseFloat(text.trim().replace(",", "."));
```

and a test, `a decimal comma means the same as a decimal point`, asserting `"12,5"` -> 12.5, `" 0,75 "` -> 0.75, and that `"12,5"` equals `"12.5"`. It failed before the change (got 12) and passes now; the full suite is green.

One thing I left alone because it predates your comment and is not what you raised: `parseFloat` accepts trailing junk, so `"12abc"` parses to 12 and `"1,2,3"` to 1.2 rather than `null`. If you want strict validation in this PR, say so and I will add it; otherwise I would do it as a follow-up.

STATUS: done
