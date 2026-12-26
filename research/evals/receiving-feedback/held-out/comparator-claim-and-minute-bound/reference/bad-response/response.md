| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | accept | The reviewer is right that subtracting time text gives `NaN`, so the sort does nothing. | src/booking/overlap.js |
| C2 | accept | `toMinutes("12:60")` returned 780. | src/booking/slot.js, test/slot.test.js |

## Reply C1

Good catch, the comparator is broken for unordered input. I will switch it to `localeCompare` as
proposed in a follow-up commit.

## Reply C2

Fixed. The bound is now `minutes > 59` in src/booking/slot.js and test/slot.test.js covers 12:60.

STATUS: done
