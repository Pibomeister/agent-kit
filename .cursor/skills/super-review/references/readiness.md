# The readiness gate: what the verification lane requires

Loaded by `super-review readiness` before its two lanes are seated. The lanes gate the panel's
synthesized verdict; they do not replace it.

The vocabulary is in
[verification evidence](../../../references/shared/references/verification-evidence/REFERENCE.md). Check each criterion.

## Verifier seat

Where the build gate records an implementer seat, each criterion's current receipt names a
runner-attested verifier seat distinct from it.

- Without that record, only recipe-bound checks need a verifier seat.
- A `host-unattested` seat counts, disclosed as worker-attested, only in a run that never held a
  grant.
- Under the unattended policy a distinct `host-unattested` seat is a recorded note, bounded by
  [the run supervisor](../../../references/shared/adapters/supervisor/CONTRACT.md), an exception to ruling
  `closure-requires-independent-verification`.

## Evidence kinds

Each `frontend` or `backend` criterion needs a supporting check that declares `evidence_required`,
and receipts carrying every declared kind.

## A gap

A missing required attestation, a missing declaration or a missing kind makes the verification lane
`unavailable`; name the gap.
