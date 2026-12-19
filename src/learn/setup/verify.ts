/**
 * `ak learn setup verify` — check that the wiring, the scheduler unit, the
 * ledgers and the judge are all in place. Reads only.
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { splitCommand } from "../core/config.ts";
import type { LearnContext } from "../core/context.ts";
import { type Loop, loopDir, mainRepoRoot } from "../core/paths.ts";
import { readJson } from "../core/store.ts";
import { readRegistry, unknownRepo } from "../memory/registry.ts";
import { judgeBinary } from "./doctor.ts";
import { LABEL, schedulerKind, unitArgv, unitPaths } from "./schedule.ts";
import { fileScope, scopeText, unitScopeDiffers } from "./scope.ts";
import {
  CONTEXT_OBSERVATIONS,
  claudeSettingsPath,
  codexHome,
  countHook,
  type HookDoc,
  hookCommands,
  hostHome,
  hostHooks,
  MEM_MODE,
  memDir,
  ourHookCommands,
  type SetupDeps,
  wiredCommands,
  wiredCount,
  wireRefusal,
} from "./wire.ts";

export interface VerifyResult {
  label: string;
  ok: boolean;
  detail: string;
}

const LOOPS: readonly Loop[] = ["review", "memory", "skills"];

/** The `ak` path a wired command line runs: the absolute argument just before `learn`. A bare `ak` is resolved from PATH at run time and is not checked. */
function wiredAkPath(argv: readonly string[]): string[] {
  const at = argv.indexOf("learn");
  const path = at > 0 ? (argv[at - 1] ?? "") : "";
  return isAbsolute(path) ? [path] : [];
}

/** Every `ak` path the wiring names, in its hooks and its unit. A plugin update moves the bundle and leaves them behind. */
function wiredAkPaths(hookLines: readonly string[], unit: string | null): string[] {
  const commands = hookLines.map((command) => splitCommand(command));
  if (unit !== null && existsSync(unit)) {
    try {
      commands.push(unitArgv(readFileSync(unit, "utf8")));
    } catch {
      // An unreadable unit is reported by the unit checks; it names no path to test here.
    }
  }
  return [...new Set(commands.flatMap(wiredAkPath))];
}

export function verifyChecks(ctx: LearnContext, deps: SetupDeps, repo?: string): VerifyResult[] {
  const out: VerifyResult[] = [];
  const check = (label: string, ok: boolean, detail = "") => out.push({ label, ok, detail });

  const claude = readJson<HookDoc>(claudeSettingsPath(ctx), {});
  for (const [event, verb] of [
    ["SessionStart", "session-start"],
    ["UserPromptSubmit", "prompt --machine-only"],
    ["Stop", "stop"],
  ] as const) {
    const n = countHook(claude, event, verb);
    check(`claude ${event} hook`, n === 1, `${n} entries`);
  }
  const hookLines = ourHookCommands(claude);
  const codexHooks = join(codexHome(ctx, deps), "hooks.json");
  if (existsSync(codexHooks)) {
    const codex = readJson<HookDoc>(codexHooks, {});
    hookLines.push(...ourHookCommands(codex));
    for (const [event, verb, unlabeled] of [
      ["SessionStart", "session-start --source codex", "session-start"],
      ["UserPromptSubmit", "prompt --source codex", "prompt"],
      ["Stop", "stop --source codex", null],
    ] as const) {
      const n = countHook(codex, event, verb);
      // An entry wired before it carried --source codex labels Codex events as Claude's; `setup wire` updates it in place.
      const old = unlabeled === null ? 0 : countHook(codex, event, unlabeled);
      const detail =
        old === 0
          ? `${n} entries`
          : `${n} entries, ${old} without --source codex: run \`ak learn setup wire\`, then re-trust it in Codex /hooks`;
      check(`codex ${event} hook`, n === 1 && old === 0, detail);
    }
  }
  // A host installed after the last wire shows up here as a failed check, which is the prompt to wire again.
  const hooks = hostHooks(hookCommands(deps));
  for (const host of ["droid", "grok", "kimi"] as const) {
    if (!existsSync(hostHome(ctx, deps, host))) continue;
    const refusal = wireRefusal(ctx, deps, host);
    if (refusal !== null) {
      check(`${host} hooks`, false, `not wired: ${refusal}`);
      continue;
    }
    hookLines.push(...wiredCommands(ctx, deps, host));
    for (const spec of hooks[host]) {
      const n = wiredCount(ctx, deps, host, spec);
      check(`${host} ${spec.event} hook`, n === 1, `${n} entries`);
    }
  }

  if (existsSync(ctx.config.memDb)) {
    const dir = memDir(ctx, deps);
    const settings = readJson<Record<string, unknown>>(join(dir, "settings.json"), {});
    check(
      "claude-mem observation budget",
      settings.CLAUDE_MEM_CONTEXT_OBSERVATIONS === CONTEXT_OBSERVATIONS,
      String(settings.CLAUDE_MEM_CONTEXT_OBSERVATIONS),
    );
    check("claude-mem mode file", existsSync(join(dir, "modes", `${MEM_MODE}.json`)));
  }

  const kind = schedulerKind(deps);
  const paths = unitPaths(deps, kind);
  const entries = wiredAkPaths(hookLines, paths?.unit ?? null);
  if (entries.length > 0) {
    const missing = entries.filter((entry) => !existsSync(entry));
    check(
      "ak entry exists",
      missing.length === 0,
      missing.length === 0 ? entries.join(" ") : `missing: ${missing.join(" ")}`,
    );
  }
  if (paths !== null) {
    check(`${kind} unit written`, existsSync(paths.unit), paths.unit);
    if (paths.timer !== undefined) check(`${kind} timer written`, existsSync(paths.timer), paths.timer);
    if (kind === "launchd") check("launchd job loaded", deps.run(["launchctl", "list"]).stdout.includes(LABEL));
  } else if (kind === "cron") {
    check("crontab line", deps.run(["crontab", "-l"]).stdout.includes("learn memory tick"));
  } else {
    check("scheduler", false, "no launchd, systemd or cron; run the tick from your own scheduler");
  }

  const roots: string[] = [];
  if (repo !== undefined) {
    const start = resolve(ctx.cwd, repo);
    const root = mainRepoRoot(start);
    if (root === null) check("repository", false, `not inside a git repository: ${unknownRepo(ctx.config, start)}`);
    roots.push(root ?? start);
  } else {
    roots.push(...Object.values(readRegistry(ctx.config)).map((entry) => entry.root));
  }
  if (roots.length === 0) check("seeded projects", false, "none registered; run `ak learn setup seed --repo P`");
  for (const root of roots) {
    for (const loop of LOOPS) {
      const dir = loopDir(ctx.config, root, loop);
      check(`${loop} ledger (${root})`, existsSync(join(dir, ".git")), dir);
    }
  }

  // Reported, never failed: unscoped and a scope that allows nothing are both deliberate settings.
  check("repo scope", true, scopeText(ctx.config));
  // Neither the hook commands nor the unit carry AK_LEARN_REPOS: a scope that lives only in this shell reaches neither.
  check("hooks and scheduled tick scope", !unitScopeDiffers(ctx), scopeText(fileScope(ctx)));

  const judge = judgeBinary(ctx, deps);
  check("judge command resolvable", judge !== null, judge ?? ctx.config.judgeCommand.join(" "));
  return out;
}

export function verify(ctx: LearnContext, deps: SetupDeps, repo?: string): number {
  const results = verifyChecks(ctx, deps, repo);
  for (const result of results)
    ctx.io.out(`  ${result.ok ? "PASS" : "FAIL"}  ${result.label}${result.detail === "" ? "" : `  ${result.detail}`}`);
  const failed = results.filter((result) => !result.ok).length;
  ctx.io.out(failed === 0 ? "\nall checks passed" : `\n${failed} checks failed`);
  return failed === 0 ? 0 : 1;
}
