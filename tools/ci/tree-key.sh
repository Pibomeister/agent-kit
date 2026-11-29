#!/bin/sh
# Prints the reuse key for the commit checked out here: what a passing run of the full test suite
# proved. ci.yml records it before any repository code runs; tree-pass.ts recomputes it from its own
# checkout before it skips a test step. Both run this file, so the two cannot drift.
# Every input is required; a missing one fails, and a failed key means the tests run.
# Usage, from the repository root: AK_REQUIRE_DONORS=1 tools/ci/tree-key.sh
set -eu
: "${AK_REQUIRE_DONORS:?tree-key: AK_REQUIRE_DONORS is not set}"
tree=$(git rev-parse --verify 'HEAD^{tree}')
workflow=$(git rev-parse --verify 'HEAD:.github/workflows/ci.yml')
donors=$(git rev-parse --verify 'HEAD:provenance/upstream.lock.yaml')
bun_version=$(bun --version)
[ -n "$bun_version" ] || {
  echo "tree-key: bun printed no version" >&2
  exit 1
}
printf 'tree=%s bun=%s workflow=%s donors=%s require_donors=%s\n' \
  "$tree" "$bun_version" "$workflow" "$donors" "$AK_REQUIRE_DONORS" >&2
digest=$(printf 'ak-tree-pass/v1\ntree=%s\nbun=%s\nworkflow=%s\ndonors=%s\nrequire_donors=%s\n' \
  "$tree" "$bun_version" "$workflow" "$donors" "$AK_REQUIRE_DONORS" | sha256sum)
printf '%s\n' "${digest%% *}"
