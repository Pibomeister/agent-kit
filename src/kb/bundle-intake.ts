/**
 * The intake of a Firstmate closeout's evidence bundle, version 1
 * (`skills/compound/SKILL.md`, "Evidence bundle intake";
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
 * It reads the bundle, the JSON files beside it and, for a reference that
 * names a published artifact, the knowledgebase's committed run records. It
 * writes the pending record and nothing else.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";

import commonSchema from "../../schemas/common.schema.json" with { type: "json" };
import { artifactHash, canonicalJson } from "../util/hash.ts";
import type { ResolvedKb } from "./binding.ts";
import { lookupCommittedArtifact } from "./local-git.ts";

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
export const EXCLUSION_FLAGS = [
  "transcripts",
  "prompts",
  "credentials",
  "raw_command_lines",
  "profile_contents",
] as const;

/** The schemas an occurrence may name: the list in `schemas/lesson.schema.json`, `trigger.occurrence`. */
export const OCCURRENCE_SCHEMAS = ["finding", "verification", "review", "event", "ticket"] as const;

const COMMON = "https://agent-kit.local/schemas/common.schema.json#/$defs";
/** One part of a record ref: the artifact-id pattern of `schemas/common.schema.json`, less its anchors. */
const ID = commonSchema.$defs.artifact_id.pattern.slice(1, -1);

/**
 * One reference: the cited artifact's id, schema and content hash, and the
 * knowledgebase record ref it was published under, or `null` when it travels
 * beside the bundle. `kb_ref` is always present.
 */
export const BUNDLE_REFERENCE = {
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

export interface BundleCandidate {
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
export type KbLocator = () => ResolvedKb | null;

export type BundleVerdict = { check: BundleCheck } | { check: null; bundle: EvidenceBundle };

export interface IntakeOutcome {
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
export function bundleReferences(bundle: EvidenceBundle): BundleRef[] {
  const { ticket_refs, finding_refs, verification_refs } = bundle.work;
  const cited = [...ticket_refs, ...finding_refs, ...verification_refs];
  return bundle.candidate === null ? cited : [...cited, bundle.candidate.occurrence];
}

/** The run a published reference names, or `null` when its record ref names another schema or id. */
function publishedRun(reference: BundleRef, recordRef: string): string | null {
  const [run, schema, id] = recordRef.slice("run:".length).split("/");
  return run !== undefined && schema === reference.schema && id === reference.id ? run : null;
}

/** The artifacts that travel beside the bundle: every JSON file in its directory that carries an id and a schema. */
function travellingArtifacts(dir: string): Array<{ id: string; schema: string }> {
  const found = [];
  for (const name of readdirSync(dir).toSorted()) {
    if (!name.endsWith(".json")) continue;
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch {
      continue;
    }
    if (isArtifact(value)) found.push(value);
  }
  return found;
}

/**
 * Whether a published reference resolves: a committed run artifact with its
 * id, schema and hash. The lookup matches the artifact, not its record ref, so
 * the run is held only to the artifact's own `run_id`, where it carries one.
 */
function resolvesPublished(reference: BundleRef, run: string, kb: ResolvedKb | null): boolean {
  if (kb === null) return false;
  const looked = lookupCommittedArtifact(kb, reference.id, { schema: reference.schema, hash: reference.hash });
  if (looked.status !== "found") return false;
  const own = looked.artifact.run_id;
  return own === undefined || own === null || own === run;
}

function everyCitedResolves(bundle: EvidenceBundle, dir: string, knowledgebase: KbLocator): boolean {
  let beside: Array<{ id: string; schema: string }> | undefined;
  let kb: ResolvedKb | null | undefined;
  for (const reference of bundleReferences(bundle)) {
    if (reference.kb_ref === null) {
      beside ??= travellingArtifacts(dir);
      const resolved = beside.some(
        (doc) => doc.id === reference.id && doc.schema === reference.schema && artifactHash(doc) === reference.hash,
      );
      if (!resolved) return false;
      continue;
    }
    const run = publishedRun(reference, reference.kb_ref);
    if (run === null) return false;
    if (kb === undefined) kb = knowledgebase();
    if (!resolvesPublished(reference, run, kb)) return false;
  }
  return true;
}

/**
 * Run every check on one handed-over bundle, in the order of `BUNDLE_CHECKS`,
 * and name the first that fails. Nothing is written and nothing is repaired:
 * a bundle is what its bytes say or it is refused.
 */
export function checkBundle(given: BundleHandoff, knowledgebase: KbLocator): BundleVerdict {
  let bytes: Buffer;
  try {
    bytes = readFileSync(given.path);
  } catch {
    return { check: "bundle-sha256" };
  }
  if (createHash("sha256").update(bytes).digest("hex") !== given.sha256) return { check: "bundle-sha256" };
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { check: "canonical-form" };
  }
  if (!Buffer.from(canonicalJson(value), "utf8").equals(bytes)) return { check: "canonical-form" };
  if (!hasVersionOne(value)) return { check: "bundle-version" };
  if (!isBundle(value)) return { check: "bundle-shape" };
  // A record ref that names another artifact is a malformed reference, whatever the knowledgebase holds.
  for (const reference of bundleReferences(value)) {
    if (reference.kb_ref !== null && publishedRun(reference, reference.kb_ref) === null) {
      return { check: "bundle-shape" };
    }
  }
  if (value.task.id !== given.task.id) return { check: "task-id" };
  if (value.task.home !== given.task.home) return { check: "task-home" };
  if (value.task.launch_generation !== given.task.launch_generation) return { check: "launch-generation" };
  if (!isLanded(value)) return { check: "landed-result" };
  if (!everyCitedResolves(value, dirname(given.path), knowledgebase)) return { check: "cited-hash" };
  if (!excludesAll(value)) return { check: "exclusions" };
  return { check: null, bundle: value };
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
export function pendingRecord(given: BundleHandoff): string {
  const { id, home, launch_generation } = given.task;
  return canonicalJson({
    pending_version: "1",
    bundle_file: basename(given.path),
    bundle_sha256: given.sha256,
    task: { id, home, launch_generation },
  });
}

/**
 * The deterministic intake. A refused bundle and a bundle with no candidate
 * write nothing. A bundle that passes and offers a candidate gets its pending
 * record, the same bytes on every run, and waits for a judgment run. The one
 * write only creates the file, so it never replaces other bytes and never
 * writes through a link. Where that name already holds anything but this
 * record's bytes, read through a link when it is one, it stays: another
 * bundle's record, a bundle file that carries the record's name, a link that
 * leads nowhere. The intake then throws, which its caller reports as no result.
 */
export function intakeBundle(given: BundleHandoff, knowledgebase: KbLocator): IntakeOutcome {
  const verdict = checkBundle(given, knowledgebase);
  if (verdict.check !== null) return { result: "refused", reason: verdict.check };
  if (verdict.bundle.candidate === null) {
    return { result: "no-lesson", reason: "no trigger: the bundle offers no candidate" };
  }
  const file = pendingFile(given);
  const record = pendingRecord(given);
  try {
    writeFileSync(file, record, { flag: "wx" });
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST")) throw cause;
    if (!readFileSync(file).equals(Buffer.from(record, "utf8"))) {
      throw new Error(`${file} holds other bytes and is not replaced: one directory queues one bundle`, { cause });
    }
  }
  return { result: "queued", reason: `pending record at ${file}` };
}

/** The one line a closeout records: `compound-capture-result-v1`. */
export function resultLine(outcome: IntakeOutcome): string {
  return `compound result=${outcome.result} reason=${outcome.reason}`;
}
