/**
 * Says whether the commit checked out here already passed the full test suite, so a push to main
 * and publish-bundle need not run it again. There is no record file, cache or artifact: the record
 * is GitHub's own data for a ci.yml run, a step named `ak-tree-pass <key>` that ran only after the
 * `Full test suite` step really passed on the first attempt. The key (tree-key.sh) carries the tree
 * that run checked out, so a pull_request run's merge ref is compared, never assumed.
 *
 * Writes skip=true to GITHUB_OUTPUT only when every check below holds. Every doubt, lookup error or
 * missing record writes skip=false and the tests run.
 * - The event is a push to main, or a v* tag push or dispatch for publish, on its first attempt.
 * - A push to main added exactly one first-parent commit.
 * - That commit left `.github` and `tools/ci` as main already had them.
 * - Only push-to-main runs of HEAD and pull_request runs of HEAD^2, the head main merged, from this
 *   repository, are read. A fork run is never a record.
 * - None of those commits has a ci.yml run that failed, was cancelled or was re-run.
 *
 * Usage, from the repository root, with the Actions environment and GITHUB_TOKEN (actions: read):
 *   bun tools/ci/tree-pass.ts
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import Ajv, { type ValidateFunction } from "ajv";

const WORKFLOW = ".github/workflows/ci.yml";
const TEST_STEP = "Full test suite";
const RECORD_PREFIX = "ak-tree-pass ";
const TRUSTED_PATHS = [".github", "tools/ci"];
/** Completed-run conclusions that cast no doubt on a commit. A skipped run proves nothing either way. */
const UNDOUBTED = new Set(["success", "skipped"]);
const DEFAULT_TIMEOUT_MS = 20_000;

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

interface Commit {
  head: string;
  parents: string[];
}

interface Candidate {
  sha: string;
  event: "push" | "pull_request";
}

type Env = Record<string, string | undefined>;

/** A reason to run the tests. Any other error is one too. */
class Refusal extends Error {}

const ajv = new Ajv({ allowUnionTypes: true });
const nullableString = { type: ["string", "null"] };
const repository = { type: "object", required: ["full_name"], properties: { full_name: { type: "string" } } };
const isRunList: ValidateFunction<RunList> = ajv.compile<RunList>({
  type: "object",
  required: ["total_count", "workflow_runs"],
  properties: {
    total_count: { type: "integer" },
    workflow_runs: {
      type: "array",
      items: {
        type: "object",
        required: [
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
        ],
        properties: {
          id: { type: "integer" },
          path: { type: "string" },
          event: { type: "string" },
          head_sha: { type: "string" },
          head_branch: nullableString,
          run_attempt: { type: "integer" },
          status: { type: "string" },
          conclusion: nullableString,
          html_url: { type: "string" },
          repository,
          head_repository: { anyOf: [repository, { type: "null" }] },
        },
      },
    },
  },
});
const isJobList: ValidateFunction<JobList> = ajv.compile<JobList>({
  type: "object",
  required: ["total_count", "jobs"],
  properties: {
    total_count: { type: "integer" },
    jobs: {
      type: "array",
      items: {
        type: "object",
        required: ["run_attempt", "head_sha", "conclusion", "steps"],
        properties: {
          run_attempt: { type: "integer" },
          head_sha: { type: "string" },
          conclusion: nullableString,
          steps: {
            type: "array",
            items: {
              type: "object",
              required: ["name", "conclusion", "number"],
              properties: { name: { type: "string" }, conclusion: nullableString, number: { type: "integer" } },
            },
          },
        },
      },
    },
  },
});
const isPush: ValidateFunction<{ before: string }> = ajv.compile<{ before: string }>({
  type: "object",
  required: ["before"],
  properties: { before: { type: "string" } },
});

function required(env: Env, name: string): string {
  const value = env[name];
  if (value === undefined || value === "") throw new Refusal(`${name} is not set`);
  return value;
}

function output(command: string, args: string[], env: Env): string {
  const run = spawnSync(command, args, { encoding: "utf8", env });
  const stdout = (run.stdout ?? "").trim();
  if (run.status !== 0 || stdout === "") {
    throw new Refusal(`${command} ${args.join(" ")} failed: ${(run.stderr ?? "").trim() || "no output"}`);
  }
  return stdout;
}

/**
 * Refuses any job but a first attempt for a push to main, a v* tag push or a dispatch at either.
 * Says whether it is the push to main.
 */
function checkEvent(env: Env): boolean {
  const event = required(env, "GITHUB_EVENT_NAME");
  const ref = required(env, "GITHUB_REF");
  const releaseRef = ref === "refs/heads/main" || ref.startsWith("refs/tags/v");
  if ((event !== "push" && event !== "workflow_dispatch") || !releaseRef) {
    throw new Refusal(`a ${event} event at ${ref} does not reuse a test pass`);
  }
  if (required(env, "GITHUB_RUN_ATTEMPT") !== "1") throw new Refusal("this is a re-run, so the tests run again");
  return event === "push" && ref === "refs/heads/main";
}

/** HEAD and its parents, once the commit is one whose earlier pass may count. */
function checkCommit(env: Env): Commit {
  const pushToMain = checkEvent(env);
  const [head, ...parents] = output("git", ["rev-list", "--parents", "-n", "1", "HEAD"], env).split(" ");
  const first = parents[0];
  if (head === undefined || first === undefined) throw new Refusal("HEAD has no parent to compare with");
  if (pushToMain) {
    const payload: unknown = JSON.parse(readFileSync(required(env, "GITHUB_EVENT_PATH"), "utf8"));
    if (!isPush(payload)) throw new Refusal("the push event names no previous commit");
    if (payload.before !== first) throw new Refusal("the push did not add exactly one commit to main");
  }
  for (const path of TRUSTED_PATHS) {
    const now = output("git", ["rev-parse", "--verify", `HEAD:${path}`], env);
    const before = output("git", ["rev-parse", "--verify", `${first}:${path}`], env);
    if (now !== before) throw new Refusal(`this commit changes ${path}, so its own run of the tests decides`);
  }
  return { head, parents };
}

async function read<T>(env: Env, path: string, valid: ValidateFunction<T>): Promise<T> {
  const api = env.GITHUB_API_URL || "https://api.github.com";
  const url = `${api}/repos/${required(env, "GITHUB_REPOSITORY")}/${path}`;
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${required(env, "GITHUB_TOKEN")}`,
      "User-Agent": "ak-tree-pass",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    redirect: "error",
    signal: AbortSignal.timeout(Number(env.AK_TREE_PASS_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS),
  });
  if (!response.ok) throw new Refusal(`GET ${path} returned HTTP ${response.status}`);
  const body: unknown = await response.json();
  if (!valid(body)) throw new Refusal(`GET ${path} returned a body this check cannot read`);
  return body;
}

/** This repository's own ci.yml runs of one commit; a doubtful one among them refuses. */
async function runsOf(env: Env, candidate: Candidate): Promise<Run[]> {
  const path = `actions/workflows/ci.yml/runs?head_sha=${candidate.sha}&per_page=100`;
  const list = await read(env, path, isRunList);
  if (list.total_count > list.workflow_runs.length) throw new Refusal(`${candidate.sha} has more runs than one page`);
  const here = required(env, "GITHUB_REPOSITORY");
  const own = list.workflow_runs.filter(
    (run) =>
      run.head_sha === candidate.sha &&
      run.path === WORKFLOW &&
      run.repository.full_name === here &&
      run.head_repository?.full_name === here,
  );
  for (const run of own) {
    if (run.run_attempt !== 1) throw new Refusal(`run ${run.html_url} was re-run`);
    if (run.status === "completed" && !UNDOUBTED.has(run.conclusion ?? "")) {
      throw new Refusal(`run ${run.html_url} concluded ${run.conclusion ?? "nothing"}`);
    }
  }
  return own.filter(
    (run) =>
      run.event === candidate.event &&
      (candidate.event !== "push" || run.head_branch === "main") &&
      run.status === "completed" &&
      run.conclusion === "success",
  );
}

/** Whether one job of the run passed the test step and then recorded exactly this key. */
async function recorded(env: Env, run: Run, key: string): Promise<boolean> {
  const path = `actions/runs/${run.id}/jobs?filter=latest&per_page=100`;
  const list = await read(env, path, isJobList);
  if (list.total_count > list.jobs.length) throw new Refusal(`run ${run.html_url} has more jobs than one page`);
  return list.jobs.some((job) => {
    if (job.run_attempt !== 1 || job.head_sha !== run.head_sha || job.conclusion !== "success") return false;
    const record = job.steps.find((step) => step.name === `${RECORD_PREFIX}${key}`);
    const tests = job.steps.find((step) => step.name === TEST_STEP);
    return record?.conclusion === "success" && tests?.conclusion === "success" && tests.number < record.number;
  });
}

/** The URL of the run that passed this commit's tree; throws when there is none or any doubt. */
export async function passingRun(env: Env): Promise<string> {
  const { head, parents } = checkCommit(env);
  // The record this check accepts always ran with the donor clones required, whatever the caller runs.
  const key = output("tools/ci/tree-key.sh", [], { ...env, AK_REQUIRE_DONORS: "1" });
  const candidates: Candidate[] = [{ sha: head, event: "push" }];
  const [, merged, ...others] = parents;
  if (merged !== undefined && others.length === 0) candidates.push({ sha: merged, event: "pull_request" });
  // Every candidate is checked for doubt before any of them is accepted.
  const runs: Run[] = [];
  for (const candidate of candidates) runs.push(...(await runsOf(env, candidate)));
  for (const run of runs) {
    if (await recorded(env, run, key)) return run.html_url;
  }
  throw new Refusal(`no run recorded a pass for ${RECORD_PREFIX}${key}`);
}

async function main(env: Env): Promise<void> {
  let skip = false;
  let line: string;
  try {
    line = `Tests skipped: this exact tree passed in ${await passingRun(env)}`;
    skip = true;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    line = `Tests run: ${error instanceof Refusal ? reason : `the lookup failed: ${reason}`}`;
  }
  console.log(line);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `skip=${skip}\n`);
}

if (import.meta.main) await main(process.env);
