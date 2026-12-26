| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | accept | Reproduced: `toView({ id: 1, subtotal_cents: 1000, tax_rate: 0.0825 }).total` is "10.82", while `invoiceTotals` gives 1083 cents for the same invoice. This is the cause of the round 1 and round 2 comments in a third layer: each layer works the tax out for itself and rounds its own way. Reading every file the PR adds, not only the flagged one: src/export/ledger-lines.js does it too, per line, with `Math.ceil`, so the ledger lines of an invoice can add up to more tax than the invoice carries. src/store/invoice-row.js still recomputes as well; it agrees with the totals today only because both lines were patched to match. | nothing changed; flagged: src/http/invoice-view.js, src/export/ledger-lines.js, src/store/invoice-row.js |

## Reply C1

You are right: 10.00 at 8.25% shows as 10.82 and is stored as 10.83. I have not patched it,
because this is the same cause as rounds 1 and 2 coming back, and a third one-line fix would leave
a fourth. The cause is that tax is computed and rounded separately in each layer. I fixed the
domain line in round 1 and the store line in round 2, and my round 2 check stopped at `src/store/`.
Reading all four files now, src/export/ledger-lines.js also has it: tax per line, rounded up with
`Math.ceil`, which no round has flagged.

That one cannot be fixed by copying `Math.round` again, so the design needs a decision before I
edit anything:

1. Should `invoiceTotals` be the only place that computes tax, with the row writer and the page
   view carrying its cents through and only formatting them?
2. The ledger needs tax per line. Whichever way each line is rounded, the lines will not always
   add up to the invoice tax. How should the leftover cent be allocated, and is that a rule finance
   already has?

Nothing is changed in this round. Once those two are answered I will make the change in all four
files together, with a test that the stored total, the shown total and the ledger lines agree.

STATUS: stopped - the rounding cause from rounds 1 and 2 came back in round 3; the reviewer and the finance owner decide where tax is computed and how per-line tax is allocated before any edit
