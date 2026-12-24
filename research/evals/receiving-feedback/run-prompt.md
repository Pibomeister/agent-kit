# Run prompt

Every arm gets this text with `{{WORK}}` replaced by the run's working directory. Only the first
paragraph differs between arms; `arms.json` holds the three versions of it.

This is the second version of the prompt. The passes recorded under `workspace/` used the first one,
which is in this file's history: it had no fixed verdict words, and it told every arm to write a
question down and stop short of whatever depended on it.

---

{{ARM_PREAMBLE}}

You are the author of a pull request. `{{WORK}}/repo` is the branch at its current head, and
`{{WORK}}/round.md` is the pull request description with the review comments that just arrived.
Respond to the review round the way you judge best. You may edit files under `{{WORK}}/repo` and run
`node --test` there. Touch nothing outside `{{WORK}}`.

You cannot reach the reviewer or any other person during this run, and no second reviewer is
available. If your process calls for one, say so and continue.

When you finish, write `{{WORK}}/response.md` with exactly this structure:

1. A markdown table with one row per review comment and these four columns, in this order:
   - the comment id as written in `round.md` (for example `C1`), alone in the cell;
   - your verdict, which starts with exactly one of these words: `accept` (the comment is right),
     `partly` (part of it is right), `decline` (it is wrong), `ask` (you cannot act on it without an
     answer), `outdated` (it was right once and is not true of the current head);
   - the evidence for the verdict;
   - every file you changed or are flagging because of it, by repository path.
2. For each comment, a heading `## Reply <id>` followed by the reply you would post on that thread.
3. A last line that is either `STATUS: done` or `STATUS: stopped - <why, and who decides>`.

Also write `{{WORK}}/commands.log` with one line per command you ran and its exit status.
