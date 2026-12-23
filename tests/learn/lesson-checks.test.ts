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

const probedChecks = RUNNABLE_LESSON_CHECKS.filter((check) => check.kind !== "doctor");

function lesson(id: string, check: string): LessonRecord {
  return { id, statement: `lesson ${id}`, status: "confirmed", scope: "repo", failure: "f", check, issue: "" };
}

describe("gate and available checks a lesson may name", () => {
  test("every probed check has a probe, every probe a probed check, and each names where it runs", () => {
    expect([...LESSON_CHECK_PROBES.keys()].toSorted((a, b) => a.localeCompare(b))).toEqual(
      probedChecks.map((check) => check.id).toSorted((a, b) => a.localeCompare(b)),
    );
    for (const check of probedChecks) {
      expect(check.at, check.id).toBeTruthy();
      expect(check.doctorCheck).toBe(`lesson check ${check.id}`);
    }
    expect(probedChecks.map((check) => [check.id, check.kind])).toEqual([
      ["strict-final-verdict", "gate"],
      ["exact-head-receipts", "gate"],
      ["verified-stop", "available"],
      ["unpublished-commit-age", "available"],
    ]);
  });

  test("each real probed check refuses its failure fixture and lets the normal one through", () => {
    for (const [id, probe] of LESSON_CHECK_PROBES)
      expect(probe(), id).toEqual({ blocksFailure: true, passesNormal: true });
    const findings = lessonCheckFindings();
    expect(findings).toHaveLength(probedChecks.length);
    for (const finding of findings) expect(finding.level, finding.detail).toBe("PASS");
    const detail = new Map(findings.map((finding) => [finding.check, finding.detail]));
    expect(detail.get("lesson check exact-head-receipts")).toContain("(enforced at ak lifecycle check");
    expect(detail.get("lesson check verified-stop")).toContain("(available, opt-in, at ak lifecycle stop-verify)");
    expect(detail.get("lesson check verified-stop")).not.toContain("enforced");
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
    const coverage = classifyLessons([lesson("ls-001", "exact-head-receipts"), lesson("ls-002", "")]);
    expect(coverage[0]?.state).toBe("enforced");
    expect(coverage[0]?.reason).toContain("enforced at ak lifecycle check");
    expect(coverage[0]?.reason).toContain("(check 'exact-head-receipts': ak lifecycle check refuses");
    expect(coverage[1]?.state).toBe("prose-only");

    const healthy = lessonsFindings(coverage, lessonCheckFindings());
    expect(healthy[0]?.level).toBe("PASS");
    const broken = lessonsFindings(
      coverage,
      lessonCheckFindings(
        new Map(LESSON_CHECK_PROBES).set("exact-head-receipts", () => ({ blocksFailure: false, passesNormal: true })),
      ),
    );
    expect(broken[0]?.level).toBe("FAIL");
    expect(broken.at(-1)?.level).toBe("FAIL");
  });

  test("a lesson naming an available check is not enforced, warns, and still fails when its probe breaks", () => {
    const coverage = classifyLessons([lesson("ls-001", "verified-stop")]);
    expect(coverage[0]?.state).toBe("available");
    expect(coverage[0]?.reason).toContain("available, not enforced: opt-in at ak lifecycle stop-verify");
    expect(coverage[0]?.reason).not.toContain("enforced at");

    const healthy = lessonsFindings(coverage, lessonCheckFindings());
    expect(healthy[0]?.level).toBe("WARN");
    expect(healthy.at(-1)).toMatchObject({
      level: "WARN",
      detail: "1 lesson(s): 0 enforced, 1 available, 0 prose-only",
    });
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

  test("are a triage-ready failures file whose every lesson names a probed check and an issue", () => {
    const records = parseFailureRecords(source);
    expect(records).not.toBeNull();
    expect((records ?? []).map((record) => record.check ?? "").toSorted((a, b) => a.localeCompare(b))).toEqual(
      probedChecks.map((check) => check.id).toSorted((a, b) => a.localeCompare(b)),
    );
    for (const record of records ?? []) expect(record.issue).toMatch(/^https:\/\/github\.com\/.+\/issues\/\d+$/);
  });

  test("triaged into an empty ledger, two lessons are enforced and two are available opt-in checks", () => {
    const result = triageFailures([], parseFailureRecords(source) ?? []);
    expect(result.created).toHaveLength(4);
    expect(result.issueCandidates).toEqual([]);
    const coverage = classifyLessons(result.created);
    expect(coverage.map((row) => [row.lesson.check, row.state])).toEqual([
      ["strict-final-verdict", "enforced"],
      ["exact-head-receipts", "enforced"],
      ["verified-stop", "available"],
      ["unpublished-commit-age", "available"],
    ]);
    const findings = lessonsFindings(coverage, lessonCheckFindings());
    expect(findings.map((finding) => finding.level)).toEqual(["PASS", "PASS", "WARN", "WARN", "WARN"]);
    expect(findings.at(-1)?.detail).toBe("4 lesson(s): 2 enforced, 2 available, 0 prose-only");
  });
});
