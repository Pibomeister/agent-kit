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

const ABSOLUTE_PATH = { type: "string", pattern: "^(/|[A-Za-z]:[\\\\/])" };
const HEX64 = { type: "string", pattern: "^[0-9a-f]{64}$" };
const COHORT_NAME_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$";

const HOME = {
  type: "object",
  required: ["host", "home"],
  properties: { host: { enum: ["claude", "codex"] }, home: ABSOLUTE_PATH },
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
          name: { type: "string", pattern: COHORT_NAME_PATTERN },
          homes: { type: "array", minItems: 1, items: HOME },
          runtime: ABSOLUTE_PATH,
          files: { type: "array", items: ABSOLUTE_PATH },
          state: { enum: ["on", "off"] },
        },
      },
    },
  },
});

/**
 * The full generation shape. Every entry kind names its required fields and
 * pins paths absolute and digests to sha256 hex, so a manifest edited to aim
 * a restore or a delete elsewhere fails here, before any path is used. Which
 * cohort owns those paths is checked where the cohort is known.
 */
export const validGeneration: ValidateFunction<Generation> = ajv.compile<Generation>({
  type: "object",
  required: ["id", "cohort", "reason", "created_at", "cohort_state", "entries"],
  properties: {
    id: { type: "integer", minimum: 1, maximum: 999_999 },
    cohort: { type: "string", pattern: COHORT_NAME_PATTERN },
    reason: { type: "string", minLength: 1 },
    created_at: { type: "string", minLength: 1 },
    restored_at: { type: "string", minLength: 1 },
    cohort_state: { enum: ["on", "off", null] },
    entries: {
      type: "array",
      minItems: 1,
      items: {
        anyOf: [
          {
            type: "object",
            additionalProperties: false,
            required: ["kind", "host", "home", "path", "digest", "files"],
            properties: {
              kind: { const: "cache" },
              host: { enum: ["claude", "codex"] },
              home: ABSOLUTE_PATH,
              path: ABSOLUTE_PATH,
              digest: { anyOf: [HEX64, { type: "null" }] },
              files: { type: "object", additionalProperties: { type: "string" } },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["kind", "host", "home", "enabled"],
            anyOf: [
              { properties: { host: { const: "claude" } }, required: ["installed"] },
              { properties: { host: { const: "codex" } }, not: { required: ["installed"] } },
            ],
            properties: {
              kind: { const: "record" },
              host: { enum: ["claude", "codex"] },
              home: ABSOLUTE_PATH,
              enabled: { type: ["boolean", "null"] },
              installed: { type: ["string", "null"] },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["kind", "path", "target", "target_present"],
            properties: {
              kind: { const: "link" },
              path: ABSOLUTE_PATH,
              target: { anyOf: [{ type: "string", minLength: 1, pattern: "^[^\\u0000]+$" }, { type: "null" }] },
              target_present: { type: "boolean" },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["kind", "path", "sha256"],
            properties: {
              kind: { const: "file" },
              path: ABSOLUTE_PATH,
              sha256: { anyOf: [HEX64, { type: "null" }] },
              mode: { type: "integer", minimum: 0, maximum: 0o7777 },
            },
          },
        ],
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
