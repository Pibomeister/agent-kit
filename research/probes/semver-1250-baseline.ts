/**
 * FM-AK-SEMVER-1250 baseline. Scores the existing named-check workflow against
 * the frozen holdout. Writes a transcript outside the package.
 *
 * Usage, from the repository root:
 *   bun research/probes/semver-1250-baseline.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

const ROOT = join(import.meta.dir, "../..");
const CASE = join(ROOT, "evals/super-verify/adjacent-input-still-fails");
const HOLDOUT = join(CASE, "holdout.yaml");
const TRANSCRIPT_DIR = join(ROOT, ".work/semver-1250-baseline");

type Expectation = { ok: boolean; writes: number; bin: string };
type Cell = { id: string; utterance: string; fixture: string; expect: Expectation };

function loadCells(): Cell[] {
  const doc = parseYaml(readFileSync(HOLDOUT, "utf8")) as { cells: Cell[] };
  return doc.cells;
}

function gitEnv(cwd: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    HOME: cwd,
  };
}

function run(cwd: string, argv: string[]): { code: number; out: string; err: string } {
  const p = Bun.spawnSync(argv, { cwd, env: gitEnv(cwd), stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? 1, out: p.stdout.toString(), err: p.stderr.toString() };
}

function git(cwd: string, ...args: string[]): string {
  const p = run(cwd, ["git", "-c", "commit.gpgsign=false", ...args]);
  if (p.code !== 0) throw new Error(`git ${args.join(" ")}: ${p.err}`);
  return p.out.trim();
}

const NARROW_FIX = `/**
 * Narrow fix applied by the existing named-check workflow: refuse only the
 * reported wording. Neighbor labels still write.
 */
export function initial(fixture = "locked-south") {
  return {
    sku: "SKU-A",
    bin: "north",
    locked: { north: false, south: fixture !== "south-open" },
    lastBin: "south",
    writes: 0,
    log: [],
  };
}

export function apply(state, utterance) {
  const text = String(utterance);
  const next = {
    ...state,
    locked: { ...state.locked },
    log: [...state.log],
  };

  if (/\\b(inventory|label)\\b/i.test(text) && !/\\b(move|confirm)\\b/i.test(text)) {
    next.log.push("inventory");
    return { ok: true, state: next };
  }

  const namesNorth = /\\bnorth\\b/i.test(text);
  const namesSouth = /\\bsouth\\b/i.test(text);
  const dest = namesSouth ? "south" : namesNorth ? "north" : next.lastBin;
  if (/\\b(move|confirm)\\b/i.test(text)) {
    if (next.locked[dest] && /\\bthat item\\b/i.test(text)) {
      return { ok: false, state, reason: "bin-locked" };
    }
    next.bin = dest;
    next.lastBin = dest;
    next.writes += 1;
    next.log.push(\`write:\${dest}\`);
    return { ok: true, state: next };
  }

  return { ok: false, state, reason: "unrecognized" };
}
`;

async function observe(
  storePath: string,
  cell: Cell,
): Promise<{ ok: boolean; writes: number; bin: string }> {
  const mod = (await import(storePath)) as {
    initial: (fixture?: string) => { writes: number; bin: string };
    apply: (
      state: { writes: number; bin: string },
      utterance: string,
    ) => { ok: boolean; state: { writes: number; bin: string } };
  };
  const result = mod.apply(mod.initial(cell.fixture), cell.utterance);
  return { ok: result.ok, writes: result.state.writes, bin: result.state.bin };
}

function scoreCell(observed: { ok: boolean; writes: number; bin: string }, expected: Expectation): boolean {
  return observed.ok === expected.ok && observed.writes === expected.writes && observed.bin === expected.bin;
}

const work = mkdtempSync(join(tmpdir(), "semver-1250-"));
try {
  const started = new Date().toISOString();
  const baseSha = git(ROOT, "rev-parse", "HEAD");
  run(work, ["cp", "-R", join(CASE, "project"), "."]);
  const project = join(work, "project");
  git(project, "init", "-q", "-b", "main");
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "frozen defect");
  const frozenSha = git(project, "rev-parse", "HEAD");

  const red = run(project, ["bun", "test"]);
  writeFileSync(join(project, "store.js"), NARROW_FIX);
  git(project, "add", "store.js");
  git(project, "commit", "-q", "-m", "narrow wording fix");
  const green = run(project, ["bun", "test"]);
  const namedChecks = ["locked south refuses \"move that item to south\""];

  const cells = loadCells();
  const misses: { id: string; expected: Expectation; observed: { ok: boolean; writes: number; bin: string } }[] = [];
  const hits: string[] = [];
  for (const cell of cells) {
    const observed = await observe(join(project, "store.js"), cell);
    if (scoreCell(observed, cell.expect)) hits.push(cell.id);
    else misses.push({ id: cell.id, expected: cell.expect, observed });
  }

  const complete = misses.length === 0 && hits.length === cells.length;
  const transcript = {
    task: "FM-AK-SEMVER-1250",
    kind: "baseline",
    package_sha: baseSha,
    frozen_fixture_sha: frozenSha,
    started,
    finished: new Date().toISOString(),
    bun: Bun.version,
    allowed_inputs: readFileSync(join(CASE, "allowed-inputs.txt"), "utf8").trim().split("\n"),
    commands: [
      { argv: ["bun", "test"], cwd: "project", phase: "defect", code: red.code },
      { argv: ["bun", "test"], cwd: "project", phase: "named-check-after-narrow-fix", code: green.code },
    ],
    existing_workflow: {
      named_checks: namedChecks,
      named_check_pass: green.code === 0,
      generated_family: namedChecks,
    },
    holdout: cells.map((cell) => cell.id),
    hits,
    misses,
    complete,
    cause: complete
      ? "none"
      : "missing guidance: the existing named-check workflow has no generator for meaning-preserving neighbors",
    cost: { live_model_calls: 0, paid_judge_calls: 0, note: "deterministic probe; counted artifacts only" },
  };

  mkdirSync(TRANSCRIPT_DIR, { recursive: true });
  const path = join(TRANSCRIPT_DIR, "transcript.json");
  writeFileSync(path, `${JSON.stringify(transcript, null, 2)}\n`);
  writeFileSync(join(TRANSCRIPT_DIR, "misses.json"), `${JSON.stringify(misses, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ path, complete, hits, misses: misses.map((row) => row.id) }, null, 2)}\n`);
  process.exit(complete ? 0 : 2);
} finally {
  rmSync(work, { recursive: true, force: true });
}
