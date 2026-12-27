import { packagingRoot } from "./helpers/dependencies.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, test } from "bun:test";

import validProject from "./fixtures/delegation/valid.project.json" with { type: "json" };
import validTicket from "./fixtures/delegation/valid.ticket.json" with { type: "json" };
import { loadCatalog } from "../src/catalog/load.ts";
import { runCli } from "../src/cli.ts";
import {
  scoreDelegation,
  scoreMergeStage,
  type DelegationEvidence,
  type DelegationFactorName,
  type DelegationProject,
  type DelegationRecord,
  type DelegationTicket,
} from "../src/delegation.ts";
import { planBundle } from "../src/packaging/plan.ts";
import { parseJson, updated, type JsonValue } from "./helpers/json.ts";
import { makeTree } from "./helpers/tree.ts";

const REPO = join(import.meta.dir, "..");
const FIXTURES = join(import.meta.dir, "fixtures", "delegation");

const FACTORS: DelegationRecord["factors"] = {
  reversibility: { score: 0, evidence: ["A reversible internal change."] },
  size: { score: 0, evidence: ["One small file."] },
  complexity: { score: 0, evidence: ["No concurrency or hotspot overlap."] },
  spec: { score: 0, evidence: ["Every decision is settled."] },
  verification: { score: 3, evidence: ["Independent integration coverage exists."] },
};

const PROJECT: DelegationProject = {
  guidance: {
    delegation: {
      weights: { reversibility: 1, size: 1, complexity: 1, spec: 1, verification: 1 },
      cut_points: { yellow_agent: 4, yellow_owner: 7, red: 10 },
      enforcement: "advisory",
    },
  },
};

type AssessmentOverrides = Partial<Pick<DelegationRecord, "floor" | "lowered_by">>;

function ticket(
  current: DelegationRecord["class"],
  scores: Partial<Record<DelegationFactorName, number>> = {},
  overrides: AssessmentOverrides = {},
): DelegationTicket {
  return {
    delegation: {
      class: current,
      stage: "ticket",
      floor: overrides.floor ?? { packs: [], sensitive_actions: [] },
      factors: {
        reversibility: { ...FACTORS.reversibility, score: scores.reversibility ?? FACTORS.reversibility.score },
        size: { ...FACTORS.size, score: scores.size ?? FACTORS.size.score },
        complexity: { ...FACTORS.complexity, score: scores.complexity ?? FACTORS.complexity.score },
        spec: { ...FACTORS.spec, score: scores.spec ?? FACTORS.spec.score },
        verification: { ...FACTORS.verification, score: scores.verification ?? FACTORS.verification.score },
      },
      lowered_by: overrides.lowered_by ?? null,
    },
  };
}

describe("deterministic delegation scoring", () => {
  test.each([
    ["green", ticket("green")],
    ["yellow-agent", ticket("green", { reversibility: 3, size: 1 })],
    ["yellow-owner", ticket("green", { reversibility: 3, size: 3, complexity: 1 })],
    ["red", ticket("green", { reversibility: 3, size: 3, complexity: 3, spec: 1 })],
  ] as const)("scores the %s boundary", (expected, input) => {
    expect(scoreDelegation(input, PROJECT).class).toBe(expected);
  });

  test("fractional weights that sum onto a cut point reach its class", () => {
    const fractional: DelegationProject = {
      guidance: {
        delegation: {
          weights: { reversibility: 0.7, size: 0.1, complexity: 0.2, spec: 0, verification: 0 },
          cut_points: { yellow_agent: 1, yellow_owner: 2, red: 3 },
          enforcement: "advisory",
        },
      },
    };
    const input = ticket("green", { reversibility: 1, size: 1, complexity: 1 });
    expect(scoreDelegation(input, fractional).class).toBe("yellow-agent");
  });

  test("a never-dropped pack sets a floor", () => {
    const input = ticket("green", {}, { floor: { packs: ["pack-secure"], sensitive_actions: [] } });
    expect(scoreDelegation(input, PROJECT).class).toBe("yellow-owner");
  });

  test("a required money-movement action sets a red floor", () => {
    const input = ticket("green", {}, { floor: { packs: [], sensitive_actions: ["money-movement"] } });
    expect(scoreDelegation(input, PROJECT).class).toBe("red");
  });

  test("automatic recomputation raises but never lowers", () => {
    expect(scoreDelegation(ticket("yellow-owner"), PROJECT).class).toBe("yellow-owner");
    expect(scoreDelegation(ticket("green", { reversibility: 3, size: 1 }), PROJECT).class).toBe("yellow-agent");
  });

  test("a named human may lower the score-derived class but not the floor", () => {
    const lowered = ticket(
      "yellow-agent",
      { reversibility: 3, size: 3, complexity: 3, spec: 1 },
      {
        lowered_by: {
          human: "Avery Owner",
          reason: "The measured blast radius is isolated by the existing flag.",
          at: "2026-09-30T12:00:00Z",
          from: "red",
        },
      },
    );
    expect(scoreDelegation(lowered, PROJECT).class).toBe("yellow-agent");

    const belowFloor = ticket(
      "green",
      {},
      {
        floor: { packs: ["pack-secure"], sensitive_actions: [] },
        lowered_by: {
          human: "Avery Owner",
          reason: "The pack matched a read-only path.",
          at: "2026-09-30T12:00:00Z",
          from: "yellow-owner",
        },
      },
    );
    expect(scoreDelegation(belowFloor, PROJECT).class).toBe("yellow-owner");
  });
});

test("a later assessment above the class a lowering started from supersedes the lowering", () => {
  const lowering = {
    human: "Avery Owner",
    reason: "The change is behind a flag that stays off.",
    at: "2026-09-30T12:00:00Z",
    from: "yellow-owner",
  } as const;
  const atTicketTime = ticket("yellow-agent", { reversibility: 3, size: 3, complexity: 1 }, { lowered_by: lowering });
  expect(scoreDelegation(atTicketTime, PROJECT)).toMatchObject({ class: "yellow-agent", lowered_by: lowering });

  const atMergeTime = ticket(
    "yellow-agent",
    { reversibility: 3, size: 3, complexity: 3, spec: 1 },
    { lowered_by: lowering },
  );
  const raised = scoreDelegation(atMergeTime, PROJECT);
  expect(raised).toMatchObject({ class: "red", lowered_by: { ...lowering, superseded: true } });

  const rescored = scoreDelegation({ delegation: { ...raised, factors: FACTORS } }, PROJECT);
  expect(rescored).toMatchObject({ class: "red", lowered_by: { superseded: true } });
});

test("ak delegation reads the ticket and the named project record and prints the ticket delegation shape", () => {
  const root = makeTree({});
  mkdirSync(join(root, "work"), { recursive: true });
  writeFileSync(join(root, "work", "ticket.json"), readFileSync(join(FIXTURES, "valid.ticket.json")));
  writeFileSync(join(root, "work", "project.json"), readFileSync(join(FIXTURES, "valid.project.json")));
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(["delegation", "work/ticket.json", "--project", "work/project.json"], {
    cwd: root,
    io: { out: (line) => out.push(line), err: (line) => err.push(line) },
  });
  expect(code).toBe(0);
  expect(err).toEqual([]);
  expect(JSON.parse(out.join("\n"))).toMatchObject({
    class: "yellow-agent",
    stage: "ticket",
    floor: { packs: ["pack-data"], sensitive_actions: [] },
    factors: { reversibility: { score: 2 } },
    lowered_by: null,
  });
});

const SHARED_PROJECT: DelegationProject = {
  guidance: {
    delegation: {
      weights: { reversibility: 1, size: 1, complexity: 1, spec: 1, verification: 1 },
      cut_points: { yellow_agent: 4, yellow_owner: 7, red: 10 },
      enforcement: "advisory",
      shared_surfaces: [
        { path: "src/shared/**", class: "yellow-owner", reason: "Many features import the shared helpers." },
        { path: "src/core/**", class: "red", reason: "Every feature runs on the core runtime." },
      ],
    },
  },
};

describe("shared-surface floor", () => {
  test("a shared surface the change lists sets its declared floor", () => {
    const input = ticket(
      "green",
      {},
      { floor: { packs: [], sensitive_actions: [], shared_surfaces: ["src/shared/**"] } },
    );
    expect(scoreDelegation(input, SHARED_PROJECT).class).toBe("yellow-owner");
  });

  test("a listed shared surface the project does not declare is refused", () => {
    const input = ticket(
      "green",
      {},
      { floor: { packs: [], sensitive_actions: [], shared_surfaces: ["src/nope/**"] } },
    );
    expect(() => scoreDelegation(input, SHARED_PROJECT)).toThrow(
      "ticket names a shared surface the project record does not declare: src/nope/**",
    );
  });
});

function declare(...classes: ("red" | "yellow-agent")[]): DelegationProject {
  return {
    guidance: {
      delegation: {
        ...sharedGuidance(),
        shared_surfaces: classes.map((declared) => ({
          path: "src/core/**",
          class: declared,
          reason: "A declaration.",
        })),
      },
    },
  };
}

function sharedGuidance(): NonNullable<DelegationProject["guidance"]["delegation"]> {
  const guidance = SHARED_PROJECT.guidance.delegation;
  if (guidance === undefined) throw new Error("SHARED_PROJECT has no delegation guidance");
  return guidance;
}

describe("merge-stage scoring", () => {
  test("merge stage raises above the ticket class when a changed path matches a declared surface", () => {
    const merged = scoreMergeStage(ticket("green"), SHARED_PROJECT, ["src/core/runtime.ts"]);
    expect(merged).toMatchObject({ class: "red", stage: "merge", floor: { shared_surfaces: ["src/core/**"] } });
  });

  test("merge stage never returns a class below the ticket class", () => {
    const merged = scoreMergeStage(ticket("yellow-owner"), SHARED_PROJECT, ["docs/readme.md"], { factors: FACTORS });
    expect(merged.class).toBe("yellow-owner");
  });

  test("the merge-stage seed comes only from the ticket block, never from evidence", () => {
    const evidence: DelegationEvidence = { factors: FACTORS };
    // A class key smuggled into the evidence object has no slot in its type; the scorer must not read it.
    Object.assign(evidence, { class: "red" });
    const merged = scoreMergeStage(ticket("green"), SHARED_PROJECT, ["docs/readme.md"], evidence);
    expect(merged.class).toBe("green");
  });

  test("merge stage keeps the union of the ticket floor and the evidence floor", () => {
    const input = ticket(
      "green",
      {},
      { floor: { packs: ["pack-data"], sensitive_actions: [], shared_surfaces: ["src/shared/**"] } },
    );
    const merged = scoreMergeStage(input, SHARED_PROJECT, ["src/other.ts"], {
      floor: { packs: ["pack-secure"], sensitive_actions: ["dependency-add"], shared_surfaces: ["src/core/**"] },
    });
    expect(merged.floor.packs).toEqual(["pack-data", "pack-secure"]);
    expect(merged.floor.sensitive_actions).toEqual(["dependency-add"]);
    expect(merged.floor.shared_surfaces).toEqual(["src/shared/**", "src/core/**"]);
    expect(merged.class).toBe("red");
  });

  test("a surface declared twice keeps the higher class in either order", () => {
    for (const project of [declare("red", "yellow-agent"), declare("yellow-agent", "red")]) {
      expect(scoreMergeStage(ticket("green"), project, ["src/core/a.ts"]).class).toBe("red");
      const listed = ticket(
        "green",
        {},
        { floor: { packs: [], sensitive_actions: [], shared_surfaces: ["src/core/**"] } },
      );
      expect(scoreDelegation(listed, project).class).toBe("red");
    }
  });

  test("a named human's merge-stage lowering returns to the ticket class and does not cross a shared-surface floor", () => {
    const lowering = {
      human: "Avery Owner",
      reason: "The measured blast radius is isolated by the existing flag.",
      at: "2026-09-30T12:00:00Z",
      from: "red",
    } as const;
    const input = ticket(
      "yellow-agent",
      { reversibility: 3, size: 3, complexity: 3, spec: 1 },
      { lowered_by: lowering },
    );
    expect(scoreMergeStage(input, SHARED_PROJECT, ["docs/readme.md"]).class).toBe("yellow-agent");
    expect(scoreMergeStage(input, SHARED_PROJECT, ["src/shared/util.ts"]).class).toBe("yellow-owner");
  });
});

function fixtureTree() {
  const root = makeTree({});
  writeFileSync(join(root, "ticket.json"), JSON.stringify(validTicket));
  writeFileSync(join(root, "project.json"), JSON.stringify(validProject));
  return root;
}

function runDelegation(root: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(["delegation", ...argv], {
    cwd: root,
    io: { out: (line) => out.push(line), err: (line) => err.push(line) },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function gitIn(root: string, args: string[]): string {
  const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

describe("merge-stage command flags", () => {
  const run = runDelegation;

  test("--stage merge without --base exits 1 and names --base", () => {
    const result = run(fixtureTree(), "ticket.json", "--project", "project.json", "--stage", "merge");
    expect(result.code).toBe(1);
    expect(result.err).toContain("--base");
    expect(result.out).toBe("");
  });

  test("--base without --stage merge exits 1", () => {
    const result = run(fixtureTree(), "ticket.json", "--project", "project.json", "--base", "HEAD");
    expect(result.code).toBe(1);
    expect(result.err).toContain("--stage merge");
  });

  test("--stage with another value exits 1 and names the allowed values", () => {
    const result = run(fixtureTree(), "ticket.json", "--project", "project.json", "--stage", "sideways");
    expect(result.code).toBe(1);
    expect(result.err).toContain("ticket or merge");
  });

  test("an unresolvable revision exits 1 and names the revision", () => {
    const result = run(
      fixtureTree(),
      "ticket.json",
      "--project",
      "project.json",
      "--stage",
      "merge",
      "--base",
      "no-such-rev",
    );
    expect(result.code).toBe(1);
    expect(result.err).toContain("no-such-rev");
  });

  test("a missing evidence file exits 1 and names the file", () => {
    const root = fixtureTree();
    gitIn(root, ["init", "-b", "main", "."]);
    gitIn(root, ["config", "user.email", "t@example.invalid"]);
    gitIn(root, ["config", "user.name", "T"]);
    gitIn(root, ["add", "."]);
    gitIn(root, ["commit", "-m", "base"]);
    const base = gitIn(root, ["rev-parse", "HEAD"]);
    const result = run(
      root,
      "ticket.json",
      "--project",
      "project.json",
      "--stage",
      "merge",
      "--base",
      base,
      "--evidence",
      "absent.json",
    );
    expect(result.code).toBe(1);
    expect(result.err).toContain("absent.json");
  });
});

test("ak delegation --stage merge prints the merge record for a changed shared surface", () => {
  const root = makeTree({});
  const git = (args: string[]) => gitIn(root, args);
  git(["init", "-b", "main", "."]);
  git(["config", "user.email", "t@example.invalid"]);
  git(["config", "user.name", "T"]);
  const project = {
    ...validProject,
    guidance: {
      ...validProject.guidance,
      delegation: {
        ...validProject.guidance.delegation,
        shared_surfaces: [{ path: "src/shared/**", class: "red", reason: "Every feature imports the shared helpers." }],
      },
    },
  };
  writeFileSync(join(root, "ticket.json"), JSON.stringify(validTicket));
  writeFileSync(join(root, "project.json"), JSON.stringify(project));
  git(["add", "."]);
  git(["commit", "-m", "base"]);
  const base = git(["rev-parse", "HEAD"]);
  mkdirSync(join(root, "src", "shared"), { recursive: true });
  writeFileSync(join(root, "src", "shared", "util.ts"), "export const x = 1;\n");
  git(["add", "."]);
  git(["commit", "-m", "change"]);
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(["delegation", "ticket.json", "--project", "project.json", "--stage", "merge", "--base", base], {
    cwd: root,
    io: { out: (line) => out.push(line), err: (line) => err.push(line) },
  });
  expect(code).toBe(0);
  expect(err).toEqual([]);
  expect(JSON.parse(out.join("\n"))).toMatchObject({
    class: "red",
    stage: "merge",
    floor: { packs: ["pack-data"], shared_surfaces: ["src/shared/**"] },
  });
});

function sharedSurfaceRepo() {
  const root = makeTree({});
  const git = (args: string[]) => gitIn(root, args);
  git(["init", "-b", "main", "."]);
  git(["config", "user.email", "t@example.invalid"]);
  git(["config", "user.name", "T"]);
  const project = {
    ...validProject,
    guidance: {
      ...validProject.guidance,
      delegation: {
        ...validProject.guidance.delegation,
        shared_surfaces: [{ path: "src/shared/**", class: "red", reason: "Every feature imports the shared helpers." }],
      },
    },
  };
  writeFileSync(join(root, "ticket.json"), JSON.stringify(validTicket));
  writeFileSync(join(root, "project.json"), JSON.stringify(project));
  mkdirSync(join(root, "src", "shared"), { recursive: true });
  writeFileSync(join(root, "src", "shared", "util.ts"), "export const shared = 1;\nexport const other = 2;\n");
  git(["add", "."]);
  git(["commit", "-m", "base"]);
  const merge = (base: string): string => {
    const out: string[] = [];
    const err: string[] = [];
    const code = runCli(
      ["delegation", "ticket.json", "--project", "project.json", "--stage", "merge", "--base", base],
      {
        cwd: root,
        io: { out: (line) => out.push(line), err: (line) => err.push(line) },
      },
    );
    expect(err).toEqual([]);
    expect(code).toBe(0);
    return out.join("\n");
  };
  return { root, git, merge };
}

test("ak delegation --stage merge counts a file renamed out of a shared surface", () => {
  const { root, git, merge } = sharedSurfaceRepo();
  const base = git(["rev-parse", "HEAD"]);
  mkdirSync(join(root, "lib"), { recursive: true });
  git(["mv", "src/shared/util.ts", "lib/util.ts"]);
  git(["commit", "-m", "move"]);
  expect(JSON.parse(merge(base))).toMatchObject({ class: "red", floor: { shared_surfaces: ["src/shared/**"] } });
});

test("ak delegation --stage merge lists a gitlink path when .gitmodules ignore=all", () => {
  const root = makeTree({});
  const git = (args: string[]) => gitIn(root, args);
  git(["init", "-b", "main", "."]);
  git(["config", "user.email", "t@example.invalid"]);
  git(["config", "user.name", "T"]);
  const project = {
    ...validProject,
    guidance: {
      ...validProject.guidance,
      delegation: {
        ...validProject.guidance.delegation,
        shared_surfaces: [{ path: "vendor/lib", class: "red", reason: "Vendored gitlink." }],
      },
    },
  };
  writeFileSync(join(root, "ticket.json"), JSON.stringify(validTicket));
  writeFileSync(join(root, "project.json"), JSON.stringify(project));
  git(["add", "."]);
  git(["commit", "-m", "base"]);
  const base = git(["rev-parse", "HEAD"]);
  const pin = git(["rev-parse", "HEAD"]);
  writeFileSync(
    join(root, ".gitmodules"),
    '[submodule "vendor/lib"]\n\tpath = vendor/lib\n\turl = ./vendor/lib\n\tignore = all\n',
  );
  git(["add", ".gitmodules"]);
  git(["update-index", "--add", "--cacheinfo", `160000,${pin},vendor/lib`]);
  git(["commit", "-m", "add gitlink ignore=all"]);
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(["delegation", "ticket.json", "--project", "project.json", "--stage", "merge", "--base", base], {
    cwd: root,
    io: { out: (line) => out.push(line), err: (line) => err.push(line) },
  });
  expect({ code, err }).toEqual({ code: 0, err: [] });
  expect(JSON.parse(out.join("\n"))).toMatchObject({ floor: { shared_surfaces: ["vendor/lib"] } });
});

test("ak delegation --stage merge ignores shared-surface changes made only on the base branch", () => {
  const { root, git, merge } = sharedSurfaceRepo();
  git(["checkout", "-b", "feature"]);
  writeFileSync(join(root, "notes.md"), "notes\n");
  git(["add", "."]);
  git(["commit", "-m", "feature"]);
  git(["checkout", "main"]);
  writeFileSync(join(root, "src", "shared", "util.ts"), "export const shared = 3;\n");
  git(["commit", "-am", "main moves on"]);
  git(["checkout", "feature"]);
  expect(JSON.parse(merge("main"))).not.toMatchObject({ floor: { shared_surfaces: ["src/shared/**"] } });
});

/** A repository at the first review round, with that round's record kept in `round-1.json`. */
function reviewedRepo() {
  const repo = sharedSurfaceRepo();
  const { root, git } = repo;
  const base = git(["rev-parse", "HEAD"]);
  writeFileSync(join(root, "notes.md"), "notes\n");
  git(["add", "."]);
  git(["commit", "-m", "first round"]);
  writeFileSync(join(root, "round-1.json"), repo.merge(base));
  const run = (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = runCli(["delegation", "ticket.json", "--project", "project.json", ...argv], {
      cwd: root,
      io: { out: (line) => out.push(line), err: (line) => err.push(line) },
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const previous = (file: string, ...argv: string[]) =>
    run("--stage", "merge", "--base", base, "--previous", file, ...argv);
  return { ...repo, base, run, previous };
}

describe("ak delegation --stage merge --previous", () => {
  test("the record without --previous holds no review_surface_changed", () => {
    const { root } = reviewedRepo();
    expect(JSON.parse(readFileSync(join(root, "round-1.json"), "utf8"))).not.toHaveProperty("review_surface_changed");
  });

  test("is false when the delta touches no new surface, pack or sensitive action", () => {
    const { root, git, previous } = reviewedRepo();
    writeFileSync(join(root, "notes.md"), "more notes\n");
    git(["commit", "-am", "a fix"]);
    const result = previous("round-1.json");
    expect({ code: result.code, err: result.err }).toEqual({ code: 0, err: "" });
    expect(JSON.parse(result.out)).toMatchObject({ stage: "merge", review_surface_changed: false });
  });

  test("is true when the delta newly touches a shared surface, and false again once the last record holds it", () => {
    const { root, git, previous } = reviewedRepo();
    writeFileSync(join(root, "src", "shared", "util.ts"), "export const shared = 2;\n");
    git(["commit", "-am", "touch the shared helper"]);
    const second = previous("round-1.json");
    expect(JSON.parse(second.out)).toMatchObject({
      class: "red",
      floor: { shared_surfaces: ["src/shared/**"] },
      review_surface_changed: true,
    });
    // The second round's record is the next round's previous record, with the field it carries.
    writeFileSync(join(root, "round-2.json"), second.out);
    const third = previous("round-2.json");
    expect({ code: third.code, err: third.err }).toEqual({ code: 0, err: "" });
    expect(JSON.parse(third.out)).toMatchObject({ class: "red", review_surface_changed: false });
  });

  test.each([
    ["a sensitive action", { floor: { sensitive_actions: ["dependency-add"] } }],
    ["a pack with a floor", { floor: { packs: ["pack-secure"] } }],
  ])("is true when the evidence newly names %s", (_name, evidence) => {
    const { root, previous } = reviewedRepo();
    writeFileSync(join(root, "evidence.json"), JSON.stringify(evidence));
    const result = previous("round-1.json", "--evidence", "evidence.json");
    expect({ code: result.code, err: result.err }).toEqual({ code: 0, err: "" });
    expect(JSON.parse(result.out)).toMatchObject({ review_surface_changed: true });
  });

  test("is false when the evidence newly names a pack that sets no floor", () => {
    const { root, previous } = reviewedRepo();
    writeFileSync(join(root, "evidence.json"), JSON.stringify({ floor: { packs: ["pack-test"] } }));
    const result = previous("round-1.json", "--evidence", "evidence.json");
    expect({ code: result.code, err: result.err }).toEqual({ code: 0, err: "" });
    expect(JSON.parse(result.out)).toMatchObject({
      floor: { packs: ["pack-data", "pack-test"] },
      review_surface_changed: false,
    });
  });

  test("scores the class the same with and without --previous", () => {
    const { root, git, base, run, previous } = reviewedRepo();
    writeFileSync(join(root, "src", "shared", "util.ts"), "export const shared = 2;\n");
    git(["commit", "-am", "touch the shared helper"]);
    const alone = parseJson(run("--stage", "merge", "--base", base).out);
    expect(parseJson(previous("round-1.json").out)).toEqual(updated(alone, ["review_surface_changed"], () => true));
  });

  test("refuses a previous record it cannot compare, before it prints anything", () => {
    const { root, previous, run } = reviewedRepo();
    const first = parseJson(readFileSync(join(root, "round-1.json"), "utf8"));
    const changed = (key: string, value: JsonValue) => JSON.stringify(updated(first, [key], () => value));
    writeFileSync(join(root, "not-json.json"), "{");
    writeFileSync(join(root, "ticket-stage.json"), changed("stage", "ticket"));
    writeFileSync(join(root, "extra-key.json"), changed("approved", true));
    writeFileSync(join(root, "wrong-type.json"), changed("review_surface_changed", "no"));
    for (const [file, message] of [
      ["absent.json", "previous record does not exist: absent.json"],
      ["not-json.json", "previous record not-json.json is not JSON"],
      ["ticket-stage.json", "previous record ticket-stage.json is not a merge-stage record"],
      ["extra-key.json", "previous record extra-key.json is not a delegation record"],
      ["wrong-type.json", "previous record wrong-type.json is not a delegation record"],
    ] as const) {
      const result = previous(file);
      expect({ file, code: result.code, out: result.out }).toEqual({ file, code: 1, out: "" });
      expect(result.err).toContain(message);
    }
    const ticketStage = run("--previous", "round-1.json");
    expect({ code: ticketStage.code, out: ticketStage.out }).toEqual({ code: 1, out: "" });
    expect(ticketStage.err).toContain("--previous requires --stage merge");
  });
});

test("ak delegation names the block a record lacks", () => {
  const root = makeTree({});
  writeFileSync(join(root, "ticket.json"), JSON.stringify(validTicket));
  writeFileSync(join(root, "bare-ticket.json"), JSON.stringify({ ...validTicket, delegation: undefined }));
  writeFileSync(join(root, "project.json"), JSON.stringify(validProject));
  writeFileSync(
    join(root, "bare-project.json"),
    JSON.stringify({ ...validProject, guidance: { ...validProject.guidance, delegation: undefined } }),
  );
  const run = (...argv: string[]) => {
    const err: string[] = [];
    const code = runCli(["delegation", ...argv], { cwd: root, io: { out: () => {}, err: (line) => err.push(line) } });
    return { code, err: err.join("\n") };
  };
  expect(run("bare-ticket.json", "--project", "project.json")).toEqual({
    code: 1,
    err: "ak delegation: ticket has no delegation block to score",
  });
  expect(run("ticket.json").code).toBe(2);
  expect(run("ticket.json", "--project", "bare-project.json")).toEqual({
    code: 1,
    err: "ak delegation: project has no guidance.delegation block (weights and cut points)",
  });
});

test("the bare scorer command the packaged super-bound body names scores with a current agent-kit CLI and is absent without one", () => {
  const { catalog } = loadCatalog(REPO);
  if (catalog === null) throw new Error("no catalog");
  const { files } = planBundle({ root: packagingRoot(), catalog }, "claude-code", {});
  const skill = files.get("skills/super-bound/SKILL.md");
  const script = files.get("bin/ak");
  if (skill === undefined || script === undefined) throw new Error("the bundle lacks super-bound or bin/ak");
  const root = makeTree({});
  mkdirSync(join(root, "path"));
  writeFileSync(join(root, "path", "ak"), script.contents, { mode: 0o755 });
  writeFileSync(join(root, "ticket.json"), JSON.stringify(validTicket));
  writeFileSync(join(root, "project.json"), JSON.stringify(validProject));

  // The packaged body is the generated interface a host reads: every scorer command it prints must run.
  const body = skill.contents.replace(/\s+/g, " ");
  const commands = [...body.matchAll(/`([^`]*\bdelegation <ticket> --project <project-record>)`/g)].map(
    (match) => match[1] ?? "",
  );
  expect(commands).toEqual(Array(2).fill("ak delegation <ticket> --project <project-record>"));
  expect(body).toContain("A current agent-kit CLI is a prerequisite");
  const bun = dirname(process.execPath);
  const ak = (command: string, ticketPath: string, path = `${join(root, "path")}:${bun}`) => {
    const [program = "", ...argv] = command
      .replace("<ticket>", ticketPath)
      .replace("<project-record>", "project.json")
      .split(" ");
    return spawnSync(program, argv, { cwd: root, encoding: "utf8", env: { PATH: path } });
  };

  const expected: string[] = [];
  runCli(["delegation", "ticket.json", "--project", "project.json"], {
    cwd: root,
    io: { out: (line) => expected.push(line), err: () => {} },
  });
  const [command = ""] = commands;
  const scored = ak(command, "ticket.json");
  expect({ status: scored.status, stderr: scored.stderr }).toEqual({ status: 0, stderr: "" });
  expect(scored.stdout.trimEnd()).toBe(expected.join("\n"));

  const missing = ak(command, "absent.json");
  expect({ status: missing.status, stderr: missing.stderr.trimEnd(), stdout: missing.stdout }).toEqual({
    status: 1,
    stderr: "ak delegation: ticket does not exist: absent.json",
    stdout: "",
  });
  expect(ak(command, "ticket.json", bun).error).toMatchObject({ code: "ENOENT" });
}, 60_000);

/** An evidence file as a person might write it: the members may be of the wrong type. */
interface EvidenceFile {
  floor?: { [key: string]: JsonValue };
  factors?: { [key: string]: JsonValue };
}

function mergeRepo(evidence?: EvidenceFile) {
  const root = fixtureTree();
  gitIn(root, ["init", "-b", "main", "."]);
  gitIn(root, ["config", "user.email", "t@example.invalid"]);
  gitIn(root, ["config", "user.name", "T"]);
  gitIn(root, ["add", "."]);
  gitIn(root, ["commit", "-m", "base"]);
  if (evidence !== undefined) writeFileSync(join(root, "evidence.json"), JSON.stringify(evidence));
  return { root, base: gitIn(root, ["rev-parse", "HEAD"]) };
}

describe("merge-stage evidence validation", () => {
  const refused: [string, EvidenceFile][] = [
    ["a non-array floor member", { floor: { packs: { not: "array" } } }],
    ["a number as a floor member", { floor: { packs: 42 } }],
    ["a null floor member", { floor: { sensitive_actions: null } }],
    ["an unknown floor key", { floor: { sensitive_action: ["money-movement"] } }],
    ["an unknown sensitive action", { floor: { sensitive_actions: ["not-an-action"] } }],
    ["a malformed factor", { factors: { size: 1 } }],
  ];
  for (const [label, evidence] of refused) {
    test(`${label} is refused, naming the file and the schema cause`, () => {
      const { root, base } = mergeRepo(evidence);
      const result = runDelegation(
        root,
        "ticket.json",
        "--project",
        "project.json",
        "--stage",
        "merge",
        "--base",
        base,
        "--evidence",
        "evidence.json",
      );
      expect(result.code).toBe(1);
      expect(result.out).toBe("");
      expect(result.err).toContain("evidence evidence.json does not match its schema:");
      expect(result.err).not.toContain("Spread syntax");
    });
  }

  test("a well-formed partial floor is accepted and unioned", () => {
    const { root, base } = mergeRepo({ floor: { sensitive_actions: ["money-movement"] } });
    const result = runDelegation(
      root,
      "ticket.json",
      "--project",
      "project.json",
      "--stage",
      "merge",
      "--base",
      base,
      "--evidence",
      "evidence.json",
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ class: "red", floor: { sensitive_actions: ["money-movement"] } });
  });
});

describe("the generated ak command at the merge stage", () => {
  test("accepts --stage merge with --base, --head and --evidence, and refuses what the repository CLI refuses", () => {
    const { catalog } = loadCatalog(REPO);
    if (catalog === null) throw new Error("no catalog");
    const { files } = planBundle({ root: packagingRoot(), catalog }, "claude-code", {});
    const script = files.get("bin/ak");
    if (script === undefined) throw new Error("the bundle lacks bin/ak");
    const { root } = sharedSurfaceRepo();
    const base = gitIn(root, ["rev-parse", "HEAD"]);
    writeFileSync(join(root, "src", "shared", "util.ts"), "export const shared = 2;\n");
    gitIn(root, ["commit", "-am", "touch the shared helper"]);
    mkdirSync(join(root, "path"));
    writeFileSync(join(root, "path", "ak"), script.contents, { mode: 0o755 });
    writeFileSync(join(root, "evidence.json"), JSON.stringify({ floor: { sensitive_actions: ["dependency-add"] } }));
    writeFileSync(join(root, "bad-evidence.json"), JSON.stringify({ floor: { packs: null } }));
    const ak = (...argv: string[]) =>
      spawnSync(join(root, "path", "ak"), ["delegation", "ticket.json", "--project", "project.json", ...argv], {
        cwd: root,
        encoding: "utf8",
        env: { PATH: `${join(root, "path")}:${dirname(process.execPath)}:/usr/bin:/bin` },
      });

    const scored = ak("--stage", "merge", "--base", base);
    expect({ status: scored.status, stderr: scored.stderr }).toEqual({ status: 0, stderr: "" });
    expect(JSON.parse(scored.stdout)).toMatchObject({
      class: "red",
      stage: "merge",
      floor: { shared_surfaces: ["src/shared/**"] },
    });

    const withEvidence = ak("--stage", "merge", "--base", base, "--head", "HEAD", "--evidence", "evidence.json");
    expect(withEvidence.status).toBe(0);
    expect(JSON.parse(withEvidence.stdout)).toMatchObject({ floor: { sensitive_actions: ["dependency-add"] } });

    const head = gitIn(root, ["rev-parse", "HEAD"]);
    const unchanged = ak("--stage", "merge", "--base", head, "--head", head);
    expect(unchanged.status).toBe(0);
    expect(JSON.parse(unchanged.stdout)).not.toMatchObject({ floor: { shared_surfaces: ["src/shared/**"] } });

    expect(ak("--stage", "merge")).toMatchObject({ status: 1 });
    expect(ak("--stage", "merge").stderr).toContain("--base");
    expect(ak("--base", base)).toMatchObject({ status: 1 });
    expect(ak("--stage", "merge", "--base", base, "--evidence", "bad-evidence.json").stderr).toContain(
      "evidence bad-evidence.json does not match its schema:",
    );
    expect(ak("--stage", "sideways").status).toBe(1);
    expect(ak("--bogus", "x").status).toBe(2);

    writeFileSync(join(root, "round-1.json"), ak("--stage", "merge", "--base", head, "--head", head).stdout);
    const compared = ak("--stage", "merge", "--base", base, "--previous", "round-1.json");
    expect({ status: compared.status, stderr: compared.stderr }).toEqual({ status: 0, stderr: "" });
    expect(JSON.parse(compared.stdout)).toMatchObject({ class: "red", review_surface_changed: true });
    expect(ak("--previous", "round-1.json").stderr).toContain("--previous requires --stage merge");
    expect(ak("--stage", "merge", "--base", base, "--previous", "absent.json").stderr).toContain(
      "previous record does not exist: absent.json",
    );
  }, 60_000);
});
