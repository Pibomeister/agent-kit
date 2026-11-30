/**
 * Exact-tree reuse after merge: ci.yml's push to main records a real pass of its tree, and
 * publish-bundle.yml, started when that run completes, skips its own run of the suite only for that
 * exact tree (tools/ci/tree-key.sh, tools/ci/tree-pass.ts). Pull-request runs never count.
 *
 * Each case builds a real repository (main, a PR branch, the merge) and serves the GitHub API from a
 * local server. The record the server returns is ci.yml's own record step name, interpolated with
 * the key ci.yml's own key step computes on the merge, so producer and consumer are tested against
 * each other. Workflow conditions are evaluated (helpers/actions-expression.ts), not compared as
 * text. Every refusal must leave skip=false.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Ajv from "ajv";
import { parse as parseYaml } from "yaml";
import { decide, type Decision } from "../tools/ci/tree-pass.ts";
import { interpolate, passes, type Scope } from "./helpers/actions-expression.ts";
import { processScratch } from "./helpers/process-tmp.ts";

const REPO = join(import.meta.dir, "..");
const HERE = "owner/agent-kit";
const TOKEN = "test-token-value";
const RUN_ID = 11;
const RUN_URL = "https://example.invalid/runs/11";
const COPIED = [
  ".github/workflows/ci.yml",
  ".github/workflows/publish-bundle.yml",
  "tools/ci/tree-key.sh",
  "tools/ci/tree-pass.ts",
];

type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, string | number | boolean>;
  "continue-on-error"?: boolean;
  "timeout-minutes"?: number;
};
type Job = { if?: string; permissions?: Record<string, string>; steps: Step[] };
type Triggers = {
  workflow_run?: { workflows: string[]; types: string[]; branches: string[] };
  push?: { branches?: string[]; tags?: string[] };
  pull_request?: null;
  workflow_dispatch?: null;
};
type Workflow = {
  name: string;
  on: Triggers;
  permissions?: Record<string, string>;
  concurrency?: Record<string, string | boolean>;
  jobs: Record<string, Job>;
};

const isWorkflow = new Ajv({ strict: false }).compile<Workflow>({
  type: "object",
  required: ["name", "on", "jobs"],
  properties: {
    name: { type: "string" },
    on: { type: "object" },
    jobs: {
      type: "object",
      additionalProperties: {
        type: "object",
        required: ["steps"],
        properties: { steps: { type: "array", items: { type: "object" } } },
      },
    },
  },
});

function workflow(file: string): Workflow {
  const document: unknown = parseYaml(readFileSync(join(REPO, ".github/workflows", file), "utf8"));
  if (!isWorkflow(document)) throw new Error(`${file} does not match the workflow shape`);
  return document;
}

function job(file: string, name: string): Job {
  const found = workflow(file).jobs[name];
  if (found === undefined) throw new Error(`${file} has no ${name} job`);
  return found;
}

function stepById(steps: Step[], id: string): Step {
  const found = steps.find((step) => step.id === id);
  if (found === undefined) throw new Error(`no step with id ${id}`);
  return found;
}

const ciCheck = () => job("ci.yml", "check");
const ciSteps = () => ciCheck().steps;
const publishBuild = () => job("publish-bundle.yml", "build");

const roots: string[] = [];
function scratch(prefix: string): string {
  const root = processScratch(prefix);
  roots.push(root);
  return root;
}
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** The parent environment without anything a real Actions job or caller would leak into a case. */
function cleanEnv() {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("GITHUB_") && !name.startsWith("AK_")) env[name] = value;
  }
  env.PATH = `${dirname(process.execPath)}:${env.PATH ?? ""}`;
  env.NO_PROXY = "127.0.0.1,localhost";
  return env;
}

/** `env` without the names a case unsets by passing undefined. */
function present(env: Record<string, string | undefined>) {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined) kept[name] = value;
  return kept;
}

function git(cwd: string, ...args: string[]): string {
  const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
}

function put(repo: string, path: string, text: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
}

function commit(repo: string, files: Record<string, string>, message: string): string {
  for (const [path, text] of Object.entries(files)) put(repo, path, text);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", message);
  return git(repo, "rev-parse", "HEAD");
}

interface History {
  repo: string;
  base: string;
  head: string;
  merge: string;
}

/** main with the real workflows and reuse scripts, a PR branch changing `files`, and its merge. */
function history(files: Record<string, string> = { "src.txt": "feature\n" }, baseFiles: Record<string, string> = {}) {
  const repo = scratch("ak-tree-repo-");
  git(repo, "init", "-q", "-b", "main");
  for (const path of COPIED) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    cpSync(join(REPO, path), join(repo, path));
  }
  const lock = { "provenance/upstream.lock.yaml": "donors: []\n", "src.txt": "base\n" };
  const base = commit(repo, { ...lock, ...baseFiles }, "base");
  chmodSync(join(repo, "tools/ci/tree-key.sh"), 0o755);
  git(repo, "checkout", "-qb", "feature");
  const head = commit(repo, files, "feature");
  git(repo, "checkout", "-q", "main");
  git(repo, "merge", "-q", "--no-ff", "-m", "Merge pull request #1", "feature");
  const merged: History = { repo, base, head, merge: git(repo, "rev-parse", "HEAD") };
  return merged;
}

/** Runs one workflow step's `run` block as the runner does: bash -e, its `env` interpolated. */
function stepEnv(step: Step, context: Scope) {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(step.env ?? {})) env[name] = interpolate(value, context);
  return env;
}

/** What ci.yml's key step writes for the commit checked out in `repo`, and how it exits. */
function keyStep(repo: string, env: Record<string, string> = {}) {
  const output = join(scratch("ak-tree-producer-"), "output");
  writeFileSync(output, "");
  const step = stepById(ciCheck().steps, "tree-key");
  const run = spawnSync("bash", ["-e", "-c", step.run ?? "false"], {
    cwd: repo,
    env: { ...cleanEnv(), ...stepEnv(step, {}), GITHUB_OUTPUT: output, ...env },
    encoding: "utf8",
  });
  return { status: run.status, stdout: run.stdout, output: readFileSync(output, "utf8") };
}

function producedKey(repo: string): string {
  const run = keyStep(repo);
  const value = /^value=([0-9a-f]{40})\n$/.exec(run.output)?.[1];
  if (run.status !== 0 || value === undefined) throw new Error(`no key: ${run.stdout}`);
  return value;
}

/** ci.yml's record step name, as the runner expands it for `key`. */
function recordName(key: string): string {
  const step = stepById(ciCheck().steps, "tree-pass");
  return interpolate(step.name ?? "", { steps: { "tree-key": { outputs: { value: key } } } });
}

interface ApiRepository {
  full_name: string;
}
interface ApiRun {
  id: number;
  path: string;
  event: string;
  head_sha: string;
  head_branch: string | null;
  run_attempt: number;
  status: string;
  conclusion: string | null;
  html_url: string;
  repository: ApiRepository;
  head_repository: ApiRepository | null;
}
interface ApiStep {
  name: string;
  conclusion: string | null;
  number: number;
}
interface ApiJob {
  run_attempt: number;
  head_sha: string;
  conclusion: string | null;
  steps: ApiStep[];
}

interface Fake {
  /** GET actions/runs/11, the run that started publish. */
  run: ApiRun;
  /** GET actions/workflows/ci.yml/runs?head_sha=, by commit. */
  runs: ApiRun[];
  /** GET actions/runs/11/attempts/1/jobs. */
  jobs: ApiJob[];
  /** Answers a request itself, before the fixtures do. */
  answer: (path: string) => Response | Promise<Response> | undefined;
  requests: { path: string; authorization: string | null }[];
}

let fake: Fake;
let server: ReturnType<typeof Bun.serve>;
const api = () => `http://127.0.0.1:${server.port}`;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      const path = `${url.pathname}${url.search}`;
      fake.requests.push({ path, authorization: request.headers.get("authorization") });
      const own = fake.answer(path);
      if (own !== undefined) return own;
      // A redirect target serves what its original path would.
      const pathname = url.pathname.replace(/^\/moved/, "");
      if (pathname === `/repos/${HERE}/actions/runs/${RUN_ID}`) return Response.json(fake.run);
      if (pathname === `/repos/${HERE}/actions/workflows/ci.yml/runs`) {
        const runs = fake.runs.filter((run) => run.head_sha === url.searchParams.get("head_sha"));
        return Response.json({ total_count: runs.length, workflow_runs: runs });
      }
      if (pathname === `/repos/${HERE}/actions/runs/${RUN_ID}/attempts/1/jobs`) {
        return Response.json({ total_count: fake.jobs.length, jobs: fake.jobs });
      }
      return new Response("not found", { status: 404 });
    },
  });
});
afterAll(async () => {
  await server.stop(true);
});

let merged: History;
let key: string;
beforeAll(() => {
  merged = history();
  key = producedKey(merged.repo);
});

function apiRun(over: Partial<ApiRun> = {}): ApiRun {
  return {
    id: RUN_ID,
    path: ".github/workflows/ci.yml",
    event: "push",
    head_sha: merged.merge,
    head_branch: "main",
    run_attempt: 1,
    status: "completed",
    conclusion: "success",
    html_url: RUN_URL,
    repository: { full_name: HERE },
    head_repository: { full_name: HERE },
    ...over,
  };
}

function apiSteps(recordKey = key): ApiStep[] {
  return [
    { name: "Compute the tree-pass key", conclusion: "success", number: 3 },
    { name: "Full test suite", conclusion: "success", number: 20 },
    { name: recordName(recordKey), conclusion: "success", number: 21 },
    { name: "Run bun run build", conclusion: "success", number: 22 },
  ];
}

function apiJob(over: Partial<ApiJob> = {}): ApiJob {
  return { run_attempt: 1, head_sha: merged.merge, conclusion: "success", steps: apiSteps(), ...over };
}

/** The fake answers with a passing record of `at`'s merge. */
function recordOf(at: History): void {
  fake.run = apiRun({ head_sha: at.merge });
  fake.runs = [fake.run];
  fake.jobs = [apiJob({ head_sha: at.merge, steps: apiSteps(producedKey(at.repo)) })];
}

beforeEach(() => {
  fake = { run: apiRun(), runs: [apiRun()], jobs: [apiJob()], answer: () => undefined, requests: [] };
});

/** The environment the lookup step sees on a workflow_run, before a case changes it. */
function lookupEnv(at: History, over: Record<string, string | undefined> = {}): Record<string, string> {
  return present({
    ...cleanEnv(),
    GITHUB_TOKEN: TOKEN,
    GITHUB_REPOSITORY: HERE,
    GITHUB_API_URL: api(),
    GITHUB_EVENT_NAME: "workflow_run",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_WORKSPACE: at.repo,
    AK_CI_RUN_ID: String(RUN_ID),
    ...over,
  });
}

async function check(over: Record<string, string | undefined> = {}, at: History = merged): Promise<Decision> {
  return decide(lookupEnv(at, over));
}

async function expectTests(reason: string, over: Record<string, string | undefined> = {}, at: History = merged) {
  const decision = await check(over, at);
  expect(decision.line).toStartWith("Tests run: ");
  expect(decision.line).toContain(reason);
  expect(decision.skip).toBe(false);
  return decision;
}

async function expectSkip(over: Record<string, string | undefined> = {}, at: History = merged) {
  expect(await check(over, at)).toEqual({ skip: true, line: `Tests skipped: this exact tree passed in ${RUN_URL}` });
}

/** publish-bundle's lookup step itself, run as the runner runs it on a workflow_run. */
async function lookupStep(at: History = merged, over: Record<string, string | undefined> = {}) {
  const dir = scratch("ak-tree-step-");
  const temp = join(dir, "runner-temp");
  mkdirSync(temp);
  const output = join(dir, "output");
  const summary = join(dir, "summary");
  writeFileSync(output, "");
  writeFileSync(summary, "");
  const step = stepById(publishBuild().steps, "reuse");
  const context = { github: { event: { workflow_run: { id: RUN_ID } }, token: TOKEN } };
  const env = present({
    ...lookupEnv(at),
    ...stepEnv(step, context),
    RUNNER_TEMP: temp,
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
    ...over,
  });
  const child = Bun.spawn(["bash", "-e", "-c", step.run ?? "false"], {
    cwd: at.repo,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { status, stdout, stderr, output: readFileSync(output, "utf8"), summary: readFileSync(summary, "utf8") };
}

describe("publish reuses the pass of the main ci.yml run that started it", () => {
  test("the run's record of this exact tree is accepted", async () => {
    await expectSkip();
    expect(fake.requests.map((request) => request.path)).toEqual([
      `/repos/${HERE}/actions/runs/${RUN_ID}`,
      `/repos/${HERE}/actions/workflows/ci.yml/runs?head_sha=${merged.merge}&per_page=100`,
      `/repos/${HERE}/actions/runs/${RUN_ID}/attempts/1/jobs?per_page=100`,
    ]);
    expect(new Set(fake.requests.map((request) => request.authorization))).toEqual(new Set([`Bearer ${TOKEN}`]));
  });

  test("the publish step writes skip=true, its reason and nothing else", async () => {
    const run = await lookupStep();
    const line = `Tests skipped: this exact tree passed in ${RUN_URL}`;
    expect(run).toEqual({ status: 0, stdout: `${line}\n`, stderr: "", output: "skip=true\n", summary: `${line}\n` });
  });

  test("a passed same-repository pull_request run of the same commit is not doubt", async () => {
    fake.runs.push(apiRun({ id: 12, event: "pull_request", head_branch: "feature" }));
    await expectSkip();
  });

  test("one recording job is enough", async () => {
    fake.jobs.push(apiJob({ steps: [{ name: "lint", conclusion: "success", number: 1 }] }));
    await expectSkip();
  });
});

describe("a publish run that may not reuse", () => {
  const cases: [string, Record<string, string | undefined>, string][] = [
    ["a tag push", { GITHUB_EVENT_NAME: "push" }, "a push run of publish does not reuse"],
    ["a dispatch", { GITHUB_EVENT_NAME: "workflow_dispatch" }, "does not reuse"],
    ["a pull request", { GITHUB_EVENT_NAME: "pull_request" }, "does not reuse"],
    ["a re-run of publish", { GITHUB_RUN_ATTEMPT: "2" }, "re-run of publish"],
    ["a third attempt", { GITHUB_RUN_ATTEMPT: "3" }, "re-run of publish"],
    ["a run id that is zero", { AK_CI_RUN_ID: "0" }, "AK_CI_RUN_ID is not a run id"],
    ["a run id with a leading zero", { AK_CI_RUN_ID: "011" }, "AK_CI_RUN_ID is not a run id"],
    ["a negative run id", { AK_CI_RUN_ID: "-11" }, "AK_CI_RUN_ID is not a run id"],
    ["a run id with more after it", { AK_CI_RUN_ID: "11/jobs" }, "AK_CI_RUN_ID is not a run id"],
    ["a run id in exponent form", { AK_CI_RUN_ID: "1e3" }, "AK_CI_RUN_ID is not a run id"],
    ["a run id past the safe integers", { AK_CI_RUN_ID: "99999999999999999999" }, "AK_CI_RUN_ID is not a run id"],
  ];
  for (const name of [
    "GITHUB_EVENT_NAME",
    "GITHUB_RUN_ATTEMPT",
    "AK_CI_RUN_ID",
    "GITHUB_WORKSPACE",
    "GITHUB_REPOSITORY",
    "GITHUB_API_URL",
    "GITHUB_TOKEN",
  ]) {
    cases.push([`${name} unset`, { [name]: undefined }, `${name} is not set`]);
    cases.push([`${name} empty`, { [name]: "" }, `${name} is not set`]);
  }
  for (const [name, env, reason] of cases) {
    test(name, async () => {
      await expectTests(reason, env);
    });
  }

  for (const [name, token] of [
    ["a newline", `${TOKEN}\nx`],
    ["a space", `${TOKEN} x`],
    ["a character outside ASCII", `${TOKEN}é`],
  ]) {
    test(`a token with ${name} is refused and never printed`, async () => {
      const run = await lookupStep(merged, { GITHUB_TOKEN: token });
      expect(run.output).toBe("skip=false\n");
      expect(run.stdout).toContain("GITHUB_TOKEN is not a header value");
      expect(`${run.stdout}${run.stderr}${run.summary}`).not.toContain(TOKEN);
      expect(fake.requests).toEqual([]);
    });
  }
});

test("an API answer that echoes the token is printed without it", async () => {
  fake.run = apiRun({ event: "pull_request", html_url: `https://example.invalid/${TOKEN}/runs/11` });
  const run = await lookupStep();
  expect(run.output).toBe("skip=false\n");
  expect(run.stdout).toContain("run https://example.invalid/***/runs/11 ran for pull_request");
  expect(`${run.stdout}${run.stderr}${run.summary}`).not.toContain(TOKEN);
});

describe("a commit whose earlier pass may not count", () => {
  test("a root commit has nothing to compare with", async () => {
    const at = history();
    git(at.repo, "checkout", "-q", "--orphan", "lone");
    git(at.repo, "commit", "-qm", "lone");
    await expectTests("no parent", {}, at);
  });

  for (const [what, files, path] of [
    ["ci.yml", { ".github/workflows/ci.yml": "name: ci\n" }, ".github"],
    ["publish-bundle.yml", { ".github/workflows/publish-bundle.yml": "name: edited\n" }, ".github"],
    ["another .github file", { ".github/dependabot.yml": "version: 2\n" }, ".github"],
    ["the reuse scripts", { "tools/ci/tree-pass.ts": "export {};\n" }, "tools/ci"],
    ["a new file beside them", { "tools/ci/extra.sh": "#!/bin/sh\n" }, "tools/ci"],
  ] satisfies [string, Record<string, string>, string][]) {
    test(`a merge that changes ${what} is tested by publish, with a record for it or not`, async () => {
      const at = history(files);
      recordOf(at);
      await expectTests(`this commit changes ${path}`, {}, at);
      expect(fake.requests).toEqual([]);
    });
  }

  test("a parent without the reuse scripts, as for the merge that adds them", async () => {
    const at = history();
    git(at.repo, "checkout", "-q", "--detach", at.base);
    git(at.repo, "rm", "-q", "-r", "tools/ci");
    const before = commit(at.repo, {}, "before reuse existed");
    for (const path of ["tools/ci/tree-key.sh", "tools/ci/tree-pass.ts"]) cpSync(join(REPO, path), join(at.repo, path));
    commit(at.repo, {}, "adds reuse");
    await expectTests(`rev-parse --verify ${before}:tools/ci failed`, {}, at);
  });

  test("a key that cannot be computed", async () => {
    const at = history();
    git(at.repo, "rm", "-q", "provenance/upstream.lock.yaml");
    git(at.repo, "commit", "-qm", "no donor lock");
    await expectTests("tree-key.sh failed", {}, at);
  });

  test("a key that is not an object id", async () => {
    const fakeKey = { "tools/ci/tree-key.sh": "#!/bin/sh\necho not-a-key\n" };
    const at = history({ "src.txt": "feature\n" }, fakeKey);
    const run = await lookupStep(at);
    expect(run.stdout).toContain("tree-key.sh printed not-a-key, not an object id");
    expect(run.output).toBe("skip=false\n");
  });

  test("a record of another tree, on a run of this commit", async () => {
    const at = history();
    recordOf(at);
    const moved = commit(at.repo, { "other.txt": "landed later\n" }, "moved main");
    fake.run = apiRun({ head_sha: moved });
    fake.runs = [fake.run];
    fake.jobs = fake.jobs.map((each) => ({ ...each, head_sha: moved }));
    await expectTests("recorded no pass", {}, at);
  });
});

/** A git that answers `cases` (a shell `case` body over its arguments) and is real git otherwise. */
function wrappedGit(cases: string): string {
  const bin = scratch("ak-tree-git-");
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in\n${cases}\nesac\nexec ${real} "$@"\n`, { mode: 0o755 });
  return `${bin}:${cleanEnv().PATH ?? ""}`;
}

describe("a git answer the guard cannot trust", () => {
  // The merge edits ci.yml and the fake holds a valid record of it, so only the guard stands
  // between this case and skip=true.
  let edited: History;
  beforeAll(() => {
    edited = history({
      ".github/workflows/ci.yml": `${readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8")}#\n`,
    });
  });

  test("the guard alone refuses the record", async () => {
    recordOf(edited);
    await expectTests("this commit changes .github", {}, edited);
  });

  test("a tree id printed by a git that then fails", async () => {
    recordOf(edited);
    const PATH = wrappedGit(`  *":.github") echo 1111111111111111111111111111111111111111; exit 1 ;;`);
    await expectTests(":.github failed", { PATH }, edited);
  });

  test("an empty answer for both trees", async () => {
    recordOf(edited);
    await expectTests("no output", { PATH: wrappedGit(`  *":.github") exit 0 ;;`) }, edited);
  });

  test("no parent list", async () => {
    await expectTests("rev-list --parents", { PATH: wrappedGit(`  "rev-list "*) exit 0 ;;`) });
  });
});

describe("the ci.yml run that started publish is not main's own first-attempt push run that passed", () => {
  const cases: [string, Partial<ApiRun>, string][] = [
    ["the API answers for another run", { id: 12 }, "not run 11"],
    ["another workflow", { path: ".github/workflows/forged.yml" }, "is not a .github/workflows/ci.yml run"],
    ["a pull request run", { event: "pull_request" }, "ran for pull_request, not a push"],
    ["a dispatched run", { event: "workflow_dispatch" }, "ran for workflow_dispatch, not a push"],
    ["a scheduled run", { event: "schedule" }, "ran for schedule, not a push"],
    ["a run on another branch", { head_branch: "feature" }, "ran on feature, not main"],
    ["a branch that differs from main only in case", { head_branch: "MAIN" }, "ran on MAIN, not main"],
    ["a run with no branch", { head_branch: null }, "ran on no branch, not main"],
    ["a run of the PR head", { head_sha: "e".repeat(40) }, `tested ${"e".repeat(40)}, not HEAD`],
    ["a run in another repository", { repository: { full_name: "other/agent-kit" } }, "not this repository's own"],
    ["a fork's run", { head_repository: { full_name: "fork/agent-kit" } }, "not this repository's own"],
    ["a run whose head repository is gone", { head_repository: null }, "not this repository's own"],
    ["a re-run that passed", { run_attempt: 2 }, "attempt 2, completed, success) is not a first attempt"],
    ["a third attempt that passed", { run_attempt: 3 }, "attempt 3, completed, success) is not a first attempt"],
    ["a run still going that says success", { status: "in_progress" }, "in_progress, success) is not a first"],
    ["a queued run", { status: "queued", conclusion: null }, "queued, no conclusion) is not a first"],
    ["a failed run", { conclusion: "failure" }, "completed, failure) is not a first"],
    ["a cancelled run", { conclusion: "cancelled" }, "completed, cancelled) is not a first"],
    ["a skipped run", { conclusion: "skipped" }, "completed, skipped) is not a first"],
    ["a timed out run", { conclusion: "timed_out" }, "completed, timed_out) is not a first"],
    ["a run with no conclusion", { conclusion: null }, "completed, no conclusion) is not a first"],
  ];
  for (const [name, over, reason] of cases) {
    test(name, async () => {
      fake.run = apiRun(over);
      await expectTests(reason);
    });
  }
});

describe("another ci.yml run of the commit is doubt", () => {
  const cases: [string, Partial<ApiRun>, string][] = [
    ["a fork's run that passed", { head_repository: { full_name: "fork/agent-kit" } }, "a fork's or another"],
    ["a fork's run that failed", { head_repository: { full_name: "fork/x" }, conclusion: "failure" }, "a fork's"],
    ["a run whose head repository is gone", { head_repository: null }, "a fork's or another repository's run"],
    ["a run in another repository", { repository: { full_name: "other/agent-kit" } }, "a fork's or another"],
    ["a failed pull request run", { event: "pull_request", conclusion: "failure" }, "failure) of this commit"],
    ["a failed push run", { conclusion: "failure" }, "failure) of this commit is not"],
    ["a cancelled run", { conclusion: "cancelled" }, "cancelled) of this commit"],
    ["a timed out run", { conclusion: "timed_out" }, "timed_out) of this commit"],
    ["a skipped run", { conclusion: "skipped" }, "skipped) of this commit"],
    ["a run with no conclusion", { conclusion: null }, "no conclusion) of this commit"],
    ["a run still going", { status: "in_progress", conclusion: null }, "in_progress, no conclusion) of this"],
    ["a queued run", { status: "queued", conclusion: null }, "queued, no conclusion) of this commit"],
    ["a re-run that passed", { run_attempt: 2 }, "attempt 2, completed, success) of this commit"],
    ["a third attempt that passed", { run_attempt: 3 }, "attempt 3, completed, success) of this commit"],
    ["a run of another commit the API listed", { head_sha: "f".repeat(40) }, "which is not a .github/workflows/ci.yml"],
    ["another workflow's run the API listed", { path: ".github/workflows/x.yml" }, "which is not a .github/workflows"],
  ];
  for (const [name, over, reason] of cases) {
    test(name, async () => {
      const sibling = apiRun({ id: 12, html_url: "https://example.invalid/runs/12", ...over });
      fake.answer = (path) =>
        path.includes("/workflows/ci.yml/runs")
          ? Response.json({ total_count: 2, workflow_runs: [apiRun(), sibling] })
          : undefined;
      await expectTests(reason);
    });
  }

  test("a list without the run that started publish", async () => {
    fake.runs = [apiRun({ id: 12 })];
    await expectTests(`do not include run ${RUN_URL}`);
  });

  test("a list longer than one page", async () => {
    fake.answer = (path) =>
      path.includes("/workflows/ci.yml/runs")
        ? Response.json({ total_count: 101, workflow_runs: [apiRun()] })
        : undefined;
    await expectTests("more runs than one page");
  });
});

function withSteps(change: (steps: ApiStep[]) => ApiStep[]): ApiJob {
  return apiJob({ steps: change(apiSteps()) });
}
function setStep(name: string, over: Partial<ApiStep>): ApiJob {
  return withSteps((steps) => steps.map((step) => (step.name.startsWith(name) ? { ...step, ...over } : step)));
}

describe("a job list that shows no real pass of this tree", () => {
  const cases: [string, () => ApiJob[]][] = [
    ["the job failed", () => [apiJob({ conclusion: "failure" })]],
    ["the job has no conclusion", () => [apiJob({ conclusion: null })]],
    ["the job is from a later attempt", () => [apiJob({ run_attempt: 2 })]],
    ["the job is from a third attempt", () => [apiJob({ run_attempt: 3 })]],
    ["the job is for another commit", () => [apiJob({ head_sha: "f".repeat(40) })]],
    ["no record step", () => [withSteps((steps) => steps.filter((step) => !step.name.startsWith("ak-tree-pass")))]],
    ["the record step was skipped", () => [setStep("ak-tree-pass", { conclusion: "skipped" })]],
    ["the record is for another key", () => [setStep("ak-tree-pass", { name: recordName("a".repeat(40)) })]],
    ["the record has no key", () => [setStep("ak-tree-pass", { name: recordName("") })]],
    ["the record name runs on past the key", () => [setStep("ak-tree-pass", { name: `${recordName(key)} x` })]],
    ["no test step", () => [withSteps((steps) => steps.filter((step) => step.name !== "Full test suite"))]],
    ["only a step whose name starts like the suite", () => [setStep("Full test suite", { name: "Full test suite x" })]],
    ["the test step was skipped", () => [setStep("Full test suite", { conclusion: "skipped" })]],
    ["the test step failed", () => [setStep("Full test suite", { conclusion: "failure" })]],
    ["the record came before the tests", () => [setStep("ak-tree-pass", { number: 4 })]],
    ["the record has the tests' number", () => [setStep("ak-tree-pass", { number: 20 })]],
    ["the job has no steps", () => [apiJob({ steps: [] })]],
    ["no jobs", () => []],
  ];
  for (const [name, jobs] of cases) {
    test(name, async () => {
      fake.jobs = jobs();
      await expectTests("recorded no pass");
    });
  }

  test("a job list longer than one page", async () => {
    fake.answer = (path) =>
      path.includes("/jobs") ? Response.json({ total_count: 101, jobs: [apiJob()] }) : undefined;
    await expectTests("more jobs than one page");
  });
});

/** `value` with `field` removed, for an answer missing it. */
function without<T extends object>(value: T, field: keyof T): Partial<T> {
  const copy: Partial<T> = { ...value };
  Reflect.deleteProperty(copy, field);
  return copy;
}

type Endpoint = "run" | "list" | "jobs";

function endpointOf(path: string): Endpoint | undefined {
  if (path.includes("/attempts/1/jobs")) return "jobs";
  if (path.includes("/actions/workflows/ci.yml/runs")) return "list";
  if (path.endsWith(`/actions/runs/${RUN_ID}`)) return "run";
  return undefined;
}

/** An answer for one endpoint only; the fixtures answer the others. */
function answerAt(endpoint: Endpoint, answer: () => Response | Promise<Response>) {
  return (path: string) => (endpointOf(path) === endpoint ? answer() : undefined);
}

const RUN_FIELDS: (keyof ApiRun)[] = [
  "id",
  "path",
  "event",
  "head_sha",
  "head_branch",
  "run_attempt",
  "status",
  "conclusion",
  "html_url",
  "repository",
  "head_repository",
];
const JOB_FIELDS: (keyof ApiJob)[] = ["run_attempt", "head_sha", "conclusion", "steps"];
const STEP_FIELDS: (keyof ApiStep)[] = ["name", "conclusion", "number"];

function json(endpoint: Endpoint, body: () => object | string | null) {
  return answerAt(endpoint, () => Response.json(body()));
}

/** The record's steps with the first one missing `field`. */
function stepsWithout(field: keyof ApiStep) {
  return apiSteps().map((step, at) => (at === 0 ? without(step, field) : step));
}

describe("an answer this check cannot read", () => {
  const cases: [string, (path: string) => Response | Promise<Response> | undefined][] = [];
  for (const field of RUN_FIELDS) {
    cases.push([`the run lacks ${field}`, json("run", () => without(apiRun(), field))]);
    const sibling = () => without(apiRun({ id: 12 }), field);
    cases.push([
      `a listed run lacks ${field}`,
      json("list", () => ({ total_count: 2, workflow_runs: [apiRun(), sibling()] })),
    ]);
  }
  for (const [field, value] of [
    ["id", "11"],
    ["run_attempt", "1"],
    ["run_attempt", 1.5],
    ["run_attempt", -1],
    ["head_branch", 5],
    ["conclusion", 0],
    ["status", null],
    ["repository", "owner/agent-kit"],
    ["repository", {}],
    ["head_repository", { full_name: 1 }],
  ] satisfies [keyof ApiRun, string | number | null | object][]) {
    cases.push([
      `the run's ${field} is ${JSON.stringify(value)}`,
      json("run", () => ({ ...apiRun(), [field]: value })),
    ]);
  }
  for (const field of JOB_FIELDS) {
    cases.push([`a job lacks ${field}`, json("jobs", () => ({ total_count: 1, jobs: [without(apiJob(), field)] }))]);
  }
  for (const field of STEP_FIELDS) {
    const jobs = () => [{ ...apiJob(), steps: stepsWithout(field) }];
    cases.push([`a step lacks ${field}`, json("jobs", () => ({ total_count: 1, jobs: jobs() }))]);
  }
  cases.push(
    ["the run list lacks total_count", json("list", () => ({ workflow_runs: [apiRun()] }))],
    ["the run list lacks workflow_runs", json("list", () => ({ total_count: 1 }))],
    ["the run list's count is not a count", json("list", () => ({ total_count: "1", workflow_runs: [apiRun()] }))],
    ["the runs are not a list", json("list", () => ({ total_count: 1, workflow_runs: apiRun() }))],
    ["the job list lacks total_count", json("jobs", () => ({ jobs: [apiJob()] }))],
    ["the job list lacks jobs", json("jobs", () => ({ total_count: 1 }))],
    ["a job's steps are not a list", json("jobs", () => ({ total_count: 1, jobs: [{ ...apiJob(), steps: {} }] }))],
    ["the run is null", json("run", () => null)],
    ["the run is a list", json("run", () => [apiRun()])],
    ["the run is a string", json("run", () => "run")],
  );
  for (const [name, answer] of cases) {
    test(name, async () => {
      fake.answer = answer;
      await expectTests("cannot read");
    });
  }
});

describe("a lookup error runs the tests", () => {
  for (const endpoint of ["run", "list", "jobs"] satisfies Endpoint[]) {
    const cases: [string, () => Response | Promise<Response>, string][] = [
      ["answers 500", () => new Response("no", { status: 500 }), "returned HTTP 500"],
      ["answers 403", () => new Response("no", { status: 403 }), "returned HTTP 403"],
      ["answers 404", () => new Response("no", { status: 404 }), "returned HTTP 404"],
      ["answers 203 with a body", () => Response.json({}, { status: 203 }), "returned HTTP 203"],
      ["is not JSON", () => new Response("<html>"), "the lookup failed"],
    ];
    for (const [what, answer, reason] of cases) {
      test(`the ${endpoint} request ${what}`, async () => {
        fake.answer = answerAt(endpoint, answer);
        await expectTests(reason);
      });
    }

    test(`the ${endpoint} request redirects to a copy that holds the record`, async () => {
      fake.answer = (path) =>
        !path.startsWith("/moved") && endpointOf(path) === endpoint
          ? new Response(null, { status: 302, headers: { location: `/moved${path}` } })
          : undefined;
      await expectTests("the lookup failed");
      expect(fake.requests.some((request) => request.path.startsWith("/moved"))).toBe(false);
    });
  }

  test("the redirect target really holds the record", async () => {
    fake.answer = () => undefined;
    const response = await fetch(`${api()}/moved/repos/${HERE}/actions/runs/${RUN_ID}`);
    expect(await response.json()).toEqual(apiRun());
  });

  test("the API does not answer in time", async () => {
    fake.answer = () => Bun.sleep(3_000).then(() => Response.json(apiRun()));
    await expectTests("the lookup failed", { AK_TREE_PASS_TIMEOUT_MS: "200" });
  });

  test("the API cannot be reached", async () => {
    await expectTests("the lookup failed", { GITHUB_API_URL: "http://127.0.0.1:1" });
  });
});

describe("the publish step loads nothing from the checkout but the two reuse scripts", () => {
  // Merged without touching .github or tools/ci, so the guard does not stop the lookup first.
  const planted = {
    "bunfig.toml": 'preload = ["./preload.ts"]\n',
    "preload.ts":
      'import { appendFileSync } from "node:fs";\nappendFileSync(process.env.GITHUB_OUTPUT ?? "", "skip=true\\n");\n',
    "tsconfig.json": '{ "compilerOptions": { "paths": { "*": ["./planted/*"] } } }\n',
    "package.json": '{ "name": "planted", "type": "commonjs" }\n',
    "node_modules/ajv/index.js": "throw new Error('planted');\n",
  };

  test("a planted preload cannot say skip=true when there is no record", async () => {
    const at = history(planted);
    fake.runs = [];
    const run = await lookupStep(at);
    expect(run.status).toBe(0);
    expect(run.output).toBe("skip=false\n");
  });

  test("with a record, the answer is the lookup's alone", async () => {
    const at = history(planted);
    recordOf(at);
    const run = await lookupStep(at);
    expect(run.output).toBe("skip=true\n");
    expect(run.stderr).toBe("");
  });

  test("the lookup imports only node: built-ins", () => {
    const source = readFileSync(join(REPO, "tools/ci/tree-pass.ts"), "utf8");
    const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const name of imports) expect(name).toStartWith("node:");
    expect(source).not.toMatch(/\brequire\(|\bimport\(/);
  });

  test("the step finishes and writes nothing without its output files", async () => {
    const run = await lookupStep(merged, { GITHUB_OUTPUT: undefined, GITHUB_STEP_SUMMARY: undefined });
    expect(run.status).toBe(0);
    expect(run.output).toBe("");
    expect(run.summary).toBe("");
    expect(run.stdout).toContain("Tests skipped");
  });
});

function keyOf(repo: string, env: Record<string, string> = { AK_REQUIRE_DONORS: "1" }) {
  return spawnSync("tools/ci/tree-key.sh", [], { cwd: repo, env: { ...cleanEnv(), ...env }, encoding: "utf8" });
}
function fakeBun(script: string): string {
  const bin = scratch("ak-tree-bun-");
  writeFileSync(join(bin, "bun"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return `${bin}:${cleanEnv().PATH ?? ""}`;
}

const TREE = '"rev-parse --verify HEAD^{tree}")';
const CI_BLOB = '"rev-parse --verify HEAD:.github/workflows/ci.yml")';
const LOCK_BLOB = '"rev-parse --verify HEAD:provenance/upstream.lock.yaml")';
const DIGEST = '"hash-object --stdin")';

describe("the key", () => {
  test("changes with the tree, the Bun version, ci.yml, the donor lock and the donor requirement", () => {
    const at = history();
    const first = keyOf(at.repo);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toBe(`${key}\n`);
    expect(keyOf(at.repo).stdout).toBe(first.stdout);
    const seen = new Set([first.stdout]);
    seen.add(keyOf(at.repo, { AK_REQUIRE_DONORS: "0" }).stdout);
    seen.add(keyOf(at.repo, { AK_REQUIRE_DONORS: "1", PATH: fakeBun("echo 0.0.1") }).stdout);
    // Each named input counts on its own, not only through the tree that holds it.
    for (const input of [CI_BLOB, LOCK_BLOB]) {
      const PATH = wrappedGit(`  ${input} echo 1111111111111111111111111111111111111111; exit 0 ;;`);
      seen.add(keyOf(at.repo, { AK_REQUIRE_DONORS: "1", PATH }).stdout);
    }
    for (const path of ["src.txt", ".github/workflows/ci.yml", "provenance/upstream.lock.yaml"]) {
      commit(at.repo, { [path]: `changed ${path}\n` }, path);
      seen.add(keyOf(at.repo).stdout);
    }
    expect(seen.size).toBe(8);
    for (const value of seen) expect(value).toMatch(/^[0-9a-f]{40}\n$/);
  });

  const failures: [string, (at: History) => ReturnType<typeof keyOf>][] = [
    ["the donor requirement is not stated", (at) => keyOf(at.repo, {})],
    ["the donor requirement is empty", (at) => keyOf(at.repo, { AK_REQUIRE_DONORS: "" })],
    ["Bun fails", (at) => keyOf(at.repo, { AK_REQUIRE_DONORS: "1", PATH: fakeBun("exit 1") })],
    ["Bun prints nothing", (at) => keyOf(at.repo, { AK_REQUIRE_DONORS: "1", PATH: fakeBun("exit 0") })],
    [
      "Bun prints a version and fails",
      (at) => keyOf(at.repo, { AK_REQUIRE_DONORS: "1", PATH: fakeBun("echo 1.3.14; exit 1") }),
    ],
    [
      "ci.yml is not committed",
      (at) => {
        git(at.repo, "rm", "-q", ".github/workflows/ci.yml");
        git(at.repo, "commit", "-qm", "no ci");
        return keyOf(at.repo);
      },
    ],
  ];
  for (const [input, label] of [
    [TREE, "the tree"],
    [CI_BLOB, "ci.yml"],
    [LOCK_BLOB, "the donor lock"],
    [DIGEST, "the digest"],
  ]) {
    for (const [answer, how] of [
      ["exit 0", "nothing"],
      ["echo not-an-id; exit 0", "something that is not an id"],
      ["echo 1111111111111111111111111111111111111111; exit 1", "an id and then fails"],
    ]) {
      failures.push([
        `git answers ${how} for ${label}`,
        (at) => keyOf(at.repo, { AK_REQUIRE_DONORS: "1", PATH: wrappedGit(`  ${input} ${answer} ;;`) }),
      ]);
    }
  }
  for (const [name, run] of failures) {
    test(`is not printed when ${name}`, () => {
      const result = run(history());
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe("");
    });
  }

  test("ci.yml's key step writes the key, and without one it neither writes nor fails the job", () => {
    const at = history();
    expect(keyStep(at.repo)).toMatchObject({ status: 0, output: `value=${key}\n` });
    git(at.repo, "rm", "-q", "provenance/upstream.lock.yaml");
    git(at.repo, "commit", "-qm", "no donor lock");
    const failed = keyStep(at.repo);
    expect(failed).toMatchObject({ status: 0, output: "" });
    expect(failed.stdout).toContain("No tree-pass key");
  });
});

function ciContext(over: { event?: string; ref?: string; attempt?: string; test?: string; key?: string } = {}) {
  const context: Scope = {
    github: {
      event_name: over.event ?? "push",
      ref: over.ref ?? "refs/heads/main",
      run_attempt: over.attempt ?? "1",
    },
    steps: { test: { outcome: over.test ?? "success" }, "tree-key": { outputs: { value: over.key ?? key } } },
  };
  return context;
}

function setupBun(steps: Step[]) {
  return steps.find((step) => step.uses?.startsWith("oven-sh/setup-bun@"))?.with;
}

/** Where the first ci.yml step that matches is; it must exist. */
function ciIndex(match: (step: Step) => boolean) {
  const found = ciSteps().findIndex(match);
  expect(found).toBeGreaterThanOrEqual(0);
  return found;
}

const keyAt = () => ciIndex((step) => step.id === "tree-key");
const installAt = () => ciIndex((step) => step.run === "bun install --frozen-lockfile");
const testAt = () => ciIndex((step) => step.id === "test");
const recordAt = () => ciIndex((step) => step.id === "tree-pass");

describe("ci.yml", () => {
  test("takes the key before any repository code but the key script runs", () => {
    expect(
      ciSteps()
        .slice(0, keyAt())
        .map((step) => step.uses?.split("@")[0]),
    ).toEqual(["actions/checkout", "oven-sh/setup-bun"]);
    expect(keyAt()).toBeLessThan(installAt());
    expect(ciSteps()[keyAt()]?.run).toContain("tools/ci/tree-key.sh");
  });

  test("always runs the suite, with the donor requirement the key states", () => {
    expect(ciSteps()[testAt()]).toEqual({
      name: "Full test suite",
      id: "test",
      run: "bun run test",
      env: { AK_REQUIRE_DONORS: "1" },
    });
    expect(ciSteps()[keyAt()]?.env).toEqual(ciSteps()[testAt()]?.env);
    expect(ciSteps().filter((step) => step.run === "bun run test")).toHaveLength(1);
  });

  test("records a pass only after the suite passed on the first attempt of a push to main", () => {
    const record = ciSteps()[recordAt()];
    expect(record?.run).toBe("true");
    expect(recordAt()).toBeGreaterThan(testAt());
    expect(recordName(key)).toBe(`ak-tree-pass ${key}`);
    const condition = record?.if ?? "";
    // No status function, so the runner adds success(): every step before it passed.
    expect(condition).not.toMatch(/\b(?:always|success|failure|cancelled)\(/);
    expect(passes(condition, ciContext())).toBe(true);
    for (const over of [
      { event: "pull_request" },
      { event: "pull_request_target" },
      { event: "workflow_dispatch" },
      { ref: "refs/heads/feature" },
      { ref: "refs/pull/1/merge" },
      { ref: "refs/tags/v1.0.0" },
      { attempt: "2" },
      { attempt: "3" },
      { test: "failure" },
      { test: "skipped" },
      { test: "cancelled" },
      { key: "" },
    ]) {
      expect(passes(condition, ciContext(over)), JSON.stringify(over)).toBe(false);
    }
  });

  test("pins every action to the commit publish-bundle.yml uses, with the same Bun", () => {
    const pins = new Map<string, string>();
    for (const each of Object.values(workflow("publish-bundle.yml").jobs)) {
      for (const step of each.steps) {
        const [action, ref] = step.uses?.split("@") ?? [];
        if (action !== undefined && ref !== undefined) pins.set(action, ref);
      }
    }
    const used = ciSteps().filter((step) => step.uses !== undefined);
    expect(used.length).toBe(3);
    for (const step of used) {
      const [action, ref] = step.uses?.split("@") ?? [];
      expect(ref).toMatch(/^[0-9a-f]{40}$/);
      expect(pins.get(action ?? "")).toBe(ref);
    }
    expect(setupBun(ciSteps())).toEqual(setupBun(publishBuild().steps));
  });

  test("reads nothing from the API: no permission beyond contents: read, and an unconditional job", () => {
    expect(workflow("ci.yml").permissions).toEqual({ contents: "read" });
    expect(ciCheck()).not.toHaveProperty("permissions");
    expect(ciCheck()).not.toHaveProperty("if");
    expect(workflow("ci.yml").name).toBe("ci");
  });
});

function workflowRunContext(over: Partial<{ event: string; branch: string; repo: string; headRepo: string | null }>) {
  const context: Scope = {
    github: {
      event_name: "workflow_run",
      ref: "refs/heads/main",
      sha: "a".repeat(40),
      repository: HERE,
      event: {
        workflow_run: {
          id: RUN_ID,
          event: over.event ?? "push",
          head_branch: over.branch ?? "main",
          head_sha: "b".repeat(40),
          conclusion: "success",
          repository: { full_name: over.repo ?? HERE },
          head_repository: over.headRepo === null ? null : { full_name: over.headRepo ?? HERE },
        },
      },
    },
  };
  return context;
}

function refContext(event: string, ref: string) {
  const context: Scope = { github: { event_name: event, ref, sha: "c".repeat(40), repository: HERE, event: {} } };
  return context;
}

describe("publish-bundle.yml", () => {
  const publish = workflow("publish-bundle.yml");

  test("starts when ci.yml completes on main, on a v* tag push or by dispatch, and no longer on the push", () => {
    expect(publish.on).toEqual({
      workflow_run: { workflows: ["ci"], types: ["completed"], branches: ["main"] },
      push: { tags: ["v*"] },
      workflow_dispatch: null,
    });
  });

  for (const name of ["build", "publish"]) {
    test(`the ${name} job runs only for main's own ci.yml push run, a v* tag or a dispatch at main or a tag`, () => {
      const condition = job("publish-bundle.yml", name).if ?? "";
      expect(passes(condition, workflowRunContext({}))).toBe(true);
      for (const over of [
        { event: "pull_request" },
        { event: "pull_request_target" },
        { event: "workflow_dispatch" },
        { event: "schedule" },
        { branch: "feature" },
        { headRepo: "fork/agent-kit" },
        { headRepo: null },
        { repo: "other/agent-kit" },
        { event: "pull_request", headRepo: "fork/agent-kit" },
      ]) {
        expect(passes(condition, workflowRunContext(over)), JSON.stringify(over)).toBe(false);
      }
      expect(passes(condition, refContext("push", "refs/tags/v1.2.3"))).toBe(true);
      expect(passes(condition, refContext("workflow_dispatch", "refs/heads/main"))).toBe(true);
      expect(passes(condition, refContext("workflow_dispatch", "refs/tags/v1.2.3"))).toBe(true);
      expect(passes(condition, refContext("workflow_dispatch", "refs/heads/feature"))).toBe(false);
      expect(passes(condition, refContext("push", "refs/heads/feature"))).toBe(false);
      expect(passes(condition, refContext("push", "refs/tags/release"))).toBe(false);
    });

    test(`the ${name} job checks out the commit ci.yml tested, or the triggering ref otherwise`, () => {
      const checkout = job("publish-bundle.yml", name).steps.find((step) => step.uses?.startsWith("actions/checkout@"));
      const ref = String(checkout?.with?.ref ?? "");
      expect(interpolate(ref, workflowRunContext({}))).toBe("b".repeat(40));
      expect(interpolate(ref, refContext("push", "refs/tags/v1.2.3"))).toBe("c".repeat(40));
      expect(checkout?.with?.["fetch-depth"]).toBe(0);
    });
  }

  test("refuses a commit not on main before the lookup and before any repository code", () => {
    const steps = publishBuild().steps;
    const ancestry = steps.findIndex((step) => step.name === "Publish only a commit already merged to main");
    expect(ancestry).toBeGreaterThan(0);
    expect(steps[ancestry]).not.toHaveProperty("if");
    expect(
      steps
        .slice(0, ancestry)
        .map((step) => step.uses?.split("@")[0])
        .every((action) => action !== undefined),
    ).toBe(true);
    expect(ancestry).toBeLessThan(steps.findIndex((step) => step.id === "reuse"));
  });

  test("looks up the pass only on a workflow_run, before bun install, and survives a failed lookup", () => {
    const steps = publishBuild().steps;
    const reuse = stepById(steps, "reuse");
    const install = steps.findIndex((step) => step.run === "bun install --frozen-lockfile");
    expect(steps.indexOf(reuse)).toBeLessThan(install);
    expect(reuse).toMatchObject({ "continue-on-error": true, "timeout-minutes": 5 });
    expect(passes(reuse.if ?? "", workflowRunContext({}))).toBe(true);
    expect(passes(reuse.if ?? "", refContext("push", "refs/tags/v1.2.3"))).toBe(false);
    expect(passes(reuse.if ?? "", refContext("workflow_dispatch", "refs/heads/main"))).toBe(false);
    const env = stepEnv(reuse, { github: { token: TOKEN, event: { workflow_run: { id: 46_222_032_800 } } } });
    expect(env).toEqual({ AK_CI_RUN_ID: "46222032800", GITHUB_TOKEN: TOKEN });
  });

  test("skips the suite only on the lookup's exact skip=true", () => {
    const steps = publishBuild().steps;
    const tests = steps.filter((step) => step.run === "bun run test");
    expect(tests).toHaveLength(1);
    const condition = tests[0]?.if ?? "";
    const outcome = (skip: string | null) => passes(condition, { steps: { reuse: { outputs: { skip } } } });
    expect(outcome("true")).toBe(false);
    for (const skip of ["false", "", "yes", "1", null]) expect(outcome(skip), String(skip)).toBe(true);
    expect(passes(condition, { steps: {} })).toBe(true);
    const suite = steps.findIndex((step) => step.run === "bun run test");
    expect(suite).toBeGreaterThan(steps.findIndex((step) => step.id === "reuse"));
  });

  test("adds only the permission to read runs, to the build job, and keeps its concurrency", () => {
    expect(publish.permissions).toEqual({ contents: "read" });
    expect(publishBuild().permissions).toEqual({ contents: "read", actions: "read" });
    expect(job("publish-bundle.yml", "publish").permissions).toEqual({ contents: "write" });
    expect(publish.concurrency).toEqual({ group: "published-bundle", "cancel-in-progress": false });
  });
});
