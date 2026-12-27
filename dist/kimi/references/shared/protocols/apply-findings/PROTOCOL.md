# apply-findings

Apply only accepted findings that are specified well enough to implement once, each carrying an
authorization that was granted rather than inferred. Findings that share a cause get one change. A `smell` is never an automatic fixer
ticket. Independent verification closes a finding; the applier's report never does.

## When to use

`super-build` invokes this protocol on the findings its per-ticket checks raised.
`super-review` invokes it between pass 1 and the delta pass, on the findings a disposition
accepted. `babysit-pr` and `receiving-review` invoke it on feedback already assessed into
findings. It runs after a disposition exists and before the delta pass that closes anything.

## Not for

- Not for deciding whether a finding is valid. That judgment belongs to the seat that raised it
  and to the adjudication step; this protocol acts on findings already accepted.
- Not for re-reviewing the result. `review-delta` runs the scoped re-review; this protocol
  applies one change per cause and verifies one finding at a time.
- Not for raising new findings. Something noticed while applying that does not share an applied
  finding's cause is reported, not folded into the patch.
- Not for producing a fix a diagnostic work packet already carried (ruling
  `diagnose-patch-or-packet-never-both`).

## Invoked by

`super-build`, `super-review`, `babysit-pr` and `receiving-review`. No phase operation invokes
this protocol. A review operation adjudicates a finding and the caller applies it under its own
authorization, which is why `review.full` can hold reviewers to not editing source while this
protocol writes the workspace: they are two authorities, not one widened. A protocol holds no
authority of its own and never widens the authority it was called with (ruling
`entrypoint-phase-operation-split`; protocol [`phase-operations`](../phase-operations/PROTOCOL.md)).

## Inputs

- Findings under [`schemas/finding.schema.json`](../../schemas/finding.schema.json) with `status: accepted`, each carrying
  `spec_quality`, `difficulty`, `autofix_class`, `evidence` and `authorization_ref`. A finding
  arriving from a peer lane with `autofix_class: safe_auto` is remapped to `gated_auto` on intake
  and never dropped — the action class is not a claim about whether the finding is true (ruling
  `safe-auto-restricted-per-seat`).
- The prior-finding packet when this is not the first cycle: `finding_id`, `fingerprint`,
  `severity`, `evidence`, `disposition`, `input_hashes`, `source_revision`
  ([`policies/review.yaml`](../../policies/review.yaml) `continuity`). The seat that closes a finding sees the old finding and
  the new revision; independence is from the author, never amnesia (ruling
  `reviewer-continuity-not-amnesia`).
- The cause table the earlier cycle returned, when this is not the first cycle. For a human
  reviewer's comments, also the verdict tables of earlier rounds on this change.
- The snapshot: comparison base, reviewed head and input hashes.
- The verification command and environment the receipts will bind to.

A finding with no `authorization_ref` is not eligible. Authorization exists only when a human
asked this run to apply its findings, or a runner-validated grant covering `adjudicate-finding`
is in force. It is never inferred from `autofix_class`, from a clean working tree, from how
actionable the finding looks, or from the fact that some later workflow might apply it anyway.

## Workflow

1. Gate on `spec_quality`. `patch` and `sketch` are eligible. `smell` is not: sharpen it, send it
   to diagnosis, or escalate. A `smell` never enters the apply queue.
2. Gate on `authorization_ref`. Absent: return `needs-input` naming the finding, not the fix.
3. Check each eligible finding against the current head. One that no longer holds is diverted as
   no longer relevant, with the commit that changed it.
4. Record a cause for each finding that holds, in one phrase or `isolated`, and search the
   repository for other locations with the same cause, marked inside or outside the change (the
   verdict table: [review response](../../references/review-response/REFERENCE.md)). A finding the
   delta pass reopened is applied like any other; mark its cause as reopened where the earlier
   cycle's table holds it. A human reviewer's comments follow the human-review rule instead: a cause
   other than `isolated` that an earlier round's table holds is not applied, and goes to the human
   as a design decision with both tables.
5. Merge the findings that share a cause and order the causes. Where two would write the same file
   or symbol, serialize them.
6. For each cause: state the one intended change and apply it at every location inside code the
   change under review adds or modifies, and nothing else. A finding's authorization covers those
   locations and none outside the change. Locations outside it are listed in the cycle result for
   the human and are not edited; listing them does not block the run. An adjacent improvement noticed while applying is reported
   under a noticed-but-not-touching heading, never applied.
7. Run the affected tests and checks for each finding the change answers, producing one
   [`schemas/verification.schema.json`](../../schemas/verification.schema.json) receipt per finding, bound to the new revision. The receipt's
   `edited_locations` lists every location the change edited for that finding's cause, and its
   checks cover them.
8. If a receipt fails, revert that change and re-report its findings with the failure as
   evidence. An unverified fix is not finished, and the tree is not left red.
9. Hand each finding to an independent seat for closure. The applier does not close its own work.
10. Return the cycle result: the table, what was applied, what was reverted, what remains open,
    the locations outside the change, and the receipts.

## Hard gates

Gate: a `smell` is never handed to an automatic fixer. Under-specified work is sharpened,
diagnosed or escalated, and is not guessed at by a second implementer.

Gate: only independent verification evidence, plus a policy rule saying that evidence is
sufficient for this finding, closes it. Reviewer confidence, classifier output, the implementer's
statement that the fix landed, a green run against a different revision, and agreement between
two seats each fail to close it (ruling `closure-requires-independent-verification`).

Gate: a divert — declining to apply an accepted finding — cites which of the four reasons applies
and the specific evidence for it: the finding does not hold, it is no longer relevant, applying
it would make the code worse, or it buys nothing real. A verdict without its evidence class is
not a divert.

Gate: reversing a behavior that a concrete artifact shows was a considered choice requires both
halves of the guard — an artifact proving intent, such as a comment, a test asserting the
behavior or a recorded rationale, *and* a question competent engineers could reasonably answer
differently. "The code currently does X" is not an artifact. With both halves present, escalate;
with one, apply.

Gate: the cause sets the scope, inside the change. One change per cause reaches every location in
code the change under review adds or modifies and no location outside it. `isolated` is an allowed
cause: a shared one is recorded only where one change would repair every finding that names it. An
edit at a location no receipt's `edited_locations` lists is unverified and is reverted.

Gate: at most two fix-and-verify cycles follow the first pass. The third stops with an explicit
blocked-or-replan decision and the open findings attached (ruling `two-fix-cycles-then-stop`). A
cause other than `isolated` that both cycles reopened is named there as the design question; a
cause reopened once is fixed in the second cycle, not escalated. These are cycles inside a review
run; a human reviewer's second round on the same cause stops at step 4.

Gate: apart from the stops in steps 2 and 4 and the reversal guard above, exactly four conditions justify blocking on a human rather than recording a ruling and
continuing — an irreversible or destructive operation, a security-sensitive action, a side effect
outside the isolated workspace, or a plan broken enough that every path forward is a guess.
Everything else gets a recorded ruling; a stall is not a safe default.

| The thought | Why it is wrong | Do this instead |
|---|---|---|
| "The finding is vague, but the intent is obvious and the fix is one line." | A `smell` is under-specified by definition; obviousness to the applier is exactly the confidence the grade exists to distrust. | Sharpen the finding to `sketch` or `patch`, or route it to diagnosis. Do not apply it. |
| "This finding is clearly actionable and the tree is clean, so applying it is authorized." | Actionability, a clean tree, the `autofix_class` value and a later workflow's existence are each named as signals that do *not* confer authorization. | Check for an explicit request or a validated grant. Absent both, return `needs-input`. |
| "I applied the fix and read the diff; it is correct." | Reading the patch is the author's confidence, not a receipt, and an author may never close their own finding (ruling `closure-requires-independent-verification`). | Produce the receipt, then hand closure to an independent seat. |
| "Tests fail after the fix, but they were already flaky; keep the fix and move on." | An unverified fix is not finished, and leaving the tree red hides which change broke it. | Revert that fix and re-report it as a finding with the failing output as evidence. |
| "Two seats agreed this is a nit, so I can raise the severity / lower the specificity to make it applyable." | Synthesis may deduplicate, conservatively downgrade specification quality and conservatively raise difficulty. It may never make a ticket easier, more specified or more authorized, and never raises a nit's severity on agreement ([`policies/review.yaml`](../../policies/review.yaml) `synthesis`). | Keep the originating seat's grade. A grade only ever moves in the harder direction. |
| "Each finding names one line; fix each line and close them one by one." | A reviewer flags one occurrence, and a patch at that line leaves every sibling for the next cycle. | Record the cause, search for its other locations, and make one change for it inside the change under review. |
| "The third cycle would finish it; we are close." | Repeated failure is a signal about the plan, not an invitation to another loop (ruling `two-fix-cycles-then-stop`). | Stop at two, return `cap-reached` with the open findings and their evidence, and take the blocked-or-replan decision. |
| "The reviewer for this cycle should start clean so it is not biased by the old finding." | Fresh means independent of the author, not ignorant of prior findings; resetting every closure check to amnesia is forbidden (ruling `reviewer-continuity-not-amnesia`). | Hand the seat the prior-finding packet with the fingerprint, evidence and disposition, plus the new revision. |

## Outputs

The cause table: each finding with its cause and other locations, and the locations outside the
change that were listed and not edited. An updated [`schemas/finding.schema.json`](../../schemas/finding.schema.json) record per finding: `status`, the applied change,
`closure_receipt` with `independent: true` when an independent seat closed it, and
`novelty_evidence` for anything re-reported. One [`schemas/verification.schema.json`](../../schemas/verification.schema.json) receipt per
applied finding, listing the locations edited for its cause. A `common#/$defs/escalation` when the run blocks — need, options, tried,
default, charter rule, blocked finding id — in the same shape every phase operation escalates
with. Recorded rulings and lessons are published through the knowledgebase adapter's
`recordDecision` and `proposeLesson`, never to a path in the working repository (ruling
`central-kb-owns-project-artifacts`).

## Side effects

`workspace-write`, `process-exec`, `artifact-write`, `kb-draft`. No remote side effects: this
protocol does not commit, push, comment or resolve threads.

## Stop conditions

- `complete`: every eligible finding was applied and verified, or reverted and re-reported, and
  nothing eligible remains in the queue.
- `needs-input`: a finding lacks `authorization_ref`, a settled-decision reversal cleared both
  halves of the guard, a human reviewer raised the same cause in a second round, or one of the four
  hard-stop conditions was reached.
- `cap-reached`: the second fix cycle finished with findings still open. Returns the cap object,
  the open findings and their evidence, and any cause both cycles reopened.
- `failed`: the verification command cannot run, so no receipt can bind.
- `cancelled`: the runner cancelled the run.

## Limits

- Fix cycles: 2 (gate, [`policies/limits.yaml`](../../policies/limits.yaml) `fix_cycles`).
- Hard-stop conditions: 4 (gate). Everything else is a recorded ruling.
- Divert reasons: 4 (gate), each requiring its own evidence class.
- Changes per cause: 1 (gate).
- Findings per verification receipt: one (gate). A receipt covering several findings cannot
  close any of them.
