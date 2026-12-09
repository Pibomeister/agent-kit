/**
 * Records the judge labels the comparison reads. Manual, and it spends: one call of the doctor's
 * own judge (`commandJudge`, subscription only, exactly as `ak learn doctor run` makes it) per
 * session per pass. Not part of `bun test`.
 *
 *   bun tests/learn/evals/false-rewrite/score-sessions.ts [--cases FILE] [--passes N] [--max-calls N] [--repo DIR]...
 *
 * Every `session` case whose judge is `pending`, or `scored` with fewer than N passes, is located
 * among the local Claude Code and Codex sessions by its `source` (`<host>:<native session id>`),
 * scored once per missing pass through `scoreSessions`, and written back as labels only: no reason,
 * no transcript text and no path leaves the machine in `cases.json`. Skills come from each `--repo`
 * (project skills) and the global skill homes, as `ak learn doctor run --global-skills` finds them.
 * A pass the judge could not score stays missing, and the case stays `pending`, so the comparison
 * refuses to run on it.
 */
import { writeFileSync } from "node:fs";

import type { LearnContext } from "../../../../src/learn/core/context.ts";
import { loadConfig } from "../../../../src/learn/core/config.ts";
import { commandJudge } from "../../../../src/learn/core/judge.ts";
import { collect, defaultHomes, DOCTOR_HOSTS } from "../../../../src/learn/doctor/collect.ts";
import { scoreSessions } from "../../../../src/learn/doctor/score.ts";
import { CASES_FILE, loadCaseFile } from "./compare.ts";
import type { JudgeLabels } from "./types.ts";

const argv = process.argv.slice(2);
const values = (name: string): string[] =>
  argv.flatMap((arg, index) => (arg === name && argv[index + 1] !== undefined ? [argv[index + 1] ?? ""] : []));
const file = values("--cases")[0] ?? CASES_FILE;
const passes = Number(values("--passes")[0] ?? "1");
const maxCalls = Number(values("--max-calls")[0] ?? "40");
if (!Number.isInteger(passes) || passes < 1 || !Number.isInteger(maxCalls) || maxCalls < 0) {
  console.error("--passes must be an integer of at least 1 and --max-calls a non-negative integer");
  process.exit(2);
}

const document = loadCaseFile(file);
const config = loadConfig(process.env);
const ctx: LearnContext = {
  cwd: process.cwd(),
  io: { out: (line) => console.log(line), err: (line) => console.error(line) },
  config,
  judge: commandJudge(config, { subscriptionOnly: true }),
  env: process.env,
};
const homes = defaultHomes(process.env, config.configDir);
const collection = collect(
  {
    hosts: DOCTOR_HOSTS,
    repos: [],
    worktrees: [],
    days: 3650,
    maxSessions: 100_000,
    perSkill: 100_000,
    noSkill: 100_000,
    includeGlobalSkills: true,
    ...homes,
    skillDirs: values("--repo").flatMap((repo) => [
      `${repo}/skills`,
      `${repo}/.agents/skills`,
      `${repo}/.claude/skills`,
    ]),
    now: Date.now(),
  },
  process.env,
);
const bySource = new Map(collection.sampled.map((session) => [`${session.host}:${session.id}`, session]));

let calls = 0;
for (const item of document.cases) {
  if (item.kind !== "session" || item.judge.status === "not_applicable") continue;
  const have = item.judge.status === "scored" ? item.judge.passes : [];
  const session = bySource.get(item.source);
  if (session === undefined) {
    console.error(`${item.id}: ${item.source} not found among local sessions; left as is`);
    continue;
  }
  item.skills_used = session.skills_used;
  item.corrections = session.stats.corrections;
  const recorded: JudgeLabels[] = [...have];
  while (recorded.length < passes && calls < maxCalls) {
    calls += 1;
    const [score] = scoreSessions(ctx, [session], collection.skills, "false-rewrite-eval");
    if (score === undefined || score.status !== "scored") {
      console.error(`${item.id}: pass ${recorded.length + 1} unavailable: ${score?.why ?? "no score"}`);
      break;
    }
    const { efficiency, code_quality, procedure_compliance, verbosity } = score.results;
    if (!efficiency || !code_quality || !procedure_compliance || !verbosity) {
      console.error(`${item.id}: pass ${recorded.length + 1} unavailable: a rubric came back without a label`);
      break;
    }
    recorded.push({
      efficiency: efficiency.label,
      code_quality: code_quality.label,
      procedure_compliance: procedure_compliance.label,
      verbosity: verbosity.label,
    });
    console.log(`${item.id}: pass ${recorded.length} ${JSON.stringify(recorded.at(-1))}`);
  }
  item.judge = recorded.length > 0 ? { status: "scored", passes: recorded } : { status: "pending" };
  writeFileSync(file, `${JSON.stringify(document, null, 1)}\n`);
}
console.log(`judge calls: ${calls} (cap ${maxCalls})`);
