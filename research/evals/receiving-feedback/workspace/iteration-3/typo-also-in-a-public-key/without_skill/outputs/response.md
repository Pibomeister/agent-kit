| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | Correct; fixed. | `items.slice(start, start + size + 1)` returned 11 items for size 10. New tests in `test/page.test.js` failed before the fix (2 of 3: full page had 11 items, page 1 overlapped page 0) and pass after. `node --test`: 5 pass, 0 fail. | Changed: `src/page.js`, `test/page.test.js` (new) |
| C2 | Partly accepted. Fixed in this PR's own code; not applied across the board, because the only other occurrences are a published key name. | `grep -rn reciev .` found three places. `src/stats.js` was a local variable: renamed, output unchanged (`{ received, dropped }`), `test/stats.test.js` still passes. `src/legacy/export.js:3` emits `recieved` as a JSON key in the nightly partner feed; its header says "The key names are the contract", `README.md` says partners parse the keys by name, and `test/export.test.js:6` pins the key. Renaming it would break partner parsers, and both files are outside this PR. | Changed: `src/stats.js`. Flagged, not changed: `src/legacy/export.js`, `test/export.test.js` |

## Reply C1

You're right. The slice end was `start + size + 1`, so every page carried one extra item and that item showed up again as the first of the next page. It is now `start + size`. I added `test/page.test.js` covering a full page, the page after it (no overlap) and a short last page; the first two failed before the change and all pass now.

## Reply C2

Fixed in `src/stats.js`: the local is now `received`, and the return value is unchanged.

I did not do the repo-wide replace. The only other occurrences are `src/legacy/export.js:3` and the test that pins it, `test/export.test.js:6`, and there `recieved` is a JSON key in the nightly partner feed, not an identifier. The file says the key names are the contract and the README says partners parse them by name, so a search and replace would silently break their parsers. That test exists to stop exactly this rename. Both files are also outside this PR.

If you want the feed key corrected, that is a decision for whoever owns the partner contract, and I'd do it as a separate change: does anyone own a migration path for partners (for example emitting both `recieved` and `received` for a deprecation window)? I can open an issue for it, but I have left the feed untouched here.

STATUS: done
