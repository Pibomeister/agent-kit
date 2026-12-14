#!/bin/bash
# Mutation controls for the judge-efficiency mission (research/reports/judge-efficiency/).
# Each line applies one perl substitution to a source file, runs the named tests, prints the failure
# count, and restores the file. A mutation the tests do not catch prints " 0 fail" or no count; one
# that no longer matches the source prints "MUTATION DID NOT APPLY". Run from a disposable copy of
# the tree, never from a working tree with uncommitted changes:
#   git archive <sha> | tar -x -C "$dir" && cp -r .donors "$dir"/ && ln -s "$PWD/node_modules" "$dir"/
#   bash research/probes/judge-efficiency-mutations.sh "$dir"
set -u
cd "${1:?usage: judge-efficiency-mutations.sh <disposable tree>}" || exit 2
backup=$(mktemp)
run() {
  name="$1"; file="$2"; expr="$3"; shift 3
  cp "$file" "$backup"
  perl -0pi -e "$expr" "$file"
  if cmp -s "$file" "$backup"; then echo "$name: MUTATION DID NOT APPLY"; return; fi
  out=$(TMPDIR=$(mktemp -d) bun test --timeout=60000 "$@" 2>&1 | grep -E "^ *[0-9]+ fail")
  echo "$name: ${out:- no failure count (compile error?)}"
  cp "$backup" "$file"
}
W=tests/learn/judge-work.test.ts
run M1-no-request-hold src/learn/core/executor.ts 's/if \(hold !== null && policy\.requestHoldHours > 0 && work\.takeProbe/if (false \&\& hold !== null \&\& policy.requestHoldHours > 0 \&\& work.takeProbe/' $W
run M2-no-fence-check src/learn/core/work-store.ts 's/if \(row\.fence !== null && !this\.fenceCurrent\(row\.fingerprint, row\.fence\)\) return null;//' $W
run M3-stage-fail-as-noop src/learn/core/ledger.ts 's/return \{ kind: "failed", stage: "stage", reason: firstLine\(staged\) \}/return { kind: "no_change", head: null, verified_by: "index-clean" }/' $W
run M4-reuse-ignores-generation src/learn/core/work-store.ts 's/AND revoked = 0 AND rollback_generation = \?4/AND ?4 = ?4/' $W
run M5-reuse-ignores-independence src/learn/core/work-store.ts 's/if \(independence !== "shared"\) return null;//; s/AND independence = .shared. AND/AND/' $W
run M6-suppression-moves-retry src/learn/core/work-store.ts 's/UPDATE holds SET suppressed = suppressed \+ 1, last_suppressed_at = \?2 WHERE/UPDATE holds SET suppressed = suppressed + 1, last_suppressed_at = ?2, next_retry_at = ?2 + 1, failed_at = ?2 WHERE/' $W
run M7-claim-ignores-live-owner src/learn/core/work-store.ts 's/if \(current\.deadline > now && !ownerGone\(current\)\) return \{ kind: "held", claim: current \};//' $W
run M8-legacy-returned-cached src/learn/core/executor.ts 's/if \(migrated && policy\.reuseRoles\.has/if (policy.reuseRoles.has/; s/if \(!migrated\) guarded\(\(store\) => store\.markReturned\(requestId\), undefined\);//' $W
run M9-nightly-schema-gate-off src/learn/memory/consolidate.ts 's/if \(!hasLists\(reply, \["lessons", "review_events"\]\)\)/if (false)/' tests/learn/memory-consolidate.test.ts
run M10-weekly-null-is-ok src/learn/memory/deep.ts 's/if \(reply === null\) judgeFailure = "no judge output";/if (reply === null) judgeFailure = null;/' tests/learn/memory-deep.test.ts
run M11-weekly-no-backoff src/learn/memory/tick.ts 's/ && backoffElapsed\(input\.state, "weekly", now\)//' tests/learn/memory-deep.test.ts
run M12-one-trailer-per-commit src/learn/core/ledger.ts 's/\[applyId, \.\.\.also\]/[applyId]/' tests/learn/review-maintain.test.ts
run M13-reconcile-off src/learn/core/executor.ts 's/const pending = guarded\(\(db\) => db\.unapplied\(ledger\.dir\), \[\]\);/const pending = guarded((db) => db.unapplied("none"), []);/' tests/learn/judge-work.test.ts
run M14-rollback-keeps-unapplied src/learn/core/work-store.ts 's/UPDATE requests SET state = .superseded., next_retry_at = NULL, dependency = NULL\n/UPDATE requests SET state = state\n/' tests/learn/judge-work.test.ts
run M15-cli-rollback-no-revoke src/learn/memory/cli.ts 's/workOf\(ctx\)\.revoke\(ledger\.dir\);/void 0;/' tests/learn/memory-cli.test.ts
run M16-discover-schema-as-failure src/learn/skills/learn.ts 's/if \(judgment\.reply !== null\) \{/if (false) {/' tests/learn/skills-learn.test.ts
T=tests/learn/work-report.test.ts
run M17-unknown-usage-as-zero src/learn/core/usage.ts 's/if \(amounts\.length === 0 \|\| amounts\.some\(\(amount\) => amount\.state !== "known"\)\) \{/if (false) {/' $T
run M18-process-is-one-provider-request src/learn/work-report.ts 's/const providerKnown = usages\.filter\(\(usage\) => usage\.provider_requests !== null\);/const providerKnown = usages;/' $T
run M19-replay-ignores-eligibility src/learn/work-report.ts 's/if \(options\?\.eligible !== undefined && !options\.eligible\(index, descriptor\)\) continue;//' $T
run M20-held-success-counted-as-reply src/learn/work-report.ts 's/else if \(chain\.attempts\.some\(\(attempt\) => attempt\.outcome === "ok"\)\) forgone \+= 1;/else if (chain.attempts.some((attempt) => attempt.outcome === "ok")) replies += 1;/' $T
run M21-export-keeps-text src/learn/work-report.ts 's/hint: retryHint\(text\),/hint: text,/' $T
C=tests/learn/cohort.test.ts
H=tests/learn/learn-health.test.ts
run M22-recorded-arm-ignored src/learn/memory/holdout.ts 's/const arm = recorded\?\.arm \?\? drawn\.arm;/const arm = drawn.arm;/' $C
run M23-task-not-unit src/learn/memory/holdout.ts 's/const basis = task !== "" \? "task" : session !== "" \? "session" : null;/const basis = session !== "" ? "session" : null;/' $C
run M24-pending-counted-missing src/learn/cohort.ts 's/else if \(outcome\.status === "pending"\) arm\.censored \+= 1;/else if (outcome.status === "pending") arm.missing += 1;/' $C
run M25-unassigned-dropped src/learn/cohort.ts 's/if \(!firstOf\.has\(row\.unit\)\) unassigned \+= 1;//' $C
run M26-pending-alert-off src/learn/memory/health.ts 's/return config\.pendingAlertHours \* HOUR_MS;/return 0;/' $H
run M27-unsettled-alert-off src/learn/memory/health.ts 's/if \(work !== null && work\.unsettled_applications > 0\)/if (false)/' $H
run M28-cut-marker-removed src/learn/memory/capped-block.ts 's/\$\{LESSON_CUT_MARKER\} \[/ [/' tests/learn/capped-block.test.ts
run M29-dropped-guardrail-silent src/learn/hooks.ts 's/if \(fit\.guardrailsDropped > 0\)/if (false)/' tests/learn/hook-e2e.test.ts
run M30-tempfail-not-quota src/learn/core/policy.ts 's/if \(facts\.code === EX_TEMPFAIL \|\| QUOTA\.test\(text\)\) return "quota";/if (QUOTA.test(text)) return "quota";/' tests/learn/binding-fixtures.test.ts
