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
  out=$(TMPDIR=$(mktemp -d) bun test --timeout=60000 "$@" 2>&1 | grep -aE "^ *[0-9]+ fail")
  echo "$name: ${out:- no failure count (compile error?)}"
  cp "$backup" "$file"
}
W=tests/learn/judge-work.test.ts
run M1-no-request-hold src/learn/core/executor.ts 's/hold !== null &&\s+policy\.requestHoldHours > 0 &&\s+work\.takeProbe/false \&\& work.takeProbe/' $W
run M2-no-fence-check src/learn/core/work-store.ts 's/if \(row\.fence !== null && !this\.fenceCurrent\(row\.fingerprint, row\.fence\)\) return null;//' $W
run M3-stage-fail-as-noop src/learn/core/ledger.ts 's/return \{ kind: "failed", stage: "stage", reason: firstLine\(added\) \}/return { kind: "no_change", head: null, verified_by: "index-clean" }/' $W
run M4-reuse-ignores-generation src/learn/core/work-store.ts 's/AND revoked = 0 AND rollback_generation = \?4/AND ?4 = ?4/' $W
run M5-reuse-ignores-independence src/learn/core/work-store.ts 's/if \(independence !== "shared"\) return null;//; s/AND independence = .shared. AND/AND/' $W
run M6-suppression-moves-retry src/learn/core/work-store.ts 's/UPDATE holds SET suppressed = suppressed \+ 1, last_suppressed_at = \?2 WHERE/UPDATE holds SET suppressed = suppressed + 1, last_suppressed_at = ?2, next_retry_at = ?2 + 1, failed_at = ?2 WHERE/' $W
run M7-claim-ignores-live-owner src/learn/core/work-store.ts 's/if \(current\.deadline > now && !ownerGone\(current\)\) return \{ kind: "held", claim: current \};//' $W
# M8 names one thing: a legacy caller's reply left pending. The `migrated` reuse gate beside it is not
# mutated: an unmigrated caller carries no ledger HEAD, and reuse needs one, so deleting it alone is an
# equivalent mutant (review item 38, finding 9).
run M8-legacy-reply-left-pending src/learn/core/executor.ts 's/if \(!migrated\) guarded\(\(w\) => w\.markReturned\(requestId\), undefined\);//' $W
run M9-nightly-schema-gate-off src/learn/memory/consolidate.ts 's/if \(!hasLists\(reply, \["lessons", "review_events"\]\)\)/if (false)/' tests/learn/memory-consolidate.test.ts
run M10-weekly-null-is-ok src/learn/memory/deep.ts 's/if \(reply === null\) judgeFailure = "no judge output";/if (reply === null) judgeFailure = null;/' tests/learn/memory-deep.test.ts
run M11-weekly-no-backoff src/learn/memory/tick.ts 's/ && backoffElapsed\(input\.state, "weekly", now\)//' tests/learn/memory-deep.test.ts
run M12-one-trailer-per-commit src/learn/core/ledger.ts 's/\[applyId, \.\.\.also\]/[applyId]/' tests/learn/review-maintain.test.ts
run M13-reconcile-off src/learn/core/executor.ts 's/const pending = guarded\(\(db\) => db\.unapplied\(ledger\.dir\), \[\]\);/const pending = guarded((db) => db.unapplied("none"), []);/' tests/learn/judge-work.test.ts
run M14-rollback-keeps-unapplied src/learn/core/work-store.ts 's/UPDATE requests SET state = .superseded., next_retry_at = NULL, dependency = NULL(\r?\n)/UPDATE requests SET state = state$1/' tests/learn/judge-work.test.ts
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
run M22-recorded-arm-ignored src/learn/memory/holdout.ts 's/if \(recorded !== undefined\) return assigned\(recorded\.arm\);//' $C
run M23-task-not-unit src/learn/memory/holdout.ts 's/const basis = task !== "" \? "task" : session !== "" \? "session" : null;/const basis = session !== "" ? "session" : null;/' $C
run M24-pending-counted-missing src/learn/cohort.ts 's/else if \(outcome\.status === "pending"\) arm\.censored \+= 1;/else if (outcome.status === "pending") arm.missing += 1;/' $C
run M25-unassigned-dropped src/learn/cohort.ts 's/if \(!firstOf\.has\(row\.unit\)\) unassigned \+= 1;//' $C
run M26-pending-alert-off src/learn/memory/health.ts 's/return config\.pendingAlertHours \* HOUR_MS;/return 0;/' $H
run M27-unsettled-alert-off src/learn/memory/health.ts 's/if \(work !== null && work\.unsettled_applications > 0\)/if (false)/' $H
run M28-cut-marker-removed src/learn/memory/capped-block.ts 's/\$\{LESSON_CUT_MARKER\} \[/ [/' tests/learn/capped-block.test.ts
run M29-dropped-guardrail-silent src/learn/hooks.ts 's/if \(fit\.guardrailsDropped > 0\)/if (false)/' tests/learn/hook-e2e.test.ts
run M30-tempfail-not-quota src/learn/core/policy.ts 's/if \(facts\.code === EX_TEMPFAIL \|\| QUOTA\.test\(text\)\) return "quota";/if (QUOTA.test(text)) return "quota";/' tests/learn/binding-fixtures.test.ts
# Review item 38: one mutation per finding's guard. R is the review regression file.
R=tests/learn/judge-review-regressions.test.ts
run M31-accept-superseded src/learn/core/work-store.ts 's/if \(this\.closed\(row\.logical_request_id\)\) return null;//' $W
run M32-apply-ignores-revocation src/learn/core/work-store.ts 's/if \(result\.revoked !== 0 \|\| result\.rollback_generation !== this\.generation\(result\.ledger_scope\)\)/if (false)/' $W
run M33-failed-commit-keeps-effects src/learn/core/executor.ts 's/\{ \.\.\.receipt, reason: `\$\{receipt\.reason\}; \$\{rollBack\(ledger\)\}` \}/receipt/' $W $R
run M34-reconcile-keeps-lost-effects src/learn/core/executor.ts 's/earliest\.pre_head === head && ledger\.restore\(earliest\.pre_tree\)/earliest.pre_head === head/' $W
run M35-legacy-ignores-enforce-claim src/learn/core/executor.ts 's/if \(owned !== null\) return deferred\("coalesced", "claim", owned\.deadline, null\);//' $W
run M36-reuse-ignores-head src/learn/core/work-store.ts 's/ AND pre_head = \?5/ AND ?5 = ?5/' $W
run M37-short-claim-deadline src/learn/core/executor.ts 's/const chainMs = bindings\.length \* 2 \* config\.judgeTimeoutMs \+ CLAIM_MARGIN_MS;/const chainMs = CLAIM_MARGIN_MS;/' $W
run M38-binding-dependency-dropped src/learn/core/executor.ts 's/const dependency = bindingCause\(cause\) \? BINDING_DEPENDENCY : null;/const dependency = null;/' $W
run M39-shadow-never-reuses src/learn/core/executor.ts 's/would = "reused";//' $W
run M40-apply-ignores-moved-ledger src/learn/core/executor.ts 's/if \(ledger\.head\(\) !== acceptedHead\) return "ledger moved since acceptance";//' $W
run M41-reuse-accept-ignores-head src/learn/core/executor.ts 's/row\.pre_head === null \|\| row\.pre_head !== head/row.pre_head === "never"/' $W
run M42-unwritten-assignment-in-cohort src/learn/memory/holdout.ts 's/    \} catch \{\n      return unrecorded;/    } catch {\n      return assigned(drawn.arm);/' $C
run M43-malformed-usage-dropped src/learn/core/usage.ts 's/\.map\(\(\[model, usage\]\) => \{/.flatMap(([model, usage]) => {/; s/return fields === null \? unreadable\(model\) : fromCamel\(model, fields\);/return fields === null ? [] : [fromCamel(model, fields)];/' $R
run M44-capped-guardrails-unreported src/learn/memory/capped-block.ts 's/const capped = pieces\.guardrailsCapped \?\? 0;/const capped = 0;/' $R
