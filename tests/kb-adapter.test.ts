import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";

import commonSchema from "../schemas/common.schema.json" with { type: "json" };
import charterExample from "../templates/charter.example.json" with { type: "json" };
import decisionExample from "../templates/decision.example.json" with { type: "json" };
import findingExample from "../templates/finding.example.json" with { type: "json" };
import lessonExample from "../templates/lesson.example.json" with { type: "json" };
import reviewExample from "../templates/review.example.json" with { type: "json" };
import trailExample from "../templates/trail.example.json" with { type: "json" };
import { runCli } from "../src/cli.ts";
import { ARTIFACT_SCHEMA_IDS, checkRunArtifact } from "../src/kb/artifacts.ts";
import {
  BACKEND_SCHEMAS_DIR,
  BACKEND_VALIDATORS,
  BACKENDS_DIR,
  BINDING_FILE,
  findKbProjectRoot,
  loadKbBinding,
  resolveKnowledgebase,
} from "../src/kb/binding.ts";
import {
  BUNDLE_CHECKS,
  EVIDENCE_BUNDLE_V1,
  PENDING_FILE,
  checkBundle,
  intakeBundle,
  pendingFile,
} from "../src/kb/bundle-intake.ts";
import type { BundleCheck, BundleHandoff, BundleRef, BundleTask, EvidenceBundle } from "../src/kb/bundle-intake.ts";
import { EXIT_UNAVAILABLE, runKb } from "../src/kb/cli.ts";
import { commonDir, git as kbGit } from "../src/kb/git.ts";
import { KB_KINDS } from "../src/kb/local-git.ts";
import { checkKnowledgebase } from "../src/maintenance/cli.ts";
import { artifactHash, canonicalJson, sha256Hex } from "../src/util/hash.ts";
import { checkDocument, indexDocuments } from "../src/validation/docrules.ts";
import { processScratch } from "./helpers/process-tmp.ts";

/**
 * adapters/knowledgebase/CONTRACT.md §6 and §7, ruling `kb-binding-is-a-locator`.
 *
 * The regression this file holds: a lifecycle run in a task copy of a bound
 * project reaches the knowledgebase without any setup of its own, and a
 * project that binds none is told so, with the step that would bind one, while
 * nothing is written into the working repository.
 *
 * Every repository here is a fixture in a temporary directory and the registry
 * is a scratch file; nothing reads the operator's own registry or knowledgebase.
 */

const REPO = join(import.meta.dir, "..");

const BINDING = `backend: local-git
project: example-project
locator:
  knowledgebase: fixture-kb
`;

const PAGE = "# Queue the exports\n\nExports run on a queue, because a request cannot wait for one.\n";

function git(dir: string, ...args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const run = spawnSync("git", ["-C", dir, "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
    env,
    maxBuffer: Infinity,
  });
  if (run.error !== undefined || run.status !== 0) {
    throw new Error(`Command failed: git -C ${dir} ${args.join(" ")}\n${run.stderr ?? run.error?.message ?? ""}`);
  }
  return run.stdout ?? "";
}

function lsTreeFailsForSrc(root: string, args: readonly string[], input?: string) {
  if (args[0] === "ls-tree") {
    const path = args[args.length - 1] ?? "";
    if (path.includes("src/")) return { status: 1, stdout: "", stderr: "fixture nested ls-tree failure" };
  }
  return kbGit(root, args, input);
}

/** A repository whose commits need nothing from the operator's own git configuration. */
function repoTemplate(): string {
  const dir = processScratch("ak-kb-template-");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "fixture");
  git(dir, "config", "user.email", "fixture@example.invalid");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "config", "core.hooksPath", "/dev/null");
  return realpathSync(dir);
}

// Keep the configured, unborn repository immutable. Each caller gets its own index,
// objects and configuration, without five setup subprocesses per repository.
const REPO_TEMPLATE = repoTemplate();

function initRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  cpSync(REPO_TEMPLATE, dir, { recursive: true });
  return realpathSync(dir);
}

interface Fixture {
  /** The project's main checkout, with the binding committed unless the fixture is unbound. */
  project: string;
  kb: string;
  registry: string;
  scratch: string;
}

function fixture(binding: string | null = BINDING): Fixture {
  const scratch = processScratch("ak-kb-");
  const project = initRepo(join(scratch, "project"));
  writeFileSync(join(project, "README.md"), "# example\n");
  if (binding !== null) writeFileSync(join(project, BINDING_FILE), binding);
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "fixture");
  return { project, kb: initRepo(join(scratch, "kb")), registry: join(scratch, "registry.json"), scratch };
}

interface Run {
  code: number;
  out: string;
  err: string;
}

function kb(fx: Fixture, cwd: string, ...argv: string[]): Run {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
  const code = runKb(argv, { cwd, io, registry: fx.registry });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A bound project with its knowledgebase registered: the configured case. */
function registered(): Fixture {
  const fx = fixture();
  expect(kb(fx, fx.project, "register", "fixture-kb", fx.kb).code).toBe(0);
  return fx;
}

/** A task copy: a linked work tree of the project, as a crew's worker gets. */
function taskCopy(fx: Fixture): string {
  const copy = join(fx.scratch, "task-copy");
  git(fx.project, "worktree", "add", "-q", "-b", "task/one", copy);
  return realpathSync(copy);
}

function page(fx: Fixture, text: string = PAGE): string {
  const file = join(fx.scratch, `page-${readdirSync(fx.scratch).length}.md`);
  writeFileSync(file, text);
  return file;
}

function publishPage(fx: Fixture, cwd: string, file: string, ...extra: string[]): Run {
  return kb(
    fx,
    cwd,
    "publish",
    "document",
    "--kind",
    "adr",
    "--scope",
    "billing/exports",
    "--id",
    "queue-the-exports",
    "--title",
    "Queue the exports",
    "--file",
    file,
    ...extra,
  );
}

interface Published {
  status: string;
  ref: string;
  content_hash: string;
  idempotency_key: string;
  run: string | null;
  revision: string;
  effect: string;
}

interface Refusal {
  status: string;
  code: string;
  message: string;
}

interface PageRead {
  ref: string;
  kind: string;
  scope: string;
  status: string;
  content_hash: string;
  revision: string;
  body: string;
}

interface ReadResult {
  status: string;
  documents: PageRead[];
  coverage: { kinds: string[]; scopes: string[]; unreadable: string[]; run_artifact_links: string };
}

/** A run artifact as the knowledgebase stores it: the record beside the artifact it was published from. */
interface StoredArtifact {
  record: Pick<Published, "ref" | "content_hash" | "idempotency_key">;
  artifact: Partial<typeof charterExample>;
}

const ajv = new Ajv2020({ strict: false });
const isPublished = ajv.compile<Published>({
  type: "object",
  required: ["status", "ref", "content_hash", "idempotency_key", "run", "revision", "effect"],
});
const isRefusal = ajv.compile<Refusal>({ type: "object", required: ["status", "code", "message"] });
const isRead = ajv.compile<ReadResult>({ type: "object", required: ["status", "documents", "coverage"] });
const isStored = ajv.compile<StoredArtifact>({ type: "object", required: ["record", "artifact"] });

function published(run: Run): Published {
  const value: unknown = JSON.parse(run.out);
  if (!isPublished(value)) throw new Error(`not a publish result: ${run.out}`);
  return value;
}

function refusal(run: Run): Refusal {
  const value: unknown = JSON.parse(run.out);
  if (!isRefusal(value)) throw new Error(`not a refusal: ${run.out}`);
  return value;
}

/** Where the knowledgebase keeps every run artifact of the fixture's project. */
const ARTIFACTS = "projects/example-project/runs/artifacts.jsonl";

/** The last record the artifacts file holds for `ref` at `revision`, as the knowledgebase stored it. */
function storedAt(fx: Fixture, ref: string, revision = "HEAD"): StoredArtifact {
  let found: StoredArtifact | undefined;
  for (const line of git(fx.kb, "show", `${revision}:${ARTIFACTS}`).split("\n")) {
    if (line === "") continue;
    const value: unknown = JSON.parse(line);
    if (isStored(value) && value.record.ref === ref) found = value;
  }
  if (found === undefined) throw new Error(`${ARTIFACTS} at ${revision} holds no record for ${ref}`);
  return found;
}

/** The files one knowledgebase commit touches. */
function touched(fx: Fixture, revision: string): string[] {
  return git(fx.kb, "show", "--name-only", "--format=", revision).trim().split("\n");
}

function readResult(run: Run): ReadResult {
  const value: unknown = JSON.parse(run.out);
  if (!isRead(value)) throw new Error(`not a read result: ${run.out}`);
  return value;
}

/** Commits in the repository; zero for one that has none yet. */
function commits(repo: string): number {
  return Number(git(repo, "rev-list", "--count", "--all").trim());
}

/** A schema-valid run artifact, from this package's own example; it names the fixture's project and run `example-run-1`. */
function decision(fx: Fixture, changed: Partial<typeof decisionExample> = {}, without: readonly string[] = []): string {
  const kept = Object.entries({ ...decisionExample, ...changed }).filter(([key]) => !without.includes(key));
  const file = join(fx.scratch, `decision-${readdirSync(fx.scratch).length}.json`);
  writeFileSync(file, JSON.stringify(Object.fromEntries(kept)));
  return file;
}

describe("a task copy reaches the knowledgebase its project binds", () => {
  test("check, read and publish work from a linked work tree with no setup of its own", () => {
    const fx = registered();
    const copy = taskCopy(fx);

    const check = kb(fx, copy, "check");
    expect(check.code).toBe(0);
    expect(check.out).toContain("ak kb check: bound.");
    expect(check.out).toContain("project 'example-project'");

    const empty = kb(fx, copy, "read", "--kind", "adr,concept", "--scope", "billing/exports");
    expect(empty.code).toBe(0);
    expect(readResult(empty).documents).toEqual([]);

    const sent = publishPage(fx, copy, page(fx), "--run", "run-1");
    expect(sent.code).toBe(0);
    expect(published(sent).effect).toBe("published");
    expect(published(sent).ref).toBe("doc:billing/exports/adr/queue-the-exports");

    const read = readResult(kb(fx, copy, "read", "--kind", "adr", "--scope", "billing/exports"));
    expect(read.documents.map((doc) => doc.ref)).toEqual(["doc:billing/exports/adr/queue-the-exports"]);
    expect(read.documents[0]?.content_hash).toBe(published(sent).content_hash);
    expect(read.documents[0]?.revision).toBe(published(sent).revision);
    expect(read.documents[0]?.body).toBe(PAGE);
  });

  test("the publish lands in the knowledgebase repository and the working repository stays untouched", () => {
    const fx = registered();
    const copy = taskCopy(fx);
    const before = git(fx.project, "rev-parse", "HEAD").trim();
    publishPage(fx, copy, page(fx));
    expect(commits(fx.kb)).toBe(1);
    expect(git(fx.kb, "status", "--porcelain")).toBe("");
    expect(git(copy, "status", "--porcelain")).toBe("");
    expect(git(fx.project, "status", "--porcelain")).toBe("");
    expect(git(fx.project, "rev-parse", "HEAD").trim()).toBe(before);
    expect(git(copy, "rev-parse", "HEAD").trim()).toBe(before);
  });

  test("a subdirectory of the task copy binds what its root binds", () => {
    const fx = registered();
    const copy = taskCopy(fx);
    mkdirSync(join(copy, "src", "deep"), { recursive: true });
    expect(findKbProjectRoot(join(copy, "src", "deep"))).toBe(copy);
    expect(kb(fx, join(copy, "src", "deep"), "check").code).toBe(0);
  });

  test("the root CLI reaches the same commands", () => {
    const fx = fixture(null);
    const out: string[] = [];
    const io = { out: (line: string) => out.push(line), err: (line: string) => out.push(line) };
    expect(runCli(["kb", "help"], { cwd: fx.project, io })).toBe(0);
    expect(out.join("\n")).toContain("ak kb publish document");
    const help = out.slice();
    out.length = 0;
    expect(runCli(["kb"], { cwd: fx.project, io })).toBe(2);
    expect(out).toEqual(help);
    out.length = 0;
    expect(runCli([], { cwd: fx.project, io })).not.toBe(0);
    expect(out.join("\n")).toContain("ak kb ");
  });
});

describe("no knowledgebase configured", () => {
  test("an unbound project reads unavailable, with the step that binds one", () => {
    const fx = fixture(null);
    const read = kb(fx, fx.project, "read", "--kind", "adr", "--scope", "project");
    expect(read.code).toBe(EXIT_UNAVAILABLE);
    const result = refusal(read);
    expect(result.status).toBe("unavailable");
    expect(result.code).toBe("kb.unbound");
    expect(result.message).toContain(BINDING_FILE);
    expect(result.message).toContain("ak kb register");
  });

  test("the unavailable message says ak.install.yaml is not the cause", () => {
    const fx = fixture(null);
    const check = kb(fx, fx.project, "check");
    expect(check.code).toBe(EXIT_UNAVAILABLE);
    expect(check.out).toContain("ak.install.yaml is not part of this");
  });

  test("an unbound project refuses a publish and creates nothing in the working repository", () => {
    const fx = fixture(null);
    const sent = publishPage(fx, fx.project, page(fx));
    expect(sent.code).toBe(EXIT_UNAVAILABLE);
    expect(refusal(sent).status).toBe("refused");
    expect(git(fx.project, "status", "--porcelain")).toBe("");
    expect(existsSync(join(fx.project, "projects"))).toBe(false);
    expect(existsSync(join(fx.project, "docs"))).toBe(false);
    expect(commits(fx.kb)).toBe(0);
  });

  test("a bound project on a machine that registered nothing is unavailable, not failed", () => {
    const fx = fixture();
    const check = kb(fx, fx.project, "check");
    expect(check.code).toBe(EXIT_UNAVAILABLE);
    expect(check.out).toContain("kb.unregistered");
    const read = kb(fx, fx.project, "read", "--kind", "adr", "--scope", "project");
    expect(read.code).toBe(EXIT_UNAVAILABLE);
    expect(refusal(read).status).toBe("unavailable");
    expect(refusal(publishPage(fx, fx.project, page(fx))).status).toBe("refused");
  });
});

describe("ak kb check reads the working binding", () => {
  test("ak kb check reads an uncommitted ak.kb.yaml edit", () => {
    const fx = registered();
    writeFileSync(
      join(fx.project, BINDING_FILE),
      "backend: local-git\nproject: edited-project\nlocator:\n  knowledgebase: fixture-kb\n",
    );
    const loaded = loadKbBinding(fx.project);
    expect(loaded.binding?.project).toBe("edited-project");
    const check = kb(fx, fx.project, "check");
    expect(check.code).toBe(0);
    expect(check.out).toContain("project 'edited-project'");
  });
});

describe("an explicit revision never falls back to the working binding", () => {
  test("a missing committed binding remains unbound", () => {
    const fx = fixture(null);
    writeFileSync(join(fx.project, BINDING_FILE), BINDING);
    const loaded = loadKbBinding(fx.project, "HEAD", kbGit, false);
    expect(loaded.binding).toBeNull();
    expect(loaded.issues.map((issue) => issue.rule)).toEqual(["kb.unbound"]);
  });

  test("an unreadable nested binding is found and never falls back to the working file", () => {
    const fx = fixture();
    const nested = join(fx.project, "app");
    mkdirSync(nested);
    writeFileSync(join(nested, BINDING_FILE), BINDING.replace("example-project", "nested-project"));
    git(fx.project, "add", "app/ak.kb.yaml");
    git(fx.project, "commit", "-qm", "nested binding");
    expect(loadKbBinding(nested, "HEAD", kbGit).binding?.project).toBe("nested-project");
    const oid = git(fx.project, "rev-parse", "HEAD:app/ak.kb.yaml").trim();
    rmSync(join(fx.project, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
    const deeper = join(nested, "src");
    mkdirSync(deeper);
    expect(findKbProjectRoot(deeper, "HEAD", kbGit)).toBe(nested);
    for (const workingFile of [false, true]) {
      const loaded = loadKbBinding(nested, "HEAD", kbGit, workingFile);
      expect(loaded.binding).toBeNull();
      expect(loaded.issues.map((issue) => issue.rule)).toEqual(["kb.binding-unreadable"]);
    }
  });

  for (const command of ["ls-tree", "rev-parse"])
    test(`a failed binding ${command} read is an error`, () => {
      const fx = fixture();
      const loaded = loadKbBinding(fx.project, "HEAD", (root, args, input) => {
        if (args[0] === command && !args.includes("--verify"))
          return { status: 1, stdout: "", stderr: "fixture read failure" };
        return kbGit(root, args, input);
      });
      expect(loaded.binding).toBeNull();
      expect(loaded.issues.map((issue) => issue.rule)).toEqual(["kb.binding-unreadable"]);
    });

  test("a failed show-toplevel does not shrink the binding ceiling", () => {
    const fx = fixture();
    expect(() =>
      findKbProjectRoot(fx.project, "HEAD", (root, args, input) => {
        if (args.includes("--show-toplevel")) return { status: 1, stdout: "", stderr: "no toplevel" };
        return kbGit(root, args, input);
      }),
    ).toThrow("cannot locate committed knowledgebase binding");
  });

  test("a show-toplevel that is not an ancestor does not shrink the binding ceiling", () => {
    const fx = fixture();
    const elsewhere = processScratch("ak-kb-elsewhere-");
    expect(() =>
      findKbProjectRoot(fx.project, "HEAD", (root, args, input) => {
        if (args.includes("--show-toplevel")) return { status: 0, stdout: `${elsewhere}\n`, stderr: "" };
        return kbGit(root, args, input);
      }),
    ).toThrow("cannot locate committed knowledgebase binding");
  });

  test("a failed nested ls-tree is unreadable, not a binding hit", () => {
    const fx = fixture();
    const nested = join(fx.project, "src", "deep");
    mkdirSync(nested, { recursive: true });
    expect(() => findKbProjectRoot(nested, "HEAD", lsTreeFailsForSrc)).toThrow(
      "cannot locate committed knowledgebase binding",
    );
    const loaded = loadKbBinding(nested, "HEAD", lsTreeFailsForSrc);
    expect(loaded.binding).toBeNull();
    expect(loaded.issues.map((issue) => issue.rule)).toEqual(["kb.binding-unreadable"]);
  });

  test("an explicit revision that cannot be resolved is an error, not a working-file fallback", () => {
    const fx = fixture();
    writeFileSync(join(fx.project, BINDING_FILE), "backend: wiki\nproject: example-project\nlocator:\n  space: eng\n");
    const loaded = loadKbBinding(fx.project, "not-a-commit", kbGit);
    expect(loaded.binding).toBe(null);
    expect(loaded.issues.map((issue) => issue.rule)).toEqual(["kb.revision-unresolved"]);
  });

  test("an explicit revision requires a git function", () => {
    const fx = fixture();
    expect(() => loadKbBinding(fx.project, "HEAD")).toThrow("an explicit revision requires a git function");
  });
});

describe("a configured knowledgebase that cannot be used is failed", () => {
  test("a binding that does not parse or match its schema", () => {
    const invalid = fixture("backend: local-git\nproject: example-project\nlocator:\n  path: /somewhere\n");
    expect(loadKbBinding(invalid.project).issues.map((issue) => issue.rule)).toEqual(["kb.binding-invalid"]);
    expect(kb(invalid, invalid.project, "check").code).toBe(1);
    const unknown = fixture("backend: wiki\nproject: example-project\nlocator:\n  space: eng\n");
    expect(loadKbBinding(unknown.project).issues.map((issue) => issue.rule)).toEqual(["kb.backend-unknown"]);
    const broken = fixture("backend: [local-git\n");
    expect(loadKbBinding(broken.project).issues.map((issue) => issue.rule)).toEqual(["kb.binding-unparseable"]);
    const read = kb(broken, broken.project, "read", "--kind", "adr", "--scope", "project");
    expect(read.code).toBe(1);
    expect(refusal(read).status).toBe("failed");
  });

  test("the binding names no machine path", () => {
    const fx = fixture(`backend: local-git\nproject: example-project\nlocator:\n  knowledgebase: /Users/someone/kb\n`);
    expect(loadKbBinding(fx.project).issues.map((issue) => issue.rule)).toEqual(["kb.binding-invalid"]);
  });

  test("a registered checkout that is gone or is not a repository", () => {
    const fx = fixture();
    writeFileSync(
      fx.registry,
      JSON.stringify({ knowledgebases: { "fixture-kb": { path: join(fx.scratch, "gone") } } }),
    );
    expect(resolveKnowledgebase(fx.project, fx.registry).issues.map((issue) => issue.rule)).toEqual([
      "kb.root-missing",
    ]);
    mkdirSync(join(fx.scratch, "plain"));
    writeFileSync(
      fx.registry,
      JSON.stringify({ knowledgebases: { "fixture-kb": { path: join(fx.scratch, "plain") } } }),
    );
    const resolution = resolveKnowledgebase(fx.project, fx.registry);
    expect(resolution.state).toBe("failed");
    expect(resolution.issues.map((issue) => issue.rule)).toEqual(["kb.root-not-a-repository"]);
  });

  test("a registry that is not a registry", () => {
    const fx = fixture();
    writeFileSync(fx.registry, JSON.stringify({ knowledgebases: { "fixture-kb": fx.kb } }));
    const resolution = resolveKnowledgebase(fx.project, fx.registry);
    expect(resolution.state).toBe("failed");
    expect(resolution.issues.map((issue) => issue.rule)).toEqual(["kb.registry-invalid"]);
  });
});

describe("the knowledgebase is never the application repository", () => {
  test("the project's own checkout cannot be registered as its knowledgebase", () => {
    const fx = fixture();
    const run = kb(fx, fx.project, "register", "fixture-kb", fx.project);
    expect(run.code).toBe(1);
    expect(run.out).toContain("kb.root-inside-project");
    expect(existsSync(fx.registry)).toBe(false);
  });

  test("a knowledgebase can be registered from inside its own checkout", () => {
    const fx = fixture();
    const run = kb(fx, fx.kb, "register", "fixture-kb", ".");
    expect(run.code).toBe(0);
    expect(kb(fx, fx.project, "check").code).toBe(0);
  });

  test("a registration pointing at a work tree of the project is refused on every operation", () => {
    const fx = fixture();
    const copy = taskCopy(fx);
    const other = join(fx.scratch, "other-copy");
    git(fx.project, "worktree", "add", "-q", "-b", "task/two", other);
    writeFileSync(fx.registry, JSON.stringify({ knowledgebases: { "fixture-kb": { path: other } } }));
    const resolution = resolveKnowledgebase(copy, fx.registry);
    expect(resolution.state).toBe("failed");
    expect(resolution.issues.map((issue) => issue.rule)).toEqual(["kb.root-inside-project"]);
    const sent = publishPage(fx, copy, page(fx));
    expect(sent.code).toBe(1);
    expect(refusal(sent).status).toBe("failed");
    expect(git(other, "status", "--porcelain")).toBe("");
  });

  test("a repository nested inside the project tree is refused", () => {
    const fx = fixture();
    const nested = initRepo(join(fx.project, "kb"));
    writeFileSync(fx.registry, JSON.stringify({ knowledgebases: { "fixture-kb": { path: nested } } }));
    expect(resolveKnowledgebase(fx.project, fx.registry).issues.map((issue) => issue.rule)).toEqual([
      "kb.root-inside-project",
    ]);
  });

  test("a hook's GIT_DIR does not redirect a publish into the working repository", () => {
    const fx = registered();
    const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE };
    process.env.GIT_DIR = join(fx.project, ".git");
    process.env.GIT_WORK_TREE = fx.project;
    try {
      expect(publishPage(fx, fx.project, page(fx)).code).toBe(0);
    } finally {
      if (saved.dir === undefined) Reflect.deleteProperty(process.env, "GIT_DIR");
      else process.env.GIT_DIR = saved.dir;
      if (saved.tree === undefined) Reflect.deleteProperty(process.env, "GIT_WORK_TREE");
      else process.env.GIT_WORK_TREE = saved.tree;
    }
    expect(commits(fx.kb)).toBe(1);
    expect(commits(fx.project)).toBe(1);
    expect(git(fx.project, "status", "--porcelain")).toBe("");
  });
});

describe("publishArtifact, kb-document placement", () => {
  test("there is no tenth kind", () => {
    const fx = registered();
    const sent = kb(
      fx,
      fx.project,
      "publish",
      "document",
      "--kind",
      "runbook",
      "--scope",
      "project",
      "--id",
      "restart",
      "--title",
      "Restart",
      "--file",
      page(fx),
    );
    expect(sent.code).toBe(1);
    expect(refusal(sent).code).toBe("kb.kind-unknown");
    expect(commits(fx.kb)).toBe(0);
    expect(KB_KINDS).toHaveLength(9);
  });

  test("an adr is stored proposed and no request can accept it", () => {
    const fx = registered();
    publishPage(fx, fx.project, page(fx));
    const read = readResult(kb(fx, fx.project, "read", "--kind", "adr", "--scope", "billing/exports"));
    expect(read.documents[0]?.status).toBe("proposed");

    const accepted = page(fx, `---\nstatus: accepted\n---\n\n${PAGE}`);
    const sent = kb(
      fx,
      fx.project,
      "publish",
      "document",
      "--kind",
      "adr",
      "--scope",
      "project",
      "--id",
      "self-accepted",
      "--title",
      "Self accepted",
      "--file",
      accepted,
    );
    expect(sent.code).toBe(1);
    expect(refusal(sent).code).toBe("kb.body-has-header");
    const flagged = publishPage(fx, fx.project, page(fx), "--status", "accepted");
    expect(flagged.code).toBe(2);
    expect(commits(fx.kb)).toBe(1);
  });

  test("placement is by scope, and a computed path is refused", () => {
    const fx = registered();
    for (const scope of [
      "docs/kb/adr",
      "../outside",
      "/abs/path",
      "billing/exports.md",
      "Billing",
      "projects/x",
      "a//b",
    ]) {
      const sent = kb(
        fx,
        fx.project,
        "publish",
        "document",
        "--kind",
        "concept",
        "--scope",
        scope,
        "--id",
        "x",
        "--title",
        "X",
        "--file",
        page(fx),
      );
      expect(sent.code).toBe(1);
      expect(refusal(sent).code).toBe("kb.scope-is-a-path");
    }
    const traversal = kb(
      fx,
      fx.project,
      "publish",
      "document",
      "--kind",
      "concept",
      "--scope",
      "project",
      "--id",
      "../../escape",
      "--title",
      "X",
      "--file",
      page(fx),
    );
    expect(refusal(traversal).code).toBe("kb.id-invalid");
    expect(commits(fx.kb)).toBe(0);
    expect(readdirSync(fx.kb).filter((name) => name !== ".git")).toEqual([]);
  });

  test("an unchanged republish writes nothing twice", () => {
    const fx = registered();
    const file = page(fx);
    const first = published(publishPage(fx, fx.project, file, "--run", "run-1"));
    const second = published(publishPage(fx, fx.project, file, "--run", "run-1"));
    expect(second.effect).toBe("none");
    expect(second.ref).toBe(first.ref);
    expect(second.revision).toBe(first.revision);
    expect(commits(fx.kb)).toBe(1);
  });

  test("a republish under another run reports the stored key and run", () => {
    const fx = registered();
    const file = page(fx);
    const first = published(publishPage(fx, fx.project, file, "--run", "run-1"));
    const second = published(publishPage(fx, fx.project, file, "--run", "run-2"));
    expect(first.run).toBe("run-1");
    expect(second.effect).toBe("none");
    expect(second.run).toBe("run-1");
    expect(second.idempotency_key).toBe(first.idempotency_key);
    expect(commits(fx.kb)).toBe(1);
  });

  test("a page file that begins with blank lines reads back as what was published", () => {
    const fx = registered();
    const sent = publishPage(fx, fx.project, page(fx, `\n\n${PAGE}`));
    expect(sent.code).toBe(0);
    expect(published(sent).effect).toBe("published");
    const read = readResult(kb(fx, fx.project, "read", "--kind", "adr", "--scope", "billing/exports"));
    expect(read.documents[0]?.body).toBe(PAGE);
    expect(read.documents[0]?.content_hash).toBe(published(sent).content_hash);
    expect(published(publishPage(fx, fx.project, page(fx))).effect).toBe("none");
    expect(commits(fx.kb)).toBe(1);
  });

  test("a CRLF page reads back as published where the knowledgebase normalizes line endings", () => {
    const fx = registered();
    git(fx.kb, "config", "core.autocrlf", "input");
    const sent = publishPage(fx, fx.project, page(fx, PAGE.replaceAll("\n", "\r\n")));
    expect(sent.code).toBe(0);
    expect(published(sent).effect).toBe("published");
    const read = readResult(kb(fx, fx.project, "read", "--kind", "adr", "--scope", "billing/exports"));
    expect(read.documents[0]?.body).toBe(PAGE);
    expect(read.documents[0]?.content_hash).toBe(published(sent).content_hash);
    expect(published(publishPage(fx, fx.project, page(fx))).effect).toBe("none");
    expect(commits(fx.kb)).toBe(1);
  });

  test("a page whose lines end in repeated carriage returns reads back as published", () => {
    const fx = registered();
    const sent = publishPage(fx, fx.project, page(fx, PAGE.replaceAll("\n", "\r\r\n")));
    expect(sent.code).toBe(0);
    expect(published(sent).effect).toBe("published");
    const read = readResult(kb(fx, fx.project, "read", "--kind", "adr", "--scope", "billing/exports"));
    expect(read.documents[0]?.body).toBe(PAGE);
    expect(read.documents[0]?.content_hash).toBe(published(sent).content_hash);
    expect(commits(fx.kb)).toBe(1);
  });

  test("changed content under a reused record is refused, not overwritten", () => {
    const fx = registered();
    publishPage(fx, fx.project, page(fx));
    const sent = publishPage(fx, fx.project, page(fx, "# Queue the exports\n\nActually, do not.\n"));
    expect(sent.code).toBe(1);
    expect(refusal(sent).code).toBe("kb.changed-under-reused-record");
    expect(commits(fx.kb)).toBe(1);
    const read = readResult(kb(fx, fx.project, "read", "--kind", "adr", "--scope", "billing/exports"));
    expect(read.documents[0]?.body).toBe(PAGE);
  });

  test("a publish leaves unrelated uncommitted work in the knowledgebase alone", () => {
    const fx = registered();
    writeFileSync(join(fx.kb, "notes.md"), "a human's draft\n");
    expect(publishPage(fx, fx.project, page(fx)).code).toBe(0);
    expect(git(fx.kb, "status", "--porcelain").trim()).toBe("?? notes.md");
    expect(git(fx.kb, "show", "--name-only", "--format=", "HEAD").trim()).toBe(
      "projects/example-project/documents/billing/exports/adr/queue-the-exports.md",
    );
  });
});

describe("readContext", () => {
  test("resolves most specific first and reports what it searched", () => {
    const fx = registered();
    const publishAt = (scope: string, id: string): Run =>
      kb(
        fx,
        fx.project,
        "publish",
        "document",
        "--kind",
        "concept",
        "--scope",
        scope,
        "--id",
        id,
        "--title",
        id,
        "--file",
        page(fx),
      );
    expect(publishAt("project", "whole").code).toBe(0);
    expect(publishAt("billing", "area").code).toBe(0);
    expect(publishAt("billing/exports", "component").code).toBe(0);
    expect(publishAt("search", "elsewhere").code).toBe(0);
    const read = readResult(kb(fx, fx.project, "read", "--kind", "concept,adr", "--scope", "billing/exports"));
    expect(read.status).toBe("complete");
    expect(read.documents.map((doc) => doc.scope)).toEqual(["billing/exports", "billing", "project"]);
    expect(read.coverage.scopes).toEqual(["billing/exports", "billing", "project"]);
    expect(read.coverage.kinds).toEqual(["concept", "adr"]);
    expect(read.coverage.run_artifact_links).toBe("not-selected");
    // Publishes four pages through git and the CLI; a loaded host can pass the 5s default.
  }, 30_000);

  test("reads what is committed, never an uncommitted file in the checkout", () => {
    const fx = registered();
    const publishedPage = publishPage(fx, fx.project, page(fx));
    expect(publishedPage.code, `${publishedPage.out}\n${publishedPage.err}`).toBe(0);
    const dir = join(fx.kb, "projects", "example-project", "documents", "billing", "exports", "adr");
    writeFileSync(join(dir, "draft.md"), "---\nref: doc:x\n---\n\nnot committed\n");
    const read = readResult(kb(fx, fx.project, "read", "--kind", "adr", "--scope", "billing/exports"));
    expect(read.documents).toHaveLength(1);
    // Builds git fixtures and publishes through the CLI; a loaded host can pass the 5s default.
  }, 30_000);

  test("a committed page that is not a record is named, not silently dropped", () => {
    const fx = registered();
    publishPage(fx, fx.project, page(fx));
    const rel = "projects/example-project/documents/billing/exports/adr/hand-written.md";
    writeFileSync(join(fx.kb, rel), "# no header\n");
    git(fx.kb, "add", "--", rel);
    git(fx.kb, "commit", "-q", "-m", "hand-written");
    const read = readResult(kb(fx, fx.project, "read", "--kind", "adr", "--scope", "billing/exports"));
    expect(read.documents).toHaveLength(1);
    expect(read.coverage.unreadable).toEqual([rel]);
    // Builds git fixtures, publishes and commits through the CLI; a loaded host can pass the 5s default.
  }, 30_000);

  test("a committed page whose file name is not ASCII is named too", () => {
    const fx = registered();
    publishPage(fx, fx.project, page(fx));
    const rel = "projects/example-project/documents/billing/exports/adr/decisión.md";
    writeFileSync(join(fx.kb, rel), "# no header\n");
    git(fx.kb, "add", "--", rel);
    git(fx.kb, "commit", "-q", "-m", "hand-written");
    const read = readResult(kb(fx, fx.project, "read", "--kind", "adr", "--scope", "billing/exports"));
    expect(read.documents).toHaveLength(1);
    expect(read.coverage.unreadable).toEqual([rel]);
  });

  test("an unknown kind or a path as scope is refused", () => {
    const fx = registered();
    expect(refusal(kb(fx, fx.project, "read", "--kind", "runbook", "--scope", "project")).code).toBe("kb.kind-unknown");
    expect(refusal(kb(fx, fx.project, "read", "--kind", "adr", "--scope", "docs/adr")).code).toBe("kb.scope-is-a-path");
  });

  test("a scope with nothing at or below it is noted on stderr with the nearest scopes; the result is unchanged", () => {
    const fx = registered();
    const before = kb(fx, fx.project, "read", "--kind", "adr", "--scope", "billing/exports");
    expect(before.code).toBe(0);
    expect(before.err).toBe(
      "ak kb read: note: no committed page sits at scope 'billing/exports' or below it, so the result holds only the scopes above it: unknown scope 'billing/exports'; there are none to choose from",
    );
    expect(publishPage(fx, fx.project, page(fx)).code).toBe(0);

    const typo = kb(fx, fx.project, "read", "--kind", "adr", "--scope", "billing/exprots");
    expect(typo.code).toBe(0);
    expect(readResult(typo).coverage.scopes).toEqual(["billing/exprots", "billing", "project"]);
    expect(typo.err).toBe(
      "ak kb read: note: no committed page sits at scope 'billing/exprots' or below it, so the result holds only the scopes above it: unknown scope 'billing/exprots'; did you mean billing/exports or billing?",
    );
    for (const scope of ["billing/exports", "billing", "project"])
      expect(kb(fx, fx.project, "read", "--kind", "adr", "--scope", scope).err).toBe("");
    // Runs six CLI reads over git fixtures; a loaded host can pass the 5s default.
  }, 30_000);

  test("a mistyped kind names the kind it was probably meant to be", () => {
    const fx = registered();
    const typo = refusal(kb(fx, fx.project, "read", "--kind", "gotcah", "--scope", "project"));
    expect(typo.code).toBe("kb.kind-unknown");
    expect(typo.message).toStartWith(
      "'gotcah' is not a knowledgebase document kind (did you mean gotcha?). The nine are ",
    );
  });
});

describe("ak kb usage", () => {
  test("an empty trail-attempts path is a usage error", () => {
    const fx = registered();
    const file = join(fx.scratch, "trail.json");
    writeFileSync(file, JSON.stringify(trailExample));
    const run = kb(
      fx,
      fx.project,
      "publish",
      "artifact",
      "--file",
      file,
      "--run",
      trailExample.run_id,
      "--trail-attempts",
      "",
    );
    expect(run.code).toBe(2);
    expect(run.err.split("\n")[0]).toBe("ak kb: --trail-attempts is not a flag this command takes, or has no value");
  });

  test("trail publication resolves its attempt directory relative to the project cwd", () => {
    const fx = registered();
    const file = join(fx.scratch, "trail.json");
    writeFileSync(file, JSON.stringify(trailExample));
    mkdirSync(join(fx.project, "attempts"));
    const run = kb(
      fx,
      fx.project,
      "publish",
      "artifact",
      "--file",
      file,
      "--run",
      trailExample.run_id,
      "--trail-attempts",
      "attempts",
    );
    expect(run.code).toBe(0);
    expect(JSON.parse(run.out)).toMatchObject({ status: "complete", effect: "published" });
    const marks = readdirSync(join(fx.project, "attempts"));
    expect(marks).toHaveLength(1);
    const mark = marks[0];
    if (mark === undefined) throw new Error("the published trail has no attempt mark");
    expect(readFileSync(join(fx.project, "attempts", mark), "utf8")).toBe(
      `fixture-kb/example-project/run:${trailExample.run_id}/trail/${trailExample.id}\n`,
    );
  });

  test("an unknown subcommand names the one it was probably meant to be", () => {
    const run = kb(fixture(), REPO, "raed");
    expect(run.code).toBe(2);
    expect(run.err.split("\n")[0]).toBe("ak kb: unknown subcommand 'raed'; did you mean read?");
  });
});

describe("publishArtifact, run-artifact placement", () => {
  describe("bundled maintenance CLI", () => {
    let bundledCli = "";
    let bundledCliDir = "";
    let bundledCliBuilt = false;
    let fx: Fixture;
    let home = "";
    let registration: Run;
    let publish: Awaited<ReturnType<typeof preparePublish>>;
    let invalidPublish: Awaited<ReturnType<typeof preparePublish>>;
    const children: ReturnType<typeof Bun.spawn>[] = [];

    beforeAll(async () => {
      bundledCliDir = processScratch("ak-kb-cli-");
      bundledCli = join(bundledCliDir, "ak");
      const build = await Bun.build({
        entrypoints: [join(REPO, "src/maintenance/cli.ts")],
        target: "bun",
        outdir: bundledCliDir,
        naming: "ak",
      });
      bundledCliBuilt = build.success;
    });

    beforeAll(() => {
      fx = fixture(BINDING);
      home = join(fx.scratch, "home");
      mkdirSync(home);
      const run = spawnSync(process.execPath, [bundledCli, "kb", "register", "fixture-kb", fx.kb], {
        cwd: fx.project,
        encoding: "utf8",
        env: environment(),
      });
      registration = { code: run.status ?? 1, out: run.stdout, err: run.stderr };
    });

    // A writer opens only after the real CLI has initialized and opened its input.
    // Keep both inputs empty until the test sends them, so publication and refusal
    // still happen in order inside the original five-second test budget.
    beforeAll(async () => {
      publish = await preparePublish("review.json");
    });
    beforeAll(async () => {
      invalidPublish = await preparePublish("malformed-review.json");
    });

    afterAll(async () => {
      for (const pending of [publish, invalidPublish]) {
        if (!pending) continue;
        if (!pending.sent) closeSync(pending.input);
      }
      for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
      await Promise.allSettled(children.map((child) => child.exited));
      if (bundledCliDir) rmSync(bundledCliDir, { recursive: true, force: true });
      if (fx?.scratch) rmSync(fx.scratch, { recursive: true, force: true });
    });

    function environment() {
      return {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: home,
        XDG_CACHE_HOME: home,
        TMPDIR: fx.scratch,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        AK_KB_REGISTRY: fx.registry,
      };
    }

    async function preparePublish(name: string) {
      const file = join(fx.scratch, name);
      const made = spawnSync("mkfifo", [file], { encoding: "utf8" });
      if (made.status !== 0) throw new Error(made.stderr);
      const child = Bun.spawn(
        [process.execPath, bundledCli, "kb", "publish", "artifact", "--file", file, "--run", "example-run-1"],
        {
          cwd: fx.project,
          env: environment(),
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const out = new Response(child.stdout).text();
      const err = new Response(child.stderr).text();
      children.push(child);
      // Nonblocking open lets a startup failure or the hook's existing timeout
      // terminate preparation instead of hanging the test runner in open().
      while (child.exitCode === null) {
        try {
          const input = openSync(file, constants.O_WRONLY | constants.O_NONBLOCK);
          return { child, input, out, err, sent: false };
        } catch (cause) {
          if (!(cause instanceof Error) || !("code" in cause) || cause.code !== "ENXIO") throw cause;
          await Bun.sleep(1);
        }
      }
      throw new Error(`bundled CLI exited before reading its input: ${await err}`);
    }

    async function send(pending: Awaited<ReturnType<typeof preparePublish>>, payload: string): Promise<Run> {
      writeFileSync(pending.input, payload);
      closeSync(pending.input);
      pending.sent = true;
      const [code, out, err] = await Promise.all([pending.child.exited, pending.out, pending.err]);
      return { code, out, err };
    }

    test("the bundled maintenance CLI publishes reviews and refuses malformed attachments before writing", async () => {
      expect(bundledCliBuilt).toBe(true);
      expect(registration.code).toBe(0);
      const sent = await send(publish, JSON.stringify(reviewExample));
      expect(sent.code).toBe(0);
      const record = published(sent);
      expect(record.ref).toBe("run:example-run-1/review/example-review-1");
      expect(storedAt(fx, record.ref)).toMatchObject({
        record: { ref: record.ref, content_hash: record.content_hash },
        artifact: reviewExample,
      });
      const [head, tree] = git(fx.kb, "rev-parse", "HEAD", "HEAD^{tree}").split("\n");
      const invalid = await send(
        invalidPublish,
        JSON.stringify({
          ...reviewExample,
          id: "malformed-review",
          packs_attached: reviewExample.packs_attached.map(({ rationale: _rationale, ...attachment }) => attachment),
        }),
      );
      expect(invalid.code).toBe(1);
      expect(refusal(invalid).code).toBe("kb.artifact-invalid");
      const [afterHead, afterTree] = git(fx.kb, "rev-parse", "HEAD", "HEAD^{tree}").split("\n");
      expect(afterHead).toBe(head);
      expect(afterTree).toBe(tree);
      expect(git(fx.kb, "status", "--porcelain")).toBe("");
    });
  });

  test("review artifacts resolve the supporting pack schema and retain its constraints", () => {
    expect(checkRunArtifact(JSON.stringify(reviewExample))).toEqual({ artifact: reviewExample, problem: "" });
    const malformed = {
      ...reviewExample,
      packs_attached: reviewExample.packs_attached.map(({ rationale: _rationale, ...attachment }) => attachment),
    };
    const checked = checkRunArtifact(JSON.stringify(malformed));
    expect(checked.artifact).toBeNull();
    expect(checked.problem).toStartWith("does not match schemas/review.schema.json:");
    expect(checked.problem).toContain("must have required property 'rationale'");
  });

  test("a schema-valid artifact is stored in the run artifacts file and linked from a record", () => {
    const fx = registered();
    const doc = published(publishPage(fx, fx.project, page(fx)));
    const sent = kb(
      fx,
      fx.project,
      "publish",
      "artifact",
      "--file",
      decision(fx),
      "--run",
      "example-run-1",
      "--link",
      doc.ref,
    );
    expect(sent.code).toBe(0);
    expect(published(sent).ref).toBe("run:example-run-1/decision/example-decision-1");
    expect(storedAt(fx, published(sent).ref)).toMatchObject({
      record: { links: [doc.ref], content_hash: published(sent).content_hash },
    });
    expect(git(fx.project, "status", "--porcelain")).toBe("");
    // Publishes a page and an artifact through git and the CLI; a loaded host can pass the 5s default.
  }, 30_000);

  test("an artifact failing its own schema is refused before any write", () => {
    const fx = registered();
    const bad = decision(fx, {}, ["question"]);
    const sent = kb(fx, fx.project, "publish", "artifact", "--file", bad, "--run", "example-run-1");
    expect(sent.code).toBe(1);
    expect(refusal(sent).code).toBe("kb.artifact-invalid");
    expect(commits(fx.kb)).toBe(0);
    expect(readdirSync(fx.kb).filter((name) => name !== ".git")).toEqual([]);
  });

  test("an artifact of another project or another run is refused", () => {
    const fx = registered();
    const elsewhere = decision(fx, { project: { ...decisionExample.project, id: "another-project" } });
    const foreign = kb(fx, fx.project, "publish", "artifact", "--file", elsewhere, "--run", "example-run-1");
    expect(refusal(foreign).code).toBe("kb.project-mismatch");
    const otherRun = kb(fx, fx.project, "publish", "artifact", "--file", decision(fx), "--run", "run-2");
    expect(refusal(otherRun).code).toBe("kb.run-mismatch");
    expect(commits(fx.kb)).toBe(0);
  });

  test("a link that names no record is refused", () => {
    const fx = registered();
    for (const link of [
      "doc:billing/adr/never-published",
      "projects/example-project/documents/adr/x.md",
      "run:../../x/y",
    ]) {
      const sent = kb(
        fx,
        fx.project,
        "publish",
        "artifact",
        "--file",
        decision(fx),
        "--run",
        "example-run-1",
        "--link",
        link,
      );
      expect(refusal(sent).code).toBe("kb.link-unresolved");
    }
    expect(commits(fx.kb)).toBe(0);
  });

  test("an unchanged republish is a no-op and a changed one is refused", () => {
    const fx = registered();
    const args = ["publish", "artifact", "--run", "example-run-1", "--file"];
    expect(published(kb(fx, fx.project, ...args, decision(fx))).effect).toBe("published");
    expect(published(kb(fx, fx.project, ...args, decision(fx))).effect).toBe("none");
    const changed = decision(fx, {
      question: "A different question under the same id, which is a different artifact?",
    });
    expect(refusal(kb(fx, fx.project, ...args, changed)).code).toBe("kb.changed-under-reused-record");
    expect(commits(fx.kb)).toBe(1);
  });

  test("a republish that changes the links is refused, not reported as stored", () => {
    const fx = registered();
    const doc = published(publishPage(fx, fx.project, page(fx)));
    const args = ["publish", "artifact", "--run", "example-run-1", "--file"];
    expect(published(kb(fx, fx.project, ...args, decision(fx))).effect).toBe("published");
    const relinked = kb(fx, fx.project, ...args, decision(fx), "--link", doc.ref);
    expect(relinked.code).toBe(1);
    expect(refusal(relinked).code).toBe("kb.changed-under-reused-record");
    expect(commits(fx.kb)).toBe(2);
    expect(storedAt(fx, "run:example-run-1/decision/example-decision-1")).toMatchObject({ record: { links: [] } });
  });

  test("an approved copy published after its draft is stored on the same record", () => {
    const fx = registered();
    const { approvals, ...unapproved } = charterExample;
    const write = (name: string, artifact: Partial<typeof charterExample>): string => {
      const file = join(fx.scratch, name);
      writeFileSync(file, JSON.stringify(artifact));
      return file;
    };
    const args = ["publish", "artifact", "--run", "example-run-1", "--file"];
    const stored = (): StoredArtifact => storedAt(fx, "run:example-run-1/charter/example-charter-1");

    const draft = published(kb(fx, fx.project, ...args, write("draft.json", unapproved)));
    expect(draft.effect).toBe("published");
    expect(stored()).not.toHaveProperty("artifact.approvals");

    const approved = published(kb(fx, fx.project, ...args, write("approved.json", charterExample)));
    expect(approved.effect).toBe("published");
    expect(approved.ref).toBe(draft.ref);
    expect(approved.content_hash).toBe(draft.content_hash);
    expect(approved.revision).not.toBe(draft.revision);
    expect(approved.revision).toBe(git(fx.kb, "rev-parse", "HEAD").trim());
    expect(commits(fx.kb)).toBe(2);
    expect(stored()).toMatchObject({
      record: { ref: approved.ref, content_hash: approved.content_hash, idempotency_key: approved.idempotency_key },
      artifact: { approvals },
    });
    expect(approved.run).toBe("example-run-1");

    const again = published(kb(fx, fx.project, ...args, write("approved.json", charterExample)));
    expect(again.effect).toBe("none");
    expect(again.revision).toBe(approved.revision);
    const lateDraft = published(kb(fx, fx.project, ...args, write("draft.json", unapproved)));
    expect(lateDraft.effect).toBe("none");
    expect(stored()).toMatchObject({ artifact: { approvals } });
    expect(commits(fx.kb)).toBe(2);

    const [first] = approvals;
    if (first === undefined) throw new Error("the charter example carries no approval");
    const second = { ...first, at: "2026-09-20T09:00:00Z" };
    const both = { ...unapproved, approvals: [first, second] };
    expect(published(kb(fx, fx.project, ...args, write("both.json", both))).effect).toBe("published");
    expect(stored()).toMatchObject({ artifact: { approvals: [first, second] } });
    expect(commits(fx.kb)).toBe(3);

    const lateFirst = published(kb(fx, fx.project, ...args, write("approved.json", charterExample)));
    expect(lateFirst.effect).toBe("none");
    const divergent = { ...unapproved, approvals: [{ ...first, at: "2026-09-21T09:00:00Z" }] };
    const sent = kb(fx, fx.project, ...args, write("divergent.json", divergent));
    expect(sent.code).toBe(1);
    expect(refusal(sent).code).toBe("kb.changed-under-reused-record");
    expect(stored()).toMatchObject({ artifact: { approvals: [first, second] } });
    expect(commits(fx.kb)).toBe(3);
    expect(git(fx.kb, "status", "--porcelain")).toBe("");
  });

  test("every envelope schema can be carried", () => {
    expect(ARTIFACT_SCHEMA_IDS.toSorted()).toEqual(commonSchema.$defs.schema_id.enum.toSorted());
  });
});

describe("the store: pages stay files, run artifacts share one file", () => {
  test("a document of each of the nine kinds is one markdown file, and its commit touches only that file", () => {
    const fx = registered();
    for (const kind of KB_KINDS) {
      const sent = kb(
        fx,
        fx.project,
        "publish",
        "document",
        "--kind",
        kind,
        "--scope",
        "billing",
        "--id",
        `one-${kind}`,
        "--title",
        `One ${kind}`,
        "--file",
        page(fx),
      );
      const path = `projects/example-project/documents/billing/${kind}/one-${kind}.md`;
      expect(published(sent).ref).toBe(`doc:billing/${kind}/one-${kind}`);
      expect(touched(fx, published(sent).revision)).toEqual([path]);
      expect(git(fx.kb, "show", `HEAD:${path}`)).toEndWith(PAGE);
    }
    const files = git(fx.kb, "ls-tree", "-r", "--name-only", "HEAD").trim().split("\n");
    expect(files).toHaveLength(9);
    expect(files.every((file) => file.endsWith(".md"))).toBe(true);
    const read = readResult(kb(fx, fx.project, "read", "--kind", KB_KINDS.join(","), "--scope", "billing"));
    expect(read.documents.map((document) => document.kind).toSorted()).toEqual(KB_KINDS.toSorted());
  }, 30_000);

  test("a run artifact publish appends one record to artifacts.jsonl and its commit touches only that file", () => {
    const fx = registered();
    const args = ["publish", "artifact", "--run", "example-run-1", "--file"];
    const first = published(kb(fx, fx.project, ...args, decision(fx)));
    expect(touched(fx, first.revision)).toEqual([ARTIFACTS]);
    const before = git(fx.kb, "show", `HEAD:${ARTIFACTS}`);
    expect(before.split("\n").filter((line) => line !== "")).toHaveLength(1);

    const file = join(fx.scratch, "review.json");
    writeFileSync(file, JSON.stringify(reviewExample));
    const second = published(kb(fx, fx.project, ...args, file));
    expect(touched(fx, second.revision)).toEqual([ARTIFACTS]);
    const after = git(fx.kb, "show", `HEAD:${ARTIFACTS}`);
    expect(after.startsWith(before)).toBe(true);
    expect(
      after
        .slice(before.length)
        .split("\n")
        .filter((line) => line !== ""),
    ).toHaveLength(1);
    expect(git(fx.kb, "ls-tree", "-r", "--name-only", "HEAD").trim()).toBe(ARTIFACTS);
    expect(git(fx.kb, "status", "--porcelain")).toBe("");
  }, 30_000);

  test("a read of the artifact returns the body stored in the commit that published it", () => {
    const fx = registered();
    const args = ["publish", "artifact", "--run", "example-run-1", "--file"];
    const first = published(kb(fx, fx.project, ...args, decision(fx)));
    const file = join(fx.scratch, "review.json");
    writeFileSync(file, JSON.stringify(reviewExample));
    published(kb(fx, fx.project, ...args, file));

    const stored = storedAt(fx, first.ref, first.revision);
    const body: unknown = stored.artifact;
    expect(body).toEqual(decisionExample);
    expect(stored.record).toMatchObject({ content_hash: first.content_hash, idempotency_key: first.idempotency_key });
    expect(storedAt(fx, first.ref)).toEqual(stored);

    const again = published(kb(fx, fx.project, ...args, decision(fx)));
    expect(again.effect).toBe("none");
    expect(again.revision).toBe(first.revision);
  });

  test("refs keep their shape, and a run artifact ref resolves as a link", () => {
    const fx = registered();
    const args = ["publish", "artifact", "--run", "example-run-1", "--file"];
    const first = published(kb(fx, fx.project, ...args, decision(fx)));
    expect(first.ref).toBe("run:example-run-1/decision/example-decision-1");
    const file = join(fx.scratch, "review.json");
    writeFileSync(file, JSON.stringify(reviewExample));
    const linked = published(kb(fx, fx.project, ...args, file, "--link", first.ref));
    expect(linked.ref).toBe("run:example-run-1/review/example-review-1");
    expect(storedAt(fx, linked.ref)).toMatchObject({ record: { links: [first.ref] } });
    const dangling = kb(fx, fx.project, ...args, file, "--link", "run:example-run-1/decision/never-published");
    expect(refusal(dangling).code).toBe("kb.link-unresolved");
  });

  test("an uncommitted edit to the artifacts file is not written over", () => {
    const fx = registered();
    const args = ["publish", "artifact", "--run", "example-run-1", "--file"];
    published(kb(fx, fx.project, ...args, decision(fx)));
    const edited = `${git(fx.kb, "show", `HEAD:${ARTIFACTS}`)}{"a human's": "line"}\n`;
    writeFileSync(join(fx.kb, ARTIFACTS), edited);
    const file = join(fx.scratch, "review.json");
    writeFileSync(file, JSON.stringify(reviewExample));
    const sent = kb(fx, fx.project, ...args, file);
    expect(sent.code).toBe(1);
    expect(refusal(sent).code).toBe("kb.uncommitted-record");
    expect(commits(fx.kb)).toBe(1);
  });

  test("publication, republishing and run links survive an artifacts file growing past 64 MiB", () => {
    const fx = registered();
    const args = ["publish", "artifact", "--run", "example-run-1", "--file"];
    const first = published(kb(fx, fx.project, ...args, decision(fx, { question: "q".repeat(1024 * 1024) })));
    const line = git(fx.kb, "show", `HEAD:${ARTIFACTS}`);
    writeFileSync(join(fx.kb, ARTIFACTS), line.repeat(63));
    git(fx.kb, "add", "--", ARTIFACTS);
    git(fx.kb, "commit", "-q", "-m", "fixture: seed accumulated artifact copies");
    expect(Number(git(fx.kb, "cat-file", "-s", `HEAD:${ARTIFACTS}`))).toBeLessThan(64 * 1024 * 1024);

    const file = decision(fx, { id: "crossing-limit", question: "r".repeat(1024 * 1024) });
    const crossing = kb(fx, fx.project, ...args, file);
    expect(crossing.code).toBe(0);
    const second = published(crossing);
    expect(second.effect).toBe("published");
    expect(Number(git(fx.kb, "cat-file", "-s", `${second.revision}:${ARTIFACTS}`))).toBeGreaterThan(64 * 1024 * 1024);
    expect(storedAt(fx, second.ref, second.revision).artifact).toEqual(JSON.parse(readFileSync(file, "utf8")));
    expect(touched(fx, second.revision)).toEqual([ARTIFACTS]);

    const linked = kb(fx, fx.project, ...args, decision(fx, { id: "after-limit" }), "--link", first.ref);
    expect(linked.code).toBe(0);
    expect(published(linked).effect).toBe("published");
    const again = kb(fx, fx.project, ...args, file);
    expect(again.code).toBe(0);
    expect(published(again)).toMatchObject({ effect: "none", revision: second.revision });
    expect(git(fx.kb, "status", "--porcelain")).toBe("");
  }, 30_000);

  test("an unreadable committed artifact blob fails both publication and run-link resolution", () => {
    const fx = registered();
    const args = ["publish", "artifact", "--run", "example-run-1", "--file"];
    const file = decision(fx);
    const first = published(kb(fx, fx.project, ...args, file));
    const oid = git(fx.kb, "rev-parse", `HEAD:${ARTIFACTS}`).trim();
    const contents = readFileSync(join(fx.kb, ARTIFACTS), "utf8");
    rmSync(join(fx.kb, ".git", "objects", oid.slice(0, 2), oid.slice(2)));

    for (const request of [[file], [decision(fx, { id: "new-record" })], [file, "--link", first.ref]]) {
      const sent = kb(fx, fx.project, ...args, ...request);
      expect(sent.code).toBe(1);
      expect(refusal(sent)).toMatchObject({ status: "failed", code: "kb.unreadable" });
    }
    expect(git(fx.kb, "rev-parse", "HEAD").trim()).toBe(first.revision);
    expect(readFileSync(join(fx.kb, ARTIFACTS), "utf8")).toBe(contents);
  });

  test("an unreadable committed page blob fails reads, republishing and document-link resolution", () => {
    const fx = registered();
    const file = page(fx);
    const first = published(publishPage(fx, fx.project, file));
    const path = "projects/example-project/documents/billing/exports/adr/queue-the-exports.md";
    const oid = git(fx.kb, "rev-parse", `HEAD:${path}`).trim();
    const contents = readFileSync(join(fx.kb, path), "utf8");
    rmSync(join(fx.kb, ".git", "objects", oid.slice(0, 2), oid.slice(2)));

    const results = [
      kb(fx, fx.project, "read", "--kind", "adr", "--scope", "billing/exports"),
      publishPage(fx, fx.project, file),
      kb(fx, fx.project, "publish", "artifact", "--run", "example-run-1", "--file", decision(fx), "--link", first.ref),
    ];
    for (const sent of results) {
      expect(sent.code).toBe(1);
      expect(refusal(sent)).toMatchObject({ status: "failed", code: "kb.unreadable" });
    }
    expect(git(fx.kb, "rev-parse", "HEAD").trim()).toBe(first.revision);
    expect(readFileSync(join(fx.kb, path), "utf8")).toBe(contents);
  });
});

describe("the five operations no backend carries", () => {
  test("each is refused, bound or not, and writes nothing", () => {
    const fx = registered();
    for (const command of [
      "record-decision",
      "link-code-evidence",
      "request-impact-analysis",
      "link-pull-requests",
      "propose-lesson",
    ]) {
      const run = kb(fx, fx.project, command, "--anything", "at-all");
      expect(run.code).toBe(1);
      expect(refusal(run).code).toBe("kb.operation-not-carried");
    }
    expect(commits(fx.kb)).toBe(0);
    expect(git(fx.project, "status", "--porcelain")).toBe("");
  });
});

describe("the backends this package carries", () => {
  test("every backend document has a schema and a compiled validator, and nothing else does", () => {
    const documented = readdirSync(join(REPO, BACKENDS_DIR))
      .filter((name) => name.endsWith(".md"))
      .map((name) => basename(name, ".md"))
      .toSorted();
    const schemas = readdirSync(join(REPO, BACKEND_SCHEMAS_DIR))
      .map((name) => name.replace(/\.schema\.json$/, ""))
      .toSorted();
    expect(documented).toEqual([...BACKEND_VALIDATORS.keys()].toSorted());
    expect(schemas).toEqual(documented);
  });

  test("this repository's own binding is valid", () => {
    expect(loadKbBinding(REPO).issues).toEqual([]);
    expect(loadKbBinding(REPO).binding?.project).toBe("agent-kit");
  });
});

describe("ak doctor", () => {
  test("reports the binding as absent, bound or broken", () => {
    const unbound = fixture(null);
    expect(checkKnowledgebase(unbound.project, unbound.registry).level).toBe("WARN");
    const fx = fixture();
    expect(checkKnowledgebase(fx.project, fx.registry).level).toBe("WARN");
    kb(fx, fx.project, "register", "fixture-kb", fx.kb);
    expect(checkKnowledgebase(fx.project, fx.registry).level).toBe("PASS");
    writeFileSync(fx.registry, "{");
    expect(checkKnowledgebase(fx.project, fx.registry).level).toBe("FAIL");
    // Builds two git fixtures and runs `ak kb register`; a loaded host can pass the 5s default.
  }, 30_000);
});

/** The closeout's call: the real `ak kb bundle-intake` argv, run from `cwd`. */
function intakeFrom(fx: Fixture, cwd: string, given: BundleHandoff, ...extra: string[]): Run {
  const { id, home, launch_generation } = given.task;
  const flags = ["--bundle", given.path, "--sha256", given.sha256, "--task", id, "--home", home];
  return kb(fx, cwd, "bundle-intake", ...flags, "--generation", launch_generation, ...extra);
}

function refusedLine(check: BundleCheck | "pending-record" | "bundle-location"): string {
  return `compound result=refused reason=${check}`;
}

function queuedLine(given: BundleHandoff): string {
  return `compound result=queued reason=pending record at ${pendingFile(given)}`;
}

/** A finding published to the fixture's knowledgebase, as a bundle that cites the published record spells it. */
function publishedFinding(fx: Fixture, runId: string | null = findingExample.run_id): BundleRef {
  const file = join(fx.scratch, `finding-${readdirSync(fx.scratch).length}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      ...findingExample,
      id: "published-finding-1",
      run_id: runId,
      created_by: runId === null ? { role: "human" } : findingExample.created_by,
    }),
  );
  const sent = published(kb(fx, fx.project, "publish", "artifact", "--file", file, "--run", "example-run-1"));
  return {
    id: "published-finding-1",
    schema: "finding",
    hash: artifactHash(storedAt(fx, sent.ref).artifact),
    kb_ref: sent.ref,
  };
}

function intake(fx: Fixture, given: BundleHandoff): Run {
  return intakeFrom(fx, fx.project, given);
}

/** A reference as the lesson schema types it: its id, schema and hash, without `kb_ref`. */
function contentRef(one: BundleRef) {
  return { id: one.id, schema: one.schema, hash: one.hash };
}

/** A candidate lesson carrying the r2 bundle's trigger and evidence projection. */
function candidateLesson(bundle: EvidenceBundle) {
  const { candidate } = bundle;
  if (candidate === null) throw new Error("expected a bundle with a candidate");
  const work = [...bundle.work.ticket_refs, ...bundle.work.finding_refs, ...bundle.work.verification_refs];
  const refs = work.length > 0 ? work : [candidate.occurrence];
  return {
    schema: "lesson",
    schema_version: 1,
    id: `lesson-${bundle.task.id}`,
    project: { id: "example-project", repo: bundle.landing.repo },
    run_id: bundle.task.id,
    created_by: { role: "orchestrator", skill: "compound", operation: "lesson.capture" },
    inputs: refs.map(contentRef),
    source_revision: { repo: bundle.landing.repo, revision: bundle.landing.landed_head },
    created_at: "2026-12-03T00:00:00Z",
    status: "candidate",
    title: "A retry counter inside the loop body never reaches its cap",
    statement: candidate.statement,
    trigger: { kind: candidate.trigger_kind, occurrence: contentRef(candidate.occurrence) },
    evidence: refs.map((one) => ({ ref: one.kb_ref ?? one.id, kind: "artifact", hash: one.hash })),
    applies_to: { domains: ["job retries"] },
  };
}

/**
 * `lesson.capture` from a Firstmate closeout's evidence bundle
 * (`skills/compound/references/evidence-bundle.md`, "Evidence bundle intake").
 *
 * Tests run the shipped `ak kb bundle-intake` CLI and `checkBundle` against
 * temporary knowledgebase fixtures, and exercise the shipped lesson schema
 * (`checkRunArtifact`), duplicate rule (`checkDocument`) and `ak kb read`
 * context lookup directly against the r2 contract.
 */
describe("lesson.capture from a closeout evidence bundle", () => {
  const BUNDLE_FILE = join(REPO, "tests", "fixtures", "post-landing", "evidence-bundle-v1.json");
  /** Pinned SHA-256 of the checked-in evidence-bundle-v1.json bytes. */
  const BUNDLE_SHA256 = "825e11ba1bc409932168917ee6014206aaa54c8b8baf6400cc0300ca2303532e";
  const COMMAND =
    "ak kb bundle-intake --bundle <path> --sha256 <hex> --task <id> --home <name> --generation <value> [--dir <project-dir>]";

  type Ref = BundleRef;
  /** A whole bundle: what the checks read, and the three members that a check of their own names. */
  interface Bundle extends EvidenceBundle {
    bundle_version: string;
    landing: EvidenceBundle["landing"] & { proof_result: string };
    exclusions: Record<string, boolean>;
  }
  /** A lesson this work made wrong, as the candidate names it in `supersedes`. */
  interface Prior {
    id: string;
    hash: string;
  }

  const schemas = new Ajv2020({ strict: false });
  schemas.addSchema(commonSchema);
  const isWhole = schemas.compile<Bundle>({
    allOf: [
      EVIDENCE_BUNDLE_V1,
      {
        type: "object",
        required: ["bundle_version", "exclusions"],
        properties: {
          bundle_version: { type: "string" },
          landing: { type: "object", required: ["proof_result"], properties: { proof_result: { type: "string" } } },
          exclusions: { type: "object", additionalProperties: { type: "boolean" } },
        },
      },
    ],
  });
  const isLesson = ajv.compile<{ id: string; status: string; statement: string }>({
    type: "object",
    required: ["schema", "id", "status", "statement"],
    properties: { schema: { const: "lesson" }, id: { type: "string" }, status: { type: "string" } },
  });
  const isPending = ajv.compile<{ bundle_file: string; bundle_sha256: string; task: BundleTask }>({
    type: "object",
    required: ["bundle_file", "bundle_sha256", "task"],
    properties: {
      bundle_file: { type: "string" },
      bundle_sha256: { type: "string" },
      task: {
        type: "object",
        required: ["id", "home", "launch_generation"],
        properties: { id: { type: "string" }, home: { type: "string" }, launch_generation: { type: "string" } },
      },
    },
  });

  /** The evidence the fixture cites. It is unpublished, so it travels beside the bundle. */
  const EVIDENCE = [
    { schema: "ticket", id: "example-ticket-1", title: "Retry a timed-out export with a bounded backoff" },
    {
      schema: "finding",
      id: "example-finding-1",
      status: "resolved",
      title: "The retry loop resets its counter on every timeout, so the cap is never reached",
    },
    {
      schema: "verification",
      id: "example-verification-1",
      status: "passed",
      claim: "A timed-out export retries three times and then fails.",
    },
  ];
  const CALLER: BundleTask = { id: "example-task-1", home: "example-home", launch_generation: "1" };
  const ZERO = `sha256:${"0".repeat(64)}`;

  /** A reference to one of the artifacts beside the bundle, as a bundle that cites it correctly spells it. */
  function beside(id: string, schema?: string): Ref {
    const doc = EVIDENCE.find((one) => one.id === id);
    if (doc === undefined) throw new Error(`the fixture's evidence holds no ${id}`);
    return { id, schema: schema ?? doc.schema, hash: artifactHash(doc), kb_ref: null };
  }

  function fixtureBundle(): Bundle {
    const value: unknown = JSON.parse(readFileSync(BUNDLE_FILE, "utf8"));
    if (!isWhole(value)) throw new Error("the shared fixture is not a bundle");
    return value;
  }

  function ticketRef(bundle: Bundle): Ref {
    const [first] = bundle.work.ticket_refs;
    if (first === undefined) throw new Error("the shared fixture cites no ticket");
    return first;
  }

  /** A handoff directory: the bundle in canonical form, with the evidence it cites beside it. */
  function handoff(fx: Fixture, change: (bundle: Bundle) => void = () => {}, task: BundleTask = CALLER): BundleHandoff {
    const dir = join(fx.scratch, `handoff-${readdirSync(fx.scratch).length}`);
    mkdirSync(dir);
    for (const doc of EVIDENCE) writeFileSync(join(dir, `${doc.id}.json`), JSON.stringify(doc));
    const bundle = fixtureBundle();
    change(bundle);
    const bytes = canonicalJson(bundle);
    const path = join(dir, "evidence-bundle.json");
    writeFileSync(path, bytes);
    return { path, sha256: sha256Hex(bytes), task };
  }

  /** The files a handoff directory holds beyond the bundle and its evidence. */
  function written(given: BundleHandoff): string[] {
    const carried = new Set(["evidence-bundle.json", ...EVIDENCE.map((doc) => `${doc.id}.json`)]);
    return readdirSync(join(given.path, ".."))
      .filter((name) => !carried.has(name))
      .toSorted();
  }

  /** What a judgment run starts from: the pending record, read back as the handoff it stands for. */
  function queuedHandoff(file: string): BundleHandoff {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("invalid pending file");
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isPending(value) || basename(value.bundle_file) !== value.bundle_file)
      throw new Error(`not a pending record: ${file}`);
    return { path: join(file, "..", value.bundle_file), sha256: value.bundle_sha256, task: value.task };
  }

  /** The lesson records the knowledgebase has committed. */
  function committedLessons(fx: Fixture): Array<{ file: string; doc: unknown }> {
    if (commits(fx.kb) === 0 || !git(fx.kb, "ls-tree", "HEAD", "--", ARTIFACTS).trim()) return [];
    const found = new Map<string, unknown>();
    for (const line of git(fx.kb, "show", `HEAD:${ARTIFACTS}`).split("\n")) {
      if (line === "") continue;
      const value: unknown = JSON.parse(line);
      if (isStored(value) && isLesson(value.artifact)) found.set(value.artifact.id, value.artifact);
    }
    return [...found].map(([id, doc]) => ({ file: `lesson ${id}`, doc }));
  }

  function recheckPending(fx: Fixture, file: string) {
    return checkBundle(queuedHandoff(file), () => resolveKnowledgebase(fx.project, fx.registry).resolved);
  }

  /** What a test changes in the example lesson before it is published. */
  interface LessonChange {
    statement?: string;
    applies_to?: { domains: string[] };
    evidence?: Array<{ ref: string; kind: string; hash: string }>;
  }

  /** An existing lesson, published to the fixture's knowledgebase through the real command. */
  function existingLesson(fx: Fixture, changed: LessonChange): Prior {
    const file = join(fx.scratch, `lesson-${readdirSync(fx.scratch).length}.json`);
    writeFileSync(file, JSON.stringify({ ...lessonExample, ...changed }));
    const sent = published(kb(fx, fx.project, "publish", "artifact", "--file", file, "--run", "example-run-1"));
    const stored = storedAt(fx, sent.ref).artifact;
    if (!isLesson(stored)) throw new Error("the knowledgebase did not store a lesson");
    return { id: stored.id, hash: artifactHash(stored) };
  }

  describe("the shared fixture", () => {
    test("its bytes are canonical and hash to the pinned fixture digest", () => {
      const text = readFileSync(BUNDLE_FILE, "utf8");
      expect(sha256Hex(text)).toBe(BUNDLE_SHA256);
      expect(canonicalJson(JSON.parse(text))).toBe(text);
      expect(isWhole(JSON.parse(text))).toBe(true);
    });

    test("every reference it holds names an unpublished artifact by id, schema and recomputed hash", () => {
      const bundle = fixtureBundle();
      const all = [...bundle.work.ticket_refs, ...bundle.work.finding_refs, ...bundle.work.verification_refs];
      expect(all).toEqual(EVIDENCE.map((doc) => beside(doc.id)));
      expect(bundle.candidate?.occurrence).toEqual(beside("example-finding-1"));
    });

    test("the command, run on the file itself at its asserted digest, queues it with one pending record", () => {
      const fx = registered();
      const dir = join(fx.scratch, "shared");
      mkdirSync(dir);
      for (const doc of EVIDENCE) writeFileSync(join(dir, `${doc.id}.json`), JSON.stringify(doc));
      cpSync(BUNDLE_FILE, join(dir, "evidence-bundle.json"));
      const given = { path: join(dir, "evidence-bundle.json"), sha256: BUNDLE_SHA256, task: CALLER };
      const first = intake(fx, given);
      expect(first).toEqual({ code: 0, out: queuedLine(given), err: "" });
      const record = readFileSync(join(dir, "compound-pending.json"), "utf8");
      expect(record).toBe(
        `{"bundle_file":"evidence-bundle.json","bundle_sha256":"${BUNDLE_SHA256}","pending_version":"1",` +
          `"task":{"home":"example-home","id":"example-task-1","launch_generation":"1"}}`,
      );
      // A repeat run writes the same bytes and nothing beside them.
      expect(intake(fx, given)).toEqual(first);
      expect(readFileSync(pendingFile(given), "utf8")).toBe(record);
      expect(written(given)).toEqual([PENDING_FILE]);
      expect(commits(fx.kb)).toBe(0);
      expect(git(fx.project, "status", "--porcelain")).toBe("");

      const queued = queuedHandoff(pendingFile(given));
      expect(intake(fx, queued)).toEqual(first);
      expect(recheckPending(fx, pendingFile(given)).check).toBeNull();
      expect(written(given)).toEqual([PENDING_FILE]);
    }, 30_000);

    test("the ak executable carries the command, and a bundle path is read from where it was run", () => {
      const fx = registered();
      const given = handoff(fx);
      const out: string[] = [];
      const err: string[] = [];
      const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
      const argv = ["kb", "bundle-intake", "--bundle", "evidence-bundle.json", "--sha256", given.sha256];
      const task = ["--task", CALLER.id, "--home", CALLER.home, "--generation", CALLER.launch_generation];
      expect(runCli([...argv, ...task], { cwd: join(given.path, ".."), io })).toBe(0);
      expect(out).toEqual([queuedLine(given)]);
      expect(err).toEqual([]);
      expect(written(given)).toEqual([PENDING_FILE]);
    }, 30_000);
  });

  describe("validation comes before any judgment", () => {
    const alternatives: Array<[string, string]> = [
      ["merged-pr-patch-equivalence", "failure"],
      ["merged-pr-tree-equality", "surprising-review-result"],
    ];
    test.each(alternatives)(
      "r2 intake queues %s with a %s trigger",
      (method, kind) => {
        const fx = registered();
        const given = handoff(fx, (bundle) => {
          bundle.landing.proof_method = method;
          if (bundle.candidate === null) throw new Error("the shared fixture needs a candidate");
          bundle.candidate.trigger_kind = kind;
        });
        expect(intake(fx, given)).toEqual({ code: 0, out: queuedLine(given), err: "" });
        expect(written(given)).toEqual(["compound-pending.json"]);
      },
      30_000,
    );

    const refusals: Array<[string, BundleCheck, (bundle: Bundle) => void, Partial<BundleTask>]> = [
      ["an unknown landing proof", "bundle-shape", (b) => void (b.landing.proof_method = "unverified"), {}],
      ["a wrong version", "bundle-version", (b) => void (b.bundle_version = "2"), {}],
      ["a missing version", "bundle-version", (b) => void Reflect.deleteProperty(b, "bundle_version"), {}],
      ["a task the caller did not record", "task-id", () => {}, { id: "another-task" }],
      ["a home the caller did not record", "task-home", () => {}, { home: "another-home" }],
      ["a launch generation the caller did not record", "launch-generation", () => {}, { launch_generation: "2" }],
      ["a result that is not landed", "landed-result", (b) => void (b.landing.proof_result = "pending"), {}],
      ["a missing result", "landed-result", (b) => void Reflect.deleteProperty(b.landing, "proof_result"), {}],
      [
        "a cited hash that does not recompute",
        "cited-hash",
        (b) => void (b.work.finding_refs = [{ ...beside("example-finding-1"), hash: ZERO }]),
        {},
      ],
      [
        "a cited artifact that resolves to nothing",
        "cited-hash",
        (b) => void b.work.ticket_refs.push({ id: "no-such-ticket", schema: "ticket", hash: ZERO, kb_ref: null }),
        {},
      ],
      [
        "an occurrence hash that does not recompute",
        "cited-hash",
        (b) =>
          void (b.candidate = {
            statement: "s",
            trigger_kind: "failure",
            occurrence: { ...beside("example-ticket-1"), hash: ZERO },
          }),
        {},
      ],
      [
        "a reference whose schema differs from the cited artifact",
        "cited-hash",
        (b) => void b.work.ticket_refs.push(beside("example-finding-1", "ticket")),
        {},
      ],
      [
        "an occurrence whose schema differs from the cited artifact",
        "cited-hash",
        (b) =>
          void (b.candidate = {
            statement: "s",
            trigger_kind: "failure",
            occurrence: beside("example-finding-1", "review"),
          }),
        {},
      ],
      [
        "a published reference the knowledgebase holds no record of",
        "cited-hash",
        (b) => void (ticketRef(b).kb_ref = "run:example-run-1/ticket/example-ticket-1"),
        {},
      ],
      ["a false exclusion flag", "exclusions", (b) => void (b.exclusions["transcripts"] = false), {}],
      ["a missing exclusion flag", "exclusions", (b) => void delete b.exclusions["credentials"], {}],
      ["an exclusion flag outside the five", "exclusions", (b) => void (b.exclusions["logs"] = true), {}],
      ["no exclusions at all", "exclusions", (b) => void Reflect.deleteProperty(b, "exclusions"), {}],
      ["a head that is not 40 hex digits", "bundle-shape", (b) => void (b.landing.landed_head = "abc"), {}],
      ["a member outside the bundle", "bundle-shape", (b) => void Object.assign(b, { transcript: "t" }), {}],
      [
        "a candidate with no trigger kind",
        "bundle-shape",
        (b) => void Object.assign(b, { candidate: { statement: "s", occurrence: beside("example-finding-1") } }),
        {},
      ],
      [
        "a candidate with no statement",
        "bundle-shape",
        (b) =>
          void Object.assign(b, { candidate: { trigger_kind: "failure", occurrence: beside("example-finding-1") } }),
        {},
      ],
      [
        "a trigger kind outside the three",
        "bundle-shape",
        (b) => void (b.candidate = { statement: "s", trigger_kind: "hunch", occurrence: beside("example-finding-1") }),
        {},
      ],
      [
        "a reference that names the schema of another list",
        "bundle-shape",
        (b) => void b.work.ticket_refs.push(beside("example-finding-1")),
        {},
      ],
      [
        "an occurrence schema outside the five",
        "bundle-shape",
        (b) =>
          void (b.candidate = {
            statement: "s",
            trigger_kind: "failure",
            occurrence: beside("example-finding-1", "decision"),
          }),
        {},
      ],
      [
        "a reference with no kb_ref member",
        "bundle-shape",
        (b) => void Reflect.deleteProperty(ticketRef(b), "kb_ref"),
        {},
      ],
      [
        "a reference with a fifth member",
        "bundle-shape",
        (b) => void Object.assign(ticketRef(b), { run: "example-run-1" }),
        {},
      ],
      [
        "a kb_ref that is not a run record ref, with its schema and id in place",
        "bundle-shape",
        (b) => void (ticketRef(b).kb_ref = "doc:project/ticket/example-ticket-1"),
        {},
      ],
      [
        "a kb_ref with a part after the id",
        "bundle-shape",
        (b) => void (ticketRef(b).kb_ref = "run:example-run-1/ticket/example-ticket-1/more"),
        {},
      ],
      [
        "a kb_ref that names another schema",
        "bundle-shape",
        (b) => void (ticketRef(b).kb_ref = "run:example-run-1/finding/example-ticket-1"),
        {},
      ],
      [
        "a kb_ref that names another id",
        "bundle-shape",
        (b) => void (ticketRef(b).kb_ref = "run:example-run-1/ticket/example-ticket-2"),
        {},
      ],
    ];

    test.each(refusals)(
      "%s is refused as %s, and nothing is written or queued",
      (_name, check, change, caller) => {
        const fx = registered();
        const given = handoff(fx, change, { ...CALLER, ...caller });
        expect(intake(fx, given)).toEqual({ code: 1, out: refusedLine(check), err: "" });
        expect(written(given)).toEqual([]);
        expect(commits(fx.kb)).toBe(0);
        expect(git(fx.project, "status", "--porcelain")).toBe("");
      },
      30_000,
    );

    test("every check a refusal can name is refused by at least one case here", () => {
      const covered = new Set<string>([...refusals.map(([, check]) => check), "bundle-sha256", "canonical-form"]);
      expect([...BUNDLE_CHECKS].filter((check) => !covered.has(check))).toEqual([]);
    });

    test("the first check that fails is the one named", () => {
      const fx = registered();
      const ordered: Array<[BundleCheck, (bundle: Bundle) => void, Partial<BundleTask>]> = [
        [
          "landed-result",
          (b) => {
            b.exclusions["transcripts"] = false;
            b.landing.proof_result = "pending";
          },
          {},
        ],
        ["task-home", (b) => void (b.landing.proof_result = "pending"), { home: "another-home" }],
        [
          "bundle-shape",
          (b) => {
            b.landing.proof_result = "pending";
            b.landing.landed_head = "abc";
          },
          { id: "another-task" },
        ],
        [
          "bundle-version",
          (b) => {
            b.landing.landed_head = "abc";
            b.bundle_version = "2";
          },
          {},
        ],
        [
          "cited-hash",
          (b) => {
            b.exclusions["transcripts"] = false;
            b.work.finding_refs = [{ ...beside("example-finding-1"), hash: ZERO }];
          },
          {},
        ],
      ];
      for (const [check, change, caller] of ordered) {
        expect(intake(fx, handoff(fx, change, { ...CALLER, ...caller })).out).toBe(refusedLine(check));
      }
    }, 30_000);

    test("a digest that is not the file's own, or a file that cannot be read, is refused as bundle-sha256", () => {
      const fx = registered();
      const given = { ...handoff(fx), sha256: "0".repeat(64) };
      expect(intake(fx, given)).toEqual({ code: 1, out: refusedLine("bundle-sha256"), err: "" });
      expect(written(given)).toEqual([]);
      const absent = { ...handoff(fx), path: join(fx.scratch, "no-such-bundle.json") };
      expect(intake(fx, absent)).toEqual({ code: 1, out: refusedLine("bundle-sha256"), err: "" });
    }, 30_000);

    test("the same bundle in a form that is not canonical is refused as canonical-form", () => {
      const fx = registered();
      const canonical = handoff(fx);
      const pretty = `${JSON.stringify(JSON.parse(readFileSync(canonical.path, "utf8")), null, 2)}\n`;
      writeFileSync(canonical.path, pretty);
      const given = { ...canonical, sha256: sha256Hex(pretty) };
      expect(intake(fx, given)).toEqual({ code: 1, out: refusedLine("canonical-form"), err: "" });
      expect(written(given)).toEqual([]);
      writeFileSync(canonical.path, "not json");
      expect(intake(fx, { ...canonical, sha256: sha256Hex("not json") }).out).toBe(refusedLine("canonical-form"));
    }, 30_000);

    test("a bundle that offers no candidate is answered no-lesson, and nothing is written", () => {
      const fx = registered();
      const given = handoff(fx, (b) => void (b.candidate = null));
      expect(intake(fx, given)).toEqual({
        code: 0,
        out: "compound result=no-lesson reason=no trigger: the bundle offers no candidate",
        err: "",
      });
      expect(written(given)).toEqual([]);
      expect(commits(fx.kb)).toBe(0);
      expect(git(fx.project, "status", "--porcelain")).toBe("");
    }, 30_000);

    test("a directory blocking pending record creation gives a named refusal without new files", () => {
      const fx = registered();
      const given = handoff(fx);
      mkdirSync(pendingFile(given));
      expect(intake(fx, given)).toEqual({ code: 1, out: refusedLine("pending-record"), err: "" });
      expect(written(given)).toEqual([PENDING_FILE]);
      expect(readdirSync(pendingFile(given))).toEqual([]);
    }, 30_000);

    test("only the named regular artifact beside the bundle can satisfy a local reference", () => {
      const fx = registered();
      const given = handoff(fx);
      const file = join(given.path, "..", "example-finding-1.json");
      const other = join(given.path, "..", "unrelated.json");
      cpSync(file, other);
      rmSync(file);
      expect(intake(fx, given).out).toBe(refusedLine("cited-hash"));
      symlinkSync(other, file);
      expect(intake(fx, given).out).toBe(refusedLine("cited-hash"));
      expect(existsSync(pendingFile(given))).toBe(false);

      const doc = { ...EVIDENCE[1], id: "compound-pending" };
      const reserved = handoff(
        fx,
        (b) =>
          void b.work.finding_refs.push({
            id: doc.id,
            schema: "finding",
            hash: artifactHash(doc),
            kb_ref: null,
          }),
      );
      writeFileSync(pendingFile(reserved), JSON.stringify(doc));
      expect(intake(fx, reserved).out).toBe(refusedLine("cited-hash"));
    }, 30_000);

    test("queueing refuses a bundle inside the work tree of the project the command is pointed at", () => {
      const fx = registered();
      const given = handoff(fx);
      const dir = join(fx.project, "handoff");
      cpSync(join(given.path, ".."), dir, { recursive: true });
      const alias = join(fx.scratch, "project-alias");
      symlinkSync(dir, alias, process.platform === "win32" ? "junction" : "dir");
      const nested = join(fx.project, "nested");
      mkdirSync(nested);
      const refused = { code: 1, out: refusedLine("bundle-location"), err: "" };
      for (const folder of [dir, alias]) {
        const inside = { ...given, path: join(folder, basename(given.path)) };
        expect(intake(fx, inside)).toEqual(refused);
        expect(intakeFrom(fx, fx.scratch, inside, "--dir", fx.project)).toEqual(refused);
        // The project is its whole work tree, whichever of its directories the command is pointed at.
        expect(intakeFrom(fx, fx.scratch, inside, "--dir", nested)).toEqual(refused);
        expect(written(inside)).toEqual([]);
      }
    }, 90_000);

    test("queueing refuses resolved paths that cannot fit the one-line result", () => {
      const fx = registered();
      const given = handoff(fx);
      const refused = { code: 1, out: refusedLine("bundle-location"), err: "" };
      const breaks = process.platform === "win32" ? ["\u2028", "\u2029"] : ["\r", "\n", "\u2028", "\u2029"];
      for (const [index, separator] of breaks.entries()) {
        const dir = join(fx.scratch, `task${separator}data-${index}`);
        const alias = join(fx.scratch, `alias-${index}`);
        cpSync(join(given.path, ".."), dir, { recursive: true });
        symlinkSync(dir, alias, process.platform === "win32" ? "junction" : "dir");
        const direct = { ...given, path: join(dir, basename(given.path)) };
        const indirect = { ...given, path: join(alias, basename(given.path)) };
        expect(intake(fx, direct)).toEqual(refused);
        expect(intakeFrom(fx, fx.scratch, indirect, "--dir", fx.project)).toEqual(refused);
        expect(written(direct)).toEqual([]);
      }
      expect(intake(fx, given).out).toBe(queuedLine(given));
      const dir = join(fx.scratch, "retry\u2028data");
      renameSync(join(given.path, ".."), dir);
      const retry = { ...given, path: join(dir, basename(given.path)) };
      const file = pendingFile(retry);
      const stage = `${file}.${lstatSync(file, { bigint: true }).ino}.stage`;
      linkSync(file, stage);
      expect(intake(fx, retry)).toEqual(refused);
      expect(lstatSync(stage).nlink).toBe(2);
    }, 30_000);

    test("queueing and recovery stay beside the original bundle when its directory alias changes", () => {
      const fx = registered();
      const cited = publishedFinding(fx);
      const given = handoff(fx, (bundle) => void bundle.work.finding_refs.push(cited));
      const alias = join(fx.scratch, "handoff-alias");
      const redirected = join(fx.project, "redirected");
      mkdirSync(redirected);
      const kind = process.platform === "win32" ? "junction" : "dir";
      const throughAlias = { ...given, path: join(alias, basename(given.path)) };
      const file = pendingFile(given);
      function publish() {
        symlinkSync(join(given.path, ".."), alias, kind);
        const outcome = intakeBundle(throughAlias, fx.project, () => {
          unlinkSync(alias);
          symlinkSync(redirected, alias, kind);
          return resolveKnowledgebase(fx.project, fx.registry).resolved;
        });
        expect(realpathSync(alias)).toBe(realpathSync(redirected));
        expect(outcome).toEqual({ result: "queued", reason: `pending record at ${file}` });
        expect(readdirSync(redirected)).toEqual([]);
        expect(queuedHandoff(file)).toEqual(given);
        unlinkSync(alias);
      }
      publish();
      const stage = `${file}.${lstatSync(file, { bigint: true }).ino}.stage`;
      linkSync(file, stage);
      publish();
      expect(existsSync(stage)).toBe(false);
    }, 30_000);

    test("queueing refuses a replaced handoff directory before publication or recovery", () => {
      const fx = registered();
      const cited = publishedFinding(fx);
      for (const recovery of [false, true]) {
        const given = handoff(fx, (bundle) => void bundle.work.finding_refs.push(cited));
        const dir = join(given.path, "..");
        const moved = dir + "-moved";
        const target = join(fx.project, basename(dir));
        const file = join(target, PENDING_FILE);
        if (recovery) expect(intake(fx, given).code).toBe(0);
        cpSync(dir, target, { recursive: true });
        if (recovery) linkSync(file, `${file}.${lstatSync(file, { bigint: true }).ino}.stage`);
        const before = readdirSync(target).toSorted();
        const outcome = intakeBundle(given, fx.project, () => {
          renameSync(dir, moved);
          symlinkSync(target, dir, process.platform === "win32" ? "junction" : "dir");
          return resolveKnowledgebase(fx.project, fx.registry).resolved;
        });
        expect(realpathSync(dir)).toBe(realpathSync(target));
        expect(outcome).toEqual({ result: "refused", reason: "cited-hash" });
        expect(readdirSync(target).toSorted()).toEqual(before);
        if (recovery) {
          expect(lstatSync(file).nlink).toBe(2);
          expect(readFileSync(file)).toEqual(readFileSync(join(moved, PENDING_FILE)));
        }
      }
    }, 30_000);

    test("queueing refuses a bundle in a linked worktree with a gitfile", () => {
      const fx = registered();
      const given = handoff(fx);
      const linked = join(fx.scratch, "linked");
      git(fx.project, "worktree", "add", "--detach", linked, "HEAD");
      expect(lstatSync(join(linked, ".git")).isFile()).toBe(true);
      const dir = join(linked, "handoff");
      cpSync(join(given.path, ".."), dir, { recursive: true });
      const inside = { ...given, path: join(dir, basename(given.path)) };
      const refused = { code: 1, out: refusedLine("bundle-location"), err: "" };
      expect(intakeFrom(fx, linked, inside)).toEqual(refused);
      expect(intakeFrom(fx, fx.scratch, inside, "--dir", dir)).toEqual(refused);
      expect(written(inside)).toEqual([]);
    }, 90_000);

    test("queueing excludes a configured sibling checkout even after its marker moves", () => {
      const fx = registered();
      const given = handoff(fx);
      const linked = taskCopy(fx);
      const marker = join(fx.scratch, "marker");
      const moved = join(fx.scratch, "moved marker");
      const tree = join(fx.scratch, "effective checkout");
      git(fx.project, "config", "extensions.worktreeConfig", "true");
      git(fx.project, "worktree", "add", "--detach", marker, "HEAD");
      mkdirSync(tree);
      git(marker, "config", "--worktree", "core.worktree", tree);
      expect(existsSync(join(tree, ".git"))).toBe(false);
      const dir = join(tree, "handoff");
      cpSync(join(given.path, ".."), dir, { recursive: true });
      const inside = { ...given, path: join(dir, basename(given.path)) };
      const refused = { code: 1, out: refusedLine("bundle-location"), err: "" };
      function refuseCheckout() {
        for (const project of [fx.project, linked]) {
          expect(intakeFrom(fx, project, inside)).toEqual(refused);
          expect(intakeFrom(fx, fx.scratch, inside, "--dir", project)).toEqual(refused);
        }
        expect(existsSync(pendingFile(inside))).toBe(false);
      }
      refuseCheckout();
      renameSync(marker, moved);
      refuseCheckout();
      initRepo(marker);
      git(dir, "init", "-q");
      refuseCheckout();
      for (const target of [marker, initRepo(join(moved, "tasks"))]) {
        const outsideDir = join(target, "handoff");
        cpSync(join(given.path, ".."), outsideDir, { recursive: true });
        const outside = { ...given, path: join(outsideDir, basename(given.path)) };
        const queued = { code: 0, out: queuedLine(outside), err: "" };
        expect(intakeFrom(fx, fx.project, outside)).toEqual(queued);
        expect(intakeFrom(fx, fx.scratch, outside, "--dir", linked)).toEqual(queued);
        expect(queuedHandoff(pendingFile(outside))).toEqual(outside);
      }
    }, 90_000);

    test("queueing refuses every worktree of the project, including sibling and nested checkouts", () => {
      const fx = registered();
      const given = handoff(fx);
      const linked = taskCopy(fx);
      const sibling = join(fx.scratch, "sibling tree");
      git(fx.project, "worktree", "add", "--detach", sibling, "HEAD");
      const original = join(fx.scratch, "original");
      const moved = join(fx.scratch, "moved");
      git(fx.project, "worktree", "add", "--detach", original, "HEAD");
      renameSync(original, moved);
      const bare = join(fx.scratch, "bare.git");
      const checkout = join(bare, "main");
      const external = join(fx.scratch, "bare checkout");
      git(fx.scratch, "clone", "--bare", fx.project, bare);
      git(bare, "worktree", "add", "--detach", checkout, "HEAD");
      git(bare, "worktree", "add", "--detach", external, "HEAD");
      const configured = join(fx.scratch, "configured");
      const configuredTree = join(fx.scratch, "configured tree");
      const configuredLink = join(fx.scratch, "configured link");
      git(fx.scratch, "clone", fx.project, configured);
      git(configured, "worktree", "add", "--detach", configuredLink, "HEAD");
      mkdirSync(configuredTree);
      git(configured, "config", "core.worktree", "../../configured tree");
      const dotGit = join(fx.scratch, "bare-directory");
      const gitfile = join(fx.scratch, "bare-pointer");
      git(fx.scratch, "clone", "--bare", fx.project, join(dotGit, ".git"));
      git(fx.scratch, "clone", "--bare", fx.project, join(gitfile, ".bare"));
      writeFileSync(join(gitfile, ".git"), "gitdir: .bare\n");
      for (const root of [dotGit, gitfile]) {
        git(root, "worktree", "add", "--detach", join(root, "main"), "HEAD");
      }
      const refused = { code: 1, out: refusedLine("bundle-location"), err: "" };
      for (const [project, target] of [
        [fx.project, linked],
        [linked, fx.project],
        [linked, sibling],
        [fx.project, moved],
        [configured, configuredTree],
        [configuredLink, join(configuredTree, "subdir")],
        [bare, checkout],
        [bare, external],
        [dotGit, join(dotGit, "main")],
        [gitfile, join(gitfile, "main")],
      ] as const) {
        const dir = join(target, "handoff");
        cpSync(join(given.path, ".."), dir, { recursive: true });
        const inside = { ...given, path: join(dir, basename(given.path)) };
        expect(intakeFrom(fx, project, inside)).toEqual(refused);
        expect(intakeFrom(fx, fx.scratch, inside, "--dir", project)).toEqual(refused);
        git(dir, "init", "-q");
        expect(intakeFrom(fx, project, inside)).toEqual(refused);
        expect(intakeFrom(fx, fx.scratch, inside, "--dir", project)).toEqual(refused);
        expect(existsSync(pendingFile(inside))).toBe(false);
      }

      symlinkSync(join(fx.scratch, "offline"), original, process.platform === "win32" ? "junction" : "dir");
      for (const [project, target] of [
        [fx.project, join(fx.scratch, "separate")],
        [fx.project, original],
        [configured, join(fx.scratch, "configured tree sibling")],
        [configured, join(configured, "tasks")],
        [configuredLink, join(configured, "other-tasks")],
        [bare, join(bare, "tasks")],
        [dotGit, join(dotGit, "tasks")],
        [gitfile, join(gitfile, "tasks")],
        [checkout, join(bare, "other-tasks")],
      ] as const) {
        if (target === original) unlinkSync(original);
        const dir = join(initRepo(target), "handoff");
        cpSync(join(given.path, ".."), dir, { recursive: true });
        const outside = { ...given, path: join(dir, basename(given.path)) };
        const queued = { code: 0, out: queuedLine(outside), err: "" };
        expect(intakeFrom(fx, project, outside)).toEqual(queued);
        expect(queuedHandoff(pendingFile(outside))).toEqual(outside);
        expect(intakeFrom(fx, fx.scratch, outside, "--dir", project)).toEqual(queued);
        expect(written(outside)).toEqual([PENDING_FILE]);
      }
    }, 90_000);

    test.skipIf(process.platform === "win32")(
      "queueing distinguishes checkout and repository paths with trailing whitespace",
      () => {
        const fx = registered();
        const given = handoff(fx);
        const sibling = initRepo(join(fx.scratch, "review"));
        const linked = sibling + " ";
        git(fx.project, "worktree", "add", "--detach", linked, "HEAD");
        expect(findKbProjectRoot(linked, "HEAD", kbGit)).toBe(linked);
        const bare = join(fx.scratch, "project.git");
        mkdirSync(bare);
        git(fx.scratch, "clone", "--bare", fx.project, bare + " ");
        expect(commonDir(bare + " ")).toBe(realpathSync(bare + " "));

        const dir = join(linked, "handoff");
        cpSync(join(given.path, ".."), dir, { recursive: true });
        const inside = { ...given, path: join(dir, basename(given.path)) };
        const refused = { code: 1, out: refusedLine("bundle-location"), err: "" };
        for (const project of [fx.project, linked]) {
          expect(intakeFrom(fx, project, inside)).toEqual(refused);
          expect(intakeFrom(fx, fx.scratch, inside, "--dir", project)).toEqual(refused);
        }
        expect(written(inside)).toEqual([]);

        const outsideDir = join(sibling, "handoff");
        cpSync(join(given.path, ".."), outsideDir, { recursive: true });
        const outside = { ...given, path: join(outsideDir, basename(given.path)) };
        const queued = { code: 0, out: queuedLine(outside), err: "" };
        expect(intakeFrom(fx, linked, outside)).toEqual(queued);
        expect(intakeFrom(fx, fx.scratch, outside, "--dir", linked)).toEqual(queued);
        expect(queuedHandoff(pendingFile(outside))).toEqual(outside);
      },
      90_000,
    );

    test("queueing refuses failed bare discovery but accepts a directory outside Git", () => {
      const fx = registered();
      const given = handoff(fx);
      const bare = join(fx.scratch, "bare.git");
      const checkout = join(fx.scratch, "checkout");
      git(fx.scratch, "clone", "--bare", fx.project, bare);
      git(bare, "worktree", "add", "--detach", checkout, "HEAD");
      const dir = join(checkout, "handoff");
      cpSync(join(given.path, ".."), dir, { recursive: true });
      const inside = { ...given, path: join(dir, basename(given.path)) };
      const refused = { code: 1, out: refusedLine("bundle-location"), err: "" };
      const home = process.env.HOME;
      writeFileSync(join(fx.scratch, ".gitconfig"), "[safe]\n\tbareRepository = explicit\n");
      try {
        process.env.HOME = fx.scratch;
        expect(kbGit(bare, ["worktree", "list"]).status).not.toBe(0);
        expect(intakeFrom(fx, bare, inside)).toEqual(refused);
        expect(intakeFrom(fx, fx.scratch, inside, "--dir", bare)).toEqual(refused);
        expect(written(inside)).toEqual([]);
        expect(intakeFrom(fx, fx.scratch, given)).toEqual({ code: 0, out: queuedLine(given), err: "" });
      } finally {
        if (home === undefined) delete process.env.HOME;
        else process.env.HOME = home;
      }
    }, 90_000);

    test("queueing accepts a bundle in another repository's work tree, as a closeout's own task data is", () => {
      const fx = registered();
      const given = handoff(fx);
      const home = join(fx.scratch, "closeout-home");
      mkdirSync(home);
      git(home, "init", "-q");
      const dir = join(home, "data", "example-task-1");
      cpSync(join(given.path, ".."), dir, { recursive: true });
      const other = { ...given, path: join(dir, basename(given.path)) };
      expect(intake(fx, other)).toEqual({ code: 0, out: queuedLine(other), err: "" });
      expect(intakeFrom(fx, home, other, "--dir", fx.project).out).toBe(queuedLine(other));
      expect(written(other)).toEqual([PENDING_FILE]);
      // Pointed at that repository itself, the same bundle is inside the project.
      rmSync(pendingFile(other));
      expect(intakeFrom(fx, home, other).out).toBe(refusedLine("bundle-location"));
      expect(written(other)).toEqual([]);
    }, 90_000);

    test("a hard kill during the CLI write leaves the pending name free", () => {
      const fx = registered();
      const given = handoff(fx);
      const preload = join(fx.scratch, "interrupt-write.js");
      // Interrupt only the child process, after a real partial write to the open descriptor.
      writeFileSync(
        preload,
        `
        import { mock } from "bun:test";
        import fs from "node:fs";
        const writeFileSync = (file, data, ...args) => {
          if (typeof file === "number" && typeof data === "string" && data.includes("pending_version")) {
            fs.writeFileSync(file, data.slice(0, 32));
            process.kill(process.pid, "SIGKILL");
          }
          return fs.writeFileSync(file, data, ...args);
        };
        mock.module("node:fs", () => ({ ...fs, default: fs, writeFileSync }));
      `,
      );
      const { id, home, launch_generation } = given.task;
      const run = spawnSync(
        process.execPath,
        [
          "--preload",
          preload,
          join(REPO, "src", "cli.ts"),
          "kb",
          "bundle-intake",
          "--bundle",
          given.path,
          "--sha256",
          given.sha256,
          "--task",
          id,
          "--home",
          home,
          "--generation",
          launch_generation,
        ],
        { cwd: fx.project },
      );
      // Windows reports termination as status 1 without a signal.
      if (process.platform === "win32") expect(run.status).toBe(1);
      else expect(run.signal).toBe("SIGKILL");
      const partial = written(given);
      expect(partial).toHaveLength(1);
      expect(partial[0]).toMatch(/\.tmp$/);
      expect(lstatSync(join(given.path, "..", partial[0] ?? "")).size).toBe(32);
      expect(existsSync(pendingFile(given))).toBe(false);
      expect(intake(fx, given)).toEqual({ code: 0, out: queuedLine(given), err: "" });
      expect(queuedHandoff(pendingFile(given))).toEqual(given);
    }, 30_000);

    test("a retry completes an interrupted publication and refuses unrelated links", () => {
      const fx = registered();
      const given = handoff(fx);
      const file = pendingFile(given);
      const queued = { code: 0, out: queuedLine(given), err: "" };
      expect(intake(fx, given)).toEqual(queued);
      const record = readFileSync(file, "utf8");
      const stage = `${file}.${lstatSync(file, { bigint: true }).ino}.stage`;
      linkSync(file, stage);
      expect(intake(fx, given)).toEqual(queued);
      expect(existsSync(stage)).toBe(false);
      expect(readFileSync(file, "utf8")).toBe(record);
      const unrelated = join(fx.scratch, "unrelated");
      linkSync(file, unrelated);
      expect(intake(fx, given).out).toBe(refusedLine("pending-record"));
      expect(readFileSync(unrelated, "utf8")).toBe(record);
    }, 30_000);

    test("a pending record that stands for another bundle is refused and never replaced", () => {
      const fx = registered();
      const first = handoff(fx);
      expect(intake(fx, first).out).toBe(queuedLine(first));
      const record = readFileSync(pendingFile(first), "utf8");
      const other = fixtureBundle();
      if (other.candidate === null) throw new Error("the shared fixture offers no candidate");
      other.candidate.statement = `${other.candidate.statement} Restated.`;
      const bytes = canonicalJson(other);
      const second = { ...first, path: join(first.path, "..", "second-bundle.json"), sha256: sha256Hex(bytes) };
      writeFileSync(second.path, bytes);
      const run = intake(fx, second);
      expect(run).toEqual({ code: 1, out: refusedLine("pending-record"), err: "" });
      expect(readFileSync(pendingFile(first), "utf8")).toBe(record);
      // The first bundle is still the queued one, with the same bytes.
      expect(intake(fx, first).out).toBe(queuedLine(first));
      expect(readFileSync(pendingFile(first), "utf8")).toBe(record);
    }, 30_000);

    test("a bundle file that carries the pending record's own name is never overwritten by it", () => {
      const fx = registered();
      const made = handoff(fx);
      const given = { ...made, path: join(made.path, "..", PENDING_FILE) };
      cpSync(made.path, given.path);
      const bytes = readFileSync(given.path, "utf8");
      const run = intake(fx, given);
      expect(run).toEqual({ code: 1, out: refusedLine("pending-record"), err: "" });
      expect(readFileSync(given.path, "utf8")).toBe(bytes);
    }, 30_000);

    test("a link that carries the pending record's name is refused without touching its target", () => {
      const fx = registered();
      const given = handoff(fx);
      const target = join(fx.scratch, "outside-the-handoff.json");
      symlinkSync(target, pendingFile(given));
      const run = intake(fx, given);
      expect(run).toEqual({ code: 1, out: refusedLine("pending-record"), err: "" });
      expect(existsSync(target)).toBe(false);
      expect(lstatSync(pendingFile(given)).isSymbolicLink()).toBe(true);
      // A link to a file that holds other bytes: the file at its target stays as it was.
      writeFileSync(target, "other bytes");
      expect(intake(fx, given).code).toBe(1);
      expect(readFileSync(target, "utf8")).toBe("other bytes");
      rmSync(pendingFile(given));
      expect(intake(fx, given).out).toBe(queuedLine(given));
      cpSync(pendingFile(given), target);
      rmSync(pendingFile(given));
      symlinkSync(target, pendingFile(given));
      expect(intake(fx, given).out).toBe(refusedLine("pending-record"));
      expect(lstatSync(pendingFile(given)).isSymbolicLink()).toBe(true);
    }, 30_000);

    test("a call the closeout got wrong is a usage error: no result line, and nothing is written", () => {
      const fx = registered();
      const given = handoff(fx);
      const { id, home, launch_generation } = given.task;
      const withoutSha = ["--bundle", given.path, "--task", id, "--home", home, "--generation", launch_generation];
      const complete = [...withoutSha, "--sha256", given.sha256];
      const needs = "bundle-intake needs --bundle, --sha256, --task, --home and --generation";
      const shaFormat = "--sha256 is 64 lowercase hex digits";
      const calls: Array<[string[], string]> = [
        [["--bundle", given.path, "--sha256", given.sha256, "--task", id, "--home", home], needs],
        [["--sha256", given.sha256, "--task", id, "--home", home, "--generation", launch_generation], needs],
        [[...withoutSha, "--sha256", given.sha256.toUpperCase()], shaFormat],
        [[...withoutSha, "--sha256", `sha256:${given.sha256}`], shaFormat],
        [[...complete, "--sha256", given.sha256], "--sha256 is not a flag this command takes, or has no value"],
        [[...complete, "--dir", join(fx.scratch, "no-such-dir")], "--dir is not a directory"],
        [[...complete, "--judge", "now"], "--judge is not a flag this command takes, or has no value"],
        [[...complete, "--file", "a.json"], "--file is not a flag this command takes, or has no value"],
        [[...complete, "--link", "some-ref"], "--link is not a flag this command takes, or has no value"],
        [[...complete, "extra"], needs],
      ];
      for (const [argv, message] of calls) {
        const run = kb(fx, fx.project, "bundle-intake", ...argv);
        expect(run.code).toBe(2);
        expect(run.out).toBe("");
        expect(run.err).toContain(message);
        expect(run.err).toContain(COMMAND);
      }
      expect(written(given)).toEqual([]);
    }, 30_000);

    test("intake flags cannot reach another verb or publish an artifact", () => {
      const fx = registered();
      const file = join(fx.scratch, "finding.json");
      writeFileSync(file, JSON.stringify(findingExample));
      for (const flag of ["--bundle", "--task", "--sha256", "--home", "--generation"]) {
        const message = `${flag} is not a flag this command takes, or has no value`;
        const checked = kb(fx, fx.project, "check", flag, "value");
        expect(checked.code).toBe(2);
        expect(checked.err).toContain(message);
        const sent = kb(fx, fx.project, "publish", "artifact", "--file", file, "--run", "example-run-1", flag, "value");
        expect(sent.code).toBe(2);
        expect(sent.err).toContain(message);
      }
      expect(commits(fx.kb)).toBe(0);
    }, 30_000);

    test("a finding with null run_id resolves only under its committed run ref", () => {
      const fx = registered();
      const cited = publishedFinding(fx, null);
      const wrong = { ...cited, kb_ref: "run:another-run/finding/published-finding-1" };
      const valid = handoff(fx, (b) => void b.work.finding_refs.push(cited));
      expect(intake(fx, valid).out).toBe(queuedLine(valid));
      const work = handoff(fx, (b) => void b.work.finding_refs.push(wrong));
      const occurrence = handoff(fx, (b) => {
        if (b.candidate === null) throw new Error("missing fixture candidate");
        b.candidate.occurrence = wrong;
      });
      for (const given of [work, occurrence]) {
        expect(intake(fx, given)).toEqual({ code: 1, out: refusedLine("cited-hash"), err: "" });
        expect(written(given)).toEqual([]);
      }
    }, 30_000);

    test("a published reference resolves in the committed run records of the project the command is pointed at", () => {
      const fx = registered();
      const cited = publishedFinding(fx);
      expect(cited.kb_ref).toBe("run:example-run-1/finding/published-finding-1");
      const before = commits(fx.kb);
      const citing = (b: Bundle) => void b.work.finding_refs.push(cited);

      const resolved = handoff(fx, citing);
      expect(intake(fx, resolved)).toEqual({ code: 0, out: queuedLine(resolved), err: "" });
      const pointed = handoff(fx, citing);
      expect(intakeFrom(fx, fx.scratch, pointed, "--dir", fx.project).out).toBe(queuedLine(pointed));
      // Where no project binds a knowledgebase, the record cannot be read, and the reference fails.
      const unbound = handoff(fx, citing);
      expect(intakeFrom(fx, fx.scratch, unbound)).toEqual({ code: 1, out: refusedLine("cited-hash"), err: "" });
      // A published reference is never satisfied by a file beside the bundle.
      const copied = handoff(fx, citing);
      writeFileSync(
        join(copied.path, "..", "published-finding-1.json"),
        JSON.stringify(storedAt(fx, cited.kb_ref ?? "").artifact),
      );
      expect(intakeFrom(fx, fx.scratch, copied).out).toBe(refusedLine("cited-hash"));
      const stale = handoff(fx, (b) => void b.work.finding_refs.push({ ...cited, hash: ZERO }));
      expect(intake(fx, stale).out).toBe(refusedLine("cited-hash"));
      const elsewhere = handoff(
        fx,
        (b) => void b.work.finding_refs.push({ ...cited, kb_ref: "run:another-run/finding/published-finding-1" }),
      );
      expect(intake(fx, elsewhere).out).toBe(refusedLine("cited-hash"));

      const checked = recheckPending(fx, pendingFile(resolved));
      if (checked.check !== null) throw new Error(`expected resolved bundle, got ${checked.check}`);
      expect(checked.bundle.work.finding_refs).toContainEqual(cited);
      const lesson = {
        ...candidateLesson(checked.bundle),
        evidence: [
          { ref: "example-ticket-1", kind: "artifact", hash: beside("example-ticket-1").hash },
          { ref: "example-finding-1", kind: "artifact", hash: beside("example-finding-1").hash },
          { ref: cited.kb_ref, kind: "artifact", hash: cited.hash },
          { ref: "example-verification-1", kind: "artifact", hash: beside("example-verification-1").hash },
        ],
      };
      expect(checkRunArtifact(JSON.stringify(lesson)).problem).toBe("");
      expect(commits(fx.kb)).toBe(before);
      expect(git(fx.project, "status", "--porcelain")).toBe("");
    }, 30_000);

    test("a malformed run record never hides the valid record it stands before or after", () => {
      const fx = registered();
      const cited = publishedFinding(fx);
      const ref = cited.kb_ref ?? "";
      const row = storedAt(fx, ref);
      const file = join(fx.kb, ARTIFACTS);
      const valid = readFileSync(file, "utf8");
      const malformed = [
        "{not json",
        JSON.stringify({ ...row, artifact: "not an object" }),
        JSON.stringify({ ...row, artifact: null }),
        JSON.stringify({ ...row, artifact: [row.artifact] }),
        JSON.stringify({ ...row, artifact: {} }),
        JSON.stringify({ record: { ref }, artifact: { id: cited.id, schema: cited.schema } }),
      ];
      const rows = `${malformed.join("\n")}\n`;
      for (const text of [rows + valid, valid + rows]) {
        writeFileSync(file, text);
        git(fx.kb, "commit", "-qam", "malformed rows");
        const given = handoff(fx, (b) => void b.work.finding_refs.push(cited));
        expect(intake(fx, given)).toEqual({ code: 0, out: queuedLine(given), err: "" });
      }
      // A malformed row is no record either: alone, it satisfies no reference.
      writeFileSync(file, rows);
      git(fx.kb, "commit", "-qam", "malformed rows alone");
      const alone = handoff(fx, (b) => void b.work.finding_refs.push(cited));
      expect(intake(fx, alone).out).toBe(refusedLine("cited-hash"));
    }, 90_000);

    test("the later run refuses cited evidence changed after queueing", () => {
      const fx = registered();
      const given = handoff(fx);
      expect(intake(fx, given).out).toBe(queuedLine(given));
      writeFileSync(
        join(given.path, "..", "example-finding-1.json"),
        JSON.stringify({ ...EVIDENCE[1], status: "open" }),
      );
      const queued = queuedHandoff(pendingFile(given));
      expect(intake(fx, queued)).toEqual({ code: 1, out: refusedLine("cited-hash"), err: "" });
      expect(recheckPending(fx, pendingFile(given))).toEqual({ check: "cited-hash" });
      expect(written(given)).toEqual([PENDING_FILE]);
    }, 30_000);
  });

  describe("candidate lesson contract and compound reuse checks", () => {
    test("a qualifying candidate conforms to lesson.schema.json and invalid candidate shapes are refused", () => {
      const fx = registered();
      const given = handoff(fx);
      expect(intake(fx, given)).toEqual({ code: 0, out: queuedLine(given), err: "" });
      expect(written(given)).toEqual([PENDING_FILE]);
      const checked = recheckPending(fx, pendingFile(given));
      if (checked.check !== null) throw new Error(`expected valid bundle, got ${checked.check}`);

      const lesson = candidateLesson(checked.bundle);
      const valid = checkRunArtifact(JSON.stringify(lesson));
      expect(valid.problem).toBe("");
      expect(valid.artifact).not.toBeNull();

      const invalid = [
        { ...lesson, trigger: { ...lesson.trigger, occurrence: beside("example-finding-1") } },
        { ...lesson, inputs: [beside("example-ticket-1")] },
        { ...lesson, evidence: [] },
        { ...lesson, evidence: undefined },
        { ...lesson, trigger: { ...lesson.trigger, kind: "run-completed" } },
        { ...lesson, trigger: undefined },
        { ...lesson, status: "published" },
      ];
      for (const bad of invalid) {
        const result = checkRunArtifact(JSON.stringify(bad));
        expect(result.artifact).toBeNull();
        expect(result.problem).not.toBe("");
      }

      expect(given.path.startsWith(`${fx.project}/`)).toBe(false);
      expect(given.path.startsWith(`${REPO}/`)).toBe(false);
      expect(git(fx.project, "status", "--porcelain")).toBe("");
      expect(commits(fx.kb)).toBe(0);
    }, 30_000);

    test("empty work lists or empty verification_refs queue, and occurrence-only evidence validates", () => {
      const fx = registered();
      const cited = publishedFinding(fx);
      const local = beside("example-finding-1");
      for (const occurrence of [local, cited]) {
        const given = handoff(fx, (b) => {
          b.work = { ticket_refs: [], finding_refs: [], verification_refs: [] };
          if (b.candidate === null) throw new Error("missing fixture candidate");
          b.candidate.occurrence = occurrence;
        });
        expect(intake(fx, given)).toEqual({ code: 0, out: queuedLine(given), err: "" });
        expect(written(given)).toEqual([PENDING_FILE]);
        const checked = recheckPending(fx, pendingFile(given));
        if (checked.check !== null) throw new Error(`expected valid bundle, got ${checked.check}`);
        const lesson = {
          ...candidateLesson(checked.bundle),
          evidence: [{ ref: occurrence.kb_ref ?? occurrence.id, kind: "artifact", hash: occurrence.hash }],
        };
        expect(checkRunArtifact(JSON.stringify(lesson)).problem).toBe("");
      }

      const withoutVerification = handoff(fx, (b) => void (b.work.verification_refs = []));
      expect(intake(fx, withoutVerification)).toEqual({
        code: 0,
        out: queuedLine(withoutVerification),
        err: "",
      });
      expect(written(withoutVerification)).toEqual([PENDING_FILE]);
    }, 90_000);

    test("an equivalent current lesson is refused as a duplicate by checkDocument", () => {
      const fx = registered();
      const statement = fixtureBundle().candidate?.statement ?? "";
      const evidence = beside("example-finding-1");
      const existing = existingLesson(fx, {
        statement: `  ${statement.toUpperCase()}  `,
        applies_to: { domains: ["job retries"] },
        evidence: [{ ref: evidence.id, kind: "artifact", hash: evidence.hash }],
      });
      const before = commits(fx.kb);
      const given = handoff(fx);
      expect(intake(fx, given)).toEqual({ code: 0, out: queuedLine(given), err: "" });
      const checked = recheckPending(fx, pendingFile(given));
      if (checked.check !== null) throw new Error(`expected valid bundle, got ${checked.check}`);

      const lessons = committedLessons(fx);
      const candidate = candidateLesson(checked.bundle);
      const index = indexDocuments([...lessons, { file: "the candidate", doc: candidate }]);
      const duplicate = checkDocument("the candidate", candidate, index).find(
        (issue) => issue.rule === "lesson.duplicate-of-an-existing-lesson-is-refused",
      );
      expect(duplicate).toBeDefined();
      expect(duplicate?.message).toContain(`lesson ${existing.id}`);
      expect(commits(fx.kb)).toBe(before);
    }, 30_000);

    test("a material correction with supersedes and a related lesson validate without duplicating or mutating history", () => {
      const fx = registered();
      const prior = existingLesson(fx, {});
      const head = git(fx.kb, "rev-parse", "HEAD");
      const given = handoff(fx);
      expect(intake(fx, given)).toEqual({ code: 0, out: queuedLine(given), err: "" });
      const checked = recheckPending(fx, pendingFile(given));
      if (checked.check !== null) throw new Error(`expected valid bundle, got ${checked.check}`);

      const lessons = committedLessons(fx);
      const base = candidateLesson(checked.bundle);
      const superseding = { ...base, supersedes: { id: prior.id, schema: "lesson", hash: prior.hash } };
      expect(checkRunArtifact(JSON.stringify(superseding)).problem).toBe("");
      expect(
        checkDocument(
          "the candidate",
          superseding,
          indexDocuments([...lessons, { file: "the candidate", doc: superseding }]),
        ),
      ).toEqual([]);

      const relating = { ...base, related: [{ id: prior.id, schema: "lesson", hash: prior.hash }] };
      expect(checkRunArtifact(JSON.stringify(relating)).problem).toBe("");
      expect(
        checkDocument(
          "the candidate",
          relating,
          indexDocuments([...lessons, { file: "the candidate", doc: relating }]),
        ),
      ).toEqual([]);

      for (const bad of [
        { ...base, supersedes: { id: prior.id, schema: "lesson", hash: prior.hash, kb_ref: null } },
        { ...base, supersedes: { id: prior.id, schema: "lesson" } },
        { ...base, related: [{ id: prior.id, schema: "lesson", hash: prior.hash, kb_ref: null }] },
        { ...base, related: [{ id: prior.id, schema: "lesson" }] },
      ]) {
        const result = checkRunArtifact(JSON.stringify(bad));
        expect(result.artifact).toBeNull();
        expect(result.problem).not.toBe("");
      }

      expect(git(fx.kb, "rev-parse", "HEAD")).toBe(head);
    }, 30_000);

    test("committed gotcha and pattern pages are readable through ak kb read for reuse checks", () => {
      const fx = registered();
      const candidate = fixtureBundle().candidate;
      if (!candidate) throw new Error("missing fixture candidate");
      const body = [candidate.statement, "job retries", candidate.occurrence.hash].join("\n");
      const saved = ["gotcha", "pattern"].map((kind) => ({
        kind,
        ref: published(publishPage(fx, fx.project, page(fx, body), "--kind", kind, "--scope", "project")).ref,
      }));
      const before = commits(fx.kb);
      expect(committedLessons(fx)).toEqual([]);

      const pages = readResult(kb(fx, fx.project, "read", "--kind", "gotcha,pattern", "--scope", "project")).documents;
      for (const { kind, ref } of saved) {
        const match = pages.find((p) => p.ref === ref);
        expect(match).toBeDefined();
        expect(match?.kind).toBe(kind);
        expect(match?.scope).toBe("project");
        expect(match?.body.trim()).toBe(body);
      }

      const given = handoff(fx);
      expect(intake(fx, given)).toEqual({ code: 0, out: queuedLine(given), err: "" });
      expect(commits(fx.kb)).toBe(before);
    }, 30_000);
  });
});
