/**
 * Exact-tree reuse: tools/ci/tree-key.sh, tools/ci/tree-pass.ts and the two workflows that use them.
 *
 * Each case builds a real repository (main, a PR branch, the merge) and serves the GitHub API it
 * would see from a local server, then runs the check as a workflow step does. The record the server
 * returns is the one ci.yml's own key step produces on the PR's merge ref, so producer and consumer
 * are tested against each other. Every refusal must leave `skip=false`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Ajv from "ajv";
import { parse as parseYaml } from "yaml";
import { processScratch } from "./helpers/process-tmp.ts";

const REPO = join(import.meta.dir, "..");
const PASS = join(REPO, "tools/ci/tree-pass.ts");
const HERE = "owner/agent-kit";
const TOKEN = "test-token-value";

type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  "continue-on-error"?: boolean;
  "timeout-minutes"?: number;
};
type Job = { permissions?: Record<string, string>; env?: Record<string, string>; steps: Step[] };
type Workflow = { concurrency?: Record<string, string | boolean>; jobs: Record<string, Job> };

const isWorkflow = new Ajv({ strict: false }).compile<Workflow>({
  type: "object",
  required: ["jobs"],
  properties: {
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

/** main with the real key script and workflow, a PR branch changing `files`, and its merge. */
function history(files: Record<string, string> = { "src.txt": "feature\n" }): History {
  const repo = scratch("ak-tree-repo-");
  git(repo, "init", "-q", "-b", "main");
  for (const path of [".github/workflows/ci.yml", "tools/ci/tree-key.sh"]) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    cpSync(join(REPO, path), join(repo, path));
  }
  chmodSync(join(repo, "tools/ci/tree-key.sh"), 0o755);
  const base = commit(repo, { "provenance/upstream.lock.yaml": "donors: []\n", "src.txt": "base\n" }, "base");
  git(repo, "checkout", "-qb", "feature");
  const head = commit(repo, files, "feature");
  git(repo, "checkout", "-q", "main");
  git(repo, "merge", "-q", "--no-ff", "-m", "Merge pull request #1", "feature");
  return { repo, base, head, merge: git(repo, "rev-parse", "HEAD") };
}

/** What ci.yml's key step writes for the commit checked out in `repo`. */
function producedKey(repo: string): string {
  const output = join(scratch("ak-tree-producer-"), "output");
  writeFileSync(output, "");
  const step = stepById(job("ci.yml", "check").steps, "tree-key");
  const run = spawnSync("bash", ["-e", "-c", step.run ?? "false"], {
    cwd: repo,
    env: { ...cleanEnv(), ...job("ci.yml", "check").env, GITHUB_OUTPUT: output },
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(run.stderr);
  return readFileSync(output, "utf8")
    .trim()
    .replace(/^value=/, "");
}

/** The PR run checks out GitHub's merge of the head into main, a commit that is not HEAD after the merge. */
function keyOnMergeRef({ repo, base, head }: History): string {
  git(repo, "checkout", "-q", "--detach", base);
  git(repo, "merge", "-q", "--no-ff", "-m", "refs/pull/1/merge", head);
  const key = producedKey(repo);
  git(repo, "checkout", "-q", "main");
  return key;
}

function recordName(key: string): string {
  const name = job("ci.yml", "check").steps.find((step) => step.name?.startsWith("ak-tree-pass "))?.name ?? "";
  return name.replace("${{ steps.tree-key.outputs.value }}", key);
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
  repository: { full_name: string };
  head_repository: { full_name: string } | null;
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
  runs: ApiRun[];
  jobs: Map<number, ApiJob[]>;
  /** Answers a request itself, before the fixtures do. */
  answer: (path: string) => Response | Promise<Response> | undefined;
  requests: { path: string; authorization: string | null }[];
}

let fake: Fake;
let server: ReturnType<typeof Bun.serve>;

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
      if (url.pathname === `/repos/${HERE}/actions/workflows/ci.yml/runs`) {
        const runs = fake.runs.filter((run) => run.head_sha === url.searchParams.get("head_sha"));
        return Response.json({ total_count: runs.length, workflow_runs: runs });
      }
      const jobs = new RegExp(`^/repos/${HERE}/actions/runs/(\\d+)/jobs$`).exec(url.pathname);
      const found = jobs === null ? undefined : fake.jobs.get(Number(jobs[1]));
      if (found === undefined) return new Response("not found", { status: 404 });
      return Response.json({ total_count: found.length, jobs: found });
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
  key = keyOnMergeRef(merged);
});

function apiRun(over: Partial<ApiRun> = {}): ApiRun {
  return {
    id: 11,
    path: ".github/workflows/ci.yml",
    event: "pull_request",
    head_sha: merged.head,
    head_branch: "feature",
    run_attempt: 1,
    status: "completed",
    conclusion: "success",
    html_url: "https://example.invalid/runs/11",
    repository: { full_name: HERE },
    head_repository: { full_name: HERE },
    ...over,
  };
}

function apiSteps(): ApiStep[] {
  return [
    { name: "Full test suite", conclusion: "success", number: 9 },
    { name: recordName(key), conclusion: "success", number: 10 },
  ];
}

function apiJob(over: Partial<ApiJob> = {}): ApiJob {
  return { run_attempt: 1, head_sha: merged.head, conclusion: "success", steps: apiSteps(), ...over };
}

beforeEach(() => {
  fake = { runs: [apiRun()], jobs: new Map([[11, [apiJob()]]]), answer: () => undefined, requests: [] };
});

interface Case {
  history?: History;
  env?: Record<string, string>;
  before?: string;
  event?: string;
}

/** Runs the check as a push to main does, unless the case says otherwise. */
async function runCheck({ history: at = merged, env = {}, before, event }: Case = {}) {
  const dir = scratch("ak-tree-step-");
  const output = join(dir, "output");
  const summary = join(dir, "summary");
  const payload = join(dir, "event.json");
  writeFileSync(output, "");
  writeFileSync(summary, "");
  writeFileSync(payload, event ?? JSON.stringify({ before: before ?? at.base }));
  const child = Bun.spawn([process.execPath, PASS], {
    cwd: at.repo,
    env: {
      ...cleanEnv(),
      GITHUB_TOKEN: TOKEN,
      GITHUB_REPOSITORY: HERE,
      GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      GITHUB_EVENT_PATH: payload,
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(`${stdout}${stderr}${readFileSync(summary, "utf8")}`).not.toContain(TOKEN);
  expect(status, stderr).toBe(0);
  return { output: readFileSync(output, "utf8"), line: stdout.trim(), summary: readFileSync(summary, "utf8").trim() };
}

async function expectTests(reason: string, options: Case = {}) {
  const result = await runCheck(options);
  expect(result.line).toContain("Tests run:");
  expect(result.line).toContain(reason);
  expect(result.output).toBe("skip=false\n");
}

async function expectSkip(options: Case = {}) {
  const result = await runCheck(options);
  expect(result.line).toBe("Tests skipped: this exact tree passed in https://example.invalid/runs/11");
  expect(result.summary).toBe(result.line);
  expect(result.output).toBe("skip=true\n");
}

describe("a tree that already passed is not tested again", () => {
  test("the PR run's key, taken on its merge ref, is accepted on main after the merge", async () => {
    expect(key).toMatch(/^[0-9a-f]{40}$/);
    expect(producedKey(merged.repo)).toBe(key);
    await expectSkip();
    expect(fake.requests.map((request) => request.path)).toEqual([
      `/repos/${HERE}/actions/workflows/ci.yml/runs?head_sha=${merged.merge}&per_page=100`,
      `/repos/${HERE}/actions/workflows/ci.yml/runs?head_sha=${merged.head}&per_page=100`,
      `/repos/${HERE}/actions/runs/11/jobs?filter=latest&per_page=100`,
    ]);
    expect(new Set(fake.requests.map((request) => request.authorization))).toEqual(new Set([`Bearer ${TOKEN}`]));
  });

  test("a push-to-main run of the commit itself counts, as for a release tag", async () => {
    fake.runs = [apiRun({ event: "push", head_sha: merged.merge, head_branch: "main" })];
    fake.jobs.set(11, [apiJob({ head_sha: merged.merge })]);
    await expectSkip({ env: { GITHUB_REF: "refs/tags/v1.0.0" }, before: "0".repeat(40) });
  });

  test("a dispatch at main reuses without a push payload", async () => {
    await expectSkip({ env: { GITHUB_EVENT_NAME: "workflow_dispatch" }, event: "not json" });
  });

  test("a skipped run of the same commit is not doubt", async () => {
    fake.runs.push(apiRun({ id: 12, conclusion: "skipped" }));
    await expectSkip();
  });

  test("a fork run of the same commit neither counts nor blocks", async () => {
    fake.runs.push(apiRun({ id: 12, conclusion: "failure", head_repository: { full_name: "fork/agent-kit" } }));
    await expectSkip();
  });
});

describe("the job asking is not one that may reuse", () => {
  const cases: [string, Record<string, string>, string][] = [
    ["a pull request", { GITHUB_EVENT_NAME: "pull_request" }, "does not reuse"],
    ["a push to another branch", { GITHUB_REF: "refs/heads/feature" }, "does not reuse"],
    [
      "a dispatch at another branch",
      { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/x" },
      "does not reuse",
    ],
    ["a scheduled run", { GITHUB_EVENT_NAME: "schedule" }, "does not reuse"],
    ["a re-run", { GITHUB_RUN_ATTEMPT: "2" }, "this is a re-run"],
    ["an unknown attempt", { GITHUB_RUN_ATTEMPT: "" }, "GITHUB_RUN_ATTEMPT is not set"],
    ["no event name", { GITHUB_EVENT_NAME: "" }, "GITHUB_EVENT_NAME is not set"],
    ["no ref", { GITHUB_REF: "" }, "GITHUB_REF is not set"],
    ["no repository", { GITHUB_REPOSITORY: "" }, "GITHUB_REPOSITORY is not set"],
    ["no token", { GITHUB_TOKEN: "" }, "GITHUB_TOKEN is not set"],
    ["no event payload path", { GITHUB_EVENT_PATH: "" }, "GITHUB_EVENT_PATH is not set"],
    ["a missing event payload", { GITHUB_EVENT_PATH: "/nonexistent/event.json" }, "the lookup failed"],
  ];
  for (const [name, env, reason] of cases) {
    test(name, async () => {
      await expectTests(reason, { env });
    });
  }

  test("an unreadable event payload", async () => {
    await expectTests("the lookup failed", { event: "{" });
  });

  test("a push payload without the previous commit", async () => {
    await expectTests("names no previous commit", { event: "{}" });
  });

  test("a push that added more than one commit", async () => {
    await expectTests("did not add exactly one commit", { before: merged.head });
  });
});

describe("the commit is one whose earlier pass may not count", () => {
  test("a root commit has nothing to compare with", async () => {
    const at = history();
    git(at.repo, "checkout", "-q", "--orphan", "lone");
    git(at.repo, "commit", "-qm", "lone");
    await expectTests("no parent", { history: at });
  });

  for (const [what, files, path] of [
    ["the workflow", { ".github/workflows/ci.yml": "name: edited\n" }, ".github"],
    ["another .github file", { ".github/dependabot.yml": "version: 2\n" }, ".github"],
    ["the reuse scripts", { "tools/ci/extra.sh": "#!/bin/sh\n" }, "tools/ci"],
  ] satisfies [string, Record<string, string>, string][]) {
    test(`a merge that changes ${what} is retested`, async () => {
      const at = history(files);
      await expectTests(`this commit changes ${path}`, { history: at, before: at.base });
      expect(fake.requests).toEqual([]);
    });
  }

  test("a parent without the reuse scripts, as for the commit that adds them", async () => {
    const at = history();
    git(at.repo, "checkout", "-q", "--detach", at.base);
    git(at.repo, "rm", "-q", "-r", "tools/ci");
    const before = commit(at.repo, {}, "before reuse existed");
    commit(at.repo, { "tools/ci/tree-key.sh": "#!/bin/sh\n" }, "adds reuse");
    await expectTests(`rev-parse --verify ${before}:tools/ci failed`, { history: at, before });
  });

  test("a key that cannot be computed", async () => {
    const at = history();
    git(at.repo, "rm", "-q", "provenance/upstream.lock.yaml");
    git(at.repo, "commit", "-qm", "no donor lock");
    await expectTests("tools/ci/tree-key.sh", { history: at, before: at.merge });
  });

  test("a single-parent commit never reads pull request runs", async () => {
    const at = history();
    const squash = commit(at.repo, { "src.txt": "squashed\n" }, "squash (#2)");
    fake.runs = [];
    await expectTests("no run recorded a pass", { history: at, before: at.merge });
    expect(fake.requests.map((request) => request.path)).toEqual([
      `/repos/${HERE}/actions/workflows/ci.yml/runs?head_sha=${squash}&per_page=100`,
    ]);
  });

  test("main moved after the PR run: the merged tree is not the one that was tested", async () => {
    const at = history();
    git(at.repo, "reset", "-q", "--hard", at.base);
    const moved = commit(at.repo, { "other.txt": "landed first\n" }, "moved main");
    git(at.repo, "merge", "-q", "--no-ff", "-m", "Merge pull request #1", at.head);
    fake.runs = [apiRun({ head_sha: at.head })];
    fake.jobs.set(11, [apiJob({ head_sha: at.head })]);
    await expectTests("no run recorded a pass", { history: at, before: moved });
  });
});

describe("a lookup error runs the tests", () => {
  const cases: [string, (path: string) => Response | undefined, string][] = [
    ["the run list answers 500", () => new Response("no", { status: 500 }), "returned HTTP 500"],
    ["the token may not read runs", () => new Response("no", { status: 403 }), "returned HTTP 403"],
    ["the body is not JSON", () => new Response("<html>"), "the lookup failed"],
    ["the run list has no runs field", () => Response.json({ total_count: 0 }), "cannot read"],
    ["a run lacks a field", () => Response.json({ total_count: 1, workflow_runs: [{ id: 1 }] }), "cannot read"],
    ["the run list is truncated", () => Response.json({ total_count: 101, workflow_runs: [] }), "more runs than one"],
    ["the API redirects", () => new Response(null, { status: 302, headers: { location: "/x" } }), "the lookup failed"],
    [
      "the job list answers 502",
      (path) => (path.includes("/jobs") ? new Response("no", { status: 502 }) : undefined),
      "returned HTTP 502",
    ],
    [
      "the job list is malformed",
      (path) => (path.includes("/jobs") ? Response.json({ total_count: 1, jobs: [{}] }) : undefined),
      "cannot read",
    ],
    [
      "the job list is truncated",
      (path) => (path.includes("/jobs") ? Response.json({ total_count: 101, jobs: [] }) : undefined),
      "more jobs than one",
    ],
  ];
  for (const [name, answer, reason] of cases) {
    test(name, async () => {
      fake.answer = answer;
      await expectTests(reason);
    });
  }

  test("the API does not answer in time", async () => {
    fake.answer = () => Bun.sleep(3_000).then(() => Response.json({ total_count: 0, workflow_runs: [] }));
    await expectTests("the lookup failed", { env: { AK_TREE_PASS_TIMEOUT_MS: "200" } });
  });

  test("the API cannot be reached", async () => {
    await expectTests("the lookup failed", { env: { GITHUB_API_URL: "http://127.0.0.1:1" } });
  });
});

describe("a doubtful run of a candidate commit blocks reuse, whatever else passed", () => {
  const cases: [string, Partial<ApiRun>, string][] = [
    ["a failed run of the PR head", { conclusion: "failure" }, "concluded failure"],
    ["a cancelled run", { conclusion: "cancelled" }, "concluded cancelled"],
    ["a timed out run", { conclusion: "timed_out" }, "concluded timed_out"],
    ["a run with no conclusion", { conclusion: null }, "concluded nothing"],
    ["a re-run that passed", { run_attempt: 2 }, "was re-run"],
    ["a re-run still in progress", { run_attempt: 2, status: "in_progress", conclusion: null }, "was re-run"],
  ];
  for (const [name, over, reason] of cases) {
    test(name, async () => {
      fake.runs.push(apiRun({ id: 12, ...over }));
      await expectTests(reason);
    });
  }

  test("a failed push-to-main run of the commit itself", async () => {
    fake.runs.push(apiRun({ id: 12, event: "push", head_sha: merged.merge, conclusion: "failure" }));
    await expectTests("concluded failure");
  });
});

describe("a run that is not a record", () => {
  const cases: [string, Partial<ApiRun>][] = [
    ["a fork's run", { head_repository: { full_name: "fork/agent-kit" } }],
    ["a run whose head repository is gone", { head_repository: null }],
    ["a run in another repository", { repository: { full_name: "other/agent-kit" } }],
    ["another workflow's run", { path: ".github/workflows/forged.yml" }],
    ["a dispatched run of the PR head", { event: "workflow_dispatch" }],
    ["a branch push of the PR head", { event: "push" }],
    ["a run of another commit the API returned anyway", { head_sha: "f".repeat(40) }],
    ["a run still in progress", { status: "in_progress", conclusion: null }],
    ["a skipped run", { conclusion: "skipped" }],
  ];
  for (const [name, over] of cases) {
    test(name, async () => {
      const run = apiRun(over);
      fake.answer = (path) =>
        path.includes(`head_sha=${merged.head}`) ? Response.json({ total_count: 1, workflow_runs: [run] }) : undefined;
      await expectTests("no run recorded a pass");
    });
  }

  test("a push run of the commit on a branch other than main", async () => {
    fake.runs = [apiRun({ event: "push", head_sha: merged.merge, head_branch: "feature" })];
    fake.jobs.set(11, [apiJob({ head_sha: merged.merge })]);
    await expectTests("no run recorded a pass");
  });

  test("no runs at all", async () => {
    fake.runs = [];
    await expectTests("no run recorded a pass");
  });
});

function withSteps(change: (steps: ApiStep[]) => ApiStep[]): () => ApiJob {
  return () => apiJob({ steps: change(apiSteps()) });
}
function setStep(name: string, over: Partial<ApiStep>): () => ApiJob {
  return withSteps((steps) => steps.map((step) => (step.name.startsWith(name) ? { ...step, ...over } : step)));
}

describe("a job that does not show a real pass of this tree", () => {
  const cases: [string, () => ApiJob][] = [
    ["the job failed", () => apiJob({ conclusion: "failure" })],
    ["the job is from a later attempt", () => apiJob({ run_attempt: 2 })],
    ["the job is for another commit", () => apiJob({ head_sha: "f".repeat(40) })],
    ["no record step", withSteps((steps) => steps.slice(0, 1))],
    ["the record step was skipped", setStep("ak-tree-pass", { conclusion: "skipped" })],
    ["the record is for another key", setStep("ak-tree-pass", { name: `ak-tree-pass ${"a".repeat(40)}` })],
    ["the record was never expanded", setStep("ak-tree-pass", { name: recordName("") })],
    ["no test step", withSteps((steps) => steps.slice(1))],
    ["the test step was skipped", setStep("Full test suite", { conclusion: "skipped" })],
    ["the test step failed", setStep("Full test suite", { conclusion: "failure" })],
    ["the record came before the tests", setStep("ak-tree-pass", { number: 1 })],
    ["the job has no steps", () => apiJob({ steps: [] })],
  ];
  for (const [name, broken] of cases) {
    test(name, async () => {
      fake.jobs.set(11, [broken()]);
      await expectTests("no run recorded a pass");
    });
  }
});

function keyOf(repo: string, env: Record<string, string> = { AK_REQUIRE_DONORS: "1" }) {
  return spawnSync("tools/ci/tree-key.sh", [], { cwd: repo, env: { ...cleanEnv(), ...env }, encoding: "utf8" });
}
function fakeBun(script: string): string {
  const bin = scratch("ak-tree-bun-");
  writeFileSync(join(bin, "bun"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return `${bin}:${cleanEnv().PATH ?? ""}`;
}

describe("the key", () => {
  test("changes with the tree, the Bun version, ci.yml, the donor lock and the donor requirement", () => {
    const at = history();
    const first = keyOf(at.repo);
    expect(first.status, first.stderr).toBe(0);
    expect(keyOf(at.repo).stdout).toBe(first.stdout);
    for (const field of ["tree=", "bun=", "workflow=", "donors=", "require_donors=1"]) {
      expect(first.stderr).toContain(field);
    }
    const seen = new Set([first.stdout]);
    seen.add(keyOf(at.repo, { AK_REQUIRE_DONORS: "0" }).stdout);
    seen.add(keyOf(at.repo, { AK_REQUIRE_DONORS: "1", PATH: fakeBun("echo 0.0.1") }).stdout);
    for (const path of ["src.txt", ".github/workflows/ci.yml", "provenance/upstream.lock.yaml"]) {
      commit(at.repo, { [path]: `changed ${path}\n` }, path);
      seen.add(keyOf(at.repo).stdout);
    }
    expect(seen.size).toBe(6);
  });

  const failures: [string, (at: History) => ReturnType<typeof keyOf>][] = [
    ["the donor requirement is not stated", (at) => keyOf(at.repo, {})],
    ["Bun fails", (at) => keyOf(at.repo, { AK_REQUIRE_DONORS: "1", PATH: fakeBun("exit 1") })],
    ["Bun prints nothing", (at) => keyOf(at.repo, { AK_REQUIRE_DONORS: "1", PATH: fakeBun("exit 0") })],
    [
      "ci.yml is not committed",
      (at) => {
        git(at.repo, "rm", "-q", ".github/workflows/ci.yml");
        git(at.repo, "commit", "-qm", "no ci");
        return keyOf(at.repo);
      },
    ],
    [
      "git answers with nothing",
      (at) => {
        const bin = scratch("ak-tree-git-");
        writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        return keyOf(at.repo, { AK_REQUIRE_DONORS: "1", PATH: `${bin}:${cleanEnv().PATH ?? ""}` });
      },
    ],
  ];
  for (const [name, run] of failures) {
    test(`is not printed when ${name}`, () => {
      const result = run(history());
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe("");
    });
  }

  test("a failed key step leaves no key to record", () => {
    const at = history();
    git(at.repo, "rm", "-q", "provenance/upstream.lock.yaml");
    git(at.repo, "commit", "-qm", "no donor lock");
    // The step exits non-zero, so the record step's `steps.tree-key.outcome == 'success'` is false.
    expect(() => producedKey(at.repo)).toThrow("Needed a single revision");
  });
});

const REUSE_GUARD = "steps.reuse.outputs.skip != 'true'";

describe("ci.yml", () => {
  const ci = job("ci.yml", "check");
  const at = (match: (step: Step) => boolean) => {
    const index = ci.steps.findIndex(match);
    expect(index).toBeGreaterThanOrEqual(0);
    return index;
  };
  const keyStep = () => at((step) => step.id === "tree-key");
  const install = () => at((step) => step.run === "bun install --frozen-lockfile");
  const reuse = () => at((step) => step.id === "reuse");
  const tests = () => at((step) => step.id === "test");
  const record = () => at((step) => step.name?.startsWith("ak-tree-pass ") === true);

  test("records the key before any repository code but the key script runs", () => {
    expect(ci.steps.slice(0, keyStep()).map((step) => step.uses?.split("@")[0])).toEqual([
      "actions/checkout",
      "oven-sh/setup-bun",
    ]);
    expect(keyStep()).toBeLessThan(install());
  });

  test("records a pass only after the full suite really passed on a first attempt", () => {
    expect(ci.steps[tests()]).toEqual({
      name: "Full test suite",
      id: "test",
      if: REUSE_GUARD,
      run: "bun run test",
    });
    expect(ci.steps[record()]).toEqual({
      name: "ak-tree-pass ${{ steps.tree-key.outputs.value }}",
      if: "steps.test.outcome == 'success' && steps.tree-key.outcome == 'success' && github.run_attempt == 1",
      run: "true",
    });
    expect(tests()).toBeLessThan(record());
    expect(ci.env).toEqual({ AK_REQUIRE_DONORS: "1" });
  });

  test("looks for an earlier pass only on the push to main, and survives a failed lookup", () => {
    expect(install()).toBeLessThan(reuse());
    expect(reuse()).toBeLessThan(tests());
    expect(ci.steps[reuse()]).toMatchObject({
      if: "github.event_name == 'push' && github.ref == 'refs/heads/main'",
      run: "bun tools/ci/tree-pass.ts",
      env: { GITHUB_TOKEN: "${{ github.token }}" },
      "continue-on-error": true,
      "timeout-minutes": 5,
    });
  });

  test("adds only the permission to read runs, and keeps the check job unconditional", () => {
    expect(ci.permissions).toEqual({ contents: "read", actions: "read" });
    expect(ci).not.toHaveProperty("if");
  });
});

describe("publish-bundle.yml", () => {
  const build = job("publish-bundle.yml", "build");

  test("skips the suite only on the lookup's skip=true, and survives a failed lookup", () => {
    const reuse = build.steps.findIndex((step) => step.id === "reuse");
    const tests = build.steps.filter((step) => step.run === "bun run test");
    expect(reuse).toBeGreaterThanOrEqual(0);
    expect(tests).toEqual([{ run: "bun run test", if: REUSE_GUARD }]);
    expect(build.steps.findIndex((step) => step.run === "bun run test")).toBeGreaterThan(reuse);
    expect(build.steps[reuse]).toMatchObject({
      run: "bun tools/ci/tree-pass.ts",
      env: { GITHUB_TOKEN: "${{ github.token }}" },
      "continue-on-error": true,
      "timeout-minutes": 5,
    });
    expect(build.steps[reuse]).not.toHaveProperty("if");
  });

  test("adds only the permission to read runs and keeps its concurrency", () => {
    expect(build.permissions).toEqual({ contents: "read", actions: "read" });
    expect(job("publish-bundle.yml", "publish").permissions).toEqual({ contents: "write" });
    expect(workflow("publish-bundle.yml").concurrency).toEqual({
      group: "published-bundle",
      "cancel-in-progress": false,
    });
  });
});
