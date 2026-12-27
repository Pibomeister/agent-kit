/**
 * Admission model formal verification tests.
 *
 * Exercises `tools/evidence/admission_model.py` (exhaustive finite-state BFS checker over
 * 6 safety/liveness properties and 14 negative controls), verifies fail-closed exit behavior
 * when a property, reachability goal, or negative control breaks, and asserts the check stays
 * wired into `.github/workflows/ci.yml` and `package.json`.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Ajv from "ajv";
import { parse as parseYaml } from "yaml";

const REPO = resolve(import.meta.dir, "../..");
const MODEL_SCRIPT = join(REPO, "tools", "evidence", "admission_model.py");
const EVIDENCE_DIR = join(REPO, "tools", "evidence");
const CI_WORKFLOW = join(REPO, ".github", "workflows", "ci.yml");
const PACKAGE_JSON = join(REPO, "package.json");

const EXPECTED_PROPERTIES = [
  "bounded-disposition",
  "duplicate-idempotent",
  "exact-receipt",
  "frozen-policy",
  "invalidate-on-change",
  "required-evidence",
];

const EXPECTED_CONTROLS = {
  "accept-wrong-policy": "exact-receipt",
  "accept-stale-candidate": "exact-receipt",
  "accept-stale-check": "exact-receipt",
  "accept-late": "exact-receipt",
  "accept-inconclusive": "exact-receipt",
  "accept-cancelled": "exact-receipt",
  "accept-failed": "exact-receipt",
  "accept-untrusted": "exact-receipt",
  "accept-wrong-baseline": "exact-receipt",
  "allow-missing": "required-evidence",
  "policy-self-authorization": "frozen-policy",
  "retain-after-change": "invalidate-on-change",
  "duplicate-spends-round": "duplicate-idempotent",
  "overrun-cap": "bounded-disposition",
} satisfies Record<string, string>;

const EXPECTED_REPLAY_ALLOWS = {
  "paired-pass": true,
  "unattended-paired-pass": true,
  "unattended-missing": false,
  missing: false,
  "wrong-policy": false,
  "paired-skipped": false,
  "paired-cancelled": false,
  "paired-policy-proposal": false,
  "paired-setup-fail": false,
  "paired-import-fail": false,
  "paired-neighbor-fail": false,
  "paired-untrusted": false,
  "paired-wrong-baseline": false,
  "paired-stale": false,
  "paired-wrong-check": false,
  "paired-duplicate": true,
} satisfies Record<string, boolean>;

interface ModelOutcome {
  result: string;
  states?: number;
  transitions?: number;
  reachability?: Record<string, string[]>;
  property?: string;
  trace?: string[];
  states_discovered?: number;
  transitions_checked?: number;
}

interface NegativeControlOutcome {
  result: string;
  property: string;
  trace: string[];
  states_discovered: number;
  transitions_checked: number;
}

interface ReplayEntry {
  trace: string[];
  model_allows: boolean;
}

interface AdmissionModelReport {
  schema: string;
  schema_version: number;
  scope: string;
  completed: boolean;
  checker: {
    name: string;
    runtime: string;
    source_sha256: string;
  };
  bounds: Record<string, number>;
  assumptions: string[];
  properties: string[];
  model: ModelOutcome;
  negative_controls: Record<string, NegativeControlOutcome>;
  replay_plan: Record<string, ReplayEntry>;
}

interface WorkflowStep {
  id?: string;
  name?: string;
  run?: string;
}

interface CiWorkflowDoc {
  jobs: {
    check: {
      steps: WorkflowStep[];
    };
  };
}

interface PackageScriptsDoc {
  scripts: Record<string, string>;
}

const ajv = new Ajv({ strict: false });

const isAdmissionModelReport = ajv.compile<AdmissionModelReport>({
  type: "object",
  required: [
    "schema",
    "schema_version",
    "scope",
    "completed",
    "checker",
    "bounds",
    "assumptions",
    "properties",
    "model",
    "negative_controls",
    "replay_plan",
  ],
  properties: {
    schema: { type: "string" },
    schema_version: { type: "integer" },
    scope: { type: "string" },
    completed: { type: "boolean" },
    checker: {
      type: "object",
      required: ["name", "runtime", "source_sha256"],
      properties: {
        name: { type: "string" },
        runtime: { type: "string" },
        source_sha256: { type: "string" },
      },
    },
    bounds: { type: "object", additionalProperties: { type: "integer" } },
    assumptions: { type: "array", items: { type: "string" } },
    properties: { type: "array", items: { type: "string" } },
    model: {
      type: "object",
      required: ["result"],
      properties: {
        result: { type: "string" },
        states: { type: "integer" },
        transitions: { type: "integer" },
        reachability: {
          type: "object",
          additionalProperties: { type: "array", items: { type: "string" } },
        },
        property: { type: "string" },
        trace: { type: "array", items: { type: "string" } },
        states_discovered: { type: "integer" },
        transitions_checked: { type: "integer" },
      },
    },
    negative_controls: {
      type: "object",
      additionalProperties: {
        type: "object",
        required: ["result", "property", "trace", "states_discovered", "transitions_checked"],
        properties: {
          result: { type: "string" },
          property: { type: "string" },
          trace: { type: "array", items: { type: "string" } },
          states_discovered: { type: "integer" },
          transitions_checked: { type: "integer" },
        },
      },
    },
    replay_plan: {
      type: "object",
      additionalProperties: {
        type: "object",
        required: ["trace", "model_allows"],
        properties: {
          trace: { type: "array", items: { type: "string" } },
          model_allows: { type: "boolean" },
        },
      },
    },
  },
});

const isCiWorkflow = ajv.compile<CiWorkflowDoc>({
  type: "object",
  required: ["jobs"],
  properties: {
    jobs: {
      type: "object",
      required: ["check"],
      properties: {
        check: {
          type: "object",
          required: ["steps"],
          properties: {
            steps: { type: "array", items: { type: "object" } },
          },
        },
      },
    },
  },
});

const isPackageScripts = ajv.compile<PackageScriptsDoc>({
  type: "object",
  required: ["scripts"],
  properties: {
    scripts: { type: "object", additionalProperties: { type: "string" } },
  },
});

function parseReport(text: string): AdmissionModelReport {
  const raw: unknown = JSON.parse(text);
  if (!isAdmissionModelReport(raw)) {
    throw new Error(
      `admission_model.py output failed schema validation: ${ajv.errorsText(isAdmissionModelReport.errors)}`,
    );
  }
  return raw;
}

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "ak-admission-model-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function pythonEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };
}

/**
 * The first `python3` on PATH that can run the model. The model uses
 * `X | None` annotations at class scope, which needs Python 3.10 or later;
 * a bare `python3` may be an older system interpreter (macOS ships 3.9),
 * so versioned names are tried as well as the plain one.
 */
const PYTHON = ((): string => {
  for (const candidate of ["python3", "python3.13", "python3.12", "python3.11", "python3.10"]) {
    const probe = spawnSync(candidate, ["-c", "import sys; print(sys.version_info >= (3, 10))"], {
      encoding: "utf8",
    });
    if (probe.status === 0 && probe.stdout.trim() === "True") return candidate;
  }
  return "python3";
})();

function runModelCli(args: string[]) {
  return spawnSync(PYTHON, ["-B", MODEL_SCRIPT, ...args], {
    cwd: REPO,
    env: pythonEnv(),
    encoding: "utf8",
  });
}

function runInjectedFailure(patchCode: string) {
  return withTempDir((dir) => {
    const outPath = join(dir, "failed-model.json");
    const harness = [
      "import sys",
      `sys.path.insert(0, ${JSON.stringify(EVIDENCE_DIR)})`,
      "import admission_model",
      patchCode,
      `sys.argv = [${JSON.stringify(MODEL_SCRIPT)}, ${JSON.stringify(outPath)}]`,
      "sys.exit(admission_model.main())",
    ].join("\n");
    const run = spawnSync(PYTHON, ["-B", "-c", harness], {
      cwd: REPO,
      env: pythonEnv(),
      encoding: "utf8",
    });
    const report = parseReport(readFileSync(outPath, "utf8"));
    return { status: run.status, stderr: run.stderr, report };
  });
}

describe("admission_model.py exhaustive finite-state verification", () => {
  test("verifies all 6 properties, 14 negative controls, reachability, and replay projections", () => {
    withTempDir((dir) => {
      const outPath = join(dir, "model.json");
      const run = runModelCli([outPath]);

      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toBe("");
      expect(run.stderr).toBe("");

      const report = parseReport(readFileSync(outPath, "utf8"));
      expect(report.schema).toBe("agent-kit-admission-model-pilot");
      expect(report.schema_version).toBe(1);
      expect(report.scope).toBe("bounded model only");
      expect(report.completed).toBe(true);
      expect(report.checker.name).toBe("explicit breadth-first enumeration");

      const expectedSha = createHash("sha256").update(readFileSync(MODEL_SCRIPT)).digest("hex");
      expect(report.checker.source_sha256).toBe(expectedSha);

      expect(report.properties).toEqual(EXPECTED_PROPERTIES);
      expect(report.properties).toHaveLength(6);

      expect(report.model.result).toBe("exhausted");
      expect(report.model.states).toBeGreaterThan(0);
      expect(report.model.transitions).toBeGreaterThan(0);
      expect(Object.keys(report.model.reachability ?? {}).toSorted()).toEqual(["allowed", "held", "unavailable"]);

      const controlNames = Object.keys(report.negative_controls);
      expect(controlNames.toSorted()).toEqual(Object.keys(EXPECTED_CONTROLS).toSorted());
      expect(controlNames).toHaveLength(14);

      for (const [controlName, expectedProperty] of Object.entries(EXPECTED_CONTROLS)) {
        const outcome = report.negative_controls[controlName];
        expect(outcome, controlName).toBeDefined();
        expect(outcome?.result, controlName).toBe("counterexample");
        expect(outcome?.property, controlName).toBe(expectedProperty);
        expect(outcome?.trace.length, controlName).toBeGreaterThan(0);
        expect(outcome?.states_discovered, controlName).toBeGreaterThan(0);
        expect(outcome?.transitions_checked, controlName).toBeGreaterThan(0);
      }

      expect(Object.keys(report.replay_plan).toSorted()).toEqual(Object.keys(EXPECTED_REPLAY_ALLOWS).toSorted());
      for (const [scenario, expectedAllows] of Object.entries(EXPECTED_REPLAY_ALLOWS)) {
        expect(report.replay_plan[scenario]?.model_allows, scenario).toBe(expectedAllows);
      }
    });
  });

  test("emits deterministic JSON output across consecutive runs", () => {
    withTempDir((dir) => {
      const firstPath = join(dir, "first.json");
      const secondPath = join(dir, "second.json");

      expect(runModelCli([firstPath]).status).toBe(0);
      expect(runModelCli([secondPath]).status).toBe(0);

      expect(readFileSync(secondPath, "utf8")).toBe(readFileSync(firstPath, "utf8"));
    });
  });
});

describe("admission_model.py fail-closed contracts", () => {
  test("rejects missing or extra CLI arguments with non-zero exit and usage message", () => {
    const missingArg = runModelCli([]);
    expect(missingArg.status).not.toBe(0);
    expect(missingArg.stderr).toContain("usage: python3 tools/evidence/admission_model.py <output.json>");

    withTempDir((dir) => {
      const extraArg = runModelCli([join(dir, "a.json"), join(dir, "b.json")]);
      expect(extraArg.status).not.toBe(0);
      expect(extraArg.stderr).toContain("usage: python3 tools/evidence/admission_model.py <output.json>");
    });
  });

  test("exits 1 with completed=false when a safety property is violated", () => {
    const result = runInjectedFailure(
      [
        "orig_explore = admission_model.explore",
        'admission_model.explore = lambda mutation="": orig_explore("allow-missing" if mutation == "" else mutation)',
      ].join("\n"),
    );

    expect(result.status).toBe(1);
    expect(result.report.completed).toBe(false);
    expect(result.report.model.result).toBe("counterexample");
    expect(result.report.model.property).toBe("required-evidence");
  });

  test("exits 1 with completed=false when a negative control fails to violate its expected property", () => {
    const result = runInjectedFailure('admission_model.CONTROLS["allow-missing"] = "frozen-policy"');

    expect(result.status).toBe(1);
    expect(result.report.completed).toBe(false);
  });

  test("exits 1 with completed=false when a verdict disposition becomes unreachable", () => {
    const result = runInjectedFailure(
      [
        "orig_explore = admission_model.explore",
        "def drop_held(mutation=''):",
        "    res = orig_explore(mutation)",
        "    if mutation == '' and 'reachability' in res:",
        "        res['reachability'].pop('held', None)",
        "    return res",
        "admission_model.explore = drop_held",
      ].join("\n"),
    );

    expect(result.status).toBe(1);
    expect(result.report.completed).toBe(false);
  });
});

describe("CI and package script wiring", () => {
  test("ci.yml executes the full test suite covering tests/evidence/admission-model.test.ts", () => {
    const parsed: unknown = parseYaml(readFileSync(CI_WORKFLOW, "utf8"));
    if (!isCiWorkflow(parsed)) {
      throw new Error(".github/workflows/ci.yml does not match the expected workflow shape");
    }
    const suiteStep = parsed.jobs.check.steps.find((step) => step.id === "test");
    expect(suiteStep?.run).toBe("bun run test");

    const discovered = [...new Bun.Glob("**/*.test.ts").scanSync({ cwd: join(REPO, "tests") })];
    expect(discovered).toContain("evidence/admission-model.test.ts");
  });

  test("package.json exposes formal and wires test to tools/test/run.sh", () => {
    const parsed: unknown = JSON.parse(readFileSync(PACKAGE_JSON, "utf8"));
    if (!isPackageScripts(parsed)) {
      throw new Error("package.json does not contain a scripts map");
    }
    expect(parsed.scripts.test).toBe("sh tools/test/run.sh");
    expect(parsed.scripts.formal).toBeDefined();
    expect(parsed.scripts.formal).toContain("tests/evidence/admission-model.test.ts");
  });
});
