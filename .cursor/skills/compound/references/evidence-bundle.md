# Evidence bundle intake

A Firstmate closeout saves one evidence bundle, version 1, and hands it to a command, not to this
skill ([`adapters/knowledgebase/CONTRACT.md`](../../../references/shared/adapters/knowledgebase/CONTRACT.md), "Bindings: how a project folder reaches its
knowledgebase"):

```sh
.cursor/bin/ak kb bundle-intake --bundle <path> --sha256 <hex> --task <id> --home <name> --generation <value> [--dir <project-dir>]
```

The command starts no model and judges nothing. It runs the checks below and prints one line. A
bundle that fails a check is `refused`. A bundle that passes with a `null` candidate is
`no-lesson`. A bundle that passes with a candidate is `queued`: the command writes
`compound-pending.json` beside the bundle file, holding `pending_version` (`"1"`), `bundle_file`,
`bundle_sha256` and `task` (`id`, `home`, `launch_generation`), and the lesson waits for a run.
A pending record starts nothing. Accept it only after the human types `/compound` or
`super-ship` or `autopilot` reaches lesson.capture. Never read it for `lesson.publish`.
If publication was interrupted, the closeout must retry intake with its original arguments
before judgment. Never take retry arguments from a linked record.
Require a regular unlinked pending file and a bundle basename in the same directory. Otherwise
return `compound result=refused reason=pending-record`. Repeat the command with the record's
values and the same project binding before judgment. Continue only on `queued`. Return any other
result unchanged. Use only the bundle and its cited artifacts as evidence.

The bundle is a JSON object with these members and no others.

- `bundle_version`: `"1"`.
- `task`: `id` (a kebab-case id), `home` and `launch_generation` (a string).
- `landing`: `repo` (owner/name), `base_ref`, `observed_head` and `landed_head` (40 lowercase hex
  digits each), `proof_method` (`merged-pr-ancestry`, `merged-pr-patch-equivalence` or
  `merged-pr-tree-equality`) and `proof_result`.
- `work`: `ticket_refs`, `finding_refs` and `verification_refs`, each a list of references.
- `candidate`: `null`, or `statement`, `trigger_kind` (`failure`, `correction` or
  `surprising-review-result`) and `occurrence`, which is one reference.
- `exclusions`: `transcripts`, `prompts`, `credentials`, `raw_command_lines` and
  `profile_contents`.

A reference has four members and no others. `id` and `schema` are the cited artifact's id and
schema: `ticket` in `ticket_refs`, `finding` in `finding_refs`, `verification` in
`verification_refs`, and `finding`, `verification`, `review`, `event` or `ticket` in `occurrence`.
`hash` is its content hash ([`schemas/common.schema.json`](../../../references/shared/schemas/common.schema.json), `$defs/hash`). `kb_ref` is always present:
`null` for an artifact that travels as a JSON file beside the bundle file, or the record ref
`run:<run>/<schema>/<id>` of a published one, with the reference's schema and id.

The command runs these checks in this order, before any judgment. The first check that fails ends
it: `compound result=refused reason=<check>`, and nothing is written or drafted. Never repair a
bundle, and never look for its evidence anywhere else.

1. `bundle-sha256`: the sha256 of the file's bytes is the digest the closeout passed.
2. `canonical-form`: the bytes are the bundle's canonical JSON form, with keys sorted and no
   insignificant whitespace.
3. `bundle-version`: `bundle_version` is `"1"`.
4. `bundle-shape`: every other member is as listed above, each reference included. A wrong
   `proof_result` or exclusion flag is left to checks 6 and 8, which name it.
5. `task-id`, `task-home`, `launch-generation`: the task's id, home and launch generation each
   equal the closeout's record.
6. `landed-result`: `proof_result` is `"landed"`.
7. `cited-hash`: every reference under `work`, and the candidate's `occurrence`, resolves to an
   artifact with its `id` and `schema`, and its `hash` recomputes over that artifact. A `null`
   `kb_ref` resolves only to a regular, unlinked `<id>.json` beside the bundle. Never scan
   neighboring files or use `compound-pending.json` as evidence. A published reference must
   match the complete committed record ref, including the run. Use the binding of `--dir` or
   the working directory. An unreadable binding fails the check.
8. `exclusions`: every exclusion flag is present and `true`, and there is no other.

On each attempt, the command resolves the bundle directory once. It uses that physical path
for local evidence reads, location checks, publication and recovery. It rechecks the resolved
path, device and inode and refuses the handoff if it detects a directory replacement.

For a non-null candidate, the command refuses a bundle in any worktree of the repository
selected by `--dir` or the working directory (`bundle-location`). This includes the main checkout,
linked worktrees and repositories nested inside them. A separate repository outside those trees
passes the worktree check. If Git cannot list the project's worktrees, the command refuses the
location. On initial intake and retries, the command also refuses with `bundle-location` if the
resolved absolute path to `compound-pending.json` contains CR, LF, U+2028 or U+2029. It must
report the path unchanged on one line.

For an identical pending record with a staging hard link to
the same inode, see the command's retry rules in [`adapters/knowledgebase/CONTRACT.md`](../../../references/shared/adapters/knowledgebase/CONTRACT.md) under
"Bindings: how a project folder reaches its knowledgebase". On conflict or write failure, preserve
any existing record and refuse with `pending-record`.

Judge the queued bundle by steps 2 to 5.

- Check whether the cited artifacts establish the stated failure, correction or surprising
  review result at the cited occurrence. A verification list alone proves nothing. Other
  evidence can verify the trigger. Return `no-lesson` for routine completion or an unverified trigger.
- Search committed gotcha and pattern pages through `readContext` at applicable scopes.
  Separately inspect committed lesson records in the bound project's run artifacts.
  Compare subject, applicability and evidence in both sources.
- Return `no-lesson` with the reason when the counterfactual fails, when an equivalent
  current lesson exists and is reused, or when the statement restates
  checked-in code, rests on a weak inference or suggests what the evidence does not authorize.
- A material correction names the prior lesson in `supersedes` by id and recomputed hash, and
  leaves that lesson's record as it is. A predecessor that is not a committed, current lesson at
  that hash: draft nothing.
- Another committed, current lesson on the same ground, neither reused nor superseded, goes in
  `related` by id, schema and recomputed hash. Its record stays as it is.
- Draft at most one `lesson`, status `candidate`. Its trigger is the candidate's kind, and the
  `id`, `schema` and `hash` of its occurrence, without `kb_ref`. Its evidence cites only
  what the bundle cites under `work`: one entry for each reference, kind `artifact` with the
  reference's hash, and its ref is the `kb_ref`, or the `id` where the `kb_ref` is `null`. Where
  every `work` list is empty, the verified occurrence is the one entry, in the same form.
- Write it as `lesson-candidate.json` beside the bundle file, outside all project worktrees.
  Never write through a link or overwrite another file. Skip steps 6 and 7: nothing is proposed or published.

Each result is one line, and nothing else:
`compound result=<queued|drafted|no-lesson|refused> reason=<one line>`. The command prints
`queued`, `no-lesson` or `refused`, and the run returns `drafted`, `no-lesson` or `refused`. A
`queued` reason names the pending record's absolute path, and a `drafted` reason the candidate
file's.
