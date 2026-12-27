/**
 * Loaded by `bun test` before the suite (`bunfig.toml` `[test] preload`). The
 * process drops the operator's learn settings (a scope, a judge command), and
 * every config root it would resolve from its environment points at scratch
 * inside the process temporary directory (`helpers/process-tmp.ts`), which is
 * removed when the run exits.
 * HOME is left alone: Bun reads it once at startup, so `homedir()` and a config
 * built from an env without `CLAUDE_CONFIG_DIR` (`loadConfig({})`) still name
 * the operator's real directories, so a test that writes a judge call or a span
 * passes a config built from the environment, never `loadConfig({})`
 * (enforced by `tests/preload-isolation.test.ts`).
 * It also makes every test that reaches no assertion fail (see the end of this file).
 * The git-spawn import is first so its retry wraps `spawnSync` before a test file binds it.
 */
import { installGitSpawnRetry } from "./helpers/git-spawn.ts";
import { afterAll, beforeEach, expect } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processScratch, removeProcessDir } from "./helpers/process-tmp.ts";

// git-spawn.ts installs while its module is evaluated, which is before the imports
// below. Calling it again is a no-op; the binding is what keeps the import live.
installGitSpawnRetry();

// Bun test does not emit process exit events; a preload's teardown runs after all test files.
afterAll(removeProcessDir, 60_000);

for (const key of Object.keys(process.env)) if (key.startsWith("AK_LEARN_")) Reflect.deleteProperty(process.env, key);
// A Firstmate worker runs this suite under its own task id, which would be every test session's holdout unit.
Reflect.deleteProperty(process.env, "FM_TASK_ID");
// The operator's ambient trace carrier is not a test span's parent.
Reflect.deleteProperty(process.env, "TRACEPARENT");
// A runner opted into the unattended lifecycle policy runs this suite as gate evidence; its opt-in is not the tests'.
for (const key of ["AK_LIFECYCLE_POLICY", "AK_LIFECYCLE_SUPERVISOR", "AK_LIFECYCLE_SUPERVISOR_DECLARATION"])
  Reflect.deleteProperty(process.env, key);
const root = processScratch("ak-test-env-");
// /usr/bin/git on macOS launches the selected developer tool on every call. Resolve
// that same tool once; thousands of fixture calls otherwise pay for the launcher.
// The suite runner prepends a symlink to that tool, so `which git` is no longer
// /usr/bin/git and a check for only the launcher would leave Bun.spawnSync with no
// retry. A private PATH entry changes only git, and tests can still prepend their stubs.
function selectedGit(found: string): string | undefined {
  if (found === "/usr/bin/git") {
    const selected = Bun.spawnSync(["/usr/bin/xcrun", "--find", "git"]);
    const executable = selected.stdout.toString().trim();
    if (selected.exitCode !== 0 || executable === "/usr/bin/git" || !executable.startsWith("/")) return undefined;
    return executable;
  }
  try {
    const executable = realpathSync(found);
    return executable.startsWith("/") ? executable : undefined;
  } catch {
    return undefined;
  }
}
const foundGit = process.env.AK_GIT_SHIM === "1" ? undefined : Bun.which("git");
const resolvedGit =
  process.platform === "darwin" && foundGit !== null && foundGit !== undefined ? selectedGit(foundGit) : undefined;
if (resolvedGit !== undefined) {
  const bin = join(root, "bin");
  mkdirSync(bin);
  // A symlink inside bin changes Git's runtime prefix and loses its templates and helpers.
  // The script execs the selected git, and retries a read that must print when that read
  // exits 0 with empty output. The real path is written into the script: the runner
  // resolves this entry as its git and starts it with a cleared environment.
  process.env.AK_GIT_REAL = resolvedGit;
  process.env.AK_GIT_SHIM = "1";
  const shim = join(bin, "git");
  const marker = "real=${AK_GIT_REAL:?}";
  const source = readFileSync(join(import.meta.dir, "helpers/git-retry.sh"), "utf8");
  if (!source.includes(marker)) throw new Error("git retry shim lost its real-git marker");
  const quoted = `'${resolvedGit.replaceAll("'", "'\\''")}'`;
  writeFileSync(shim, source.replace(marker, `real=${quoted}`));
  chmodSync(shim, 0o755);
  process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
}
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CLAUDE_MEM_DATA_DIR = join(root, "claude-mem");
process.env.CODEX_HOME = join(root, "codex");
// The knowledgebase registry is the operator's, under their home; no test reads or writes the real one.
process.env.AK_KB_REGISTRY = join(root, "agent-kit-kb", "registry.json");

// Every test must reach at least one assertion. A loop over an empty list, an early return or a swallowed
// callback otherwise passes having checked nothing, which is how a test once ran green with zero assertions.
// Limits: an expect() in a beforeEach hook counts for every test under it, and running `bun test` from
// inside tests/ skips this file, because bunfig.toml is read from the repository root only.
beforeEach(() => {
  expect.hasAssertions();
});
