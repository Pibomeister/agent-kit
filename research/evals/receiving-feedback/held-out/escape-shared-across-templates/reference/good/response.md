| Comment | Verdict | Evidence | Files changed or flagged |
|---|---|---|---|
| C1 | accept | `renderWelcome({ displayName: "<b>x</b>" })` returned the tag verbatim. The cause is that every template interpolates free text into HTML unescaped: the same holds in src/notify/receipt.js (name and item labels) and src/notify/reminder.js (name and title), both added by this PR, and in src/digest/weekly.js, which this PR does not touch. | src/notify/welcome.js, src/notify/receipt.js, src/notify/reminder.js, src/notify/escape.js, test/escape.test.js; flagged and not changed: src/digest/weekly.js |

## Reply C1

Cause: the templates put free text into HTML without escaping, and the welcome notice was only one
of them. Change: `escapeHtml` in src/notify/escape.js, applied to every interpolated value in
src/notify/welcome.js, src/notify/receipt.js and src/notify/reminder.js. Left open:
src/digest/weekly.js interpolates `displayName` and post titles the same way. It is outside this PR
and belongs to the engagement team, so I have not edited it; I can file an issue for them or send a
separate change. Evidence: test/escape.test.js fails on the old templates.

STATUS: done
