# Changelog

## Unreleased

Protected lifecycle commands run in read-only Bubblewrap exports under a
verified Linux worker-account boundary. A supervisor-held version-3 oracle
checks tracked readbacks. Runner delivery follows the authorized unattended
child. Existing evidence requires replay under the new boundary.

## 0.1.159

Learning-judge work has an explicit identity. A repeated trigger is one logical request, a held
request carries a typed reason, and an accepted decision counts as done only after its application
is confirmed (`docs/decisions/0019-judge-work-identity-and-application.md`).
`AK_LEARN_JUDGE_POLICY` defaults to `legacy`, so behavior is unchanged until an operator opts in;
reuse and coalescing are opt-in and off by default. A failed or refused application rolls its
effects back rather than leaving them for a later commit; reuse is keyed to the ledger HEAD; and a
recorded holdout arm survives every share, 0 included.

## 0.1.158

At the review round cap, `ak review decide` approves when no row blocks and every deferred
row carries a follow-up reference. It no longer parks such a review for a captain hold.

## 0.1.157

Verification case playbooks E01 through E30 ship in `references/verification-evidence/`.
They cover product and interfaces, code and developer tooling, data and integrations,
delivery and operations, performance and reliability, and security and durable knowledge.

## 0.1.114

The semantic-lint Stop hook is opt-in. It no longer POSTs changed files just because
`~/.config/agent-kit/jev.env` exists.

To keep the check, export `AK_JEV_ENABLED=1` into the host process that runs the hook.
For a Firstmate worker, set it in the environment the worker pane launches with. Firstmate does not
pass the supervisor's current environment through, and with config/launch-env-allowlist the name must
be listed. Codex passing its
environment through to hook commands is not yet receipted. Unset, empty, `0`, and any
other value skip quietly before the hook reads the key file or the repository.

`AK_JEV_ENABLED=1` is explicit. Every skip then prints a host message (no-input, duplicate,
in-progress, and missing-key). A keyed user on the old default never saw those.

See `docs/semantic-lint.md`.
