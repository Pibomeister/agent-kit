/**
 * Says whether publish-bundle may skip `bun run test` for the commit it checked out: the
 * push-to-main ci.yml run that started it (workflow_run) ran the full suite on this exact tree, on
 * its first attempt, and recorded that. Pull-request runs never count. There is no record file,
 * cache or artifact: the record is GitHub's own job data, a step named `ak-tree-pass <key>` that
 * passed after the `Full test suite` step passed. The key (tree-key.sh) is recomputed here from the
 * checkout, so the run is bound to the tree, the Bun version, ci.yml, the donor lock and the donor
 * requirement it really had.
 *
 * Writes skip=true to GITHUB_OUTPUT only when every check below holds. Any doubt, lookup error or
 * missing record writes skip=false, and the suite runs.
 * - publish runs for a workflow_run, on its own first attempt, with every variable it reads set.
 * - HEAD has a first parent and has `.github` and `tools/ci` exactly as that parent has them, so
 *   publish tests a merge that changes the workflows or this check. The copy of this check that
 *   decides so is the one in the commit being published: a merge that edits this guard is judged by
 *   its own edited copy.
 * - AK_CI_RUN_ID is a ci.yml run of HEAD: event push on main, this repository as its repository and
 *   head repository, first attempt, completed with success.
 * - Every ci.yml run of HEAD, of any event, is this repository's own first-attempt run that passed.
 *   A fork's run, or a failed, cancelled, skipped, re-run or unfinished one, is doubt.
 * - That run's first-attempt jobs include a passed job whose `Full test suite` step passed before a
 *   step named exactly `ak-tree-pass <key>` passed.
 *
 * Who can still make publish skip without a real pass: whoever can change main (it has no branch
 * protection), through main's own ci.yml writing the record, or through this file, which runs from
 * the commit being published. That access already lets them change publish-bundle.yml. A pull
 * request cannot, from any base or any fork.
 *
 * publish-bundle copies this file and tree-key.sh out of the checkout and runs them from an empty
 * directory before `bun install`. They import only `node:` built-ins, so nothing else in the
 * checkout (bunfig.toml, tsconfig.json, package.json, node_modules) is loaded.
 *
 * Usage, with the Actions environment, GITHUB_WORKSPACE the checkout, AK_CI_RUN_ID the ci.yml run
 * and GITHUB_TOKEN (actions: read): bun tree-pass.ts
 */
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const WORKFLOW = ".github/workflows/ci.yml";
const TEST_STEP = "Full test suite";
const RECORD_PREFIX = "ak-tree-pass ";
const TRUSTED_PATHS = [".github", "tools/ci"];
const DEFAULT_TIMEOUT_MS = 20_000;

type Env = Record<string, string | undefined>;

interface Repository {
  full_name: string;
}

interface Run {
  id: number;
  path: string;
  event: string;
  head_sha: string;
  head_branch: string | null;
  run_attempt: number;
  status: string;
  conclusion: string | null;
  html_url: string;
  repository: Repository;
  head_repository: Repository | null;
}

interface RunList {
  total_count: number;
  workflow_runs: Run[];
}

interface Step {
  name: string;
  conclusion: string | null;
  number: number;
}

interface Job {
  run_attempt: number;
  head_sha: string;
  conclusion: string | null;
  steps: Step[];
}

interface JobList {
  total_count: number;
  jobs: Job[];
}

export interface Decision {
  skip: boolean;
  line: string;
}

/** A reason to run the tests. Any other error is one too. */
class Refusal extends Error {}

function isObject(value: unknown): value is object {
  return !Array.isArray(value) && Object(value) === value;
}

/** A parsed JSON string is the only value equal to its own `String(...)` form. */
function isString(value: unknown): value is string {
  return value === String(value);
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || isString(value);
}

function isRepository(value: unknown): value is Repository {
  return isObject(value) && "full_name" in value && isString(value.full_name);
}

function isRun(value: unknown): value is Run {
  return (
    isObject(value) &&
    "id" in value &&
    isCount(value.id) &&
    "path" in value &&
    isString(value.path) &&
    "event" in value &&
    isString(value.event) &&
    "head_sha" in value &&
    isString(value.head_sha) &&
    "head_branch" in value &&
    isNullableString(value.head_branch) &&
    "run_attempt" in value &&
    isCount(value.run_attempt) &&
    "status" in value &&
    isString(value.status) &&
    "conclusion" in value &&
    isNullableString(value.conclusion) &&
    "html_url" in value &&
    isString(value.html_url) &&
    "repository" in value &&
    isRepository(value.repository) &&
    "head_repository" in value &&
    (value.head_repository === null || isRepository(value.head_repository))
  );
}

function isRunList(value: unknown): value is RunList {
  return (
    isObject(value) &&
    "total_count" in value &&
    isCount(value.total_count) &&
    "workflow_runs" in value &&
    Array.isArray(value.workflow_runs) &&
    value.workflow_runs.every(isRun)
  );
}

function isStep(value: unknown): value is Step {
  return (
    isObject(value) &&
    "name" in value &&
    isString(value.name) &&
    "conclusion" in value &&
    isNullableString(value.conclusion) &&
    "number" in value &&
    isCount(value.number)
  );
}

function isJob(value: unknown): value is Job {
  return (
    isObject(value) &&
    "run_attempt" in value &&
    isCount(value.run_attempt) &&
    "head_sha" in value &&
    isString(value.head_sha) &&
    "conclusion" in value &&
    isNullableString(value.conclusion) &&
    "steps" in value &&
    Array.isArray(value.steps) &&
    value.steps.every(isStep)
  );
}

function isJobList(value: unknown): value is JobList {
  return (
    isObject(value) &&
    "total_count" in value &&
    isCount(value.total_count) &&
    "jobs" in value &&
    Array.isArray(value.jobs) &&
    value.jobs.every(isJob)
  );
}

function demand(holds: boolean, reason: string): void {
  if (!holds) throw new Refusal(reason);
}

function required(env: Env, name: string): string {
  const value = env[name];
  if (value === undefined || value === "") throw new Refusal(`${name} is not set`);
  return value;
}

function output(command: string, args: string[], cwd: string, env: Env): string {
  const run = spawnSync(command, args, { cwd, encoding: "utf8", env });
  const stdout = (run.stdout ?? "").trim();
  if (run.status !== 0 || stdout === "") {
    throw new Refusal(`${command} ${args.join(" ")} failed: ${(run.stderr ?? "").trim() || "no output"}`);
  }
  return stdout;
}

/** HEAD, once its `.github` and `tools/ci` are the ones its first parent already had. */
function checkCommit(workspace: string, env: Env): string {
  const [head, first] = output("git", ["rev-list", "--parents", "-n", "1", "HEAD"], workspace, env).split(" ");
  if (head === undefined || first === undefined) throw new Refusal("HEAD has no parent to compare with");
  for (const path of TRUSTED_PATHS) {
    const now = output("git", ["rev-parse", "--verify", `HEAD:${path}`], workspace, env);
    const before = output("git", ["rev-parse", "--verify", `${first}:${path}`], workspace, env);
    demand(now === before, `this commit changes ${path}, so publish runs the tests for it`);
  }
  return head;
}

/** The key of the checkout, as ci.yml's key step computed it: the record always required donors. */
function treeKey(workspace: string, env: Env): string {
  const key = output("sh", [join(import.meta.dir, "tree-key.sh")], workspace, { ...env, AK_REQUIRE_DONORS: "1" });
  demand(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(key), `tree-key.sh printed ${key}, not an object id`);
  return key;
}

function timeoutMs(env: Env): number {
  const value = Number(env.AK_TREE_PASS_TIMEOUT_MS);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

async function read<T>(env: Env, path: string, valid: (value: unknown) => value is T): Promise<T> {
  const token = required(env, "GITHUB_TOKEN");
  // A value fetch cannot send would come back inside its error message.
  demand(/^[\x21-\x7e]+$/.test(token), "GITHUB_TOKEN is not a header value");
  const url = `${required(env, "GITHUB_API_URL")}/repos/${required(env, "GITHUB_REPOSITORY")}/${path}`;
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "ak-tree-pass",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs(env)),
  });
  demand(response.status === 200, `GET ${path} returned HTTP ${response.status}`);
  const body: unknown = await response.json();
  if (!valid(body)) throw new Refusal(`GET ${path} returned a body this check cannot read`);
  return body;
}

function ownRun(run: Run, here: string): boolean {
  return run.repository.full_name === here && run.head_repository?.full_name === here;
}

function passed(run: Run): boolean {
  return run.run_attempt === 1 && run.status === "completed" && run.conclusion === "success";
}

function state(run: Run): string {
  return `run ${run.html_url} (attempt ${run.run_attempt}, ${run.status}, ${run.conclusion ?? "no conclusion"})`;
}

/** The ci.yml run that started publish: main's own first-attempt push run of HEAD that passed. */
function checkRun(run: Run, id: number, head: string, here: string): void {
  demand(run.id === id, `the API answered with run ${run.id}, not run ${id}`);
  demand(run.path === WORKFLOW, `run ${run.html_url} is not a ${WORKFLOW} run`);
  demand(run.event === "push", `run ${run.html_url} ran for ${run.event}, not a push`);
  demand(run.head_branch === "main", `run ${run.html_url} ran on ${run.head_branch ?? "no branch"}, not main`);
  demand(run.head_sha === head, `run ${run.html_url} tested ${run.head_sha}, not HEAD ${head}`);
  demand(ownRun(run, here), `run ${run.html_url} is not this repository's own run`);
  demand(passed(run), `${state(run)} is not a first attempt that passed`);
}

/** Every ci.yml run of the commit, of any event, passed on a first attempt in this repository. */
async function checkSiblings(env: Env, run: Run, here: string): Promise<void> {
  const path = `actions/workflows/ci.yml/runs?head_sha=${run.head_sha}&per_page=100`;
  const list = await read(env, path, isRunList);
  demand(list.total_count <= list.workflow_runs.length, `${run.head_sha} has more runs than one page`);
  demand(
    list.workflow_runs.some((each) => each.id === run.id),
    `the runs of ${run.head_sha} do not include run ${run.html_url}`,
  );
  for (const each of list.workflow_runs) {
    demand(
      each.head_sha === run.head_sha && each.path === WORKFLOW,
      `the API listed run ${each.html_url}, which is not a ${WORKFLOW} run of ${run.head_sha}`,
    );
    demand(ownRun(each, here), `run ${each.html_url} of this commit is a fork's or another repository's run`);
    demand(passed(each), `${state(each)} of this commit is not a first attempt that passed`);
  }
}

/** Whether one first-attempt job of the run passed the test step and then recorded exactly this key. */
async function recorded(env: Env, run: Run, key: string): Promise<boolean> {
  const path = `actions/runs/${run.id}/attempts/1/jobs?per_page=100`;
  const list = await read(env, path, isJobList);
  demand(list.total_count <= list.jobs.length, `run ${run.html_url} has more jobs than one page`);
  return list.jobs.some((job) => {
    if (job.run_attempt !== 1 || job.head_sha !== run.head_sha || job.conclusion !== "success") return false;
    const tests = job.steps.find((step) => step.name === TEST_STEP);
    const record = job.steps.find((step) => step.name === `${RECORD_PREFIX}${key}`);
    return tests?.conclusion === "success" && record?.conclusion === "success" && tests.number < record.number;
  });
}

/** The URL of the ci.yml run that passed this commit's tree; throws when there is none or any doubt. */
export async function passingRun(env: Env): Promise<string> {
  const event = required(env, "GITHUB_EVENT_NAME");
  demand(event === "workflow_run", `a ${event} run of publish does not reuse a test pass`);
  demand(required(env, "GITHUB_RUN_ATTEMPT") === "1", "this is a re-run of publish, so the tests run again");
  const runId = required(env, "AK_CI_RUN_ID");
  const id = Number(runId);
  demand(/^[1-9][0-9]*$/.test(runId) && Number.isSafeInteger(id), "AK_CI_RUN_ID is not a run id");
  const workspace = required(env, "GITHUB_WORKSPACE");
  const here = required(env, "GITHUB_REPOSITORY");
  const head = checkCommit(workspace, env);
  const key = treeKey(workspace, env);
  const run = await read(env, `actions/runs/${id}`, isRun);
  checkRun(run, id, head, here);
  await checkSiblings(env, run, here);
  demand(await recorded(env, run, key), `run ${run.html_url} recorded no pass for ${RECORD_PREFIX}${key}`);
  return run.html_url;
}

/** skip=true and the run it rests on, or skip=false and why. Never throws. */
export async function decide(env: Env): Promise<Decision> {
  let decision: Decision;
  try {
    decision = { skip: true, line: `Tests skipped: this exact tree passed in ${await passingRun(env)}` };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    decision = {
      skip: false,
      line: `Tests run: ${error instanceof Refusal ? reason : `the lookup failed: ${reason}`}`,
    };
  }
  const token = env.GITHUB_TOKEN;
  if (token !== undefined && token !== "") decision.line = decision.line.replaceAll(token, "***");
  return decision;
}

async function main(env: Env): Promise<void> {
  const { skip, line } = await decide(env);
  console.log(line);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `skip=${skip}\n`);
}

if (import.meta.main) await main(process.env);
