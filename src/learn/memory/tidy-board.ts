/**
 * Optional Vercel Board post for one tidy run. Local history remains the
 * source of truth for undo. A board failure is reported and never rolls back
 * the home.
 *
 * CLI contract is @vercel/board v0.56 (`board` / `vb`): `post <channel>
 * --file - --url <API_URL> --idempotency-key <k> --json [--as <profile>]
 * [--label k=v]`. Firstmate's wrap is FM_BOARD_CLI plus --url. Posting is off
 * when the CLI or URL is unset.
 */
import { basename } from "node:path";
import Ajv from "ajv";
import { splitCommand } from "../core/config.ts";
import type { LearnIo } from "../core/context.ts";
import { run } from "../core/proc.ts";
import { scrubSecrets } from "../core/secrets.ts";
import {
  isProtectedSkip,
  lossUse,
  type CheckedOp,
  type SnapshotLine,
  type TidyLossUse,
  type TidyOp,
} from "./tidy-ops.ts";

export const DEFAULT_BOARD_CHANNEL = "orcabots/memory";
export const BOARD_POST_TIMEOUT_MS = 20_000;
export const BOARD_TEXT_MAX = 9_000;
const CHANNEL_NAME = /^[a-z0-9][a-z0-9/_-]{0,62}$/;
const BOT_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;

export interface TidyBoardTarget {
  cli: string[];
  url: string;
  channel: string;
  profile: string | null;
}

export interface TidyBoardReport {
  bot: string;
  home: string;
  id: string;
  mode: "apply" | "dry-run";
  applied: readonly TidyOp[];
  skipped: readonly string[];
  protectedSkips: readonly string[];
  loss: readonly TidyLossUse[];
  files: readonly string[];
  undo: string | null;
}

export interface TidyBoardPostResult {
  posted: boolean;
  detail: string;
}

interface BoardPostJson {
  outcome: "posted";
}

const isBoardPosted = new Ajv({ strict: false }).compile<BoardPostJson>({
  type: "object",
  required: ["outcome"],
  properties: { outcome: { const: "posted" }, message: { type: "object" } },
});

function envText(env: NodeJS.ProcessEnv, name: string): string | null {
  const raw = env[name];
  if (raw === undefined) return null;
  const text = raw.trim();
  return text === "" ? null : text;
}

export function botNameOf(home: string): string {
  const base = basename(home)
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, "-");
  const clipped = base.replaceAll(/^-+|-+$/g, "");
  return BOT_NAME.test(clipped) ? clipped : "bot";
}

export function tidyBoardChannel(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const text = raw.trim();
  return CHANNEL_NAME.test(text) ? text : null;
}

/**
 * CLI and URL must both be set. Channel comes from AK_LEARN_BOARD_CHANNEL,
 * then the home setting, then orcabots/memory. An invalid channel is not a
 * target: the caller reports it rather than posting to a guessed name.
 */
export function providedBoardChannel(
  env: NodeJS.ProcessEnv,
  settingsChannel: string | null,
): { channel: string } | { refused: string } {
  const envRaw = envText(env, "AK_LEARN_BOARD_CHANNEL");
  if (envRaw !== null) {
    const channel = tidyBoardChannel(envRaw);
    return channel === null ? { refused: envRaw } : { channel };
  }
  if (settingsChannel !== null && settingsChannel !== "") {
    const channel = tidyBoardChannel(settingsChannel);
    return channel === null ? { refused: settingsChannel } : { channel };
  }
  return { channel: DEFAULT_BOARD_CHANNEL };
}

export function resolveTidyBoard(env: NodeJS.ProcessEnv, settingsChannel: string | null): TidyBoardTarget | null {
  const cliRaw = envText(env, "FM_BOARD_CLI") ?? envText(env, "AK_LEARN_BOARD_CLI");
  const url = envText(env, "FM_BOARD_URL") ?? envText(env, "BOARD_URL");
  if (cliRaw === null || url === null) return null;
  const cli = splitCommand(cliRaw);
  if (cli[0] === undefined || cli[0] === "") return null;
  const pick = providedBoardChannel(env, settingsChannel);
  if ("refused" in pick) return null;
  return { cli, url, channel: pick.channel, profile: envText(env, "BOARD_PROFILE") };
}

export function tidyBoardReport(input: {
  home: string;
  id: string;
  mode: "apply" | "dry-run";
  snapshot: readonly SnapshotLine[];
  checked: readonly CheckedOp[];
  skipped: readonly string[];
  files: readonly string[];
  undoable: boolean;
}): TidyBoardReport {
  const bot = botNameOf(input.home);
  const applied = input.checked.filter((row) => row.skip === null).map((row) => row.op);
  const protectedSkips = input.skipped.filter((why) => isProtectedSkip(why));
  return {
    bot,
    home: input.home,
    id: input.id,
    mode: input.mode,
    applied,
    skipped: input.skipped,
    protectedSkips,
    loss: lossUse(input.snapshot, input.checked),
    files: input.files,
    undo: input.undoable ? `ak learn memory undo ${input.id} --home ${input.home}` : null,
  };
}

function opLine(op: TidyOp): string {
  if (op.op === "merge") return `merge keep ${op.keep} from ${op.lines.join(", ")}`;
  if (op.op === "retire") return `retire ${op.line} (${op.reason})`;
  const names = op.range !== undefined ? `range ${op.range.join("..")}` : (op.lines ?? []).join(", ");
  return `demote ${names} -> memory/${op.topic}.md`;
}

function section(title: string, lines: readonly string[]): string[] {
  if (lines.length === 0) return [`${title}: none`];
  return [`${title} (${lines.length}):`, ...lines.map((line) => `  ${line}`)];
}

export function formatTidyBoardMessage(report: TidyBoardReport): string {
  const loss =
    report.loss.length === 0
      ? "loss cap: n/a"
      : `loss cap: ${report.loss.map((row) => `${row.file} ${row.used}/${row.cap}`).join("; ")}`;
  const undo =
    report.undo === null
      ? "undo: dry-run wrote no history row; undo is only for an applied run."
      : `undo: ${report.undo}`;
  const lines = [
    `${report.bot} memory tidy  ${report.mode}  run=${report.id}`,
    `home: ${report.home}`,
    ...section(
      "applied",
      report.applied.map((op) => opLine(op)),
    ),
    ...section("skipped", report.skipped),
    ...section("protected", report.protectedSkips),
    loss,
    report.files.length === 0 ? "files: none" : `files: ${report.files.join(", ")}`,
    undo,
  ];
  const text = `${lines.join("\n")}\n`;
  return text.length <= BOARD_TEXT_MAX ? text : `${text.slice(0, BOARD_TEXT_MAX)}\n`;
}

export function tidyBoardArgv(target: TidyBoardTarget, report: TidyBoardReport): string[] {
  const argv = [
    ...target.cli,
    "post",
    target.channel,
    "--file",
    "-",
    "--url",
    target.url,
    "--idempotency-key",
    `${report.bot}:${report.id}`,
    "--json",
    "--label",
    "kind=memory-tidy",
    "--label",
    `bot=${report.bot}`,
    "--label",
    `run=${report.id}`,
    "--label",
    `mode=${report.mode}`,
  ];
  if (target.profile !== null) argv.push("--as", target.profile);
  return argv;
}

function redactEnvSecrets(text: string, env: NodeJS.ProcessEnv): string {
  const values: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value.length < 8) continue;
    if (name === "BOARD_TOKEN" || name.endsWith("TOKEN") || name.endsWith("SECRET")) values.push(value);
  }
  let out = text;
  for (const value of values.toSorted((a, b) => b.length - a.length)) out = out.split(value).join("[redacted]");
  return out;
}

function postedFrom(stdout: string): boolean {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return isBoardPosted(parsed);
  } catch {
    return false;
  }
}

/** Spawn the board CLI. Never throws; never prints a token. */
export function postTidyBoard(
  target: TidyBoardTarget,
  report: TidyBoardReport,
  env: NodeJS.ProcessEnv,
  io: LearnIo,
): TidyBoardPostResult {
  const argv = tidyBoardArgv(target, report);
  const body = formatTidyBoardMessage(report);
  const result = run(argv, { input: body, env, timeoutMs: BOARD_POST_TIMEOUT_MS });
  if (result.timedOut) {
    const detail = "tidy: board post timed out; local history is unchanged";
    io.err(detail);
    return { posted: false, detail };
  }
  if (result.code === 0 && postedFrom(result.stdout)) {
    const detail = `tidy: board posted to ${target.channel}`;
    io.out(detail);
    return { posted: true, detail };
  }
  const stderr = scrubSecrets(redactEnvSecrets(result.stderr.trim(), env)).text.slice(0, 400);
  const detail =
    stderr === ""
      ? `tidy: board post failed (exit ${result.code}); local history is unchanged`
      : `tidy: board post failed (exit ${result.code}): ${stderr}`;
  io.err(detail);
  return { posted: false, detail };
}
