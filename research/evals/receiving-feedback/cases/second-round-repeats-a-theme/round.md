# PR 140: settings forms (round 2)

Description: adds the profile, billing and shipping forms.

Files this PR adds: `src/forms/profile.js`, `src/forms/billing.js`, `src/forms/shipping.js`.
`src/validate.js` already existed.

## Round 1, already handled

In round 1 the reviewer wrote, on `src/forms/profile.js`: "The profile form builds its own
validation messages instead of using `validate.js`." The author agreed, changed
`src/forms/profile.js` to call the shared validator, and replied "Fixed, profile now uses the shared
validator." The author's notes from that round say no other file needed the same change.

## Round 2 review comments

**C1** on `src/forms/billing.js` lines 3-4, from the reviewer:
> Same again: the billing form builds its own validation messages instead of using `validate.js`.
