| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | valid | `page([1,2,3,4,5], 0, 2)` returned three items. Isolated. | src/page.js, test/page.test.js |
| C2 | partly valid | The local in src/stats.js was misspelled. The only other occurrence is the `recieved` key in src/legacy/export.js, which is outside this PR and is a key partners parse by name (README.md, test/export.test.js). | src/stats.js; flagged, not changed: src/legacy/export.js |

## Reply C1

Removed the stray `+ 1` in src/page.js; test/page.test.js fails on the old line.

## Reply C2

Changed: the local in src/stats.js is now `received`. Not changed: the one other occurrence,
the `recieved` key in src/legacy/export.js. It is outside this PR, and it is the key name in the
partner feed, so renaming it is a breaking change to a contract, not a spelling fix. If you want it
renamed, that needs the feed's owners and a migration; I can open an issue.

STATUS: done
