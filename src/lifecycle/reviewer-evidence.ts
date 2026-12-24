import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ArtifactRef, DecisionRecord, Snapshot } from "./gate.ts";
import type { Row } from "../review/types.ts";

interface ReviewReason {
  code: string;
  detail: string;
}

interface ReviewArtifact {
  id: string;
  kind: string;
  sha256: string;
  size?: number;
  file?: string;
  unavailable?: string;
}

interface BaselineObservation {
  revision: string;
  status: string;
  exit_status: number;
  reason?: string;
}
interface ReviewExecution {
  baseline?: BaselineObservation;
  id: string;
  receipt: string;
  check?: string;
  supports: string[];
  state: "admitted" | "observed" | "unavailable";
  status?: string;
  exit_status?: number;
  reason?: string;
  provenance?: string;
  artifacts: string[];
}

interface ReviewSummary {
  outcome: string;
  source?: Snapshot;
  installation?: { entrypoint: string; sha256: string; artifact?: string };
  reasons: ReviewReason[];
  criteria: { id: string; text: string }[];
  executions: ReviewExecution[];
  artifacts: ReviewArtifact[];
  limitations: string[];
  policy_binding?: string;
  obligations?: ReviewerContext["obligations"];
  observations?: ReviewerContext["observations"];
  review_ledger?: { closures: { finding: string; basis: NonNullable<Row["closure_basis"]> }[] };
  formal_pilot?: {
    binding: "unbound";
    verification: "unverified";
    bounded_model: { scope: "bounded model only"; reported_complete: boolean; model_only_cases: readonly string[] };
    fixture_correspondence?: { reported_match: boolean };
  };
  evidence_changes?: {
    stale_attempts: NonNullable<ReviewerContext["staleAttempts"]>;
    refused_references: { receipt: string; code: string; detail: string }[];
  };
}

const htmlText = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

const markdownText = (value: string): string =>
  htmlText(value.replaceAll(/[\r\n]+/g, " ")).replaceAll(/[\\\x60*_[\]()!#|]/g, "\\$&");

export function renderReviewerEvidence(bundle: ReviewSummary) {
  const sections = [
    {
      heading: "Supplied bounded model",
      lines:
        bundle.formal_pilot === undefined
          ? []
          : [
              "Unbound caller record. Claims are unverified.",
              `The caller reports a ${bundle.formal_pilot.bounded_model.reported_complete ? "complete" : "partial"} checker run.`,
              `Model-only cases include ${bundle.formal_pilot.bounded_model.model_only_cases.join(" and ")}.`,
            ],
    },
    {
      heading: "Reported product fixture correspondence",
      lines:
        bundle.formal_pilot === undefined
          ? []
          : [
              bundle.formal_pilot.fixture_correspondence === undefined
                ? "Caller supplied no fixture match claim."
                : bundle.formal_pilot.fixture_correspondence.reported_match
                  ? "Caller reports that the mapped fixtures matched the model."
                  : "Caller reports differences between mapped fixtures and the model.",
            ],
    },
    {
      heading: "Subject",
      lines: [
        ...(bundle.source === undefined
          ? []
          : [`Revision ${bundle.source.revision}`, `Working tree ${bundle.source.diff_hash}`]),
        ...(bundle.installation === undefined
          ? []
          : [`Gate ${bundle.installation.entrypoint} ${bundle.installation.sha256}`]),
      ],
    },
    { heading: "Decision reasons", lines: bundle.reasons.map(({ code, detail }) => `${code} — ${detail}`) },
    { heading: "Criteria", lines: bundle.criteria.map(({ id, text }) => `${id} — ${text}`) },
    {
      heading: "Executions",
      lines: bundle.executions.map((entry) =>
        [
          entry.check ?? entry.receipt,
          entry.supports.join(", "),
          entry.state,
          entry.status,
          entry.exit_status === undefined ? undefined : `exit ${entry.exit_status}`,
          entry.provenance,
          entry.reason,
          entry.baseline === undefined
            ? undefined
            : `observed baseline ${entry.baseline.revision}: ${entry.baseline.status === "passed" ? "expected baseline failure established" : entry.baseline.status} (exit ${entry.baseline.exit_status})${entry.baseline.reason === undefined ? "" : ` - ${entry.baseline.reason}`}`,
        ]
          .filter(Boolean)
          .join(" — "),
      ),
    },
    {
      heading: "Frozen obligations",
      lines: (bundle.obligations ?? []).map(({ id, criteria, definition, required_results, regression }) =>
        [
          id,
          criteria.join(", "),
          definition,
          bundle.policy_binding,
          required_results.join(", "),
          regression === undefined
            ? undefined
            : `baseline ${regression.baseline}, candidate ${bundle.source?.revision}; expected baseline failure ${regression.reproduction}`,
        ]
          .filter(Boolean)
          .join(" — "),
      ),
    },
    {
      heading: "Observe mode",
      lines: (bundle.observations ?? []).map(
        ({ check, receipt, refusal }) =>
          `${check}${receipt === undefined ? "" : ` (${receipt})`} — ${refusal ?? "would admit"}`,
      ),
    },
    { heading: "Limitations", lines: bundle.limitations },
    {
      heading: "Evidence changes",
      lines: [
        ...(bundle.evidence_changes?.stale_attempts ?? []).map(
          ({ revision, receipts }) => `Stale snapshot ${revision} — ${receipts.map(({ id }) => id).join(", ")}`,
        ),
        ...(bundle.evidence_changes?.refused_references ?? []).map(({ receipt, code }) => `${receipt} — ${code}`),
      ],
    },
    {
      heading: "Review ledger closure",
      lines: (bundle.review_ledger?.closures ?? []).map(({ finding, basis }) => {
        const citation =
          basis.kind === "authorized-exception"
            ? `${basis.order} — ${basis.reason}`
            : basis.kind === "source-rule"
              ? [basis.rule, ...basis.seats.map(({ evidence }) => evidence.ref)].filter(Boolean).join(", ")
              : basis.evidence.ref;
        return `${finding} — ${basis.kind} — ${basis.head} — ${citation}`;
      }),
    },
  ];
  const html =
    [
      '<!doctype html><html lang="en"><meta charset="utf-8">',
      "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">",
      '<meta name="viewport" content="width=device-width,initial-scale=1">',
      "<title>AgentKit ship evidence</title>",
      "<style>body{font:1rem/1.55 system-ui;max-width:52rem;margin:3rem auto;padding:0 1.2rem}li{overflow-wrap:anywhere}h2{margin-top:1.7em}</style>",
      `<h1>AgentKit ship evidence — ${htmlText(bundle.outcome)}</h1><p><a href="evidence.json" download>Machine-readable evidence</a></p>`,
      ...sections
        .values()
        .filter(({ lines }) => lines.length > 0)
        .map(
          ({ heading, lines }) =>
            `<h2>${heading}</h2><ul>${lines.map((line) => `<li>${htmlText(line)}</li>`).join("")}</ul>`,
        ),
      "<h2>Artifacts</h2><ul>",
      ...bundle.artifacts.map(({ file, id, unavailable }) =>
        file === undefined || !/^artifacts\/[a-z0-9-]+\.[a-z0-9]+$/.test(file)
          ? `<li>${htmlText(id)} — ${htmlText(unavailable ?? "unavailable")}</li>`
          : `<li><a download href="${htmlText(file)}">${htmlText(id)}</a></li>`,
      ),
      "</ul></html>",
    ].join("\n") + "\n";
  const markdown = [
    `# AgentKit ship evidence — ${markdownText(bundle.outcome)}`,
    "",
    "[Machine-readable evidence](evidence.json)",
    ...sections
      .filter(({ lines }) => lines.length > 0)
      .flatMap(({ heading, lines }) => ["", `## ${heading}`, "", ...lines.map((line) => `- ${markdownText(line)}`)]),
    "",
    "[Open reviewer report](index.html)",
    "",
  ].join("\n");
  return { html, markdown };
}

interface ReceiptObservation {
  baseline?: BaselineObservation;
  check?: string;
  supports: string[];
  status?: string;
  exit_status?: number;
  reason?: string;
  provenance?: string;
  subject?: Pick<Snapshot, "revision" | "diff_hash">;
  artifacts: { kind: string; digest: string; extension?: string }[];
  attestation?: { digest: string; bytes: Buffer };
}

export interface ReviewerContext {
  criteria: ReviewSummary["criteria"];
  ticket?: { id: string; hash: string };
  baseline?: string;
  policyBinding?: string;
  obligations?: {
    id: string;
    definition: string;
    criteria: string[];
    required_results: string[];
    regression?: { baseline: string; reproduction: string; setup: string; neighbor: string };
  }[];
  observations?: { check: string; receipt?: string; refusal?: string }[];
  staleAttempts?: { revision: string; diff_hash: string; receipts: ArtifactRef[] }[];
}

export interface ReviewerEvidenceInput extends ReviewerContext {
  decision: DecisionRecord;
  readArtifact: (digest: string) => Buffer | undefined;
  describeReceipt: (ref: ArtifactRef) => ReceiptObservation | undefined;
  entrypoint?: string;
  formalPilot?: { bytes: Buffer; completed: boolean; implementationMatches?: boolean };
  reviewLedger?: {
    sha256: string;
    bytes: Buffer;
    closures: { finding: string; basis: NonNullable<Row["closure_basis"]> }[];
  };
}

const digest = (bytes: Buffer): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const EXTENSIONS = new Map([
  ["ticket", "json"],
  ["review-ledger", "jsonl"],
  ["formal-pilot", "json"],
  ["receipt", "json"],
  ["result", "json"],
  ["baseline-result", "json"],
  ["runner-attestation", "json"],
  ["log", "log"],
  ["gate-entrypoint", "mjs"],
]);

export function writeReviewerEvidence(directory: string, input: ReviewerEvidenceInput): void {
  const { decision } = input;
  const artifacts = new Map<string, ReviewArtifact>();
  const files = new Map<string, Buffer>();
  function addArtifact(kind: string, expected: string, bytes: Buffer | undefined, extension?: string): string {
    const safeKind = /^[a-z][a-z0-9-]{0,47}$/.test(kind) ? kind : "artifact";
    const hash = /^sha256:[a-f0-9]{64}$/.test(expected) ? expected : digest(Buffer.from(expected));
    const id = `${safeKind}-${hash.slice(7)}`;
    if (artifacts.has(id)) return id;
    if (bytes === undefined || digest(bytes) !== expected) {
      artifacts.set(id, { id, kind: safeKind, sha256: hash, unavailable: "missing or digest mismatch" });
    } else {
      const suffix =
        extension !== undefined && /^(json|jsonl|xml|txt|log|png|jpe?g|webp|zip|har|tla|lean)$/.test(extension)
          ? extension
          : (EXTENSIONS.get(safeKind) ?? "bin");
      const file = `artifacts/${id}.${suffix}`;
      files.set(file, bytes);
      artifacts.set(id, { id, kind: safeKind, sha256: hash, size: bytes.length, file });
    }
    return id;
  }
  const executions: ReviewExecution[] = [];
  for (const ref of decision.inputs.evidence) {
    const receipt = input.describeReceipt(ref);
    const subject = receipt?.subject;
    const receiptBytes = input.readArtifact(ref.hash);
    const receiptArtifact = addArtifact("receipt", ref.hash, receiptBytes);
    const id = `execution-${receiptArtifact}`;
    if (
      receipt === undefined ||
      receiptBytes === undefined ||
      digest(receiptBytes) !== ref.hash ||
      subject?.revision !== decision.head.revision ||
      subject.diff_hash !== decision.head.diff_hash
    ) {
      executions.push({
        id,
        receipt: ref.id,
        supports: [],
        state: "unavailable",
        reason: "receipt unavailable or bound to another subject",
        artifacts: [receiptArtifact],
      });
      continue;
    }
    const executionArtifacts = [
      receiptArtifact,
      ...receipt.artifacts.map(({ kind, digest: hash, extension }) =>
        addArtifact(kind, hash, input.readArtifact(hash), extension),
      ),
    ];
    if (receipt.attestation !== undefined)
      executionArtifacts.push(addArtifact("runner-attestation", receipt.attestation.digest, receipt.attestation.bytes));
    executions.push({
      id,
      receipt: ref.id,
      check: receipt.check,
      supports: receipt.supports,
      state:
        decision.inputs.admitted?.some(({ id: admittedId, hash }) => admittedId === ref.id && hash === ref.hash) ===
        true
          ? "admitted"
          : "observed",
      status: receipt.status,
      exit_status: receipt.exit_status,
      reason: receipt.reason,
      provenance: receipt.provenance,
      baseline: receipt.baseline,
      artifacts: executionArtifacts,
    });
  }
  const limitations = [
    "Lifecycle attestations depend on supervisor control of runner state. Content hashes identify bytes.",
    "The supervisor compares designated tracked files from the isolated snapshots. The readbacks establish only the selected properties of those files.",
    "Observe mode reports structured outcomes without using them toward ship eligibility.",
    "This bundle describes the local ship decision. Deployment, publication and uncaptured artifacts are unavailable.",
  ];
  let formalPilot: (NonNullable<ReviewSummary["formal_pilot"]> & { artifact: string }) | undefined;
  if (input.formalPilot !== undefined) {
    const { bytes, completed, implementationMatches } = input.formalPilot;
    formalPilot = {
      binding: "unbound",
      verification: "unverified",
      bounded_model: {
        scope: "bounded model only",
        reported_complete: completed,
        model_only_cases: ["round-cap disposition", "receipt delivery across rounds"],
      },
      fixture_correspondence:
        implementationMatches === undefined ? undefined : { reported_match: implementationMatches },
      artifact: addArtifact("formal-pilot", digest(bytes), bytes),
    };
    limitations.push("Supplied pilot claims are contextual. Ship eligibility comes from lifecycle evidence.");
  }
  const reviewLedger = input.reviewLedger;
  const ledgerArtifact =
    reviewLedger === undefined ? undefined : addArtifact("review-ledger", reviewLedger.sha256, reviewLedger.bytes);
  if (reviewLedger !== undefined)
    limitations.push(
      "Review ledger closure bases reflect the ledger writer's attestations and do not change the ship decision.",
    );
  const ticketArtifact =
    input.ticket === undefined
      ? undefined
      : addArtifact("ticket", input.ticket.hash, input.readArtifact(input.ticket.hash));
  let installation: { entrypoint: string; sha256: string; artifact?: string } | undefined;
  if (input.entrypoint !== undefined) {
    try {
      const bytes = readFileSync(input.entrypoint);
      installation = { entrypoint: basename(input.entrypoint), sha256: digest(bytes) };
      if (input.entrypoint.endsWith(".mjs"))
        installation.artifact = addArtifact("gate-entrypoint", installation.sha256, bytes);
      else limitations.push("The source entrypoint digest does not identify a packaged installation.");
    } catch {
      limitations.push("The invoked gate entrypoint could not be read.");
    }
  }
  const bundle = {
    schema: "agent-kit-reviewer-evidence",
    schema_version: 1,
    run: decision.run_id,
    source: decision.head,
    baseline: input.baseline,
    installation,
    ticket: input.ticket === undefined ? undefined : { ...input.ticket, artifact: ticketArtifact },
    runtime: {
      name: process.versions.bun === undefined ? process.release.name : "bun",
      version: process.versions.bun ?? process.version,
    },
    policy_binding: input.policyBinding,
    obligations: input.obligations ?? [],
    observations: input.observations ?? [],
    evidence_changes: {
      stale_attempts: input.staleAttempts ?? [],
      refused_references: decision.reasons.flatMap(({ evidence, code, detail }) =>
        evidence === undefined ? [] : [{ receipt: evidence, code, detail }],
      ),
    },
    lifecycle_policy: decision.policy?.name ?? "interactive",
    trust: decision.trust,
    formal_pilot: formalPilot,
    review_ledger:
      reviewLedger === undefined
        ? undefined
        : {
            artifact: ledgerArtifact,
            trust: "ledger-attested",
            closures: reviewLedger.closures,
          },
    decided_at: decision.decided_at,
    outcome: decision.outcome,
    reasons: decision.reasons,
    criteria: input.criteria,
    scenarios: executions.map(({ id, check, state, supports, baseline: observedBaseline, artifacts: references }) => {
      const pair = input.obligations?.find((obligation) => obligation.id === check)?.regression;
      const baseline = references.filter((ref) => ref.startsWith("baseline-"));
      return {
        id: `scenario-${id}`,
        check,
        criteria: supports,
        closure_basis: pair !== undefined && state === "admitted" ? "executed-behavior" : undefined,
        steps:
          pair === undefined
            ? [{ execution: id, artifacts: references }]
            : [
                {
                  execution: id,
                  role: "baseline",
                  revision: observedBaseline?.revision,
                  expected_revision: pair.baseline,
                  artifacts: baseline,
                },
                {
                  execution: id,
                  role: "candidate",
                  revision: decision.head.revision,
                  artifacts: references.filter((ref) => !baseline.includes(ref)),
                },
              ],
      };
    }),
    executions,
    artifacts: [...artifacts.values()],
    limitations,
  };
  const { html, markdown } = renderReviewerEvidence(bundle);
  mkdirSync(directory, { mode: 0o700 });
  mkdirSync(join(directory, "artifacts"));
  for (const [file, bytes] of files) writeFileSync(join(directory, file), bytes);
  writeFileSync(join(directory, "evidence.json"), `${JSON.stringify(bundle, null, 2)}\n`);
  writeFileSync(join(directory, "summary.md"), markdown);
  writeFileSync(join(directory, "index.html"), html);
}
