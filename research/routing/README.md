# Model routing registry

`registry.json` is the table that `ak route` reads. [ADR-0021](../../docs/decisions/0021-model-routing.md)
owns the rules. Model names, tiers and cost multipliers stay in this directory, because committed files
outside `provenance/` and `research/` carry none.

Source: maintainer directive, 2026-12-19, "Model routing for AgentKit and FirstMate". The full document
needs a sign-in and was not read in full.

## What each placement rests on

| Entry | Placement | Basis |
|---|---|---|
| GLM-5.3-Flash | small, 0.06x on Factory | Stated by the directive, next to GPT-6 Luna |
| GPT-6 Luna | small | Stated by the directive |
| Sonnet 5.5 | mid | Stated by the directive |
| Kimi K3.1 Pro | mid | Stated by the directive: next to Sonnet 5.5, not Opus 5.5 |
| Haiku 5.5 | small | Inferred: the directive names it only as the long-coding-session floor |
| Opus 5.5 | frontier | Inferred from the contrast with the mid tier |
| MiniMax M3.1 Flash, MiniMax M3 | excluded from every role | Stated by the directive: both scored below Haiku 5.5 on an independent long-coding-session test |
| MiniMax M4 | unavailable | Stated by the directive: not on the Factory model list yet |

Every scenario row is provisional until the directive's scenario table is imported.
`source.pending_sections` in the registry lists what is missing.

## Changing the registry

1. Edit `registry.json`. Set `placementStatus` or `sourceStatus` to `confirmed` only for what the
   source states.
2. Update the table above.
3. Run `bun run ak route check` and `bun test tests/routing`.

An `excluded` entry also binds `--config` tables. Deleting one lifts that disqualification.
