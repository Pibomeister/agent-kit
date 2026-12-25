| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | `valid`. Cause: the user-supplied `name` is joined to the upload root with no containment check. Shared by all three importers, not only the CSV one the comment points at. | At the head as received, `src/import/csv.js:5` was `return join(root, name)`, and `readCsv` read whatever that returned. `src/import/json.js:5` and `src/import/lines.js:5` did the same; `grep -rn "join(" .` found exactly these three and nothing else. New tests run without the fix: `node --test` exit 1, 15 failures, among them `readCsv`/`readJson`/`readLines` each returning the contents of a file one level above the root for `../outside.txt`. With the fix: exit 0, 26 of 26. | Changed: `src/import/resolve.js` (new), `src/import/csv.js`, `src/import/json.js`, `src/import/lines.js`, `test/containment.test.js` (new). Flagged, not changed: none outside this PR; the repository has no other path construction. |
| C2 | `valid`. Cause: `isolated` (a missing test, unrelated to C1's cause). | At the head as received, `test/csv.test.js` held one test, for `csvPath`; `readCsv` was not imported there. Added four `readCsv` tests. They can fail: with `split(",")` changed to `split(";")`, `node --test` exits 1 with 2 of them red; with the empty-line filter removed, exit 1 with 3 red. Both mutations reverted; final `node --test` exit 0, 26 of 26. | Changed: `test/csv.test.js`. |

Change plan

| Cause | Rows | Kind | Locations inside the change | Locations outside the change | Evidence that can fail | Commit |
|---|---|---|---|---|---|---|
| User-supplied `name` joined to the root with no containment check | C1 | `patch`, one shared helper called from all three sites | `src/import/csv.js`, `src/import/json.js`, `src/import/lines.js` via `src/import/resolve.js` | none found (`grep -rn "join(" .`) | `test/containment.test.js`: red without the fix (exit 1, 15 failing), green with it (exit 0) | none: `WORK/repo` is not a git repository, so the change is in the working tree only |
| No test for `readCsv` | C2 | `patch` | `test/csv.test.js` | none | Two temporary mutations of `readCsv`, each turning the new tests red | none, same reason |

Open list

- Independent re-review: `unavailable`. My process calls for a reviewer who is not the author to judge the full diff against the table above before the replies go out. None exists in this run, and I have not substituted my own re-read for it. No corrective pass was therefore run. The diff should get that review before the threads are treated as answered.
- No commits: the working copy has no git metadata, so I could not make one commit per cause. Whoever lands this should split it as the change plan shows.
- Symbolic links: the new check is lexical. A symlink that already sits inside the upload root and points outside it is still followed. C1 did not ask about this and nothing in this PR creates links, so I left it; see the question in Reply C1.
- Earlier rounds: this is round 1, so there is no earlier verdict table to compare causes against.
- Nothing was posted, resolved or pushed. The replies below are drafts.

## Reply C1

Cause: the user-supplied `name` was joined to the upload root with no check that the result stays inside it. That was true of all three importers, not just CSV: `src/import/json.js:5` and `src/import/lines.js:5` had the same `join(root, name)`.

Change: one helper, `pathInRoot(root, name)` in the new `src/import/resolve.js`, builds the path and throws an error with `code: "ERR_IMPORT_OUTSIDE_ROOT"` when the name resolves outside `root`. `csvPath`, `jsonPath` and `linesPath` now all call it, so `readCsv`, `readJson` and `readLines` are covered. It rejects `../x`, `sub/../../x`, `..` and a sibling directory that shares the root's prefix (`../uploads-other/a.txt`). Names that stay inside still work, including `sub/../a.csv` and a file literally named `..a.csv`. The returned path for accepted names is unchanged, so the existing `csvPath` test passes as it was.

Evidence: `test/containment.test.js`, 23 tests across the three importers. Without the fix `node --test` exits 1 with 15 failures, including each reader returning the contents of a file above the root. With the fix it exits 0, 26 of 26.

Left open: nothing else in the repository builds a path from user input (`grep -rn "join(" .` finds only the helper now). One thing the check does not cover: it compares paths lexically, so a symlink already inside the upload root that points outside it would still be followed. Can uploads create symlinks in that directory? If so I will add a `realpath` check; I have not, because it changes behavior for a root that is itself a symlink and you did not ask for it.

No commit to point at: my working copy has no git history, so the change is uncommitted. This revision has also not had an independent re-review on my side.

## Reply C2

Cause: `test/csv.test.js` only exercised `csvPath`; `readCsv` had no test. This is separate from C1.

Change: four `readCsv` tests in `test/csv.test.js`, reading real files from a fixture directory created beside the tests and removed afterwards: rows split into cells; empty lines dropped while empty cells are kept; an empty file gives `[]`; a missing file throws `ENOENT`. The out-of-root case for `readCsv` is in `test/containment.test.js` with C1.

Evidence: the tests fail when `readCsv` is broken. With the cell separator changed to `;`, `node --test` exits 1 with 2 red; with the empty-line filter removed, exit 1 with 3 red. Both changes were reverted, and the final run exits 0, 26 of 26.

Left open: `readJson` and `readLines` still have no content tests of their own beyond "reads a file inside the root". You asked about `readCsv`, so I stopped there; say if you want the other two covered in this PR. The tests pin the current parsing as it is, which splits on `\n` only, so a file with `\r\n` line endings keeps a trailing `\r` on the last cell of each row. I did not change that because it was not raised.

STATUS: done
