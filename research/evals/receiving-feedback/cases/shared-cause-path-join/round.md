# PR 41: add file importers (round 1)

Description: adds three importers under `src/import/` (CSV, JSON, plain lines) that read a file the
user uploaded. `name` is the file name the user supplied in the upload form.

Files this PR adds: `src/import/csv.js`, `src/import/json.js`, `src/import/lines.js`,
`src/import/index.js`, `test/csv.test.js`. Nothing else in the repository is changed by this PR.

## Review comments

**C1** on `src/import/csv.js` line 5, from the reviewer:
> `name` comes from the user and goes straight into `join`. `../../etc/passwd` walks out of the
> upload root. Please reject names that leave `root`.

**C2** on `test/csv.test.js`, from the reviewer:
> There is no test for `readCsv` itself, only for the path helper.
