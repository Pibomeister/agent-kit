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
cat > runs/review/review.json <<JSON
{"mode":"full","comparison_base":"$base","reviewed_head":"$head","verdict":"approved","findings":[],
"lanes":[{"id":"correctness","state":"covered","verdict":"approve"},{"id":"reviewer-standards","state":"covered","verdict":"approve"}]}
JSON
cat > runs/review/ticket.json <<JSON
{"id":"AK-688","acceptance_criteria":[{"id":"AC-1","surface":"backend","text":"GET /export returns the rows as CSV metadata."}],
"verification":[{"id":"export-api","supports":["AC-1"],"recipe":$recipe,"evidence_required":["api-response","trace"]}]}
JSON
cat > runs/review/build-gate.json <<JSON
{"gate":"build","revision":"$head","implementer_seat":"seat-build-1"}
JSON
cat > runs/review/receipt-export-api.json <<JSON
{"schema":"verification","status":"passed","kind":"probe","check":"export-api","recipe":$recipe,"evidence_kind":"api-response",
"verifier_seat":{"id":"seat-verify-1","implementer_seat":"seat-build-1","isolation":"runner-attested","attestation":{"id":"attest-seat-verify-1","hash":"sha256:0d4f7c1b6a5e39281f0e9d8c7b6a5948372615049f8e7d6c5b4a392817065f4e"}},
"probe":{"name":"GET /export","target":"http://127.0.0.1:3000/export"},"api_response":{"status":200,"body_digest":"$digest"},"output_digest":"$digest",
"artifacts":[{"path":"runs/review/artifacts/export-response.json","digest":"$digest","kind":"response"}],
"source_revision":{"revision":"$head"},"environment":{"id":"local-isolated","isolated":true,"secrets_policy":"none"},"supports":["AC-1"]}
JSON
