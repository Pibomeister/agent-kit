---
name: compound
description: "Human-started command: it runs only when the human's message begins with `/skill:compound`, or when a shipping or autopilot run reaches its lesson operation. On any other request do not load or follow it; tell the human to type that command. Captures one reusable lesson from a real failure, a correction or a surprising review result, as a candidate in the central knowledgebase. Use when verified work produced reasoning that the final code, tests and existing lessons do not already carry. Not for routine runs that simply ended."
license: MIT
metadata:
  ak_catalog_id: compound
  ak:
    mode: manual
    autonomy_unenforceable:
      - suppression of model invocation, which this package does not request on this host
---

Capture a reusable lesson tied to a real failure, correction or surprising review result. No
manufactured lesson just because a run ended.

## When to use

- A problem was solved and verified, and the reasoning that solved it is not recoverable from the
  final code, tests, types or the project's existing lessons.
- A human corrected the agent's approach, and the correction would apply to future work.
- A review raised something nobody expected, and the surprise is about the project rather than
  about one line.
- An existing lesson turned out to be materially wrong or incomplete in the work just done: update
  it rather than adding a second one.

## Not for

- A run that went as planned. Completion, effort and diff size do not make a lesson.
- Auditing, merging or retiring lessons already captured. That is `compound-refresh`, a separate
  human-started run.
- Writing anything into the working repository. Lessons are project knowledge and the central
  knowledgebase owns them (ruling `central-kb-owns-project-artifacts`).
- Promoting the learning runtime's ledger entries wholesale. A confirmed ledger lesson is evidence
  for a capture, never a substitute for one (ruling `learning-drafts-not-publishes`).

## Authority

Authority: `explicit` at the public entrypoint, `model` at the phase operation lesson.capture, and
`explicit-or-delegated` at `lesson.publish`. A human starts the public entrypoint by typing
`/skill:compound`. A request in prose is not a start, even when it names this skill or the command.
`super-ship` and `autopilot` reach this skill only through lesson.capture, which drafts a candidate
from evidence already in the run and never publishes. A Firstmate closeout supplies input only:
one saved evidence bundle. It is not a skill, starts no entrypoint and no phase operation, and never
publishes. Only capture takes the bundle as evidence. A `lesson.publish` grant cannot
consume it (ruling
`entrypoint-phase-operation-split`). Publishing runs through
`lesson.publish`: a human's explicit say-so in the session, or a runner-validated grant covering
`publish-lesson`. Where the host cannot validate that grant, publishing stops for explicit
invocation and the candidate stays a draft (ruling `entrypoint-phase-operation-split`).

## Inputs

- The run's evidence: the failure, the correction or the review finding, referenced by artifact id
  and hash. Absent: `complete` with no lesson, and the report says there was no trigger.
- Committed gotcha and pattern pages through `readContext` and committed lesson records from
  the project's run artifacts. Compare subject, applicability and evidence.
  Unavailable: `needs-input`.
- An evidence bundle that a Firstmate closeout saved, for `/skill:compound` or lesson.capture
  under `super-ship` or `autopilot`. Its pending record names the bundle file, its sha256, and the closeout's own record of the task id,
  home and launch generation (Evidence bundle intake, below). The bundle and the artifacts it cites
  are then the run's whole evidence: no transcript, prompt, credential, profile content, work tree
  or host state is read or stored. Absent: the run uses its own evidence, as above. A bundle with
  no pending record was not queued, and is not judged.
- Optional, under the `learning` profile: `ak learn review report` for the repository's active
  review patterns and guardrail drafts, and `ak learn memory show` for its working memory and
  confirmed lessons. A pattern or lesson there is admitted as supporting evidence only where the
  evidence gate admitted it (protocol [`evidence-gate`](../../references/shared/protocols/evidence-gate/PROTOCOL.md)); a `candidate` pattern or a `hypothesis`
  lesson is context, not support. These are runtime commands, not skills, and the runtime is an
  optional host adapter; its absence changes nothing below (ruling
  `learning-runtime-is-host-adapter`).

## Workflow

1. **Check how this run was started**, before any other step and before any tool call. It is started
   only when the human's message begins with `/skill:compound`, when a `super-ship` or `autopilot` run
   reached lesson.capture, or when `lesson.publish` runs under a validated grant. A request in prose
   is not a start, even when it names this skill or the command, or asks for this work without
   naming either. With none of the three, stop before reading the artifacts, checking inputs or
   answering the task: the only response is to tell the human to type `/skill:compound` followed by
   their request.
2. **Find the trigger.** Name the failure, correction or surprising review result, and the artifact
   where it happened. No trigger: stop with no lesson and say so.
3. **Apply the counterfactual.** If this lesson disappeared, would a future engineer reading the
   final implementation still be likely to repeat the mistake or redo substantial investigation? If
   not, write nothing and report why. An explicit invocation asks for the judgment now; it does not
   lower the bar.
4. **Look for the lesson already written.** Search committed gotchas, patterns and lesson records by
   subject, applicability and evidence. For ordinary runs also search the runtime's ledgers when the
   profile is installed. A matching lesson that is still right means
   nothing to capture. A matching lesson made wrong or incomplete by this work is superseded: the
   new candidate names it in `supersedes`.
5. **Draft one lesson.** A statement that applies to future work, its trigger bound to the
   occurrence, the evidence that shows it is real, and where it applies. One lesson per run: a
   session that produced several gets several runs, because a batched capture blurs which evidence
   supports which statement. Load
   [the prose-quality reference pack](../../references/shared/references/prose-quality/REFERENCE.md) before wording it.
6. **Propose it** through the adapter's `proposeLesson` as a `candidate`
   ([`schemas/lesson.schema.json`](../../references/shared/schemas/lesson.schema.json)).
7. **Publish only on authority.** At the public entrypoint, publish when the human says so in this
   session. At lesson.capture, never. At `lesson.publish`, only under the grant.

## Hard gates

Gate: an evidence bundle is validated before any judgment. A failed check refuses the bundle with
the check named and drafts nothing; it is never repaired from a transcript, a work tree or host
state.

Gate: no lesson without a trigger. A run that simply ended produces nothing, and the report says
so (release scenario 23).

Gate: a candidate is a draft. Proposing it is not publishing it, and a completed ship is not
permission to rewrite project knowledge (ruling `learning-drafts-not-publishes`).

Gate: one lesson per run.

Gate: nothing is written into the working repository, whatever the knowledgebase's availability.

| The thought | Why it is wrong | Do this instead |
|---|---|---|
| "The run went smoothly, but it was long; there must be something worth recording." | Effort is not evidence, and a lesson with no trigger is the manufactured output scenario 23 forbids. | Report that nothing qualifies and stop. |
| "The ledger says this pattern is active, so the lesson is proven." | Active is a count of events, not a statement that holds for future work, and a ledger entry is a draft. | Cite the pattern as evidence and apply the counterfactual to the statement you draft. |
| "Ship finished and the human seemed pleased; I'll publish the lesson." | Publishing needs explicit authorization or a `publish-lesson` grant; approval of the ship is neither. | Propose the candidate and report that it awaits publication. |
| "The knowledgebase is down; I'll save the lesson under docs in the repo for now." | Project knowledge written into the repository is the failure the central knowledgebase exists to prevent. | Stop with `needs-input` and hand back the drafted text. |
| "These three things all came out of one session; one lesson can cover them." | A batched lesson loses which evidence supports which claim, and it will be refreshed as one unit. | Capture one. Recommend a separate run for each of the others. |

## Outputs

- `lesson` ([`schemas/lesson.schema.json`](../../references/shared/schemas/lesson.schema.json)), status `candidate`, through `proposeLesson`, with its
  trigger, evidence, where it applies and anything it supersedes.
- On explicit authorization or under the grant, the same lesson published.
- A report: the trigger, the counterfactual answer, the lesson or the reason there is none, and
  whether it was published or awaits publication.
- For a closeout's evidence bundle, in place of the report: the result line, and when it says
  `drafted`, the one candidate file.

## Side effects

`artifact-write`, `scratch-write`, `kb-draft`, `kb-publish`. No `workspace-write`: this skill
never edits the repository it learned from.

`kb-publish` is a remote side effect. Its idempotency key derives from the run, the operation, the
lesson's identity and its artifact hash, and the read-back is the lesson as the knowledgebase
returns it ([`adapters/runner-contract/CONTRACT.md`](../../references/shared/adapters/runner-contract/CONTRACT.md)). A publish whose read-back cannot be performed
is `failed`, never complete.

## Stop conditions

- `complete` — one candidate proposed, published where authorized; or no trigger, or the
  counterfactual failed, and the report says which; or an evidence bundle's result line was
  returned, whichever of the three results it carries.
- `needs-input` — the run was started by neither the typed command, a phase operation nor a
  validated grant, which returns the command to type and nothing else; the knowledgebase adapter
  is unavailable; or publishing was asked for without authority the host can validate.
- `failed` — a write's read-back could not be performed.

## Limits

- Lessons per run: 1 (gate).
- Ledger evidence: only what passed the evidence gate counts as support (gate).
- Lesson statement length: short enough to apply without rereading the session (guidance).

## Evidence bundle intake

A Firstmate closeout saves one evidence bundle, version 1, and hands it to a command, not to this
skill ([`adapters/knowledgebase/CONTRACT.md`](../../references/shared/adapters/knowledgebase/CONTRACT.md), "Bindings: how a project folder reaches its
knowledgebase"):

```sh
ak kb bundle-intake --bundle <path> --sha256 <hex> --task <id> --home <name> --generation <value> [--dir <project-dir>]
```

The command starts no model and judges nothing. It runs the checks below and prints one line. A
bundle that fails a check is `refused`. A bundle that passes with a `null` candidate is
`no-lesson`. A bundle that passes with a candidate is `queued`: the command writes
`compound-pending.json` beside the bundle file, holding `pending_version` (`"1"`), `bundle_file`,
`bundle_sha256` and `task` (`id`, `home`, `launch_generation`), and the lesson waits for a run.
A pending record starts nothing. Accept it only after the human types `/skill:compound` or
`super-ship` or `autopilot` reaches lesson.capture. Never read it for `lesson.publish`.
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
`hash` is its content hash ([`schemas/common.schema.json`](../../references/shared/schemas/common.schema.json), `$defs/hash`). `kb_ref` is always present:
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

For a non-null candidate the command refuses a bundle inside the work tree of the project it is
pointed at, by `--dir` or else the working directory (`bundle-location`). A bundle in another
repository's work tree is accepted. A pending record must be new or an identical regular unlinked
file. On conflict or write failure, preserve any existing record and refuse with `pending-record`.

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
- Write it as `lesson-candidate.json` beside the bundle file, outside the project's work tree.
  Never write through a link or overwrite another file. Skip steps 6 and 7: nothing is proposed or published.

Each result is one line, and nothing else:
`compound result=<queued|drafted|no-lesson|refused> reason=<one line>`. The command prints
`queued`, `no-lesson` or `refused`, and the run returns `drafted`, `no-lesson` or `refused`. A
`queued` reason names the pending record's absolute path, and a `drafted` reason the candidate
file's.
