#!/bin/sh
# FM-M4-TRIAL-1205 synthetic check for the fixed readout. Builds a synthetic ledger set
# (invented data only; no fleet data is read), normalizes it with normalize.ts, runs
# readout.sql, and asserts the exact figures record-v1.md's "Synthetic validation"
# section reports. Exercises: both arms, a duplicate decision row and a duplicate merge
# row (deduplication), an unanswered human ask (wait truncation at the window end), a
# zero-merge host (NULL rates, host still listed), a host with no ledger export at all
# (zero events, still listed), an arm-mismatch row, an unknown-machine row, a
# pre-window row (outside_window), a council decision, an unattended-policy decision,
# and an owner overturn via reopen. A split fixture separates two council hours from one
# human-wait hour, and ZFlow stays pending when M4 Main lacks a required seat. regressions.ts
# also checks machine-local IDs, fractional UTC bounds, settled decision membership, boundary-state
# counts, negative-latency exclusions, unrounded arm wait sums, duplicate options, omitted exports,
# fixed-roster path-free inventory, route semantics, arbitrary fractional precision, consistent answer states, read failures, escaped diagnostics
# and malformed event schemas.
#
# Usage: sh research/trials/fm-m4-trial-1205/check.sh
# Requires: bun, sqlite3, git and shasum on PATH. Exits 0 with PASS lines when every figure matches.

set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/ledgers"


# M4 Max: an ask re-written with its answer (duplicate decision row), an unanswered
# ask at the bound, a council decision, an unattended-policy decision, one merge, one
# revert, one owner overturn of the council decision.
cat > "$TMP/ledgers/m4-max.jsonl" <<'EOF'
{"event":"decision","decision_id":"m4max-d1","ts":"2026-12-06T10:00:00Z","machine":"M4 Max","arm":"treatment","asked_at":"2026-12-06T10:00:00Z","answered_at":null,"chooser":"human","kind":"deploy-timing","question":"Ship Friday or Monday?","options":["ship-friday","ship-monday"],"recommended":"ship-friday","answer":null,"picked_recommended":null,"free_text":"asked of owner"}
{"event":"decision","decision_id":"m4max-d1","ts":"2026-12-06T12:05:00Z","machine":"M4 Max","arm":"treatment","asked_at":"2026-12-06T10:00:00Z","answered_at":"2026-12-06T12:00:00Z","chooser":"human","kind":"deploy-timing","question":"Ship Friday or Monday?","options":["ship-friday","ship-monday"],"recommended":"ship-friday","answer":"ship-friday","picked_recommended":true,"free_text":"owner answered; re-write of the ask-time row"}
{"event":"decision","decision_id":"m4max-d2","ts":"2026-12-12T20:00:00Z","machine":"M4 Max","arm":"treatment","asked_at":"2026-12-12T20:00:00Z","answered_at":null,"chooser":"human","kind":"rollout-order","question":"Which region first?","options":["eu","us"],"recommended":"eu","answer":null,"picked_recommended":null,"free_text":"still unanswered at the readout bound"}
{"event":"decision","decision_id":"m4max-c1","ts":"2026-12-07T09:20:00Z","machine":"M4 Max","arm":"treatment","asked_at":"2026-12-07T09:00:00Z","answered_at":"2026-12-07T09:20:00Z","chooser":"council","kind":"api-naming","question":"Retry header name?","options":["x-retry-after","retry-after"],"recommended":"retry-after","answer":"retry-after","picked_recommended":true,"free_text":"unanimous, no veto"}
{"event":"decision","decision_id":"m4max-u1","ts":"2026-12-08T08:02:00Z","machine":"M4 Max","arm":"treatment","asked_at":"2026-12-08T08:00:00Z","answered_at":"2026-12-08T08:02:00Z","chooser":"unattended-policy","kind":"test-command","question":"Bun or vitest for the new file?","options":["bun","vitest"],"recommended":"bun","answer":"bun","picked_recommended":true,"free_text":"standing policy"}
{"event":"pr_merged","ts":"2026-12-08T15:01:00Z","machine":"M4 Max","arm":"treatment","repo":"acme/api","number":101,"merged_at":"2026-12-08T15:00:00Z"}
{"event":"revert","revert_id":"m4max-r1","ts":"2026-12-09T11:01:00Z","machine":"M4 Max","arm":"treatment","repo":"acme/api","number":102,"reverted_at":"2026-12-09T11:00:00Z","reverts_pr_id":"acme/api#101","free_text":"regression in 101"}
{"event":"reopen","reopen_id":"m4max-o1","ts":"2026-12-09T14:00:00Z","machine":"M4 Max","arm":"treatment","reopens_decision_id":"m4max-c1","asked_at":"2026-12-09T14:00:00Z","answered_at":"2026-12-09T14:30:00Z","chooser":"human","changed_outcome":true,"free_text":"owner overturned council decision c1"}
EOF

# M4 Pro: one council decision and one split with two council hours followed by one human hour.
cat > "$TMP/ledgers/m4-pro.jsonl" <<'EOF'
{"event":"decision","decision_id":"m4pro-c1","ts":"2026-12-10T10:00:00Z","machine":"M4 Pro","arm":"treatment","asked_at":"2026-12-10T09:40:00Z","answered_at":"2026-12-10T10:00:00Z","chooser":"council","kind":"schema-choice","question":"Inline or sidecar?","options":["inline","sidecar"],"recommended":"sidecar","answer":"sidecar","picked_recommended":true,"free_text":"unanimous, no veto"}
{"event":"decision","decision_id":"m4pro-d1","ts":"2026-12-10T13:00:00Z","machine":"M4 Pro","arm":"treatment","asked_at":"2026-12-10T11:00:00Z","council_asked_at":"2026-12-10T09:00:00Z","answered_at":"2026-12-10T12:00:00Z","chooser":"human","kind":"db-migration","question":"Expand or migrate?","options":["expand","migrate"],"recommended":"expand","answer":"expand","picked_recommended":true,"council_outcome":"split","free_text":"two council hours, then one hour waiting for the owner"}
EOF

# ZFlow: one question pending on an unavailable M4 Main seat, one merged PR, and one
# row whose arm contradicts the roster (drops from measures, surfaces in integrity).
cat > "$TMP/ledgers/zflow.jsonl" <<'EOF'
{"event":"decision","decision_id":"zflow-d1","ts":"2026-12-11T08:00:00Z","machine":"ZFlow","arm":"treatment","asked_at":"2026-12-11T08:00:00Z","answered_at":null,"chooser":"council","kind":"port-order","question":"8080 or 3000?","options":["8080","3000"],"recommended":"3000","answer":null,"picked_recommended":null,"council_outcome":"seat-unavailable","free_text":"forwarded to M4 Main; required seat unavailable and question still pending"}
{"event":"decision","decision_id":"zflow-d2","ts":"2026-12-10T10:00:00Z","machine":"ZFlow","arm":"control","asked_at":"2026-12-10T10:00:00Z","answered_at":"2026-12-10T11:00:00Z","chooser":"human","kind":"mislabelled","question":"Row with the wrong arm?","options":["a","b"],"recommended":"a","answer":"a","picked_recommended":true,"free_text":"arm contradicts the roster; integrity only"}
{"event":"pr_merged","ts":"2026-12-11T16:01:00Z","machine":"ZFlow","arm":"treatment","repo":"zflow/ui","number":7,"merged_at":"2026-12-11T16:00:00Z"}
EOF

# Beelink: two human asks, one merge logged twice (duplicate merge row), and one row
# from a machine that is not enrolled (integrity only).
cat > "$TMP/ledgers/beelink.jsonl" <<'EOF'
{"event":"decision","decision_id":"beelink-d1","ts":"2026-12-06T17:00:00Z","machine":"Beelink","arm":"control","asked_at":"2026-12-06T14:00:00Z","answered_at":"2026-12-06T17:00:00Z","chooser":"human","kind":"flavor","question":"Ubuntu or Debian?","options":["ubuntu","debian"],"recommended":"debian","answer":"ubuntu","picked_recommended":false,"free_text":"owner pick"}
{"event":"decision","decision_id":"beelink-d2","ts":"2026-12-09T15:00:00Z","machine":"Beelink","arm":"control","asked_at":"2026-12-09T10:00:00Z","answered_at":"2026-12-09T15:00:00Z","chooser":"human","kind":"kernel-pin","question":"Pin 6.8 or 6.11?","options":["6.8","6.11"],"recommended":"6.8","answer":"6.8","picked_recommended":true,"free_text":"owner pick"}
{"event":"pr_merged","ts":"2026-12-07T09:01:00Z","machine":"Beelink","arm":"control","repo":"acme/api","number":55,"merged_at":"2026-12-07T09:00:00Z"}
{"event":"pr_merged","ts":"2026-12-07T09:05:00Z","machine":"Beelink","arm":"control","repo":"acme/api","number":55,"merged_at":"2026-12-07T09:00:00Z"}
{"event":"decision","decision_id":"rogue-d1","ts":"2026-12-10T12:00:00Z","machine":"Rogue Host","arm":"treatment","asked_at":"2026-12-10T12:00:00Z","answered_at":"2026-12-10T13:00:00Z","chooser":"human","kind":"unknown-host","question":"Who am I?","options":["a"],"recommended":"a","answer":"a","picked_recommended":true,"free_text":"machine not in the roster"}
EOF

# M3 Max: one valid ask and one ask from before the window (integrity only); no merges.
cat > "$TMP/ledgers/m3-max.jsonl" <<'EOF'
{"event":"decision","decision_id":"m3max-d1","ts":"2026-12-07T16:00:00Z","machine":"M3 Max","arm":"control","asked_at":"2026-12-07T12:00:00Z","answered_at":"2026-12-07T16:00:00Z","chooser":"human","kind":"branch-name","question":"dash or underscore?","options":["dash","underscore"],"recommended":"dash","answer":"dash","picked_recommended":true,"free_text":"owner pick"}
{"event":"decision","decision_id":"m3max-d0","ts":"2026-12-06T07:00:00Z","machine":"M3 Max","arm":"control","asked_at":"2026-12-05T23:00:00Z","answered_at":"2026-12-06T07:00:00Z","chooser":"human","kind":"pre-trial","question":"Asked before the window?","options":["a","b"],"recommended":"a","answer":"a","picked_recommended":true,"free_text":"asked_at before trial start"}
EOF

# Mac Studio: no --ledger argument; the fixed roster retains it with present = 0.

echo "== measurement revision =="
git rev-parse HEAD
git status --short -- "$ROOT"
shasum -a 256 "$ROOT/normalize.ts" "$ROOT/adapt.ts" "$ROOT/readout.sql" "$ROOT/check.sh" "$ROOT/regressions.ts"
echo "== normalize =="
bun "$ROOT/normalize.ts" --db "$TMP/trial.db" \
  --ledger "M4 Max=$TMP/ledgers/m4-max.jsonl" \
  --ledger "M4 Pro=$TMP/ledgers/m4-pro.jsonl" \
  --ledger "ZFlow=$TMP/ledgers/zflow.jsonl" \
  --ledger "Beelink=$TMP/ledgers/beelink.jsonl" \
  --ledger "M3 Max=$TMP/ledgers/m3-max.jsonl"

echo "== readout =="
CSV=$(sqlite3 -header -csv "$TMP/trial.db" < "$ROOT/readout.sql")
printf '%s\n' "$CSV"
echo "== assertions =="

failures=0
check() {
  if [ "$2" = "$3" ]; then
    echo "PASS: $1 = $3"
  else
    echo "FAIL: $1 expected [$3], got [$2]"
    failures=$((failures + 1))
  fi
}

host_row() {
  printf '%s\n' "$CSV" | awk -F',' -v m="$1" '
    BEGIN { OFS = "," }
    { for (i = 1; i <= NF; i++) gsub(/"/, "", $i) }
    /^machine,arm,/ { state = "host"; next }
    /^arm,merged_prs,/ { state = "rollup"; next }
    /^duplicate_decision_rows,/ { state = "integrity"; next }
    /^machine,rows_imported,/ { state = "exports"; next }
    state == "host" && $1 == m { print; exit }'
}
rollup_row() {
  printf '%s\n' "$CSV" | awk -F',' -v a="$1" '
    BEGIN { OFS = "," }
    { for (i = 1; i <= NF; i++) gsub(/"/, "", $i) }
    /^machine,arm,/ { state = "host"; next }
    /^arm,merged_prs,/ { state = "rollup"; next }
    /^duplicate_decision_rows,/ { state = "integrity"; next }
    /^machine,rows_imported,/ { state = "exports"; next }
    state == "rollup" && $1 == a { print; exit }'
}
integrity_row() {
  printf '%s\n' "$CSV" | awk -F',' '
    BEGIN { OFS = "," }
    { for (i = 1; i <= NF; i++) gsub(/"/, "", $i) }
    /^machine,arm,/ { state = "host"; next }
    /^arm,merged_prs,/ { state = "rollup"; next }
    /^duplicate_decision_rows,/ { state = "integrity"; next }
    /^machine,rows_imported,/ { state = "exports"; next }
    state == "integrity" { print; exit }'
}
exports_row() {
  printf '%s\n' "$CSV" | awk -F',' -v m="$1" '
    BEGIN { OFS = "," }
    { for (i = 1; i <= NF; i++) gsub(/"/, "", $i) }
    /^machine,arm,/ { state = "host"; next }
    /^arm,merged_prs,/ { state = "rollup"; next }
    /^duplicate_decision_rows,/ { state = "integrity"; next }
    /^machine,rows_imported,/ { state = "exports"; next }
    state == "exports" && $1 == m { print $1 "," $3; exit }'
}

# Per-host rows: machine,arm,merged_prs,human_asks,asks_per_merged_pr,human_wait_hours,
# wait_hours_per_merged_pr,reverts,reverts_per_merged_pr,owner_overturns,
# overturns_per_merged_pr,council_decisions,unresolved_asks_at_bound.
# Wait arithmetic: M4 Max = 2h answered + 10h truncated at the bound; M4 Pro = 1h
# after escalation (its two earlier council hours are excluded); ZFlow = pending, no human wait;
# Beelink = 3h + 5h; M3 Max = 4h; Mac Studio = none.
check "M4 Max row" "$(host_row 'M4 Max')" 'M4 Max,treatment,1,2,2.0,12.0,12.0,1,1.0,1,1.0,1,1'
check "M4 Pro row" "$(host_row 'M4 Pro')" 'M4 Pro,treatment,0,1,,1.0,,0,,0,,1,0'
check "ZFlow row" "$(host_row 'ZFlow')" 'ZFlow,treatment,1,0,0.0,0.0,0.0,0,0.0,0,0.0,0,0'
check "Beelink row" "$(host_row 'Beelink')" 'Beelink,control,1,2,2.0,8.0,8.0,0,0.0,0,0.0,0,0'
check "M3 Max row" "$(host_row 'M3 Max')" 'M3 Max,control,0,1,,4.0,,0,,0,,0,0'
check "Mac Studio row" "$(host_row 'Mac Studio')" 'Mac Studio,control,0,0,,0.0,,0,,0,,0,0'

# Arm rollups: pooled rates over summed denominators.
check "treatment rollup" "$(rollup_row 'treatment')" 'treatment,2,3,1.5,13.0,6.5,1,0.5,1,0.5,2,1'
check "control rollup" "$(rollup_row 'control')" 'control,1,3,3.0,12.0,12.0,0,0.0,0,0.0,0,0'

# Integrity: one duplicate decision row, one duplicate merge row, one arm-mismatch
# row, one unknown-machine row, one pre-window row, nothing malformed or unresolved
# beyond the ask the per-host block already reports.
check "integrity row" "$(integrity_row)" '1,1,0,0,1,1,1,0,0,0'

# Exports: Mac Studio was enrolled but its --ledger argument was omitted.
check "Mac Studio export present" "$(exports_row 'Mac Studio')" 'Mac Studio,0'

if [ "$failures" -gt 0 ]; then
  echo "check: $failures assertion(s) failed"
  exit 1
fi
bun "$ROOT/regressions.ts" "$TMP"
echo "check: all assertions passed"
