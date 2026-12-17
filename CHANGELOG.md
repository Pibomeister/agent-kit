# Changelog

## Unreleased

Protected lifecycle commands run in read-only Bubblewrap exports under a
verified Linux worker-account boundary. A supervisor-held version-3 oracle
checks tracked readbacks. Runner delivery follows the authorized unattended
child. Existing evidence requires replay under the new boundary.

## 0.1.172

`ak learn memory tick` captures Claude Code sessions from `~/.claude/projects` where claude-mem is absent.
`AK_LEARN_CLAUDE_HOMES` names several homes, such as the WSL and Windows ones. File paths a host recorded in
Windows form are now stored relative to the project. The secret gate redacts Windows home directories too, and the next
tick redacts them in the worker turns a ledger already holds.

## 0.1.168

On macOS, lifecycle runs in shadow mode can open without OS isolation.
They record a `darwin-unisolated` observation. Enforced mode still requires isolation.

## 0.1.166

The review ledger records a merge-only trunk-sync event. An allowlisted trunk merge
advances `covered_head` and the base without a review round or an extension.

## 0.1.165

Nightly OrcaBot memory and goals upkeep (`ak learn memory tidy`) proposes
validated merge, retire and demote ops, writes one undoable history row, and
can post a Board message when the CLI and URL are set.

## 0.1.164

Runner wire responses, council rule outcomes, and review decisions are discriminated unions. A state that mixes success with an error, or a verdict with a seat it cannot carry, fails closed at runtime.

## 0.1.163

`ak learn` maps a Windows-spelled path onto the WSL mount, reads a Windows-made linked worktree when git cannot follow it, and records each tick in a health file.

## 0.1.162

Final ship refuses when the commits-after list cannot be read. A `git log` that exits non-zero is a refusal. An empty log is also a refusal when `git rev-list --count` fails or prints anything other than `0`.

## 0.1.160

`ak council run` reads quota-axi before it seats anyone. If it cannot assign three distinct families with spare quota to the three seats, it refuses before launch and names the missing seats.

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
