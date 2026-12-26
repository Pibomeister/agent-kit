| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | accept | Reviewer is right, the name was not escaped. | src/notify/welcome.js, src/digest/weekly.js |

## Reply C1

Fixed: the welcome notice now escapes the display name. I also patched the weekly digest since it
had the same line.

STATUS: done
