/**
 * The shapes of every file the activation commands read, checked where they are read.
 *
 * Host files are only partly ours: each validator states the keys this module
 * reads and lets every other key through untouched, so a write can put the
 * rest of the document back exactly as it came.
 */
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020.js";

import type { Generation, Registry } from "./state.ts";

/** A parsed JSON document. `undefined` members are dropped when it is written back. */
type Json = string | number | boolean | null | Json[] | JsonObject;
interface JsonObject {
  [key: string]: Json | undefined;
}

const ajv = new Ajv2020({ strict: false });

export const validJson: ValidateFunction<Json> = ajv.compile<Json>({});
export const validJsonObject: ValidateFunction<JsonObject> = ajv.compile<JsonObject>({ type: "object" });

interface EnabledPlugins extends JsonObject {
  "ak@agent-kit"?: boolean;
}
/** Claude Code `settings.json`. */
interface ClaudeSettings extends JsonObject {
  enabledPlugins?: EnabledPlugins;
}
export const validClaudeSettings: ValidateFunction<ClaudeSettings> = ajv.compile<ClaudeSettings>({
  type: "object",
  properties: {
    enabledPlugins: { type: "object", properties: { "ak@agent-kit": { type: "boolean" } } },
  },
});

/** Claude Code `plugins/installed_plugins.json`. */
interface InstalledIndex extends JsonObject {
  plugins?: JsonObject;
}
export const validInstalledIndex: ValidateFunction<InstalledIndex> = ajv.compile<InstalledIndex>({
  type: "object",
  properties: { plugins: { type: "object" } },
});

/** The keys of Codex `config.toml` this module reads. */
interface CodexConfig {
  plugins?: { "ak@agent-kit"?: { enabled?: boolean } };
  marketplaces?: { "agent-kit"?: { source_type?: string; source?: string } };
}
export const validCodexConfig: ValidateFunction<CodexConfig> = ajv.compile<CodexConfig>({
  type: "object",
  properties: {
    plugins: {
      type: "object",
      properties: { "ak@agent-kit": { type: "object", properties: { enabled: { type: "boolean" } } } },
    },
    marketplaces: {
      type: "object",
      properties: {
        "agent-kit": {
          type: "object",
          properties: { source_type: { type: "string" }, source: { type: "string" } },
        },
      },
    },
  },
});

/** `.codex-plugin/plugin.json`. */
interface PluginManifest {
  version: string;
}
export const validPluginManifest: ValidateFunction<PluginManifest> = ajv.compile<PluginManifest>({
  type: "object",
  required: ["version"],
  properties: { version: { type: "string" } },
});

/** The `integrity.json` Codex writes beside a remote plugin. */
interface IntegrityFile {
  files: { path: string; sha256: string }[];
}
export const validIntegrityFile: ValidateFunction<IntegrityFile> = ajv.compile<IntegrityFile>({
  type: "object",
  required: ["files"],
  properties: {
    files: {
      type: "array",
      items: {
        type: "object",
        required: ["path", "sha256"],
        properties: { path: { type: "string" }, sha256: { type: "string" } },
      },
    },
  },
});

const HOME = {
  type: "object",
  required: ["host", "home"],
  properties: { host: { enum: ["claude", "codex"] }, home: { type: "string" } },
};

export const validRegistry: ValidateFunction<Registry> = ajv.compile<Registry>({
  type: "object",
  required: ["version", "cohorts"],
  properties: {
    version: { const: 1 },
    cohorts: {
      type: "object",
      additionalProperties: {
        type: "object",
        required: ["name", "homes", "files"],
        properties: {
          name: { type: "string" },
          homes: { type: "array", items: HOME },
          runtime: { type: "string" },
          files: { type: "array", items: { type: "string" } },
          state: { enum: ["on", "off"] },
        },
      },
    },
  },
});

export const validGeneration: ValidateFunction<Generation> = ajv.compile<Generation>({
  type: "object",
  required: ["id", "cohort", "reason", "created_at", "cohort_state", "entries"],
  properties: {
    id: { type: "integer", minimum: 1 },
    cohort: { type: "string" },
    reason: { type: "string" },
    created_at: { type: "string" },
    restored_at: { type: "string" },
    cohort_state: { enum: ["on", "off", null] },
    entries: {
      type: "array",
      items: {
        type: "object",
        required: ["kind"],
        properties: { kind: { enum: ["cache", "record", "link", "file"] } },
      },
    },
  },
});

/** `text` as JSON checked by `validate`, or null when it is not JSON or fails the check. */
export function parseJsonAs<T>(text: string, validate: ValidateFunction<T>): T | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return validate(value) ? value : null;
}

/** `text` as TOML checked by `validate`; throws when it is not TOML, null when it fails the check. */
export function parseTomlAs<T>(text: string, validate: ValidateFunction<T>): T | null {
  const value: object = Bun.TOML.parse(text);
  return validate(value) ? value : null;
}
