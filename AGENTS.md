# agent-kit — maintainer guide

<!-- ak-egm-begin -->
This repository is a **catalog of engineering instructions**, not an application. It amalgamates
nineteen donors — fifteen MIT, four Apache-2.0. claude-mem feeds only the opt-in learning runtime.
google/elephant-goldfish-model (Google LLC) feeds the comprehension seat, the ticket cold read, and
the review-isolation probe. Those nineteen become *one* lifecycle rather than shipping four plugins that fight
over activation descriptions.
<!-- ak-egm-end -->
Read this file before changing anything under `skills/`, `packs/`, `protocols/`, `roles/` or
`references/`.

Governing design: `research/sources/engineering-skills-repo-plan.md` (cited as `arch §N`).
Design brief: `research/sources/grok-transcript.md` (cited as `G:Lx–Ly`).
**Precedence: arch doc > later transcript turns > earlier transcript turns.**
Donor behavior is whatever the pinned commit in `provenance/upstream.lock.yaml` actually contains —
never what either document claims about it, and never memory.

---

## The invocation law

Non-negotiable. The source rule is quoted here; ADR-0007 amends its start condition for autopilot
alone. `ak validate` checks the invocation graph and the first-step authority gate.

> - **User-invoked:** align, bound, wayfind, ship, compound. Only a human starts these.
> - **Model-invoked:** scout, tdd, diagnose, standards-review, spec-review, prototype, attach-pack.
> - A user-invoked skill may call model-invoked skills.
> - A user-invoked skill may **not** call another user-invoked skill. […]
> - Domain packs auto-attach by artifact type. They never start a phase.

**How "only a human starts these" is held** changed in `docs/decisions/0003-model-invocation.md`. The packager no
longer emits `disable-model-invocation`, so the model can load any skill. A U skill keeps its class:
its description carries the non-trigger clause, its first workflow step is the authority check, and
started without an explicit request, a validated grant or, for align, bound and ship, an opt-in to the
unattended policy with `ak-gate.mjs unattended check` exiting 0, it stops and says so.

**Standing-start amendment (ADR-0007):** Firstmate may start `autopilot` for a crewmate only after
the runner validates a standing grant for autopilot.start against a captain-approved immutable
charter. The worker's brief, a prompt naming autopilot, and a phase grant do not start it. Every
other U public entrypoint remains human-started by its slash command, save under the bypass grant
below and, for align, bound and ship, the opt-in unattended policy (ADR-0014). Sensitive grants,
merge, deploy and anything outside the charter remain human decisions.

**A second standing exception to "only a human starts these"** is the bypass grant
(`docs/decisions/0008-bypass-start-grant.md`, `policies/invocation.yaml` `bypass`). A supervisor
writes it from outside the repository for one task, and it stands in for the typed command of
super-align, super-bound, super-review `full` and `readiness`, and super-ship. It starts phases
only: every approval inside them still goes to the supervisor, and merge and deploy are never on it.

**Model start for review** (`docs/decisions/0013-model-starts-super-review.md`): `super-review`
`full` and `readiness` are model-invoked. The agent doing the work starts them when a change needs
judgment. No slash command and no human act is required. `delta` stays inside an open review run.
The phase operations `review.full` and `review.readiness` remain delegated-grant paths for a
controller that already holds one. Starting the review is not approval: the author does not sit a
seat and does not close a finding. Align, bound, ship, wayfind and compound stay human-started,
save that align, bound and ship need no start under the opt-in unattended policy
(`docs/decisions/0014-unattended-lifecycle-policy.md`).

Source: `G:L1672–1676`. The elision in the fourth bullet drops a model-routing illustration that the
content denylist forbids in this file; the unedited text is at
`research/sources/grok-transcript.md:1675`. The quote is reproduced exactly; ADR-0007 records the
later explicit captain decision that narrows its first bullet for `autopilot`.

**The quote uses the design brief's vocabulary, not this package's.** It names capabilities, and this
package reclassified several of them: two became protocols and two became roles, none of which are
skills. `catalog.yaml` is authoritative for what each id *is*; take a section from it, never from the
law above. No id is both a skill and a protocol, so this is reclassification, not a contradiction.

| In the quote | Here | Lives at |
|---|---|---|
| align, bound, ship, scout | `super-align`, `super-bound`, `super-ship`, `super-scout` | `skills/super-*/` |
| wayfind, compound, diagnose, prototype | unchanged | `skills/<id>/` |
| tdd, attach-pack | protocols, not skills | `protocols/<id>/PROTOCOL.md` |
| standards-review, spec-review | `reviewer-standards`, `reviewer-spec` — roles, not skills | `roles/<id>/ROLE.md` |

The amended law still binds each of them. A protocol or a role is not an entrypoint at all, which is a
stricter position than the quote's model-invoked class, not a loophole in it.

### How the law is satisfied where skills legitimately need each other

`super-ship` needs `compound`; `autopilot` needs gated phases. Both are U skills calling U
skills, which the law forbids. The resolution (ruling `entrypoint-phase-operation-split`) is
**not** an exception — it is a split:

| Layer | Who may start it | Example |
|---|---|---|
| Public entrypoint | A human by slash command; autopilot also Firstmate under a runner-validated standing grant; align, bound and ship also the agent under the opt-in unattended policy (ADR-0014) | `/ak:super-ship` |
| Phase operation | A delegated controller, **only** under a runner-validated grant | `review.delta` |

A human invokes a public entrypoint, or Firstmate starts autopilot under the standing-start amendment,
or the agent starts align, bound and ship under the opt-in unattended policy once
`ak-gate.mjs unattended check` exits 0 (ADR-0014).
A controller invokes a phase operation only when the runner validates a grant that covers it.
**Ordinary workers cannot manufacture a grant or start a new human-started
phase**, save align, bound and ship under that opt-in policy. `super-review` `full` and
`readiness` are not in that set: the agent doing the work starts
them (`docs/decisions/0013-model-starts-super-review.md`). Public wrappers and the supervisor pair
run the same protocol, so there is no second pipeline. Where a host cannot validate a grant, a
controller **stops** rather than reproducing a forbidden command's effect through a side door
(ruling `entrypoint-phase-operation-split`). An agent start of `super-review` does not need that
grant.

`authority` values live in `schemas/common.schema.json#/$defs/authority`:
`explicit`, `explicit-or-standing`, `explicit-or-delegated`, `delegated-grant`, `active-review-run`, `model`.

---

## Model routing is stripped, and the stripping is enforced

No model selection, pricing, provider config, effort ladder, escalation tier or routing dependency
appears anywhere in this catalog. A large fraction of the design brief is model routing; each concept
was replaced with a role- or evidence-based equivalent:

| Design-brief concept | What this repo does instead |
|---|---|
| Tier choice / confidence scoring before a spawn | Deterministic policy checks against artifact evidence |
| Named-model implementer seating | An `implementer` role; the runner binds who fills it |
| "Cross-family on purpose" supervisor pairing | Two `supervisor` seats declared **independent**; independence is a runner-enforced constraint |
| "Fail closed on low confidence" | "Fail closed when required evidence is absent" (ruling `required-lane-failure-is-unavailable`) |
| "Do not put <model> on security" | The security seat may not be filled by the implementer of the change under review nor by whoever approved its spec (ruling `missing-supervisor-never-implementer`) |
| In-skill cost/token caps | Budgets passed in by the runner; the repo enforces only the cap it was handed |

What the right-hand column cannot carry, because it is a translation table and not the rule: a seat
that cannot be filled independently is **unavailable**, and unavailability blocks the checkpoint. It
is never backfilled — not by the implementer, not by the author, not by the spec approver, and not by
a seat already sitting on the panel (ruling `missing-supervisor-never-implementer`).

Worker-attested evidence never lifts an autonomy ceiling, save under the opt-in unattended policy, whose
boundary is a declared run supervisor (ADR-0014). The evidence-consuming autonomous form
requires `trusted-evidence`, supplied fail-closed by the runner contract; host permissions are not
evidence provenance and never imply that capability.

The non-routing concepts arch § tells us to keep — per-finding solution specificity, difficulty,
evidence classification, independent roles, iteration limits — all survive, expressed without any
classifier.

---

## Repository layout

`AUTHORING.md` §8 governs the prose in this file.

| Path | Contents | Committed? |
|---|---|---|
| `catalog.yaml` | Single source of truth. Every skill, pack, protocol, role, reference | yes |
| `catalog.d/*.yaml` | Fragments that add entries to `catalog.yaml` and never override one; the loader merges them (`docs/decisions/0010-catalog-fragments.md`). Upstream carries none: it is a downstream fork's surface for its own entries | yes |
| `skills/<id>/SKILL.md` | Canonical skill bodies. Agent Skills spec frontmatter only | yes |
| `packs/`, `protocols/`, `roles/`, `references/` | Attachable constraints, shared phase logic, role prompts, reference packs | yes |
| `schemas/` | JSON Schemas; `common` holds the shared `$defs` | yes |
| `policies/`, `profiles/` | Machine-readable rulings and install profiles. Profiles never name models | yes |
| `adapters/` | Host and evidence-source contracts: claude-code, codex, grok, kimi, runner, knowledgebase, firstmate, tracker, review-source, observation-source, supervisor | yes |
| `provenance/` | `upstream.lock.yaml`, `adaptations.yaml`, `conversation-map.yaml`, licenses | yes |
| `research/` | Design sources and the donor dossiers. **Denylist-exempt** | yes |
| `src/`, `tests/` | The `ak` CLI and its tests | yes |
| `.cursor/` | Cloud Agent overlay vendored from `ak build --host cursor`, plus `environment.json`. Drift-checked by `tools/cursor/self-host.sh --check`. Does not replace root `AGENTS.md` | yes |
| `dist/` | Generated by `ak build`. Never hand-edited; absent from source branches, published by CI on `published` | **no on `main`** |
| `.donors/` | Full donor clones, reproducible from `upstream.lock.yaml` | **no** |
| `.work/` | Scratch | **no** |
| `ak.install.yaml` | Per-install adapter attachment | **no** |

---

## Authoring rules

The full contract is `AUTHORING.md`. `ak validate` reports what it can decide. It cannot decide these:

1. **Every adapted file needs a provenance row** in `provenance/adaptations.yaml`:
   `donor@commit:path`, or the anchored-local form in `AUTHORING.md` §5. A capability with no
   upstream source is `origin: conversation` with a `G:L` locator — never a fabricated source path.
2. **Cite the ruling.** Wherever a skill touches a resolved conflict, it references the row in
   `policies/resolved-conflicts.yaml`. Improvisation at those exact points is what the rulings exist
   to prevent.
3. **Long material goes behind `references/`**, never behind another plugin's hooks.

Arch §2.6 leaves these out on purpose, under any name. Adding one is a design change:

- A second "run everything" entrypoint beside `autopilot`; visual-review HTML
- Duplicates of the donors' brainstorm / plan / work / review / TDD / worktree commands
- The 17 CE personas as individually invocable skills: they are pass-1 machinery
- CE Proof as an engineering skill: it is an optional *publishing adapter*

## Numeric heuristics are guidance, not gates

The ~100-line PR target and the 80/15/5 test pyramid are configurable starting points, established
per project and carried in the project record. **Neither is validated or enforced here, and neither
is grounds for a finding on its own** — that clause is the whole point, and it is the one a reader
supplies wrongly if it is left out. Real constraints are set per project, and exceptions are
**recorded** rather than forcing artificial file splits or meaningless tests (ruling
`numeric-heuristics-are-guidance`).

## Before you commit

```bash
bun run test             # full suite; lane contract: README.md
bun run ak validate      # catalog complete, schemas valid, links closed, no denylist hits
bun run ak build         # the packager runs on this tree and writes dist/ for every host
bun run lint             # oxlint through the ratchet: no violation beyond tools/oxlint/baseline.json
bun run lint:growth      # checks lint baseline growth against origin/main (see docs/maintainer-checks.md)
bun run fmt:check        # oxfmt: code and JSON formatted; `bun run fmt` fixes it
```

Read `docs/maintainer-checks.md` before changing a check, a baseline or a quoted figure.

After editing code, run `bun run fmt`, then `bun run lint` (Node 22.18 or later on the `PATH`). Fix the
code a violation names. Don't add a cast, a `!`, or a disable comment just to quiet a rule.
`bun run lint:baseline` records a fix, and `bun run budget:baseline` records a
changed size of agent-facing text; new agent-facing text is listed in `tools/budget/surfaces.ts`.
Budget growth requires `-- --allow-growth`, and reviewers read the diffs for
`tools/budget/baseline.json` and `tools/oxlint/baseline.json`.

Do not reformat an input that a receipt pins by sha256, by hand or with a tool: that changes its hash.

## Receipts name their instrument

A quoted check figure states the sha it measured, that `.donors/` was present, and the `install:`
clause from the summary line. `research/probes/validate-figure.sh` produces one; a figure from any other
tree is not a receipt. `tools/donors/clone.sh` fetches the donors.

Commit messages end with the session's configured `Co-Authored-By:` attribution trailer.

## Shipping

All changes ship through the no-mistakes gate:

- Commit on a feature branch, then push with `git push no-mistakes <branch>`. Never push directly to `origin`.
- no-mistakes runs review, test, lint and document checks, then pushes to origin and opens the PR. Follow progress with `no-mistakes status` or the `/no-mistakes` skill.
- Per-repo gate commands live in `.no-mistakes.yaml`. It is only read from the default branch.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
