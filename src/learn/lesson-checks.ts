/**
 * Probes for the gate and available checks a lesson may name (`RUNNABLE_LESSON_CHECKS` rows of
 * kind `gate` or `available`).
 *
 * A gate check bites inside a preflight or gate that needs a run to judge, which `ak doctor` does
 * not have; an available check runs only in its opt-in command. So on every doctor run each such
 * check's own predicate is run twice, offline and
 * against synthetic fixtures: once on the failure its lesson records, which it must refuse, and
 * once on the normal case, which it must let through. A check that lets the failure through no
 * longer enforces its lesson; one that refuses the normal case is a false block. Either fails the
 * probe, and `lessonsFindings` then fails every lesson that names the check.
 *
 * The fixtures are constructed here, never read from a run: no transcript, prompt or run record
 * is an input.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkUnpublished, type GitRunner } from "../lifecycle/gate-lanes.ts";
import { checkGates, type Snapshot } from "../lifecycle/gate.ts";
import { judgeStop } from "../lifecycle/stop-verify.ts";
import { failClosedAdversarialVerdict } from "../verdict.ts";
import { RUNNABLE_LESSON_CHECKS, type LessonFinding } from "./lessons.ts";

/** What a probe saw: whether the failure fixture was refused and the normal fixture let through. */
interface ProbeResult {
  blocksFailure: boolean;
  passesNormal: boolean;
}

type LessonCheckProbe = () => ProbeResult;

const SHA_BEFORE = "1".repeat(40);
const SHA_AFTER = "2".repeat(40);

/** Strict verdicts: a transcript that says WORTHY early and ends REJECT is a rejection. */
function probeVerdict(): ProbeResult {
  const mixed = ["Summary: WORTHY on first read.", "Then the reviewer found a blocking defect.", "VERDICT: REJECT"];
  const unstructured = ["The change looks WORTHY to me."];
  const trailing = ["VERDICT: WORTHY", "Second thoughts: this needs more work."];
  return {
    blocksFailure: [mixed, unstructured, trailing].every(
      (lines) => failClosedAdversarialVerdict(lines.join("\n")) === "REJECT",
    ),
    passesNormal: failClosedAdversarialVerdict("Reviewed the diff and the tests.\nVERDICT: WORTHY\n") === "WORTHY",
  };
}

/**
 * Receipts for the exact head: records for the shipped head pass, records for an earlier head are
 * refused. The probe uses the two pre-ship gates whose check reads only the store (`verify` and
 * `review-readiness`), so it never shells out to git.
 */
function probeExactHeadReceipts(): ProbeResult {
  const root = mkdtempSync(join(tmpdir(), "ak-lesson-probe-receipts-"));
  try {
    const dir = join(root, "evidence");
    const run = "lesson-probe";
    const gates = ["verify", "review-readiness"] as const;
    const recorded: Snapshot = { repo: root, revision: SHA_BEFORE, diff_hash: "0".repeat(64) };
    const moved: Snapshot = { ...recorded, revision: SHA_AFTER };
    for (const gate of gates) {
      mkdirSync(join(dir, run, gate), { recursive: true });
      writeFileSync(
        join(dir, run, gate, "2026-01-01T00-00-00Z.json"),
        JSON.stringify({
          schema: "lifecycle-gate",
          schema_version: 1,
          run_id: run,
          gate,
          recorded_at: "2026-01-01T00:00:00.000Z",
          snapshot: recorded,
        }),
      );
    }
    const judge = (head: Snapshot) => checkGates({ dir, run, gates, project: root, head });
    const stale = judge(moved);
    return { blocksFailure: !stale.ok && stale.refusals.length === gates.length, passesNormal: judge(recorded).ok };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** A stop with a live pid, or a branch that moved or vanished after it, is not verified. */
function probeVerifiedStop(): ProbeResult {
  const head = { ref: "refs/heads/lane", expected: SHA_BEFORE };
  const gone = [{ pid: 4242, alive: false }];
  const refused = [
    judgeStop({ processes: [{ pid: 4242, alive: true }], heads: [{ ...head, observed: SHA_BEFORE }] }),
    judgeStop({ processes: gone, heads: [{ ...head, observed: SHA_AFTER }] }),
    judgeStop({ processes: gone, heads: [{ ...head, observed: null }] }),
    judgeStop({ processes: gone, heads: [{ ...head, observed: null, error: "remote unreachable" }] }),
    judgeStop({ processes: gone, heads: [] }),
  ];
  return {
    blocksFailure: refused.every((verdict) => !verdict.verified),
    passesNormal: judgeStop({ processes: gone, heads: [{ ...head, observed: SHA_BEFORE }] }).verified,
  };
}

/** A commit origin does not hold goes overdue past the limit, and not before it. */
function probeUnpublishedAge(): ProbeResult {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  const minutesAgo =
    (minutes: number): GitRunner =>
    (_project, args) => {
      const answers = new Map([
        ["rev-parse", "abc1234"],
        ["branch", "lane"],
        ["remote", "https://example.com/lesson-probe.git"],
        ["log", String(Math.floor((now - minutes * 60_000) / 1000))],
      ]);
      return { code: 0, text: answers.get(args[0] ?? "") ?? "", stderr: "" };
    };
  const judge = (minutes: number) =>
    checkUnpublished("/lesson-probe", 30, { now: () => now, git: minutesAgo(minutes) }).overdue;
  return { blocksFailure: judge(45), passesNormal: !judge(10) };
}

/** One probe per gate or available check in the registry, by check id. */
export const LESSON_CHECK_PROBES: ReadonlyMap<string, LessonCheckProbe> = new Map([
  ["strict-final-verdict", probeVerdict],
  ["exact-head-receipts", probeExactHeadReceipts],
  ["verified-stop", probeVerifiedStop],
  ["unpublished-commit-age", probeUnpublishedAge],
]);

/**
 * One `ak doctor` finding per gate or available check: PASS when it refuses its failure fixture
 * and lets the normal one through, FAIL otherwise, including a probe that is missing or throws.
 */
export function lessonCheckFindings(
  probes: ReadonlyMap<string, LessonCheckProbe> = LESSON_CHECK_PROBES,
): LessonFinding[] {
  return RUNNABLE_LESSON_CHECKS.filter((check) => check.kind !== "doctor").map((check): LessonFinding => {
    const where = check.at ?? "its command";
    const fail = (detail: string, remedy: string): LessonFinding => ({
      level: "FAIL",
      check: check.doctorCheck,
      detail,
      remedy,
    });
    const probe = probes.get(check.id);
    if (probe === undefined)
      return fail(
        `no probe exists for ${check.kind} check '${check.id}', so nothing shows it still bites`,
        "Add its probe to LESSON_CHECK_PROBES in src/learn/lesson-checks.ts.",
      );
    let result: ProbeResult;
    try {
      result = probe();
    } catch (error) {
      return fail(
        `the probe for '${check.id}' threw: ${error instanceof Error ? error.message : String(error)}`,
        `Repair ${where} or its probe.`,
      );
    }
    if (!result.blocksFailure)
      return fail(
        `the check at ${where} let the failure fixture through, so it no longer enforces its lesson`,
        `Restore the refusal in ${where}.`,
      );
    if (!result.passesNormal)
      return fail(
        `the check at ${where} refused the normal fixture: a false block`,
        `Narrow the refusal in ${where} so the normal case passes.`,
      );
    return {
      level: "PASS",
      check: check.doctorCheck,
      detail: `refuses its failure fixture and lets the normal one through (${check.kind === "gate" ? "enforced" : "available, opt-in,"} at ${where})`,
      remedy: "No action needed.",
    };
  });
}
