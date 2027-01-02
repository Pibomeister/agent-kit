/**
 * The intake of a Firstmate closeout's evidence bundle, version 1
 * (`skills/compound/references/evidence-bundle.md`, "Evidence bundle intake";
 * adapters/knowledgebase/CONTRACT.md, "Bindings: how a project folder reaches
 * its knowledgebase").
 *
 * A closeout is a program with no model behind it, so what it can run is a
 * command. `ak kb bundle-intake` is that command and `checkBundle` is its one
 * set of checks: the later judgment run repeats them through the same command
 * before it judges. The intake decides nothing about the lesson. It refuses a
 * bundle that fails a check, answers `no-lesson` for a bundle that offers no
 * candidate, and otherwise leaves one pending record beside the bundle for a
 * run that an existing start route began (ruling
 * `entrypoint-phase-operation-split`).
 *
 * It reads the bundle, its cited JSON files and, for a reference that
 * names a published artifact, the knowledgebase's committed run records.
 * Only the pending name is a handoff. An interruption can leave scratch
 * or staging files beside it.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  linkSync,
  lstatSync,
  unlinkSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";

import commonSchema from "../../schemas/common.schema.json" with { type: "json" };
import { isInside } from "../util/fs.ts";
import { artifactHash, canonicalJson } from "../util/hash.ts";
import type { ResolvedKb } from "./binding.ts";
import { commonDir, git, listWorktrees, rethrowGitUnavailable, workTreeTop } from "./git.ts";

/** The checks a refusal names, in the order they run. The first that fails ends the run. */
export const BUNDLE_CHECKS = [
  "bundle-sha256",
  "canonical-form",
  "bundle-version",
  "bundle-shape",
  "task-id",
  "task-home",
  "launch-generation",
  "landed-result",
  "cited-hash",
  "exclusions",
] as const;
export type BundleCheck = (typeof BUNDLE_CHECKS)[number];

/** The pending record's file name. It sits beside the bundle file. */
export const PENDING_FILE = "compound-pending.json";

/** Every exclusion a bundle declares. Each one is present and `true`. */
const EXCLUSION_FLAGS = ["transcripts", "prompts", "credentials", "raw_command_lines", "profile_contents"] as const;

/** The schemas an occurrence may name: the list in `schemas/lesson.schema.json`, `trigger.occurrence`. */
const OCCURRENCE_SCHEMAS = ["finding", "verification", "review", "event", "ticket"] as const;

const COMMON = "https://agent-kit.local/schemas/common.schema.json#/$defs";
/** One part of a record ref: the artifact-id pattern of `schemas/common.schema.json`, less its anchors. */
const ID = commonSchema.$defs.artifact_id.pattern.slice(1, -1);

/**
 * One reference: the cited artifact's id, schema and content hash, and the
 * knowledgebase record ref it was published under, or `null` when it travels
 * beside the bundle. `kb_ref` is always present.
 */
const BUNDLE_REFERENCE = {
  type: "object",
  additionalProperties: false,
  required: ["id", "schema", "hash", "kb_ref"],
  properties: {
    id: { $ref: `${COMMON}/artifact_id` },
    schema: { $ref: `${COMMON}/schema_id` },
    hash: { $ref: `${COMMON}/hash` },
    kb_ref: { type: ["string", "null"], pattern: `^run:${ID}/${ID}/${ID}$` },
  },
} as const;

/** A list of references that all name one schema. */
function references(schema: string) {
  return {
    type: "array",
    items: { allOf: [BUNDLE_REFERENCE, { type: "object", properties: { schema: { const: schema } } }] },
  };
}

const HEAD = { type: "string", pattern: "^[0-9a-f]{40}$" } as const;

/**
 * Evidence bundle v1, less three members that a check of their own names. The
 * frame admits `bundle_version`, `landing.proof_result` and `exclusions` with
 * any value, absent included, so that a wrong one is refused as
 * `bundle-version`, `landed-result` or `exclusions` and never as
 * `bundle-shape`. `VERSION_ONE`, `LANDED` and `EXCLUDES_ALL` hold their values.
 */
export const EVIDENCE_BUNDLE_V1 = {
  type: "object",
  additionalProperties: false,
  required: ["task", "landing", "work", "candidate"],
  properties: {
    bundle_version: {},
    task: {
      type: "object",
      additionalProperties: false,
      required: ["id", "home", "launch_generation"],
      properties: {
        id: { $ref: `${COMMON}/kebab_id` },
        home: { $ref: `${COMMON}/nonempty_string` },
        launch_generation: { $ref: `${COMMON}/nonempty_string` },
      },
    },
    landing: {
      type: "object",
      additionalProperties: false,
      required: ["repo", "base_ref", "observed_head", "landed_head", "proof_method"],
      properties: {
        repo: { type: "string", pattern: "^[^/\\s]+/[^/\\s]+$" },
        base_ref: { $ref: `${COMMON}/nonempty_string` },
        observed_head: HEAD,
        landed_head: HEAD,
        proof_method: { enum: ["merged-pr-ancestry", "merged-pr-patch-equivalence", "merged-pr-tree-equality"] },
        proof_result: {},
      },
    },
    work: {
      type: "object",
      additionalProperties: false,
      required: ["ticket_refs", "finding_refs", "verification_refs"],
      properties: {
        ticket_refs: references("ticket"),
        finding_refs: references("finding"),
        verification_refs: references("verification"),
      },
    },
    candidate: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["statement", "trigger_kind", "occurrence"],
          properties: {
            statement: { $ref: `${COMMON}/nonempty_string` },
            trigger_kind: { enum: ["failure", "correction", "surprising-review-result"] },
            occurrence: {
              allOf: [BUNDLE_REFERENCE, { type: "object", properties: { schema: { enum: OCCURRENCE_SCHEMAS } } }],
            },
          },
        },
      ],
    },
    exclusions: {},
  },
} as const;

const VERSION_ONE = {
  type: "object",
  required: ["bundle_version"],
  properties: { bundle_version: { const: "1" } },
};
const LANDED = {
  type: "object",
  properties: {
    landing: { type: "object", required: ["proof_result"], properties: { proof_result: { const: "landed" } } },
  },
};
const EXCLUDES_ALL = {
  type: "object",
  required: ["exclusions"],
  properties: {
    exclusions: {
      type: "object",
      additionalProperties: false,
      required: EXCLUSION_FLAGS,
      properties: Object.fromEntries(EXCLUSION_FLAGS.map((flag) => [flag, { const: true }])),
    },
  },
};

export interface BundleRef {
  id: string;
  schema: string;
  hash: string;
  kb_ref: string | null;
}

export interface BundleTask {
  id: string;
  home: string;
  launch_generation: string;
}

interface BundleCandidate {
  statement: string;
  trigger_kind: string;
  occurrence: BundleRef;
}

/** A bundle as the checks read it. The members `EVIDENCE_BUNDLE_V1` leaves open are not on it. */
export interface EvidenceBundle {
  task: BundleTask;
  landing: { repo: string; base_ref: string; observed_head: string; landed_head: string; proof_method: string };
  work: { ticket_refs: BundleRef[]; finding_refs: BundleRef[]; verification_refs: BundleRef[] };
  candidate: BundleCandidate | null;
}

/** What the closeout passes: the bundle file, its sha256 and the closeout's own record of the task. */
export interface BundleHandoff {
  /** The bundle file, by absolute path. */
  path: string;
  /** 64 lowercase hex digits. */
  sha256: string;
  task: BundleTask;
}

/** Reaches the knowledgebase a published reference resolves in, or `null` when none can be read. */
type KbLocator = () => ResolvedKb | null;

interface BoundHandoff extends BundleHandoff {
  checkDirectory(): void;
}

type BundleVerdict = { check: BundleCheck } | { check: null; bundle: EvidenceBundle; handoff: BoundHandoff };

interface IntakeOutcome {
  result: "queued" | "no-lesson" | "refused";
  reason: string;
}

const ajv = new Ajv2020({ strict: false });
ajv.addSchema(commonSchema);
const hasVersionOne = ajv.compile(VERSION_ONE);
const isBundle = ajv.compile<EvidenceBundle>(EVIDENCE_BUNDLE_V1);
const isLanded = ajv.compile(LANDED);
const excludesAll = ajv.compile(EXCLUDES_ALL);
const isArtifact = ajv.compile<{ id: string; schema: string }>({
  type: "object",
  required: ["id", "schema"],
  properties: { id: { type: "string" }, schema: { type: "string" } },
});

/** Every reference the bundle carries: its work lists, then the candidate's occurrence. */
function bundleReferences(bundle: EvidenceBundle): BundleRef[] {
  const { ticket_refs, finding_refs, verification_refs } = bundle.work;
  const cited = [...ticket_refs, ...finding_refs, ...verification_refs];
  return bundle.candidate === null ? cited : [...cited, bundle.candidate.occurrence];
}

function readRegular(handoff: BoundHandoff, path: string, maxLinks = 1): Buffer {
  handoff.checkDirectory();
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink > maxLinks) throw new Error("expected a regular handoff file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    handoff.checkDirectory();
    const bytes = readFileSync(fd);
    handoff.checkDirectory();
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/** A row of the run records: its artifact is an object that says what it is. Any other row is no record. */
const isStored = ajv.compile<{ record: { ref: string }; artifact: { id: string; schema: string } }>({
  type: "object",
  required: ["record", "artifact"],
  properties: {
    artifact: {
      type: "object",
      required: ["id", "schema"],
      properties: { id: { type: "string" }, schema: { type: "string" } },
    },
    record: {
      type: "object",
      required: ["ref", "content_hash", "idempotency_key", "links"],
      properties: {
        ref: { type: "string" },
        content_hash: { type: "string" },
        idempotency_key: { type: "string" },
        links: { type: "array", items: { type: "string" } },
      },
    },
  },
});

/**
 * The committed artifacts by whole record ref. As in the knowledgebase backend,
 * the last record for a ref is the one that counts, and a malformed row is
 * passed over, so it never hides a valid record before or after it.
 */
function committedRecords(kb: ResolvedKb | null): Map<string, unknown> {
  const records = new Map<string, unknown>();
  if (kb === null) return records;
  const revision = kb.inRepo?.revision ?? "HEAD";
  const file = git(kb.root, ["show", `${revision}:projects/${kb.binding.project}/runs/artifacts.jsonl`]);
  if (file.status !== 0) return records;
  for (const line of file.stdout.split("\n")) {
    if (!line) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isStored(value)) continue;
    const { record, artifact } = value;
    if (record.ref.endsWith(`/${artifact.schema}/${artifact.id}`)) records.set(record.ref, artifact);
  }
  return records;
}

function everyCitedResolves(bundle: EvidenceBundle, handoff: BoundHandoff, knowledgebase: KbLocator): boolean {
  let records: Map<string, unknown> | undefined;
  try {
    for (const ref of bundleReferences(bundle)) {
      let doc: unknown;
      if (ref.kb_ref === null) {
        const name = `${ref.id}.json`;
        if (name.toLowerCase() === PENDING_FILE || (process.platform === "win32" && name.includes(":"))) return false;
        doc = JSON.parse(readRegular(handoff, join(dirname(handoff.path), name)).toString("utf8"));
      } else {
        records ??= committedRecords(knowledgebase());
        handoff.checkDirectory();
        doc = records.get(ref.kb_ref);
      }
      if (!isArtifact(doc) || doc.id !== ref.id || doc.schema !== ref.schema || artifactHash(doc) !== ref.hash)
        return false;
    }
    return true;
  } catch (cause) {
    rethrowGitUnavailable(cause);
    return false;
  }
}

/**
 * Run every check on one handed-over bundle, in the order of `BUNDLE_CHECKS`,
 * and name the first that fails. Nothing is written and nothing is repaired:
 * a bundle is what its bytes say or it is refused.
 */
export function checkBundle(given: BundleHandoff, knowledgebase: KbLocator): BundleVerdict {
  let bytes: Buffer;
  let handoff: BoundHandoff;
  try {
    const dir = realpathSync.native(dirname(given.path));
    const { dev, ino } = lstatSync(dir, { bigint: true });
    handoff = {
      ...given,
      path: join(dir, basename(given.path)),
      checkDirectory() {
        const current = lstatSync(dir, { bigint: true });
        if (!current.isDirectory() || current.dev !== dev || current.ino !== ino || realpathSync.native(dir) !== dir)
          throw new Error("handoff directory changed");
      },
    };
    bytes = readRegular(handoff, handoff.path);
  } catch {
    return { check: "bundle-sha256" };
  }
  if (createHash("sha256").update(bytes).digest("hex") !== handoff.sha256) return { check: "bundle-sha256" };
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
    if (!Buffer.from(canonicalJson(value), "utf8").equals(bytes)) return { check: "canonical-form" };
  } catch {
    return { check: "canonical-form" };
  }
  if (!hasVersionOne(value)) return { check: "bundle-version" };
  if (!isBundle(value)) return { check: "bundle-shape" };
  // A record ref that names another artifact is a malformed reference, whatever the knowledgebase holds.
  for (const reference of bundleReferences(value)) {
    if (reference.kb_ref !== null && !reference.kb_ref.endsWith(`/${reference.schema}/${reference.id}`)) {
      return { check: "bundle-shape" };
    }
  }
  if (value.task.id !== handoff.task.id) return { check: "task-id" };
  if (value.task.home !== handoff.task.home) return { check: "task-home" };
  if (value.task.launch_generation !== handoff.task.launch_generation) return { check: "launch-generation" };
  if (!isLanded(value)) return { check: "landed-result" };
  if (!everyCitedResolves(value, handoff, knowledgebase)) return { check: "cited-hash" };
  if (!excludesAll(value)) return { check: "exclusions" };
  return { check: null, bundle: value, handoff };
}

/** Where the pending record of a handed-over bundle is kept: beside the bundle file. */
export function pendingFile(given: BundleHandoff): string {
  return join(dirname(given.path), PENDING_FILE);
}

/**
 * The pending record, `compound-pending-record-v1`: a pointer to the bundle
 * and the task it belongs to, in canonical form. It holds no candidate text
 * and no judgment, so the bundle stays the only evidence.
 */
function pendingRecord(given: BundleHandoff): string {
  const { id, home, launch_generation } = given.task;
  return canonicalJson({
    pending_version: "1",
    bundle_file: basename(given.path),
    bundle_sha256: given.sha256,
    task: { id, home, launch_generation },
  });
}

function nearestGitMarkerRoot(dir: string): string | null {
  for (let top = realpathSync.native(dir); ; top = dirname(top)) {
    if (lstatSync(join(top, ".git"), { throwIfNoEntry: false }) !== undefined) return top;
    if (top === dirname(top)) return null;
  }
}

function insideProject(handoff: BoundHandoff, project: string): boolean {
  try {
    handoff.checkDirectory();
    const destination = dirname(handoff.path);
    const listed = listWorktrees(project);
    if (listed.status !== 0) {
      return (
        nearestGitMarkerRoot(project) !== null ||
        listed.status !== 128 ||
        !listed.stderr.startsWith("fatal: not a git repository (or any ")
      );
    }
    if (!listed.stdout.startsWith("worktree ")) return true;
    const repository = commonDir(project);
    if (repository === null) return true;
    const roots = [project, repository];
    const worktrees = join(repository, "worktrees");
    if (lstatSync(worktrees, { throwIfNoEntry: false }) !== undefined) {
      for (const entry of readdirSync(worktrees, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const admin = join(worktrees, entry.name);
        if (lstatSync(join(admin, "gitdir"), { throwIfNoEntry: false })?.isFile()) roots.push(admin);
      }
    }
    for (const dir of roots) {
      const top = workTreeTop(dir);
      if (top !== null && isInside(destination, top)) return true;
    }
    for (let root = nearestGitMarkerRoot(destination); root !== null; root = nearestGitMarkerRoot(dirname(root))) {
      const enclosing = commonDir(root);
      if (enclosing === null) return true;
      if (enclosing === repository) {
        const bare = git(root, ["rev-parse", "--is-bare-repository"]);
        if (bare.status !== 0) return true;
        if (bare.stdout.trim() !== "true") {
          const top = workTreeTop(root);
          if (top === null || isInside(destination, top)) return true;
        }
      }
      if (root === dirname(root)) break;
    }
    return false;
  } catch (cause) {
    rethrowGitUnavailable(cause);
    return true;
  }
}

// The inode names the one staging link a retry may encounter after publication.
// No directory search or replacement of an existing handoff file is needed.
function stagingLink(file: string, ino: bigint): string {
  return `${file}.${ino}.stage`;
}

// A concurrent retry can finish the unlink before the publisher does.
function removeStage(handoff: BoundHandoff, stage: string): void {
  handoff.checkDirectory();
  try {
    unlinkSync(stage);
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) throw cause;
  }
}

function checkExisting(handoff: BoundHandoff, file: string, record: string): void {
  handoff.checkDirectory();
  const info = lstatSync(file, { bigint: true });
  if (info.isFile() && info.nlink === 2n) {
    const stage = stagingLink(file, info.ino);
    const other = lstatSync(stage, { bigint: true, throwIfNoEntry: false });
    if (other?.isFile() && other.dev === info.dev && other.ino === info.ino) {
      if (!readRegular(handoff, file, 2).equals(Buffer.from(record))) throw new Error("conflicting staged record");
      removeStage(handoff, stage);
    }
  }
  if (!readRegular(handoff, file).equals(Buffer.from(record))) throw new Error("conflicting pending record");
}

function queue(handoff: BoundHandoff, file: string): void {
  const record = pendingRecord(handoff);
  handoff.checkDirectory();
  if (lstatSync(file, { throwIfNoEntry: false }) !== undefined) return checkExisting(handoff, file, record);

  // A kill during the write can strand scratch bytes, never the pending name.
  const scratch = `${file}.${randomUUID()}.tmp`;
  handoff.checkDirectory();
  const fd = openSync(scratch, "wx");
  let stage: string;
  try {
    try {
      handoff.checkDirectory();
      writeFileSync(fd, record);
    } finally {
      closeSync(fd);
    }
    stage = stagingLink(file, lstatSync(scratch, { bigint: true }).ino);
    handoff.checkDirectory();
    linkSync(scratch, stage);
  } finally {
    handoff.checkDirectory();
    unlinkSync(scratch);
  }
  try {
    // Publish complete bytes atomically, without clobbering a competing writer.
    handoff.checkDirectory();
    linkSync(stage, file);
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST")) throw cause;
    checkExisting(handoff, file, record);
  } finally {
    removeStage(handoff, stage);
  }
}

const RESULT_LINE_BREAKS = /[\r\n\u2028\u2029]+/g;

/** Check one handed-over bundle and queue it. `project` is the directory the command is pointed at. */
export function intakeBundle(given: BundleHandoff, project: string, knowledgebase: KbLocator): IntakeOutcome {
  const verdict = checkBundle(given, knowledgebase);
  if (verdict.check !== null) return { result: "refused", reason: verdict.check };
  if (verdict.bundle.candidate === null) {
    return { result: "no-lesson", reason: "no trigger: the bundle offers no candidate" };
  }
  const file = pendingFile(verdict.handoff);
  if (file.search(RESULT_LINE_BREAKS) !== -1 || insideProject(verdict.handoff, project)) {
    return { result: "refused", reason: "bundle-location" };
  }
  try {
    queue(verdict.handoff, file);
    verdict.handoff.checkDirectory();
  } catch {
    return { result: "refused", reason: "pending-record" };
  }
  return { result: "queued", reason: `pending record at ${file}` };
}

/** The one line a closeout records: `compound-capture-result-v1`. */
export function resultLine(outcome: IntakeOutcome): string {
  return `compound result=${outcome.result} reason=${outcome.reason.replace(RESULT_LINE_BREAKS, " ")}`;
}
