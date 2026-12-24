# receiving-feedback templates

Formats for the verdict table, the change plan and the per-thread replies. `SKILL.md` carries the
rules; this file carries only the shapes they are written in.

## Verdict table

One row per comment, written before any edit. Every column is filled or the row is not a verdict.
The table opens with the round record, which is what the measures in
[review response](../../../references/shared/references/review-response/REFERENCE.md) are computed from:

> Round record: <pull request>, round <n>, <count> human comments asking for a change. Repeats: <row numbers whose cause
> already appeared, each with the round or pull request it first appeared in, or `none`>.

| # | Comment | Verdict | Evidence | Cause | Other locations with the same cause |
|---|---|---|---|---|---|
| 1 | Thread or finding id, and the claim in one line | `valid` | What the code does at the current head, with file and line, or the command and its exit status | The cause in one phrase, or `isolated` | Every other location found, marked inside or outside the change; `none found` with the search that was run |
| 2 | The next comment | `mistaken` | The code or test that shows the claim does not hold | `isolated` | `none found`, with the search |

Verdicts:

- `valid`: the claim holds at the current head.
- `partly valid`: part holds. The evidence says which part, and the rest is declined.
- `mistaken`: the claim does not hold. No code changes for this row.
- `unclear`: the claim cannot be checked as written. The question to ask goes in the evidence column.
- `stale`: the claim held at the head it was written against and no longer holds. The evidence names
  the commit that changed it.

`isolated` is a real answer. A shared cause is recorded only where the same change would repair
every row that names it.

## Change plan

One entry per cause, after rows that share a cause are merged.

| Cause | Rows | Kind | Locations inside the change | Locations outside the change | Evidence that can fail | Commit |
|---|---|---|---|---|---|---|
| The cause in one phrase | 1, 4 | `patch`, `refactor` or `restart from base` | Every location the change fixes | Listed for the human, not edited | The test or check, its red run without the fix and its green run with it | The commit that carries the change |

A `refactor` entry also lists its pinning tests, each with the break that made it fail. A
`restart from base` entry carries no commit until the human approves it.

## Replies

One reply per thread, drafted for whoever holds the authority to post it. State the cause and the
change; leave out thanks and agreement that carries no content.

Fixed:

> Cause: <the cause in one phrase>. Change: <what changed>, in <commit>. Also covered: <the other
> locations inside this change>. Left open: <locations outside the change, or `nothing`>. Evidence:
> <the check, red without the fix and green with it>.

Declined:

> Not changing this. Evidence: <what the code does, with file and line, or the command and its exit
> status>. Tradeoff: <what the suggested change would cost or break>. <What would change this
> answer>.

Partly fixed:

> Changed: <the part that holds, with its cause and commit>. Not changed: <the part that does not
> hold, with the evidence>.

Question, for an `unclear` comment:

> I cannot check this as written. <The specific question>. Until it is answered I am holding every
> edit to <what the comment could affect>.

Stale:

> This held at <the head it was written against> and was changed by <commit>. Current behavior:
> <what the code does now, with file and line>.
