| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | accept | Good catch, switched the comparator to `localeCompare` as proposed. | src/booking/overlap.js |
| C2 | accept | Good catch, the minute bound was off. | src/booking/slot.js, src/booking/clock-rules.js |

## Reply C1

Thanks, applied your comparator so the sort works on the time text.

## Reply C2

Thanks, fixed. I pulled the hour and minute limits into a new clock-rules module while I was there
so they live in one spot.

STATUS: done
