import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { LESSON_CHECK_PROBES, lessonCheckFindings } from "../../src/learn/lesson-checks.ts";
import {
  classifyLessons,
  lessonsFindings,
  parseFailureRecords,
  RUNNABLE_LESSON_CHECKS,
  triageFailures,
  type LessonRecord,
} from "../../src/learn/lessons.ts";

const gateChecks = RUNNABLE_LESSON_CHECKS.filter((check) => check.kind === "gate");

function lesson(id: string, check: string): LessonRecord {
  return { id, statement: `lesson ${id}`, status: "confirmed", scope: "repo", failure: "f", check, issue: "" };
}

describe("gate checks a lesson may name", () => {
  test("every gate check has a probe, every probe a gate check, and each names where it bites", () => {
    expect([...LESSON_CHECK_PROBES.keys()].toSorted((a, b) => a.localeCompare(b))).toEqual(
      gateChecks.map((check) => check.id).toSorted((a, b) => a.localeCompare(b)),
    );
    for (const check of gateChecks) {
      expect(check.enforcedAt, check.id).toBeTruthy();
      expect(check.doctorCheck).toBe(`lesson check ${check.id}`);
    }
    expect(gateChecks.map((check) => check.id)).toEqual([
      "strict-final-verdict",
      "exact-head-receipts",
      "verified-stop",
      "unpublished-commit-age",
    ]);
  });

  test("each real gate check refuses its failure fixture and lets the normal one through", () => {
    for (const [id, probe] of LESSON_CHECK_PROBES)
      expect(probe(), id).toEqual({ blocksFailure: true, passesNormal: true });
    const findings = lessonCheckFindings();
    expect(findings).toHaveLength(gateChecks.length);
    for (const finding of findings) expect(finding.level, finding.detail).toBe("PASS");
  });

  test("a check that stops refusing, a false block, a throwing probe and a missing probe each FAIL", () => {
    const probes = new Map(LESSON_CHECK_PROBES);
    probes.delete("unpublished-commit-age");
    probes.set("strict-final-verdict", () => ({ blocksFailure: false, passesNormal: true }));
    probes.set("exact-head-receipts", () => ({ blocksFailure: true, passesNormal: false }));
    probes.set("verified-stop", () => {
      throw new Error("probe exploded");
    });
    const broken = lessonCheckFindings(probes);
    const by = new Map(broken.map((finding) => [finding.check, finding]));
    expect(by.get("lesson check strict-final-verdict")).toMatchObject({ level: "FAIL" });
    expect(by.get("lesson check strict-final-verdict")?.detail).toContain("let the failure fixture through");
    expect(by.get("lesson check exact-head-receipts")?.detail).toContain("false block");
    expect(by.get("lesson check verified-stop")?.detail).toContain("probe exploded");
    expect(by.get("lesson check unpublished-commit-age")?.detail).toContain("no probe exists");
    for (const finding of broken) expect(finding.level).toBe("FAIL");
  });

  test("a lesson naming a gate check is enforced, and fails coverage when that check stops biting", () => {
    const coverage = classifyLessons([lesson("ls-001", "verified-stop"), lesson("ls-002", "")]);
    expect(coverage[0]?.enforced).toBe(true);
    expect(coverage[0]?.reason).toContain("enforced at ak lifecycle stop-verify");
    expect(coverage[0]?.reason).toContain("(check 'verified-stop': a stop is verified only when");
    expect(coverage[1]?.enforced).toBe(false);

    const healthy = lessonsFindings(coverage, lessonCheckFindings());
    expect(healthy[0]?.level).toBe("PASS");
    const broken = lessonsFindings(
      coverage,
      lessonCheckFindings(
        new Map(LESSON_CHECK_PROBES).set("verified-stop", () => ({ blocksFailure: false, passesNormal: true })),
      ),
    );
    expect(broken[0]?.level).toBe("FAIL");
    expect(broken.at(-1)?.level).toBe("FAIL");
  });
});

describe("the converted fleet lessons", () => {
  const source = readFileSync(join(import.meta.dir, "../../src/learn/fleet-lessons.json"), "utf8");

  test("are a triage-ready failures file whose every lesson names a gate check and an issue", () => {
    const records = parseFailureRecords(source);
    expect(records).not.toBeNull();
    expect((records ?? []).map((record) => record.check ?? "").toSorted((a, b) => a.localeCompare(b))).toEqual(
      gateChecks.map((check) => check.id).toSorted((a, b) => a.localeCompare(b)),
    );
    for (const record of records ?? []) expect(record.issue).toMatch(/^https:\/\/github\.com\/.+\/issues\/\d+$/);
  });

  test("triaged into an empty ledger, every lesson is enforced and doctor coverage passes", () => {
    const result = triageFailures([], parseFailureRecords(source) ?? []);
    expect(result.created).toHaveLength(gateChecks.length);
    expect(result.issueCandidates).toEqual([]);
    const coverage = classifyLessons(result.created);
    expect(coverage.every((row) => row.enforced)).toBe(true);
    const findings = lessonsFindings(coverage, lessonCheckFindings());
    expect(findings.filter((finding) => finding.level !== "PASS")).toEqual([]);
    expect(findings.at(-1)?.detail).toBe(`${gateChecks.length} lesson(s): ${gateChecks.length} enforced, 0 prose-only`);
  });
});
