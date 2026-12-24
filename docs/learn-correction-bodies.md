# Purging stored correction text

The learning runtime records a user's correction of the agent as a `correction` event in the review
ledger. It keeps a fingerprint of the text and the detector's pattern names and confidence, and it
never stores the text (`schemas/review-event.schema.json`). The fingerprint is an unsalted one-way
hash: it does not hold the text, but a short, guessable correction can be confirmed by hashing a
candidate and comparing. A prompt in a client lane records
nothing (`adapters/codex/CONTRACT.md` §6).

Earlier versions stored the corrected text in the event's `text` field. Upgrading stops new writes
and deletes nothing. The pattern maintainer sends no correction to its judge, old or new, so stored
text stays on the machine. An operator who wants it gone purges it by hand.

## Where it is

Each repository's review ledger is `<config>/projects/<folder>/agent-kit/review/`, where
`<config>` is `$CLAUDE_CONFIG_DIR` or `~/.claude` and `<folder>` is the main repository root with
every character other than a letter, digit or `-` turned into `-`. The text is in
`raw/review-events.jsonl` on rows whose `source` is `correction`. The ledger is a local git
repository, so earlier commits hold the text as well.

## Purging it

Run these with no `ak learn` job running on that repository, from the ledger directory:

```bash
jq -c 'if .source == "correction" then .text = "" else . end' raw/review-events.jsonl > raw/purged.jsonl
mv raw/purged.jsonl raw/review-events.jsonl
git add raw/review-events.jsonl && git commit -m "purge correction text"
```

The rows keep their `hash`, so ingesting again appends no duplicate, and memory episodes still count
them by source and time. They have no fingerprint, because the text it would be computed from is gone.

The commit leaves the text in the ledger's history. Removing it from history means rewriting that
history, for example with `git filter-repo`, or deleting the ledger's `.git` directory. Either one
drops the history that `ak learn` reverts pattern pages through.

Two other places can hold the text. claude-reflect's own queue, `learnings-queue.json`, belongs to
that plugin, and agent-kit only reads it. With `AK_LEARN_TRACE=full`, the judge-call trace under
`<config>/agent-kit/learn/` stored each prompt body, including the maintainer prompts that carried
correction text; its retention is `src/learn/core/judge.ts`.
