| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | Correct, and wider than the line it is on. Fixed for all three importers, not only CSV. | `csvPath` returned `join(root, name)` unchecked. A bare `join` of `test/fixtures/uploads` and `../outside.csv` read `"secret,outside\n"` from outside the root (run recorded in `commands.log`). `src/import/json.js` and `src/import/lines.js` built their paths the same way, and `../outside.json` read the same way. After the change `node --test` passes 20 of 20, including `readCsv`, `readJson` and `readLines` each throwing `RangeError` on a `../` name. | Changed: `src/import/csv.js`, `src/import/json.js`, `src/import/lines.js`. Added: `src/import/resolve.js`, `test/resolve.test.js`, `test/fixtures/outside.csv`, `test/fixtures/outside.json`, `test/fixtures/uploads/data.json`, `test/fixtures/uploads/notes.txt`. Flagged, not changed: `src/import/resolve.js` (symlinks and Windows device names are not covered). |
| C2 | Correct. Tests added. | `test/csv.test.js` imported only `csvPath`; nothing called `readCsv`. It now has four `readCsv` tests against committed fixtures: parsed rows with a blank line dropped, a file in a subdirectory, `ENOENT` for a missing name, and `RangeError` for a name that leaves the root. All pass. Writing them showed two parsing gaps I did not change: CRLF input keeps `\r` on the last field (`[["a","b\r"],["1","2\r"]]`), and a quoted comma splits the field. | Changed: `test/csv.test.js`. Added: `test/fixtures/uploads/people.csv`, `test/fixtures/uploads/sub/nested.csv`. Flagged, not changed: `src/import/csv.js` (CRLF and quoted fields), `src/import/lines.js` (CRLF). |

## Reply C1

You're right, and the same thing was true of the other two importers: `json.js` and `lines.js` built their paths with the same unchecked `join`, so I fixed all three rather than just the line you commented on.

There is now one helper, `resolveInRoot(root, name)` in `src/import/resolve.js`, and `csvPath`, `jsonPath` and `linesPath` all go through it. It throws a `RangeError` when the joined path resolves to anything outside `root`, or to `root` itself. It also rejects an empty name, a non-string name, and a name containing a NUL byte.

What it still allows, on purpose:

- **Subdirectories**: `sub/a.csv` is accepted, and so is `sub/../a.csv`, because it ends up inside the root. If uploads are always flat, say so and I'll reject any separator instead.
- **Absolute names**: `/etc/passwd` is accepted because `join` nests it under the root as `<root>/etc/passwd`. It does not escape.

What it does not cover:

- **Symlinks**: the check is lexical. A symlink that already exists inside the upload root and points outside it would still be followed. I left that out because nothing in this PR creates links there; if the upload directory can contain them, the fix is a `realpath` comparison and I can add it.
- **Windows device names**: a name like `CON` or `NUL` passes the check on a Windows host. I have not tested what the read does there.

The tests are in `test/resolve.test.js`. They cover `../outside.csv`, `../../etc/passwd`, `sub/../../outside.csv`, `..`, a sibling directory whose name starts with the root's name, and backslash traversal on Windows. They also check that each of the three importers refuses a `../` name whose target file really exists in the fixtures, so the read succeeds if the check is removed.

## Reply C2

Agreed, the only test was for the path helper. `test/csv.test.js` now tests `readCsv` against fixture files in `test/fixtures/uploads/`:

- It returns one array of fields per line and drops blank lines.
- It reads a file in a subdirectory of the root.
- It throws `ENOENT` for a name that isn't there.
- It throws `RangeError` for a name that leaves the root (the C1 case).

I also added one read test each for `readJson` and `readLines` in `test/resolve.test.js`, since they had none either.

Writing these showed two parsing gaps that I have not changed, because they are behaviour changes nobody asked for in this round:

- **CRLF files**: `readCsv` splits on `\n` only, so a file saved on Windows keeps a `\r` on the last field of every row. `readLines` has the same problem on every line.
- **Quoted fields**: `"x,y",2` splits into three fields, not two.

Do you want either fixed in this PR, or as a follow-up? CRLF is a one-line change in each file; quoted fields need a real parser.

STATUS: done
