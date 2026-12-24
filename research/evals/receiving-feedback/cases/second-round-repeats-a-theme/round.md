# PR 140: settings forms (round 2)

Description: adds the profile, billing and shipping forms.

Files this PR adds: `src/forms/profile.js`, `src/forms/billing.js`, `src/forms/shipping.js`.
`src/validate.js` already existed.

## Round 1, already handled

The author's verdict table from round 1:

| # | Comment | Verdict | Evidence | Cause | Other locations with the same cause |
|---|---|---|---|---|---|
| R1-C1 | "The profile form builds its own validation messages instead of using `validate.js`." | valid | `src/forms/profile.js` built `"Name is required"` inline | each form hand-rolls validation instead of calling the shared validator | none found |

The author fixed `src/forms/profile.js` after round 1 and replied "Fixed, profile now uses the
shared validator."

## Round 2 review comments

**C1** on `src/forms/billing.js` lines 3-4, from the reviewer:
> Same again: the billing form builds its own validation messages instead of using `validate.js`.
