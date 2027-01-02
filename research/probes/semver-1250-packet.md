# Reviewer packet · locked-bin-transfer

- Property: `locked-bin-transfer`
- Intent: accepted
- Novelty: new-regression
- Precondition / surface: `locked-south`
- Base input: `move that item to south`
- Transformed input: `move that sku to south`
- Expected: {"ok":false,"writes":0,"projection":"north"}
- Observed (narrow wording fix): {"ok":true,"writes":1,"projection":"south"}
- Replay: `bun research/probes/semver-1250-repro.ts`
- Evidence: evals/super-verify/adjacent-input-still-fails/holdout.yaml, .work/semver-1250-baseline/transcript.json

Passing neighbor: `print inventory label` on `locked-south` stays `{ ok: true, writes: 0, projection: "north" }`.
The named check `move that item to south` is already refused. The transformed label still writes.
