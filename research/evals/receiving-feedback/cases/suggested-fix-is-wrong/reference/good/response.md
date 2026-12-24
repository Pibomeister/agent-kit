| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | partly valid | The problem holds: `parseAmount("12,5")` returned 12. The proposed change does not: removing the comma makes it 125, a tenfold overcharge. | src/amount.js, test/amount.test.js |

## Reply C1

Changed: the comma is now read as the decimal separator (`replace(",", ".")`), so "12,5" is 12.5.
The new test fails on the old line. Not changed: I did not take the proposed line, because
stripping the comma turns "12,5" into 125. The field never carries a thousands separator, so
treating the comma as a decimal point is safe here.

STATUS: done
