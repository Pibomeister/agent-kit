import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderReviewerEvidence, writeReviewerEvidence } from "../../src/lifecycle/reviewer-evidence.ts";
import { processScratch } from "../helpers/process-tmp.ts";

test("review output is deterministic and escapes untrusted reasons and criteria", () => {
  const bundle = {
    outcome: "refused",
    reasons: [{ code: "phase", detail: '<script>alert("x")</script>' }],
    criteria: [{ id: "AC-1", text: "<img src=x onerror=alert(1)>" }],
    executions: [],
    artifacts: [{ id: "unsafe", kind: "result", sha256: "test", file: "javascript:alert(1)" }],
    limitations: [],
  };
  const rendered = renderReviewerEvidence(bundle);
  expect(renderReviewerEvidence(bundle)).toEqual(rendered);
  expect(rendered.html).toContain("&lt;script&gt;");
  expect(rendered.html).not.toContain("<img");
  expect(rendered.html).not.toContain("javascript:");
  expect(rendered.markdown).not.toContain("<script>");
});

test("wrong subjects and missing artifact bytes cannot appear as admitted downloads", () => {
  const bytes = Buffer.from("{}");
  const hash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const missing = `sha256:${"f".repeat(64)}`;
  const receipt = { id: "receipt", schema: "verification" as const, hash };
  const absent = { id: "absent", schema: "verification" as const, hash: missing };
  const head = { repo: "fixture", revision: "candidate", diff_hash: hash };
  const base = processScratch("ak-reviewer-unit-");
  for (const name of ["first", "second"]) {
    writeReviewerEvidence(join(base, name), {
      decision: {
        run_id: "run",
        transition: "ship",
        head,
        outcome: "refused",
        reasons: [],
        inputs: { phase: [], evidence: [receipt, absent], admitted: [receipt] },
        trust: "worker-attested",
        decided_at: "2026-01-01T00:00:00Z",
      },
      criteria: [],
      describeReceipt: (ref) =>
        ref.id === "receipt"
          ? { subject: { ...head, revision: "baseline" }, supports: ["AC-1"], artifacts: [] }
          : undefined,
      readArtifact: (requested) => (requested === hash ? bytes : undefined),
    });
  }
  for (const file of ["evidence.json", "index.html", "summary.md"]) {
    expect(readFileSync(join(base, "first", file), "utf8")).toBe(readFileSync(join(base, "second", file), "utf8"));
  }
  const json = readFileSync(join(base, "first", "evidence.json"), "utf8");
  expect(json).not.toContain('"admitted"');
  expect(json).toContain("bound to another subject");
  expect(json).toContain("missing or digest mismatch");
  expect(readFileSync(join(base, "first", "index.html"), "utf8")).not.toContain(`${missing.slice(7)}.json`);
});

test("a foreign model record remains unbound and unverified in JSON, HTML and Markdown", () => {
  const destination = join(processScratch("ak-reviewer-proof-"), "report");
  const proof = Buffer.from(JSON.stringify({ implementation_replay: { head: "foreign", matches_model: true } }));
  writeReviewerEvidence(destination, {
    decision: {
      run_id: "run",
      transition: "ship",
      head: { repo: "fixture", revision: "candidate", diff_hash: "clean" },
      outcome: "refused",
      reasons: [],
      inputs: { phase: [], evidence: [] },
      trust: "worker-attested",
      decided_at: "2026-01-01T00:00:00Z",
    },
    criteria: [],
    describeReceipt: () => undefined,
    readArtifact: () => undefined,
    formalPilot: { bytes: proof, completed: true, implementationMatches: true },
  });
  const json = readFileSync(join(destination, "evidence.json"), "utf8");
  expect(json).toContain('"binding": "unbound"');
  expect(json).toContain('"verification": "unverified"');
  expect(json).toContain('"reported_match": true');
  expect(json).toContain('"receipt delivery across rounds"');
  for (const file of ["index.html", "summary.md"]) {
    const report = readFileSync(join(destination, file), "utf8");
    expect(report).toContain("Unbound caller record. Claims are unverified.");
    expect(report).toContain("Model-only cases include round-cap disposition and receipt delivery across rounds.");
    expect(report).toContain("Reported product fixture correspondence");
    expect(report).toContain("Caller reports that the mapped fixtures matched the model.");
  }
});
