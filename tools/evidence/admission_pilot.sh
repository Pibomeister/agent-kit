#!/bin/sh
# Run from the AgentKit source root with Bun, Node, Git and Python on PATH.
set -eu
if [ "$#" -ne 1 ]; then
  printf '%s\n' 'usage: sh tools/evidence/admission_pilot.sh <new-output-directory>' >&2
  exit 2
fi
if [ "$(uname -s)" != Linux ] || [ "$(id -u)" -ne 0 ] || [ "${SUDO_UID:-}" != 65534 ] ||
   [ -z "${AK_TEST_PROTECTED_WORKER_PID:-}" ]; then
  printf '%s\n' 'Protected fixture pilot requires a Linux supervisor and a live UID 65534 worker fixture. See docs/evidence-readiness-plan.md.' >&2
  exit 2
fi
umask 077
mkdir "$1"
out=$(cd "$1" && pwd)
python3 tools/evidence/admission_model.py "$out/model.json"
if ! AK_ADMISSION_REPLAY_OUTPUT="$out/production.jsonl" bun test tests/lifecycle/behavior-policy.test.ts -t structured >"$out/production.log" 2>&1; then
  cat "$out/production.log" >&2
  exit 1
fi
python3 tools/evidence/record_replay.py "$out"
mkdir "$out/reviewer"
if ! AK_ADMISSION_PROOF="$out/proof.json" AK_REVIEWER_DEMO_OUTPUT="$out/reviewer" bun test tests/lifecycle/behavior-policy.test.ts -t paired >"$out/reviewer.log" 2>&1; then
  cat "$out/reviewer.log" >&2
  exit 1
fi
printf '%s\n' "$out/proof.json" "$out/reviewer/paired-pass/index.html" "$out/reviewer/paired-setup-fail/index.html"
