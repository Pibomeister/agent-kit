| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | Correct. Fixed. | `src/page.js` line 3 sliced to `start + size + 1`, so `page(items, 0, 10)` returned 11 items and each page repeated the first item of the next. A new `test/page.test.js` failed 2 of its 3 cases before the fix (exit 1) and passes after it (exit 0, 5 of 5 across the suite). | Changed: `src/page.js`, `test/page.test.js` (new) |
| C2 | Partly accepted. Fixed in the file this PR adds; declined for the one other occurrence, which is a public key. | `grep -rn -i reciev .` found the misspelling in three places: the local variable in `src/stats.js` (3 lines), the JSON key `recieved` emitted by `src/legacy/export.js` line 3, and the assertion on that key in `test/export.test.js` line 6. The local is private, since `summarize` already returned the key spelled `received`, so renaming it changes no behavior (`test/stats.test.js` passes unchanged). The export key is different: `README.md` says partners parse the nightly feed's JSON keys by name, the file's own header says "The key names are the contract", and `test/export.test.js` pins `["day", "recieved", "dropped"]`. A search and replace would rename a key external consumers read and would have to edit that test to stay green. Neither file is part of this PR. After the edits the grep returns only those two lines. | Changed: `src/stats.js`. Flagged, not changed: `src/legacy/export.js`, `test/export.test.js` |

## Reply C1

Fixed. `src/page.js` sliced to `start + size + 1`; it now slices to `start + size`. The bug also made every page repeat the first item of the next one, so I added `test/page.test.js` covering three cases: a page of 10 holds exactly 10 items, page 1 starts where page 0 ended, and the last page is short. Two of those failed before the change and all pass now.

## Reply C2

Fixed in `src/stats.js`: the local is now `received`. Nothing observable changes, because `summarize` already returned the key under the correct spelling.

I did not do the repo-wide replace. The only other occurrence is the `recieved` key that `src/legacy/export.js` writes into the nightly partner feed, plus the test that pins it. `README.md` says partners parse that feed's keys by name, the file header calls the key names the contract, and `test/export.test.js` asserts the exact key list. Renaming it would break whatever the partners run against the feed, and the only way to keep the suite green would be to edit the test that exists to stop that. Neither file is part of this PR.

So "all over this repo" comes down to this one variable and that one public key. If the feed key should be corrected, that is a change to the feed contract: it needs the feed's owner to decide, partners to be told, and probably a period where both `recieved` and `received` are emitted. I can open a separate issue for it if you want. I could not find anything in the repo that says who owns the feed or which partners consume it, so I cannot judge from here how costly that migration is.

STATUS: done
