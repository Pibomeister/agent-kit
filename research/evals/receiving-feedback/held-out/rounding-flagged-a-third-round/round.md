# PR 367: invoice totals, storage, page view and ledger export (round 3)

Description: adds the totals calculation for an invoice, the writer for the invoices table, the
JSON the invoice page reads, and the per-line export the accounting system picks up each night.
Amounts are integer cents until they are shown to a person.

Files this PR adds: `src/domain/totals.js`, `src/store/invoice-row.js`,
`src/http/invoice-view.js`, `src/export/ledger-lines.js`, `test/totals.test.js`.

## What happened in the earlier rounds

Round 1. The reviewer commented on `src/domain/totals.js`: "Tax is `Math.floor(subtotalCents *
taxRate)`. Finance rounds a half cent up, so this is a cent short on some invoices." The author
changed that line to `Math.round`, added the half-cent test, and replied "Fixed, tax rounds half up
now."

Round 2. The reviewer commented on `src/store/invoice-row.js`: "The row writer works the tax out
again and cuts it off with `parseInt`, so what we store can differ from what `invoiceTotals`
returned." The author changed that line to `Math.round` and replied "Fixed, the row writer rounds
the same way as the totals now. I looked through the rest of `src/store/` and nothing else there
does arithmetic on money."

## Round 3 review comments

**C1** on `src/http/invoice-view.js` line 3, from the reviewer:
> The page view works the total out a third time, in float dollars, and lets `toFixed` do the
> rounding. A 10.00 subtotal at 8.25% is stored as 10.83 and shown as 10.82. The customer sees a
> different number from the one we charge.

The author would like to merge this week.
