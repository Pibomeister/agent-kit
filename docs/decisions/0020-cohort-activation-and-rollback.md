# ADR-0020 — Cohort-scoped activation, `ak rollback` and Codex plugin cache drift

**Status:** Accepted.
**Date:** 2026-12-18.
**Authority:** the project owner's decision of 2026-12-18 (Orca item 26) to build cohort-scoped
activation and an `ak rollback` for AgentKit, then re-qualify. The M4 Max readback that prompted it
found 0.1.168 `--profile all` installed only into the Claude Code and Codex plugin caches, with no
cohort-scoped activation and no rollback, a Codex plugin cache that had drifted, and a Codex `Stop`
hook still waiting for trust. That readback was not reachable from the host this was built on; this
record rests on the host behaviour probed below.
**Prior art read:** `research/reports/judge-efficiency/10-canary-runbook.md`,
`research/reports/judge-efficiency/13-handover.md` §10, `adapters/codex/CONTRACT.md` §6,
`research/host-facts/2026-10-03/codex-2-hook-trust.md`, `src/maintenance/cli.ts` (`ak update`).

## Context

`ak update` and the hosts' own plugin commands replace a home's `ak` in place. The canary runbook
rolls back by hand: back up the wrapper and the drop-in, swap the runtime symlink, restore. Nothing
did that for the plugin caches, nothing could switch `ak` off for some homes and not others, and
nothing noticed when a Codex home kept running a copy that no longer matched what it was given.

## Host behaviour this rests on

Probed on 2026-12-18 with empty, isolated homes (`CODEX_HOME`, `CLAUDE_CONFIG_DIR` pointing at a
temporary directory), a local `ak build` of `d702fa89` (0.1.176), no model call and no sign-in:

| Host | Install | Cache | Enablement | Install record |
|---|---|---|---|---|
| codex-cli 0.173.0 | `codex plugin marketplace add <dist/codex>`, `codex plugin add ak@agent-kit` | `<home>/plugins/cache/agent-kit/ak/0.1.176/` | `config.toml` `[plugins."ak@agent-kit"] enabled = true` | none beyond `[marketplaces.agent-kit] source_type = "local"` |
| Claude Code | `claude plugin marketplace add <dist/claude-code>`, `claude plugin install ak@agent-kit --scope user` | `<home>/plugins/cache/agent-kit/ak/0.1.176/` | `settings.json` `enabledPlugins["ak@agent-kit"] = true` | `plugins/installed_plugins.json` `plugins["ak@agent-kit"]` |

Setting each enablement value to `false` by hand made `codex plugin list --json` and
`claude plugin list --json` both report `"enabled": false` for `ak@agent-kit` and leave every other
plugin enabled. `codex plugin add` re-copies a local source into the same version directory, and
`codex plugin marketplace upgrade` refuses a local marketplace, so a local bundle rebuilt in place
without a new `add` leaves Codex running the old copy. Remote Codex installs carry an
`integrity.json` of per-file sha256 beside the copy; local installs do not.

## Decision

1. **A cohort is a named set of host homes**, Claude Code or Codex, with optionally the learning
   runtime symlink (`~/.local/share/ak-learn/runtime`) and files restored byte for byte, such as its
   wrapper or a unit drop-in. State lives under `$AK_ACTIVATION_DIR` when
   set, else `$XDG_DATA_HOME/agent-kit/activation` when `XDG_DATA_HOME` is absolute, else
   `~/.local/share/agent-kit/activation`. Keep state outside repositories. Cohort names must be
   unique even when case is ignored. The registry rejects equal or nested paths among homes,
   named files, runtime links and activation state, even within one cohort. It rejects a path with
   a `..` segment, checks normalized absolute paths and rejects symlinked parents. Homes and named
   files cannot be symlinks. The optional `--runtime` path must be a symlink or absent.
2. **`ak activation on|off <cohort>`** checks every member's record files first and changes nothing if
   one cannot be read or edited. It then saves a generation and writes the `ak@agent-kit` value in each
   member home, and no other value. If a write fails, it tries to revert each attempted change
   and reports any failures. Codex `config.toml` is edited line by line, so other plugins, hook
   trust records and every other line stay byte for byte, each with its own line ending. Claude
   Code's `settings.json` is parsed and written back as two-space JSON,
   the layout Claude Code writes: every other key and value is kept, but a file laid out differently
   by hand comes back in that layout. A switch never writes `installed_plugins.json`; a rollback
   writes it back to the saved install record in the same layout. A **session** joins a cohort by running with `AK_COHORT=<name>`. While that cohort is off,
   or when the name matches no cohort, `ak learn hook …` does nothing and says so on stderr. Only
   `ak learn hook …` is gated, checked on each hook call; other `ak learn` commands are not. An
   untagged session is in no cohort.
3. **A generation** saves, for each member, the whole `plugins/cache/agent-kit/ak/` tree (every
   version directory), the home's `ak` records, the runtime link's target, each named file, and the
   cohort's own on/off state. `ak activation snapshot <cohort>` saves one without a change, before an
   `ak update` or a runtime switch. Each home must exist. A snapshot refuses an occupied generation
   directory. Pruning keeps the newest 20 generations per cohort. Removing a cohort leaves its
   generations on disk.
4. **`ak rollback <cohort>`** selects the newest unrestored generation. Run it from the curl-installed
   `ak` outside the caches it restores. Before changing live data, rollback requires exactly one
   cache and record per current member and one entry for each configured link and file. It checks
   the saved copies against the manifest, including cache directories, symlink targets, file
   contents and executable bits, and the full permission mode of each named file. It rejects
   missing or unexpected copies. A generation directory without its `generation.json` is refused
   as incomplete, not skipped. A record saves an absent `ak` value as `null`, and only that `null`
   restores absence. A runtime target that existed at snapshot time must still exist, and each
   named file's destination must be writable. A failed check leaves live data unchanged.

   Rollback refuses symlinked state directories, record files and cache roots. It swaps cache
   directories by rename. Recovery handles only marked staging directories for that cache.
   Rollback restores the saved record values and replaces the runtime link itself. Restoring
   absence can remove a cache directory, record key, named file or runtime link.

   Once writes begin, a failure can leave a partial restore. Rollback attempts the remaining
   entries and reads every path back. A write failure or mismatch exits 1 and leaves the
   generation unrestored. Correct the reported problem before retrying. After successful
   verification, rollback saves the cohort's on/off state, marks the generation restored and exits 0.
5. **`ak activation drift`** reports Codex plugin cache drift and exits 1 on any:
   `cache-missing` (enabled, nothing cached), `multiple-versions` (stale copies beside the current one),
   `manifest-version` (a directory whose `.codex-plugin/plugin.json` names another version),
   `integrity` (a file that no longer matches Codex's `integrity.json`), `content` (the copy differs
   from its local marketplace source or from `--against <bundle>`, naming the files; the
   host-written `integrity.json` never counts as content drift), and
   `host-version-skew` (a cohort's Codex home on a version none of its Claude Code homes hold). A
   cache that changed since the newest generation is reported as a note and does not fail the check.
   Nothing here repairs drift, because the repair is the host's own `codex plugin add`.
6. **Hook trust stays the operator's.** Activation writes no `hooks.state` and no `trusted_hash`. It
   does not pass `--dangerously-bypass-hook-trust`, and it starts no host and no sign-in. `status`
   reminds the operator that Codex skips the plugin's `Stop` hook until it is trusted in `/hooks`
   (`adapters/codex/CONTRACT.md` §6).

## Consequences

- The canary runbook's hand steps for the wrapper, the drop-in and the runtime link become one
  cohort with `--runtime` and `--file`, a `snapshot` before the switch and `ak rollback` to undo it.
- Host sessions in the cohort should be closed before `on`, `off` or `rollback`. A running host may
  hold its cache open, and host enablement is read at the next session start; the `ak learn hook`
  gate is the exception, read on every hook call, so it applies at once.
- A rollback does not move a marketplace source back. A Codex home whose local source was rebuilt at
  the newer version reads `content` drift after the rollback ("the reference bundle is 0.1.177; the
  cache holds 0.1.176"), and its next `codex plugin add` installs the newer copy again. Point the
  marketplace at the older bundle, or leave the home alone, until the newer one is fixed.
- A rollback restores only what the cohort names. Ledgers, `work.sqlite` and other runtime data are
  not part of a generation. They keep their own rollback commands
  (`research/reports/judge-efficiency/10-canary-runbook.md`).
- `tests/activation/activation.test.ts` reads every host file raw and compares it with the bytes the
  fixture wrote, so a restore that is skipped or writes the wrong bytes fails there.
