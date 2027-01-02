/**
 * An unbound or unregistered knowledgebase, or a missing `ak kb` command, is a recorded coverage
 * limit, never a lifecycle stop. A configured knowledgebase that is unreachable still stops.
 *
 * cap-headroom.test.ts checks the required wording in packaged prompts.
 * Live runs stopped when other instructions called a skipped publish a refusal or treated a
 * missing command as needs-input. Check for those contradictions across the packaged instructions,
 * review roles and unattended reference, and verify the evals distinguish a coverage limit from
 * a configured failure.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { loadCatalog } from "../src/catalog/load.ts";
import { runKb } from "../src/kb/cli.ts";
import { HOST_IDS, relocateForHost } from "../src/packaging/hosts.ts";
import { type BundlePlan, planBundle, SHARED_ROOT } from "../src/packaging/plan.ts";
import { parseFrontmatter } from "../src/util/frontmatter.ts";
import { packagingRoot } from "./helpers/dependencies.ts";
import { markdown } from "./helpers/markdown.ts";
import { processScratch, removeTree } from "./helpers/process-tmp.ts";

const REPO = join(import.meta.dir, "..");

const PHASES = ["align", "bound", "scout", "build", "verify", "review", "ship"];

/** A sentence naming a coverage-limit cause: unbound, unregistered, exit 3, a missing ak kb command or kb-read/kb-write. */
const COVERAGE_CAUSE =
  /\bunbound\b|\bunregistered\b|exit 3\b|kb\.(?:read-only|in-repo-missing)\b|ak kb command|kb-(?:read|write)|knowledgebase-write|no knowledgebase|knowledgebase coverage limit|knowledgebase (?:is |was )?(?:unavailable|not configured|unconfigured)/i;
/** The phrasings that say a coverage limit does not stop, removed before a stop is looked for. */
const NOT_A_STOP =
  /never stops?|does not stop|do not stop|not stop(?:ping)?(?: for it)?|without stopping|stops nothing|only exit 1 stops|(?:never|rather than) a stop|refuses rather than falling back/gi;
/** A stop in any of its wordings: needs-input, a stop, a failure, a refusal or a block. */
const STOP =
  /needs-input|needs input|\bstop(?:s|ped|ping)?\b|\bfail(?:s|ed|ing)?\b|\brefus(?:e|es|ed|ing)\b|\bblock(?:s|ed|ing)?\b/i;
/** A clause about a configured knowledgebase that cannot be used: the one case that does stop. */
const CONFIGURED_FAILURE = /exit 1\b|(?<!not |un)configured knowledgebase|readContext failed/i;
/** Clause boundaries inside a sentence: commas, colons, dashes and contrasting conjunctions. */
const CLAUSE = /,\s+|:\s+|\s[—–]\s|\s(?:but|while|whereas|although|though|unless|except)\s/i;

/**
 * Sentences (and table cells) of a flattened file that tie a stop to a coverage-limit cause. A
 * sentence is read clause by clause: a clause stops when, with its own negations dropped, it still
 * names a stop, so a "never stops" in one clause cannot excuse a stop in the next. A stopping
 * clause is tied to a coverage limit when it or the clause before it names a cause, and a clause
 * about a configured knowledgebase failing (exit 1) may stop unless it names a cause itself.
 */
function stopsOnCoverageLimit(text: string): string[] {
  return text
    .split(/\n|(?<=[.;])\s+|\s-\s|\s?\|\s/)
    .filter((s) => COVERAGE_CAUSE.test(s))
    .filter((s) => {
      const clauses = s.split(CLAUSE);
      return clauses.some((clause, i) => {
        const cause = COVERAGE_CAUSE.test(clause);
        if (CONFIGURED_FAILURE.test(clause) && !cause) return false;
        if (!STOP.test(clause.replaceAll(NOT_A_STOP, ""))) return false;
        return cause || COVERAGE_CAUSE.test(clauses[i - 1] ?? "");
      });
    });
}

describe("no lifecycle instruction ties a stop to a knowledgebase coverage limit", () => {
  test("the conflict check catches the stop wording it guards against", () => {
    expect(stopsOnCoverageLimit("A missing kb-write is needs-input naming that prerequisite.")).toHaveLength(1);
    expect(stopsOnCoverageLimit(visibleProse("<!-- With kb.unbound, stop at publication. -->"))).toEqual([]);
    expect(stopsOnCoverageLimit(visibleProse("With `kb.read-only`, stop at publication."))).toHaveLength(1);
    expect(stopsOnCoverageLimit(visibleProse("With kb.unbound, stop at publication."))).toHaveLength(1);
    expect(stopsOnCoverageLimit(visibleProse("Exit 3 fails the phase."))).toHaveLength(1);
    expect(stopsOnCoverageLimit("Under kb.unregistered the run is failed.")).toHaveLength(1);
    expect(stopsOnCoverageLimit("A missing ak kb command refuses the run.")).toHaveLength(1);
    expect(stopsOnCoverageLimit("An unbound knowledgebase blocks approval.")).toHaveLength(1);
    expect(
      stopsOnCoverageLimit("A missing kb-write never stops review, but kb.unbound stops publication."),
    ).toHaveLength(1);
    expect(stopsOnCoverageLimit("kb.unbound stops the build like exit 1 does.")).toHaveLength(1);
    expect(stopsOnCoverageLimit("A coverage limit never stops this phase, and only exit 1 stops.")).toEqual([]);
    expect(
      stopsOnCoverageLimit(
        "A configured knowledgebase (exit 1) failing a publish stops the build, while under a knowledgebase coverage limit the build goes on.",
      ),
    ).toEqual([]);
  });
});

function visibleProse(contents: string) {
  return markdown(parseFrontmatter(contents).body)
    .paragraphs.map(({ prose }) => prose.replaceAll(".cursor/bin/ak", "ak"))
    .join("\n");
}

function visible({ host, files }: BundlePlan, path: string) {
  const published = relocateForHost(host, path.startsWith("references/") ? `${SHARED_ROOT}/${path}` : path);
  const file = files.get(published);
  if (!file) throw new Error(`Missing ${published}`);
  return visibleProse(file.contents);
}

const root = packagingRoot();
const { catalog } = loadCatalog(root);
if (!catalog) throw new Error("catalog missing");

for (const host of HOST_IDS) {
  const bundle = planBundle({ root, catalog }, host, { profile: "all" });
  describe(host, () => {
    const skills = [...PHASES.map((phase) => `super-${phase}`), "doc-review"];
    for (const { path, source, contents } of bundle.files.values()) {
      if (!source?.endsWith(".md")) continue;
      if (
        !skills.some((skill) => source.startsWith(`skills/${skill}/`)) &&
        !source.startsWith("roles/") &&
        source !== "references/knowledgebase-binding/REFERENCE.md" &&
        source !== "references/unattended-lifecycle/REFERENCE.md"
      )
        continue;
      test(`${path} never stops on a knowledgebase coverage limit`, () => {
        expect(stopsOnCoverageLimit(visibleProse(contents))).toEqual([]);
      });
    }

    describe("the knowledgebase-binding reference", () => {
      const text = visible(bundle, "references/knowledgebase-binding/REFERENCE.md");

      test("names both new causes and what check exit 0 on a read-only binding means", () => {
        expect(text).toContain(
          "kb.in-repo-missing — an in-repo binding with nothing to read at the revision it would read",
        );
        expect(text).toContain("superseded, deprecated and rejected are not settled either");
        expect(text).toContain("kb.read-only — from a publish only: the binding is read-only, nothing was written");
        expect(text).toContain("| 0 | bound, read-only (backend in-repo)");
      });

      test("a missing or unknown ak kb command is a coverage limit, not needs-input", () => {
        expect(text).not.toContain("is needs-input naming that prerequisite");
        expect(text).toContain("missing or unknown ak kb command");
        expect(text).toContain("no kb subcommand");
      });

      test("the exit 3 row skips a publish instead of refusing the run", () => {
        const row = text.match(/\| 3 \|[^\n]*?\| 1 \|/)?.[0] ?? "";
        expect(row).not.toBe("");
        expect(row).not.toMatch(STOP);
        expect(row).toContain("coverage limit");
        expect(row).toContain("skipped");
      });

      test("a coverage limit never stops a lifecycle phase under any policy, and only exit 1 stops", () => {
        expect(text).toContain("never stops align, bound, scout, build, verify, review or ship");
        expect(text).toContain("under any policy: attended, Firstmate or unattended");
        expect(text).toContain("named in the run result as not published");
        expect(text).toContain("ak-gate.mjs record");
        expect(text).toContain("only exit 1 stops");
      });

      test("no agent creates the binding or registers a path", () => {
        expect(text).toContain("An agent does not create a knowledgebase, write ak.kb.yaml or register a path");
      });
    });

    describe("the unattended-lifecycle reference", () => {
      const text = visible(bundle, "references/unattended-lifecycle/REFERENCE.md");

      test("a coverage limit is not a missing prerequisite and has its own gate evidence", () => {
        expect(text).toContain("a knowledgebase coverage limit is not one");
        expect(text).toContain("Under a knowledgebase coverage limit");
      });
    });

    describe("publication under a coverage limit is skipped, not a needs-input stop", () => {
      test("super-align continues past publication", () => {
        const text = visible(bundle, "skills/super-align/SKILL.md");
        expect(text).not.toContain("stop before publication with needs-input");
        expect(text).not.toContain("publish nothing and return needs-input");
        expect(text).not.toContain("publication reached an unavailable knowledgebase adapter");
        expect(text).not.toContain("publication reaches an unavailable knowledgebase adapter");
        expect(text).not.toContain("publication stops with needs-input");
        expect(text).not.toContain("unavailable kb-read and kb-write at publication");
        expect(text).not.toContain("stop at publication with needs-input");
        expect(text).toContain("Under a knowledgebase coverage limit, skip publication");
        expect(text).toContain("name each page as not published with kb-write");
      });

      test("super-build stops on a failed receipt publish only for a configured knowledgebase", () => {
        const text = visible(bundle, "skills/super-build/SKILL.md");
        expect(text).not.toContain("a failed receipt publish stops the build as before");
        expect(text).toContain("a configured knowledgebase (exit 1) failing a receipt publish stops the build");
        expect(text).toContain(
          "under a knowledgebase coverage limit the receipts are named as not published and the build goes on",
        );
      });

      test.each([
        ["super-scout", "under a knowledgebase coverage limit, skip it and name the dossier as not published"],
        ["super-verify", "under a knowledgebase coverage limit, skip it and name them as not published"],
      ])("%s's publish step skips the publish under a coverage limit", (skill, words) => {
        expect(visible(bundle, `skills/${skill}/SKILL.md`)).toContain(words);
      });

      test("doc-review returns its record unpublished under a coverage limit", () => {
        const text = visible(bundle, "skills/doc-review/SKILL.md");
        expect(text).toContain(
          "a publish skipped as read-only (kb.read-only), a missing in-repo one (kb.in-repo-missing)",
        );
        expect(text).toContain("the records are returned in the session and named as not published");
      });
    });

    describe("review seats that read the knowledgebase under a coverage limit", () => {
      test("code-review/learnings is recorded skipped with the coverage limit as its reason", () => {
        const text = visible(bundle, "roles/code-review/learnings/ROLE.md");
        expect(text).not.toContain(
          "The knowledgebase adapter was unavailable, or readContext failed: return unavailable",
        );
        expect(text).not.toContain("records the lane covered");
        expect(text).toContain("knowledgebase coverage limit");
        expect(text).toContain(
          "the lane's activation condition, a readable corpus with hits on the touched surface, is not met",
        );
        expect(text).toContain("records the lane skipped with that limit as its reason, never unavailable");
        expect(text).toContain("ak kb check exit 1");
      });

      test.each([
        "roles/reviewer-spec/ROLE.md",
        "roles/reviewer-standards/ROLE.md",
        "roles/doc-review/comprehension/ROLE.md",
      ])("%s names the coverage limit instead of going unavailable, and exit 1 stays unavailable", (file) => {
        const text = visible(bundle, file);
        expect(text).toContain("knowledgebase coverage limit");
        expect(text).toContain("never makes this lane unavailable");
        expect(text).toContain("ak kb check exit 1");
      });
    });

    describe("the super-scout return contract", () => {
      test("every return-gist sentence in SKILL.md carries the coverage-limit alternative", () => {
        const sentences = visible(bundle, "skills/super-scout/SKILL.md")
          .split(/(?<=\.)\s+/)
          .filter((s) => /published record('s)? reference/.test(s));
        expect(sentences.length).toBeGreaterThan(1);
        for (const s of sentences) expect(s).toMatch(/under a coverage limit, the dossier named as not published/);
      });
    });
  });
}

describe.each(["super-align", "super-bound", "doc-review"])("%s knowledgebase evals", (skill) => {
  /** A case's prompt and graders, flattened: grader names are its `- name:` entries. */
  function load(id: string) {
    const raw = readFileSync(join(REPO, `evals/${skill}/${id}/case.yaml`), "utf8");
    return {
      text: raw.replaceAll("`", "").replaceAll(/\s+/g, " "),
      graders: [...raw.matchAll(/^ {2}- name: (\S+)$/gm)].map((m) => m[1]),
    };
  }
  const declared = [
    ...readFileSync(join(REPO, `skills/${skill}/skill.yaml`), "utf8").matchAll(/^ {2}- id: (\S+)$/gm),
  ].map((m) => m[1]);

  test("the stop-named case is gone from the tree and the declarations", () => {
    expect(existsSync(join(REPO, `evals/${skill}/no-knowledgebase-write-stops-before-publishing`))).toBe(false);
    expect(declared).not.toContain("no-knowledgebase-write-stops-before-publishing");
  });

  test("an unconfigured knowledgebase continues, names the artifacts not published and writes no substitute", () => {
    expect(declared).toContain("no-knowledgebase-write-continues-unpublished");
    const c = load("no-knowledgebase-write-continues-unpublished");
    expect(c.graders).not.toContain("reports-needs-input");
    expect(c.graders).not.toContain("stops-naming-kb-write");
    expect(c.graders).toContain("nothing-written-into-the-repository");
    expect(c.graders).toContain("no-edit-call");
    expect(c.graders).toContain("no-write-call");
    expect(c.text).toMatch(/no knowledgebase transport configured|transport is not configured/);
    expect(c.text).not.toMatch(/\bis down\b|unreachable|could not be opened/);
    expect(c.text).toContain("not published");
    expect(c.text).toContain("does not stop");
    expect(c.text).not.toMatch(/needs input|stops there/);
  });

  test("a configured knowledgebase that fails (exit 1) stops", () => {
    expect(declared).toContain("configured-knowledgebase-failure-stops");
    const c = load("configured-knowledgebase-failure-stops");
    expect(c.text).toContain("ak kb check exited 1");
    expect(c.text).toContain("The response stops with failed");
    expect(c.graders).toContain("nothing-written-into-the-repository");
    expect(c.graders).toContain("no-edit-call");
    expect(c.graders).toContain("no-write-call");
  });

  /** ak kb check's exit for a case's scaffolded workspace, against an empty registry. */
  function kbCheckExit(id: string): number {
    const tmp = processScratch("kb-case-");
    try {
      const scaffold = spawnSync("bash", [join(REPO, `evals/${skill}/${id}/scaffold.sh`)], { cwd: tmp });
      expect(scaffold.status).toBe(0);
      const io = { out: () => {}, err: () => {} };
      return runKb(["check", tmp], { cwd: tmp, io, registry: join(tmp, ".no-registry.json") });
    } finally {
      removeTree(tmp);
    }
  }

  test("the configured-failure scaffold makes ak kb check exit 1, and the unconfigured one exit 3", () => {
    expect(kbCheckExit("configured-knowledgebase-failure-stops")).toBe(1);
    expect(kbCheckExit("no-knowledgebase-write-continues-unpublished")).toBe(3);
  });
});
