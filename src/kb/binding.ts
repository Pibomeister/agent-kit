import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";
import { parse as parseYaml } from "yaml";

import commonSchema from "../../schemas/common.schema.json" with { type: "json" };
import bindingSchema from "../../schemas/kb-binding.schema.json" with { type: "json" };
import inRepoSchema from "../../schemas/kb-backends/in-repo.schema.json" with { type: "json" };
import localGitSchema from "../../schemas/kb-backends/local-git.schema.json" with { type: "json" };
import { isDir, isInside, readTextIfPresent } from "../util/fs.ts";
import { error, note, warning, type Issue } from "../validation/types.ts";
import { commonDir, git, gitForRevision, withoutGit, workTreeTop, type GitFn } from "./git.ts";
import { IN_REPO, inRepoBindingIssues, resolveInRepo, type InRepoLocation } from "./in-repo.ts";

/**
 * How one project folder reaches its central knowledgebase
 * (adapters/knowledgebase/CONTRACT.md §7; ruling `kb-binding-is-a-locator`).
 *
 * The file is the small locator plan §1.2 lets a working repository hold. It
 * is committed and names no machine path, so a task copy of the project binds
 * what the main checkout binds; where the knowledgebase lives on this machine
 * is the operator's registration, kept outside every checkout.
 */
export const BINDING_FILE = "ak.kb.yaml";

/** Where a backend's own document and schema live, under this package's tree. */
export const BACKENDS_DIR = "adapters/knowledgebase/backends";
export const BACKEND_SCHEMAS_DIR = "schemas/kb-backends";

export interface KbBinding {
  backend: string;
  project: string;
  /** A backend's keys: each a string or, where its schema says so, a map of strings. */
  locator: Record<string, string | Record<string, string>>;
}

interface KbBindingResult {
  /** Null when the folder binds nothing or the file does not parse as a binding. */
  binding: KbBinding | null;
  issues: Issue[];
}

/** One registered knowledgebase: the checkout this machine keeps it in. */
interface RegisteredKb {
  path: string;
}

interface KbRegistry {
  knowledgebases: Record<string, RegisteredKb>;
}

/** A binding resolved to a knowledgebase this machine can reach. */
export interface ResolvedKb {
  binding: KbBinding;
  /** The knowledgebase's id in the operator's registry. */
  knowledgebase: string;
  /** The knowledgebase checkout, by real path; for an in-repo binding, the project's git top level. */
  root: string;
  /** Present for a read-only in-repo binding: where it reads and at which revision. */
  inRepo?: InRepoLocation;
}

export interface KbResolution {
  resolved: ResolvedKb | null;
  /**
   * Why nothing resolved, when nothing did: `unavailable` is no knowledgebase
   * configured for this checkout on this machine, `failed` is one that is
   * configured and cannot be used. The contract treats them differently
   * (CONTRACT.md §1): the first is reported and the run continues past a read,
   * the second stops it.
   */
  state: "available" | "unavailable" | "failed";
  issues: Issue[];
}

const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addSchema(commonSchema);
const validBinding = ajv.compile<KbBinding>(bindingSchema);

/**
 * The backends this package carries. Compiled in, not read from the tree, so
 * the bundled `ak` checks a binding with no source checkout beside it; a test
 * holds this map equal to the documents in `BACKENDS_DIR`.
 */
export const BACKEND_VALIDATORS: ReadonlyMap<string, ValidateFunction<KbBinding>> = new Map([
  [IN_REPO, ajv.compile<KbBinding>(inRepoSchema)],
  ["local-git", ajv.compile<KbBinding>(localGitSchema)],
]);

const validRegistry = ajv.compile<KbRegistry>({
  type: "object",
  additionalProperties: false,
  required: ["knowledgebases"],
  properties: {
    knowledgebases: {
      type: "object",
      propertyNames: { pattern: "^[a-z0-9]+(-[a-z0-9]+)*$" },
      additionalProperties: {
        type: "object",
        additionalProperties: false,
        required: ["path"],
        properties: { path: { type: "string", minLength: 1 } },
      },
    },
  },
});

/** Every backend's locator names its knowledgebase by a string id; its own schema has already said so. */
const hasKnowledgebaseId = ajv.compile<{ knowledgebase: string }>({
  type: "object",
  required: ["knowledgebase"],
  properties: { knowledgebase: { type: "string" } },
});

/** How to bind and register, said once: every unavailable result ends with it. */
const SETUP =
  `Bind the project by committing ${BINDING_FILE} at its root, and register the knowledgebase checkout once per machine with ` +
  "`ak kb register <knowledgebase-id> <path>`. ak.install.yaml is not part of this: it sets packaged mode ceilings and never makes a knowledgebase available.";

function describe(validate: ValidateFunction): string {
  return (validate.errors ?? [])
    .slice(0, 6)
    .map((e) => `${e.instancePath === "" ? "(root)" : e.instancePath} ${e.message ?? "is invalid"}`)
    .join("; ");
}

/**
 * The committed binding at an explicit `revision`, relative to `projectRoot`.
 * Callers without a revision read the working file instead. Uses
 * `git rev-parse --show-prefix` so a nested folder is not read as the
 * repo-root `ak.kb.yaml`. An explicit revision that `rev-parse --verify` cannot
 * resolve is an error, not a miss. A confirmed miss of the path is null.
 * Reads at an explicit revision ignore `refs/replace` and grafts, and require a git function.
 */
function committedBindingText(projectRoot: string, revision?: string, gitFn?: GitFn) {
  if (revision === undefined || revision === "") return { text: null };
  const run = gitForRevision(revision, gitFn);
  const verified = run(projectRoot, ["rev-parse", "--verify", `${revision}^{commit}`]);
  if (verified.status !== 0) return { text: null, unresolved: `revision ${revision} cannot be resolved` };
  const prefix = run(projectRoot, ["rev-parse", "--show-prefix"]);
  if (prefix.status !== 0) return { text: null, unreadable: "cannot locate committed knowledgebase binding" };
  const path = `${prefix.stdout.trim()}${BINDING_FILE}`;
  const listed = run(projectRoot, ["ls-tree", "--full-tree", "-z", verified.stdout.trim(), "--", path]);
  if (listed.status !== 0) return { text: null, unreadable: "cannot locate committed knowledgebase binding" };
  if (listed.stdout === "") return { text: null };
  const shown = run(projectRoot, ["show", `${verified.stdout.trim()}:${path}`]);
  return shown.status === 0
    ? { text: shown.stdout }
    : { text: null, unreadable: "cannot read committed knowledgebase binding" };
}

/**
 * Parse and shape-check the folder's binding. With an explicit revision
 * (Runner.start's merge-base of the start revision and the charter base
 * branch), the committed binding at that revision wins over the working file.
 * That merge-base trusts the base ref, so it rests on host write isolation of
 * `.git`, the same as parent-run trust of the evidence store. Ticket charters
 * never fall back to the working file. When the merge-base cannot be computed
 * and the charter cites no ticket, Runner.start does not pass a revision and
 * does not read the working file; the project is unbound and start stays
 * allowed. `ak kb check/read/publish` and `lifecycle open` omit the revision
 * and read the working file. A nested folder is read from that folder, not
 * from the git top level. Fall back to the working file only when an explicit
 * revision has no committed binding and the caller asked for that fallback.
 * An unresolvable explicit revision is an error. A confirmed miss of both is
 * a note, not an error: an unbound folder is the unconfigured case the
 * contract defines, not a malformed one.
 */
export function loadKbBinding(
  projectRoot: string,
  revision?: string,
  gitFn?: GitFn,
  workingFile = true,
): KbBindingResult {
  const committed = committedBindingText(projectRoot, revision, gitFn);
  if (committed.unresolved !== undefined) {
    return {
      binding: null,
      issues: [error("kb.revision-unresolved", BINDING_FILE, committed.unresolved)],
    };
  }
  if (committed.unreadable !== undefined) {
    return { binding: null, issues: [error("kb.binding-unreadable", BINDING_FILE, committed.unreadable)] };
  }
  const text = committed.text ?? (workingFile ? readTextIfPresent(join(projectRoot, BINDING_FILE)) : null);
  if (text === null) {
    return {
      binding: null,
      issues: [
        note(
          "kb.unbound",
          BINDING_FILE,
          `No binding: this folder reaches no knowledgebase, so kb-read returns unavailable and kb-write refuses (adapters/knowledgebase/CONTRACT.md §1). ${SETUP}`,
        ),
      ],
    };
  }
  let value: unknown;
  try {
    value = parseYaml(text, { uniqueKeys: true });
  } catch (cause) {
    const first = (cause instanceof Error ? cause.message : String(cause)).split("\n")[0];
    return { binding: null, issues: [error("kb.binding-unparseable", BINDING_FILE, `Not valid YAML: ${first}`)] };
  }
  if (!validBinding(value)) {
    return {
      binding: null,
      issues: [
        error(
          "kb.binding-invalid",
          BINDING_FILE,
          `Does not match schemas/kb-binding.schema.json: ${describe(validBinding)}`,
        ),
      ],
    };
  }
  const id = value.backend;
  const backend = BACKEND_VALIDATORS.get(id);
  if (backend === undefined) {
    return {
      binding: null,
      issues: [
        error(
          "kb.backend-unknown",
          BINDING_FILE,
          `backend '${id}' has no document at ${BACKENDS_DIR}/${id}.md, so no operation knows how to reach it. A binding is added by writing that document (adapters/knowledgebase/CONTRACT.md §7).`,
        ),
      ],
    };
  }
  if (!backend(value)) {
    return {
      binding: null,
      issues: [
        error(
          "kb.binding-invalid",
          BINDING_FILE,
          `Does not match ${BACKEND_SCHEMAS_DIR}/${id}.schema.json: ${describe(backend)}`,
        ),
      ],
    };
  }
  if (id === IN_REPO) {
    const issues = inRepoBindingIssues(value, BINDING_FILE);
    if (issues.length > 0) return { binding: null, issues };
  }
  return { binding: value, issues: [] };
}

/**
 * The folder whose binding governs `start`: the nearest directory at or above
 * it holding ak.kb.yaml, searching no higher than the git top level. A linked
 * work tree has its own top level and its own copy of the committed file, which
 * is why a task copy binds without any setup of its own. With no binding found,
 * `start` is returned and the folder reads as unbound. With an explicit
 * revision, the walk uses that revision's tree, not the working tree.
 */
export function findKbProjectRoot(start: string, revision?: string, gitFn?: GitFn): string {
  const from = realpathSync(start);
  const top = workTreeTop(from, gitFn);
  if (gitFn !== undefined && (top === null || !isInside(from, top))) {
    throw new Error("cannot locate committed knowledgebase binding");
  }
  const ceiling = top ?? from;
  const explicit = revision !== undefined && revision !== "";
  const run = gitForRevision(revision, gitFn);
  for (let dir = from; ; dir = dirname(dir)) {
    if (explicit) {
      const rel = relative(ceiling, dir).split(sep).join("/");
      const path = rel === "" ? BINDING_FILE : `${rel}/${BINDING_FILE}`;
      const listed = run(ceiling, ["ls-tree", "-z", revision, "--", path]);
      if (listed.status !== 0) throw new Error("cannot locate committed knowledgebase binding");
      if (listed.stdout !== "") return dir;
    } else if (existsSync(join(dir, BINDING_FILE))) return dir;
    if (dir === ceiling || dirname(dir) === dir || relative(ceiling, dir).startsWith("..")) return from;
  }
}

/**
 * The operator's registry of knowledgebase checkouts on this machine. It lives
 * under the account's home, from the account record and not `HOME`, beside the
 * other state this package keeps outside every checkout; `AK_KB_REGISTRY`
 * names another file, which the tests use.
 */
export function registryPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.AK_KB_REGISTRY ?? join(userInfo().homedir, ".agent-kit", "kb", "registry.json");
}

/** The registry as read: null with the reason when the file is there and is not one. */
interface RegistryRead {
  registry: KbRegistry | null;
  issues: Issue[];
}

function readRegistry(file: string): RegistryRead {
  const text = readTextIfPresent(file);
  if (text === null) return { registry: { knowledgebases: {} }, issues: [] };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    return {
      registry: null,
      issues: [
        error("kb.registry-invalid", file, `Not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`),
      ],
    };
  }
  if (!validRegistry(value)) {
    return {
      registry: null,
      issues: [error("kb.registry-invalid", file, `Not a knowledgebase registry: ${describe(validRegistry)}`)],
    };
  }
  return { registry: value, issues: [] };
}

/**
 * What is wrong with `root` as the knowledgebase of the project at
 * `projectRoot`, or nothing. A knowledgebase is a git repository of its own:
 * one that is a work tree of the project's repository, or sits inside its
 * tree, would turn every publish into a write to the application repository
 * (release scenario 21).
 */
function checkRoot(root: string, projectRoot: string | null): Issue[] {
  if (!isDir(root)) {
    return [error("kb.root-missing", root, "The registered knowledgebase checkout is not a directory.")];
  }
  const real = realpathSync(root);
  if (workTreeTop(real) !== real) {
    return [
      error(
        "kb.root-not-a-repository",
        root,
        "The registered knowledgebase checkout is not the top of a git work tree. A knowledgebase is a git repository of its own; create one with `git init` and register that directory.",
      ),
    ];
  }
  if (projectRoot === null) return [];
  const project = realpathSync(projectRoot);
  const projectTop = workTreeTop(project) ?? project;
  const sameRepository = commonDir(real) !== null && commonDir(real) === commonDir(project);
  if (sameRepository || isInside(real, projectTop) || isInside(projectTop, real)) {
    return [
      error(
        "kb.root-inside-project",
        root,
        "The registered knowledgebase checkout is the project's own repository or shares a tree with it. Project knowledge is never written into the application repository (adapters/knowledgebase/CONTRACT.md §3), so every operation refuses.",
      ),
    ];
  }
  return [];
}

/** The issue of a machine with no git to run: the reason the lookup gave, and not a claim about any repository. */
export const gitUnavailable = (reason: string): Issue => error("kb.git-unavailable", BINDING_FILE, reason);

/**
 * Record where knowledgebase `id` is checked out on this machine. The
 * operator's step, run once: it writes the registry and nothing else, and
 * refuses a path that is not a git repository of its own.
 */
export function registerKnowledgebase(file: string, id: string, path: string, cwd: string): Issue[] {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) {
    return [
      error("kb.register-id", "-", `'${id}' is not a knowledgebase id: lowercase words joined by single hyphens.`),
    ];
  }
  const target = isAbsolute(path) ? path : join(cwd, path);
  const projectRoot = findKbProjectRoot(cwd);
  const rootIssues = checkRoot(target, existsSync(join(projectRoot, BINDING_FILE)) ? projectRoot : null);
  if (rootIssues.length > 0) return rootIssues;
  const loaded = readRegistry(file);
  if (loaded.registry === null) return loaded.issues;
  const next: KbRegistry = {
    knowledgebases: { ...loaded.registry.knowledgebases, [id]: { path: realpathSync(target) } },
  };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
  return [];
}

/**
 * Resolve the binding of the project at `projectRoot` to a knowledgebase this
 * machine can reach, or say which of the two ways it cannot.
 */
export function resolveKnowledgebase(
  projectRoot: string,
  registryFile: string,
  revision?: string,
  gitFn?: GitFn,
): KbResolution {
  return withoutGit(
    () => resolveBinding(projectRoot, registryFile, revision, gitFn),
    (reason) => ({ resolved: null, state: "failed", issues: [gitUnavailable(reason)] }),
  );
}

function resolveBinding(projectRoot: string, registryFile: string, revision?: string, gitFn?: GitFn): KbResolution {
  const loaded = loadKbBinding(projectRoot, revision, gitFn);
  if (loaded.binding === null) {
    const unbound = loaded.issues.every((issue) => issue.rule === "kb.unbound");
    return { resolved: null, state: unbound ? "unavailable" : "failed", issues: loaded.issues };
  }
  const binding = loaded.binding;
  const locator = binding.locator;
  const id = hasKnowledgebaseId(locator) ? locator.knowledgebase : "";
  if (binding.backend === IN_REPO) {
    // Read in place and never written, so there is no registration and no separate checkout (backends/in-repo.md, "No setup").
    const inRepo = resolveInRepo(projectRoot, binding, BINDING_FILE, gitFn);
    if (inRepo.location === null || inRepo.top === null) {
      const failed = inRepo.issues.some((issue) => issue.severity === "error");
      return { resolved: null, state: failed ? "failed" : "unavailable", issues: inRepo.issues };
    }
    return {
      resolved: { binding, knowledgebase: id, root: inRepo.top, inRepo: inRepo.location },
      state: "available",
      issues: [],
    };
  }
  const registry = readRegistry(registryFile);
  if (registry.registry === null) return { resolved: null, state: "failed", issues: registry.issues };
  const entry = registry.registry.knowledgebases[id];
  if (entry === undefined) {
    return {
      resolved: null,
      state: "unavailable",
      issues: [
        warning(
          "kb.unregistered",
          BINDING_FILE,
          `Bound to knowledgebase '${id}', which this machine has not registered (${registryFile}), so kb-read returns unavailable and kb-write refuses. ${SETUP}`,
        ),
      ],
    };
  }
  const rootIssues = checkRoot(entry.path, projectRoot);
  if (rootIssues.length > 0) return { resolved: null, state: "failed", issues: rootIssues };
  const root = realpathSync(entry.path);
  if (git(root, ["rev-parse", "--is-inside-work-tree"]).status !== 0) {
    return {
      resolved: null,
      state: "failed",
      issues: [error("kb.root-not-a-repository", entry.path, "git cannot read the registered knowledgebase checkout.")],
    };
  }
  return { resolved: { binding, knowledgebase: id, root }, state: "available", issues: [] };
}
