/**
 * Default model routing table for `ak route` (ADR-0020).
 *
 * This is the single runtime source file exempt from `content.denylist` so
 * shipped catalog bodies (skills, packs, protocols, roles, references, dist/)
 * and all other `src/` modules stay free of model names and tier ladders.
 *
 * Grounded in the confirmed rules from "Model routing for AgentKit and
 * FirstMate" (https://claude.ai/artifact/GybKooJJFBJezTCE19qFJx):
 *   - GLM-5.3-Flash belongs in the small tier next to GPT-6 Luna at 0.06x on Factory.
 *   - Kimi K3.1 Pro is mid-tier next to Sonnet 5.5, not Opus 5.5.
 *   - MiniMax M4 is not on the Factory model list yet (unavailable).
 *   - MiniMax M3.1 Flash and M3 scored below Haiku 5.5 on an independent
 *     long-coding-session test and are excluded from every role.
 *
 * Sections that require the full sign-in-gated artifact text are listed under
 * `source.pending_sections` rather than guessed.
 */

import type { ModelRoutingTable } from "./types.ts";

export const ROUTING_REGISTRY_FILE = "src/routing/defaults.ts";

export const DEFAULT_ROUTING_TABLE: ModelRoutingTable = {
  schema_version: 1,
  source: {
    document: "Model routing for AgentKit and FirstMate",
    url: "https://claude.ai/artifact/GybKooJJFBJezTCE19qFJx",
    completeness: "partial",
    pending_sections: [
      "Codex frontier tier placement and preferred roles",
      "Muse tier placement and scenario assignments",
      "Gemini tier placement and scenario assignments",
      "Complete scenario-to-tier routing table from the source artifact",
    ],
  },
  models: [
    {
      id: "factory/glm-5.3-flash",
      label: "GLM-5.3-Flash",
      provider: "factory",
      runner: "droid",
      family: "glm",
      tier: "small",
      status: "active",
      costMultiplier: 0.06,
      notes: "0.06x on Factory; small tier peer next to GPT-6 Luna.",
    },
    {
      id: "openai-codex/gpt-6-luna",
      label: "GPT-6 Luna",
      provider: "openai-codex",
      runner: "codex",
      family: "openai",
      tier: "small",
      status: "active",
      notes: "Small tier peer next to Factory GLM-5.3-Flash.",
    },
    {
      id: "anthropic/haiku-5.5",
      label: "Haiku 5.5",
      provider: "anthropic",
      runner: "claude",
      family: "anthropic",
      tier: "small",
      status: "active",
      notes: "Small tier baseline for long-coding-session quality floor.",
    },
    {
      id: "anthropic/sonnet-5.5",
      label: "Sonnet 5.5",
      provider: "anthropic",
      runner: "claude",
      family: "anthropic",
      tier: "mid",
      status: "active",
      notes: "Mid tier peer next to Kimi K3.1 Pro.",
    },
    {
      id: "kimi-code/k3.1-pro",
      label: "Kimi K3.1 Pro",
      provider: "kimi",
      runner: "kimi",
      family: "kimi",
      tier: "mid",
      status: "active",
      notes: "Mid tier next to Sonnet 5.5, explicitly not Opus 5.5 / frontier tier.",
    },
    {
      id: "anthropic/opus-5.5",
      label: "Opus 5.5",
      provider: "anthropic",
      runner: "claude",
      family: "anthropic",
      tier: "frontier",
      status: "active",
      notes: "Frontier tier reference.",
    },
    {
      id: "factory/minimax-m3.1-flash",
      label: "MiniMax M3.1 Flash",
      provider: "factory",
      runner: "droid",
      family: "minimax",
      status: "excluded",
      reason: "Scored below Haiku 5.5 on independent long-coding-session test; unused for any role.",
    },
    {
      id: "factory/minimax-m3",
      label: "MiniMax M3",
      provider: "factory",
      runner: "droid",
      family: "minimax",
      status: "excluded",
      reason: "Scored below Haiku 5.5 on independent long-coding-session test; unused for any role.",
    },
    {
      id: "factory/minimax-m4",
      label: "MiniMax M4",
      provider: "factory",
      runner: "droid",
      family: "minimax",
      status: "unavailable",
      reason: "Not on Factory model list yet.",
    },
  ],
  scenarios: [
    {
      scenario: "scout",
      tier: "small",
      fallbackTiers: ["mid"],
      preferredModels: ["factory/glm-5.3-flash", "openai-codex/gpt-6-luna", "anthropic/haiku-5.5"],
      notes: "Read-only exploration and dossier gathering; provisional until full artifact scenario table is imported.",
      sourceStatus: "provisional",
    },
    {
      scenario: "helper",
      tier: "small",
      fallbackTiers: ["mid"],
      preferredModels: ["factory/glm-5.3-flash", "openai-codex/gpt-6-luna", "anthropic/haiku-5.5"],
      notes: "Lightweight crew/helper sub-tasks; provisional until full artifact scenario table is imported.",
      sourceStatus: "provisional",
    },
    {
      scenario: "distill",
      tier: "small",
      fallbackTiers: ["mid"],
      preferredModels: ["factory/glm-5.3-flash", "openai-codex/gpt-6-luna", "anthropic/haiku-5.5"],
      notes: "Transcript and tool-call distillation; provisional until full artifact scenario table is imported.",
      sourceStatus: "provisional",
    },
    {
      scenario: "implement",
      tier: "mid",
      fallbackTiers: ["frontier"],
      preferredModels: ["anthropic/sonnet-5.5", "kimi-code/k3.1-pro"],
      notes: "Standard coding and scoped bug fixes; provisional until full artifact scenario table is imported.",
      sourceStatus: "provisional",
    },
    {
      scenario: "review",
      tier: "mid",
      fallbackTiers: ["frontier"],
      preferredModels: ["anthropic/sonnet-5.5", "kimi-code/k3.1-pro"],
      notes: "Code and diff review (combine with --exclude-family for independent review); provisional.",
      sourceStatus: "provisional",
    },
    {
      scenario: "judge",
      tier: "mid",
      fallbackTiers: ["frontier"],
      preferredModels: ["anthropic/sonnet-5.5", "kimi-code/k3.1-pro"],
      notes: "Structured learning and review judgment; provisional until full artifact scenario table is imported.",
      sourceStatus: "provisional",
    },
    {
      scenario: "plan",
      tier: "frontier",
      fallbackTiers: ["mid"],
      preferredModels: ["anthropic/opus-5.5"],
      notes:
        "Architecture, scoping, and high-stakes planning; provisional until full artifact scenario table is imported.",
      sourceStatus: "provisional",
    },
    {
      scenario: "council",
      tier: "frontier",
      fallbackTiers: ["mid"],
      preferredModels: ["anthropic/opus-5.5"],
      notes: "High-stakes adversarial council seats; provisional until full artifact scenario table is imported.",
      sourceStatus: "provisional",
    },
  ],
};
