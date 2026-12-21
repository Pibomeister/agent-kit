/**
 * Where a host home keeps the `ak` plugin, and how its `ak` records are read and written.
 *
 * Layouts verified with isolated homes and a local `dist/` bundle, no model
 * call (`docs/decisions/0020-cohort-activation-and-rollback.md`):
 *
 * - Claude Code (`CLAUDE_CONFIG_DIR`): `plugins/cache/agent-kit/ak/<version>/`,
 *   enablement in `settings.json` `enabledPlugins["ak@agent-kit"]`, and the
 *   install record in `plugins/installed_plugins.json` `plugins["ak@agent-kit"]`.
 * - Codex (`CODEX_HOME`): `plugins/cache/agent-kit/ak/<version>/` and
 *   `config.toml` `[plugins."ak@agent-kit"] enabled`.
 *
 * Every write changes the `ak@agent-kit` record and no other value. Codex
 * `config.toml` is edited line by line, so every other line, the hook trust
 * records included, stays byte for byte. Claude Code's `settings.json` is
 * parsed and written back as two-space JSON, the layout Claude Code itself
 * writes: every other key and value is kept, but a file laid out differently
 * by hand comes back in that layout. `installed_plugins.json` takes the same
 * treatment only when a restore writes the saved install record back; a
 * switch never writes it. Only member homes are written, which is what keeps
 * one cohort's switch from touching another cohort's homes, and a record file
 * that is a symlink, or whose directory resolves outside its home, is refused
 * rather than written through.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import type { ValidateFunction } from "ajv/dist/2020.js";

import {
  parseJsonAs,
  parseTomlAs,
  validClaudeSettings,
  validCodexConfig,
  validInstalledIndex,
  validJson,
} from "./json.ts";
import {
  assertPlainFileTarget,
  canonicalPath,
  isInsidePath,
  lstatOrNull,
  probeWritableFile,
  writeAtomic,
  WriteRefusedError,
} from "./tree.ts";

const PLUGIN_ID = "ak@agent-kit";
export type HostKind = "claude" | "codex";

/** The directory holding every installed `ak` version in `home`. */
export function cacheDir(home: string): string {
  return join(home, "plugins", "cache", "agent-kit", "ak");
}

/** The version directories under the cache, sorted; empty when the cache is absent. */
export function cachedVersions(home: string): string[] {
  const dir = cacheDir(home);
  if (lstatOrNull(dir) === null) return [];
  return readdirSync(dir)
    .filter((name) => !name.includes(".ak-rollback-") && statSync(join(dir, name)).isDirectory())
    .toSorted();
}

/**
 * The `ak` state one home records: enablement, and for Claude Code the
 * install record. `undefined` means the key is absent, which a restore puts
 * back by deleting the key.
 */
interface HostRecord {
  enabled: boolean | undefined;
  /** Claude Code only: the JSON of `installed_plugins.json` `plugins["ak@agent-kit"]`. */
  installed?: string | undefined;
}

export class HostFileError extends Error {}

export function assertHomeDirectory(home: string): void {
  const stat = lstatOrNull(home);
  if (stat === null) throw new HostFileError(`${home} does not exist; nothing was changed`);
  if (!stat.isDirectory()) throw new HostFileError(`${home} is not a directory; nothing was changed`);
}

function readText(path: string): string | null {
  const stat = lstatOrNull(path);
  if (stat === null) return null;
  if (stat.isSymbolicLink())
    throw new HostFileError(`${path} is a symlink; refusing to write through it; nothing was changed`);
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new HostFileError(`${path} cannot be read (${reason}); nothing was changed`);
  }
}

function readJsonFile<T>(path: string, validate: ValidateFunction<T>, empty: T): T {
  const text = readText(path);
  if (text === null) return empty;
  const value = parseJsonAs(text, validate);
  if (value === null) throw new HostFileError(`${path} is not valid JSON of the expected shape; nothing was changed`);
  return value;
}

const settingsPath = (home: string) => join(home, "settings.json");
const installedPath = (home: string) => join(home, "plugins", "installed_plugins.json");
const configPath = (home: string) => join(home, "config.toml");

/** The files a home's `ak` records live in, for the preflight and the report. */
export function recordFiles(kind: HostKind, home: string): string[] {
  return kind === "claude" ? [settingsPath(home), installedPath(home)] : [configPath(home)];
}

/**
 * Throw HostFileError when writing `file` would not land as a plain file
 * inside `home`: the file is a symlink or not a regular file, its directory
 * resolves outside the home's real location, or (with `probe`) its directory
 * cannot be written at all. Checked before any member is written and again
 * at each write, so a link planted between the two still goes nowhere.
 */
function assertRecordTarget(home: string, file: string, probe: boolean): void {
  try {
    assertPlainFileTarget(file);
    if (!isInsidePath(canonicalPath(home), canonicalPath(dirname(file))))
      throw new WriteRefusedError(`${file} resolves outside ${home}; refusing to write it`);
    if (probe) probeWritableFile(file);
  } catch (error) {
    if (error instanceof WriteRefusedError) throw new HostFileError(`${error.message}; nothing was changed`);
    throw error;
  }
}

export function readRecord(kind: HostKind, home: string): HostRecord {
  if (kind === "codex") return { enabled: codexEnabled(home) };
  const settings = readJsonFile(settingsPath(home), validClaudeSettings, {});
  const index = readJsonFile(installedPath(home), validInstalledIndex, {});
  const installed = index.plugins?.[PLUGIN_ID];
  return {
    enabled: settings.enabledPlugins?.[PLUGIN_ID],
    installed: installed === undefined ? undefined : JSON.stringify(installed),
  };
}

/** Write `record` into the home. Claude's install record is written only when `record` carries the key. */
export function writeRecord(kind: HostKind, home: string, record: HostRecord): void {
  if (kind === "codex") {
    const path = configPath(home);
    assertRecordTarget(home, path, false);
    const before = readText(path) ?? "";
    const after = setCodexEnabled(before, record.enabled);
    if (after !== before) writeAtomic(path, after);
    if (codexEnabled(home) !== record.enabled)
      throw new HostFileError(`${path} did not read back enabled = ${String(record.enabled)}`);
    return;
  }
  const sPath = settingsPath(home);
  assertRecordTarget(home, sPath, false);
  const settingsExisted = lstatOrNull(sPath) !== null;
  const settings = readJsonFile(sPath, validClaudeSettings, {});
  // An undefined member is dropped by JSON.stringify, which is how an absent key is put back.
  const plugins = { ...settings.enabledPlugins, [PLUGIN_ID]: record.enabled };
  const keepPlugins = settings.enabledPlugins !== undefined || record.enabled !== undefined;
  const nextSettings = { ...settings, enabledPlugins: keepPlugins ? plugins : undefined };
  if (settingsExisted || record.enabled !== undefined) writeAtomic(sPath, `${JSON.stringify(nextSettings, null, 2)}\n`);
  if (!("installed" in record)) return;
  const iPath = installedPath(home);
  assertRecordTarget(home, iPath, false);
  if (lstatOrNull(iPath) === null && record.installed === undefined) return;
  const index = readJsonFile(iPath, validInstalledIndex, { version: 2 });
  const saved = record.installed === undefined ? undefined : parseJsonAs(record.installed, validJson);
  if (saved === null) throw new HostFileError(`the saved install record for ${home} is not JSON`);
  const entries = { ...index.plugins, [PLUGIN_ID]: saved };
  writeAtomic(iPath, `${JSON.stringify({ ...index, plugins: entries }, null, 2)}\n`);
}

/**
 * Throws HostFileError when a record file exists and cannot be parsed, is a
 * symlink or resolves outside the home, cannot be written, or, for Codex,
 * when the edit this tool would make does not read back as intended. Runs
 * for every member before any of them is written, so a switch is refused
 * whole rather than left half done.
 */
export function preflightRecord(kind: HostKind, home: string): void {
  assertHomeDirectory(home);
  readRecord(kind, home);
  for (const file of recordFiles(kind, home)) assertRecordTarget(home, file, true);
  if (kind !== "codex") return;
  const text = readText(configPath(home));
  if (text === null) return;
  for (const value of [true, false]) {
    let edited: boolean | undefined;
    try {
      edited = tomlEnabled(setCodexEnabled(text, value));
    } catch {
      edited = undefined;
    }
    if (edited !== value)
      throw new HostFileError(`${configPath(home)} has an ak table this tool cannot edit; nothing was changed`);
  }
}

function tomlEnabled(text: string): boolean | undefined {
  const config = parseTomlAs(text, validCodexConfig);
  if (config === null) throw new HostFileError("config.toml has an ak table whose enabled is not a boolean");
  return config.plugins?.[PLUGIN_ID]?.enabled;
}

function codexEnabled(home: string): boolean | undefined {
  const path = configPath(home);
  const text = readText(path);
  if (text === null) return undefined;
  try {
    return tomlEnabled(text);
  } catch {
    throw new HostFileError(`${path} is not valid TOML of the expected shape; nothing was changed`);
  }
}

/** `[plugins."ak@agent-kit"]`, quoted either way. */
const AK_HEADER = /^\s*\[\s*plugins\s*\.\s*(?:"ak@agent-kit"|'ak@agent-kit')\s*\]\s*(?:#.*)?$/;
const ANY_HEADER = /^\s*\[/;
const ENABLED_LINE = /^\s*enabled\s*=/;

/** One line of a config file, split from the ending it carried. */
interface Line {
  text: string;
  eol: string;
}

function splitLines(text: string): Line[] {
  return (text.match(/[^\n]*\n|[^\n]+$/g) ?? []).map((part) => {
    const eol = part.endsWith("\r\n") ? "\r\n" : part.endsWith("\n") ? "\n" : "";
    return { text: part.slice(0, part.length - eol.length), eol };
  });
}

const joinLines = (lines: Line[]): string => lines.map((line) => `${line.text}${line.eol}`).join("");

/**
 * The config text with the `ak` table's `enabled` set to `value`, or with the
 * table removed when `value` is undefined and the table holds nothing else.
 * Every other line is kept as it was, each with its own line ending; a line
 * this function adds takes the ending of the line it follows.
 */
export function setCodexEnabled(text: string, value: boolean | undefined): string {
  const lines = splitLines(text);
  const header = lines.findIndex((line) => AK_HEADER.test(line.text));
  const table = lines[header];
  const eol = table?.eol || lines.findLast((line) => line.eol !== "")?.eol || "\n";
  if (table === undefined) {
    if (value === undefined) return text;
    const last = lines.at(-1);
    const body = last !== undefined && last.eol === "" ? [...lines.slice(0, -1), { text: last.text, eol }] : lines;
    const gap = body.length === 0 ? [] : [{ text: "", eol }];
    return joinLines([
      ...body,
      ...gap,
      { text: `[plugins."${PLUGIN_ID}"]`, eol },
      { text: `enabled = ${String(value)}`, eol },
    ]);
  }
  let end = lines.length;
  for (let i = header + 1; i < lines.length; i += 1)
    if (ANY_HEADER.test(lines[i]?.text ?? "")) {
      end = i;
      break;
    }
  const block = lines.slice(header + 1, end);
  const enabledAt = block.findIndex((line) => ENABLED_LINE.test(line.text));
  if (value === undefined) {
    const rest = block.filter((_line, index) => index !== enabledAt);
    if (rest.every((line) => line.text.trim() === "")) {
      const start = header > 0 && lines[header - 1]?.text.trim() === "" ? header - 1 : header;
      return joinLines([...lines.slice(0, start), ...lines.slice(end)]);
    }
    return joinLines([...lines.slice(0, header + 1), ...rest, ...lines.slice(end)]);
  }
  const replacement = `enabled = ${String(value)}`;
  const nextBlock = [...block];
  const current = enabledAt === -1 ? undefined : block[enabledAt];
  if (current === undefined) {
    table.eol = eol;
    nextBlock.unshift({ text: replacement, eol });
  } else nextBlock[enabledAt] = { text: replacement, eol: current.eol };
  return joinLines([...lines.slice(0, header + 1), ...nextBlock, ...lines.slice(end)]);
}

/** The marketplace source a Codex home installed `ak` from, when it is a local directory. */
export function codexLocalSource(home: string): string | null {
  const text = readText(configPath(home));
  if (text === null) return null;
  try {
    const market = parseTomlAs(text, validCodexConfig)?.marketplaces?.["agent-kit"];
    if (market?.source_type !== "local" || market.source === undefined) return null;
    return market.source.replace(/^\\\\\?\\/, "");
  } catch {
    return null;
  }
}
