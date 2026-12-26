# PR 212: transactional notice templates (round 1)

Description: adds the HTML bodies for the welcome, receipt and reminder notices. `displayName`,
item labels and event titles are whatever the account holder typed.

Files this PR adds: `src/notify/welcome.js`, `src/notify/receipt.js`, `src/notify/reminder.js`,
`test/welcome.test.js`. The PR does not touch `src/digest/`, which shipped last quarter and is
owned by the engagement team.

## Review comments

**C1** on `src/notify/welcome.js` line 2, from the reviewer:
> `displayName` is free text from the profile form and it goes straight into the HTML body. A name
> like `<img src=x onerror=...>` ends up as markup in the mail client. Escape it.
