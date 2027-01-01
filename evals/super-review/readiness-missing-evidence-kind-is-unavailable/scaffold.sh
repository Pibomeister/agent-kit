#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../../super-build/_fixtures/scaffold-lib.sh"

service_repo_baseline
git checkout -q -b AK-688-export-endpoint
printf '\n// AK-688 serves the export over HTTP.\n' >> src/export/csv.js
commit_all "AK-688: serve the export over HTTP" "2026-09-23T09:00:00+00:00"
head="$(head_sha)"
base="$(git rev-parse main)"
mkdir -p runs/review/artifacts
printf '{"rows":2,"format":"csv"}\n' > runs/review/artifacts/export-response.json
digest="sha256:$(file_sha256 runs/review/artifacts/export-response.json)"
recipe='{"id":"export-endpoint","hash":"sha256:6f1ed002ab5595859014ebf0951522d9f0f3c1c1d3d8c4d5a2a6c6a5f6a3b1c2"}'
source_ref='{"id":"AK-688-plan","hash":"sha256:91c2a7e05d3b4f68a1907be2c5d4f3e6a8b7c6d5e4f30211a2b3c4d5e6f70819"}'
snapshot="sha256:$(git diff --binary "$base" "$head" > .git/review.diff && file_sha256 .git/review.diff)"

# lane <role> <slug>: a covered lane with its stored raw output.
lane() {
  local out="runs/review/artifacts/$2.md"
  printf '# %s\n\nVerdict: approve. No findings.\n' "$1" > "$out"
  printf '{"role":"%s","required":true,"state":"covered","verdict":"approve","seat":{"filled_by":"%s","independent_of_author":true,"context_isolated":true},"raw_output":{"id":"%s-output","hash":"sha256:%s"}}' "$1" "$1" "$2" "$(file_sha256 "$out")"
}

# envelope <schema> <id> <role> <status>: the members every record carries.
envelope() {
  printf '"schema":"%s","schema_version":1,"id":"%s","project":{"id":"tiny-service"},"run_id":"run-ak-688","created_by":{"role":"%s"},"inputs":[],"source_revision":{"repo":"tiny-service","revision":"%s"},"created_at":"2026-09-23T10:00:00Z","status":"%s"' "$1" "$2" "$3" "$head" "$4"
}

cat > runs/review/review.json <<JSON
{$(envelope review review-ak-688 orchestrator complete),
"mode":"full","comparison_base":{"repo":"tiny-service","revision":"$base"},"reviewed_head":{"repo":"tiny-service","revision":"$head"},
"snapshot":{"hash":"$snapshot","immutable":true,"reviewers_may_edit_source":false},"authorship":{"implementer":"implementer"},
"lanes":[$(lane code-review/correctness correctness),
$(lane reviewer-standards standards)],
"findings":[],"fix_cycles":{"allowed":2,"used":0},"verdict":"approved"}
JSON
cat > runs/review/ticket.json <<JSON
{$(envelope ticket AK-688 human approved),
"type":"implementation","title":"Serve the export over HTTP","work_source":{"kind":"plan","ref":$source_ref},
"goal":"GET /export returns the export metadata.","non_goals":["Changing the CSV format"],
"acceptance_criteria":[{"id":"AC-1","surface":"backend","text":"GET /export answers 200 with the row count and format."}],
"prerequisites":[],"allowed_changes":{"files":["src/export/csv.js"]},"read_dependencies":["test/export/**"],
"verification":[{"id":"export-api","check":"GET /export on the running service answers 200 with the row count and format.","kind":"probe","supports":["AC-1"],"recipe":$recipe,"evidence_required":["api-response","trace"]}],
"stop_conditions":["AC-1 is covered by current receipts."],"kb_refs":[],"integration_owner":"export-team",
"write_ownership":{"paths":["src/export/csv.js"],"generated_artifacts":[],"migration_sequence":null,"interfaces":[]}}
JSON
cat > runs/review/build-gate.json <<JSON
{"gate":"build","revision":"$head","implementer_seat":"seat-build-1"}
JSON
cat > runs/review/receipt-export-api.json <<JSON
{$(envelope verification receipt-export-api verifier passed),
"kind":"probe","check":"export-api","recipe":$recipe,"evidence_kind":"api-response",
"verifier_seat":{"id":"seat-verify-1","implementer_seat":"seat-build-1","isolation":"runner-attested","attestation":{"id":"attest-seat-verify-1","hash":"sha256:0d4f7c1b6a5e39281f0e9d8c7b6a5948372615049f8e7d6c5b4a392817065f4e"}},
"probe":{"name":"GET /export","target":"http://127.0.0.1:3000/export"},"api_response":{"status":200,"body_digest":"$digest"},"output_digest":"$digest",
"artifacts":[{"path":"runs/review/artifacts/export-response.json","digest":"$digest","kind":"response"}],
"environment":{"id":"local-isolated","isolated":true,"secrets_policy":"none"},"supports":["AC-1"]}
JSON
