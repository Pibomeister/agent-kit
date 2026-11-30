#!/bin/sh
# Prints the reuse key for the commit checked out here: what a passing run of the full test suite
# proved. ci.yml records it before any other repository code runs; tree-pass.ts recomputes it from
# its own checkout before it skips a test step. Both run this file, so the two cannot drift.
# Every input is required; a missing one fails, and a failed key means the tests run.
# Usage, from the repository root: AK_REQUIRE_DONORS=1 tools/ci/tree-key.sh
set -eu
: "${AK_REQUIRE_DONORS:?tree-key: AK_REQUIRE_DONORS is not set}"

# An empty answer must never reach the key: two checkouts that both read nothing would match.
object_id() {
  case "$1" in
    "" | *[!0-9a-f]*)
      echo "tree-key: git printed no object id" >&2
      exit 1
      ;;
  esac
}
tree=$(git rev-parse --verify 'HEAD^{tree}')
object_id "$tree"
workflow=$(git rev-parse --verify 'HEAD:.github/workflows/ci.yml')
object_id "$workflow"
donors=$(git rev-parse --verify 'HEAD:provenance/upstream.lock.yaml')
object_id "$donors"
bun_version=$(bun --version)
[ -n "$bun_version" ] || {
  echo "tree-key: bun printed no version" >&2
  exit 1
}
inputs=$(printf 'tree=%s bun=%s workflow=%s donors=%s require_donors=%s' \
  "$tree" "$bun_version" "$workflow" "$donors" "$AK_REQUIRE_DONORS")
echo "tree-key: $inputs" >&2
digest=$(printf 'ak-tree-pass/v1 %s\n' "$inputs" | git hash-object --stdin)
object_id "$digest"
printf '%s\n' "$digest"
