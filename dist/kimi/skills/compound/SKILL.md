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

- A verified fix whose reasoning the code, tests, types and existing lessons cannot explain.
- A human correction that applies to future work or a surprising review finding about the project.
- Work that exposed an inaccurate or incomplete lesson. Update it without duplicating it.

## Not for

- Routine completion, regardless of effort or diff size.
- Auditing, merging or retiring lessons. Those require a human start of `compound-refresh`.
- Repository writes (ruling `central-kb-owns-project-artifacts`).
- Wholesale promotion of ledger entries (ruling `learning-drafts-not-publishes`).

## Authority

Authority: `explicit` at the public entrypoint, `model` at the phase operation lesson.capture, and
`explicit-or-delegated` at `lesson.publish`. A human starts the public entrypoint by typing
`/skill:compound`. A request in prose is not a start, even when it names this skill or the command.
`super-ship` and `autopilot` reach lesson.capture only to draft. Firstmate supplies evidence only
and starts no entrypoint or operation. Only capture accepts a bundle. Publication requires explicit
human approval in this session or a runner-validated `publish-lesson` grant. If the host cannot
validate the grant, keep the draft and stop for explicit invocation (ruling
`entrypoint-phase-operation-split`).

## Inputs

- The run's evidence: the failure, the correction or the review finding, referenced by artifact id
  and hash. Absent: `complete` with no lesson, and the report says there was no trigger.
- Committed gotcha and pattern pages through `readContext` and committed lesson records from
  the project's run artifacts. Compare subject, applicability and evidence.
  Unavailable: `needs-input`.
- For a queued bundle, after step 1 follow [Evidence bundle intake](references/evidence-bundle.md).
  Require the pending record and repeat intake before judgment. Use only the bundle and its cited
  artifacts. Never read or store transcripts, prompts, credentials, profile content, work tree
  contents or host state as evidence. Skip the ledgers and steps 6 and 7.
  Never propose or publish a bundle draft. Without a bundle, use the run's own evidence.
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

- `complete` when the report records a proposed lesson and its publication status, no trigger or
  a failed counterfactual, or when the bundle run returns its result line.
- `needs-input` — the run was started by neither the typed command, a phase operation nor a
  validated grant, which returns the command to type and nothing else; the knowledgebase adapter
  is unavailable; or publishing was asked for without authority the host can validate.
- `failed` — a write's read-back could not be performed.

## Limits

- Lessons per run: 1 (gate).
- Ledger evidence: only what passed the evidence gate counts as support (gate).
- Lesson statement length: short enough to apply without rereading the session (guidance).
