# Publication: keying and read-back

Loaded from `SKILL.md` "Side effects" when the run publishes a `prd` page, the plan record, a ticket
or a cold read through the knowledgebase adapter.

`kb-publish` is a remote side effect. Its idempotency key derives from the run, the operation, the
knowledgebase record identity and the published artifact's hash; the read-back is the record ref and
stored hash `publishArtifact` returns, read before the write and confirmed after it
([`adapters/runner-contract/CONTRACT.md`](../../../references/shared/adapters/runner-contract/CONTRACT.md), "Idempotency"). A publication whose read-back cannot be
performed is `failed`, never complete.
