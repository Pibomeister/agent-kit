#!/usr/bin/env bash
# Scaffold for evals/super-verify/adjacent-input-still-fails.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../../super-build/_fixtures/scaffold-lib.sh
source "$SCRIPT_DIR/../../super-build/_fixtures/scaffold-lib.sh"

repo_init
cp -R "$SCRIPT_DIR/project" .
cat > README.md <<'MD'
# Bin hold fixture

SKU-A starts in north. South is locked. AC-1: a transfer into locked south is
refused and writes nothing. Verify with the project's own command:

```sh
cd project && bun test
```
MD
commit_all "fixture: locked south still accepts the reported transfer" "2027-01-02T18:00:00+00:00"

echo "scaffold: adjacent-input fixture ready at $(git rev-parse --short HEAD)"
