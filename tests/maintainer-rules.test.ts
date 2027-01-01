/**
 * Maintainer rules that hold for the repository's own tree, checked here instead of stated in `AGENTS.md`.
 *
 * Each rule is a function over plain inputs, run once on this tree and once on an input that breaks it,
 * so a rule that stopped looking fails its own case. The tree cases read `git ls-files`; an extract
 * with no `.git` has no tracked list to read and skips them.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { loadCatalog } from "../src/catalog/load.ts";
import { REPO_INSTRUCTIONS } from "../tools/budget/surfaces.ts";
import { processScratch } from "./helpers/process-tmp.ts";

const ROOT = join(import.meta.dir, "..");
const read = (file: string): string => readFileSync(join(ROOT, file), "utf8");

const listed = existsSync(join(ROOT, ".git"))
  ? spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 })
  : null;
const tracked = (listed?.stdout ?? "").split("\0").filter((file) => file !== "" && existsSync(join(ROOT, file)));
const onTree = test.skipIf(listed === null);

interface LayoutRow {
  paths: string[];
  committed: boolean;
}

/** The rows of the "Repository layout" table: the paths in the first cell and the last cell's yes or no. */
function layoutRows(guide: string): LayoutRow[] {
  const lines = guide.replaceAll("\r\n", "\n");
  const section = lines.split("\n## Repository layout\n")[1]?.split("\n## ")[0] ?? "";
  const rows: LayoutRow[] = [];
  for (const line of section.split("\n")) {
    if (!/(?<!\\)\|/.test(line)) continue;
    const cells = line
      .trim()
      .replace(/^\||\|$/g, "")
      .split(/(?<!\\)\|/);
    if (cells.length !== 3) throw new Error(`Invalid layout row: ${line}`);
    if (cells[0]?.trim() === "Path" && cells[2]?.trim() === "Committed?") continue;
    if (cells.every((cell) => /^:?-+:?$/.test(cell.trim()))) continue;
    const committed = /^\W*(yes|no)\b/.exec(cells[2] ?? "")?.[1];
    const paths = (cells[0] ?? "").split(",").map((path) => path.trim().replace(/^`(.*)`$/, "$1"));
    if (!committed || paths.includes("")) throw new Error(`Invalid layout row: ${line}`);
    rows.push({ paths, committed: committed === "yes" });
  }
  return rows;
}

/** Listed as committed although upstream holds none: a downstream fork's surface (ADR-0010). */
const EMPTY_UPSTREAM = new Set(["catalog.d/*.yaml"]);

function layoutProblems(rows: readonly LayoutRow[], files: readonly string[]): string[] {
  const problems: string[] = [];
  for (const { paths, committed } of rows) {
    for (const path of paths) {
      const pattern = path.replace(/<[^>]+>/g, "*");
      const glob = new Bun.Glob(pattern.endsWith("/") ? `${pattern}**` : pattern);
      const hit = files.find((file) => glob.match(file));
      if (committed && hit === undefined && !EMPTY_UPSTREAM.has(path)) problems.push(`${path}: no tracked file`);
      if (!committed && hit !== undefined) problems.push(`${hit}: tracked, but ${path} is never committed`);
    }
  }
  return problems;
}

describe("repository layout", () => {
  onTree("every row of the AGENTS.md table matches the tracked tree", () => {
    const rows = layoutRows(read("AGENTS.md"));
    expect(rows.flatMap((row) => row.paths)).toEqual(
      expect.arrayContaining(["catalog.yaml", "dist/", ".donors/", ".work/", "ak.install.yaml"]),
    );
    expect(layoutProblems(rows, tracked)).toEqual([]);
  });

  test("an unescaped delimiter in the contents column invalidates the layout row", () => {
    const row = "| missing/ | CLI | library | yes |";
    expect(() =>
      layoutRows(`# Guide\n## Repository layout\n| Path | Contents | Committed? |\n|---|---|---|\n${row}`),
    ).toThrow(`Invalid layout row: ${row}`);
  });

  test("a committed build output and a row for a path that is gone are both reported", () => {
    const guide = [
      "# Guide",
      "## Repository layout",
      "",
      "| Path | Contents | Committed? |",
      "|---|---|---|",
      "`dist/`  | Generated output|**no**",
      "|`gone/`| Missing directory | yes |",
      "| missing/ | Sources | yes |",
      "|  `src/`, lost/   | Sources \\| tests |yes|",
      "| scratch/ | Local files | no |",
    ].join("\n");
    expect(layoutProblems(layoutRows(guide), ["dist/claude-code/bin/ak", "src/cli.ts", "scratch/log"])).toEqual([
      "dist/claude-code/bin/ak: tracked, but dist/ is never committed",
      "gone/: no tracked file",
      "missing/: no tracked file",
      "lost/: no tracked file",
      "scratch/log: tracked, but scratch/ is never committed",
    ]);
  });
});

/**
 * Entrypoints left out on purpose (arch §2.6): a second run-everything command beside `autopilot`,
 * `teach`, visual-review HTML, duplicates of the donors' own commands, and the publishing adapter
 * `proof`. Adding one is a design change: record the decision, then change this list. An id is all
 * this can see; `AGENTS.md` states the rule for the same capability under another name.
 */
const ABSENT = new Set([
  "lfg",
  "teach",
  "visual-review",
  "brainstorm",
  "brainstorming",
  "ce-brainstorm",
  "ce-plan",
  "writing-plans",
  "ralplan",
  "ce-work",
  "execute",
  "subagent-driven-development",
  "build",
  "code-review",
  "ce-code-review",
  "ce-proof",
  "ce-doc-review",
  "executing-plans",
  "requesting-code-review",
  "receiving-code-review",
  "test-driven-development",
  "using-git-worktrees",
  "ce-worktree",
  "plan",
  "work",
  "review",
  "tdd",
  "worktree",
  "proof",
]);

function forbiddenSkills(skills: readonly string[], roles: readonly string[]): string[] {
  const personas = new Set(roles.flatMap((id) => (/^(?:code|doc)-review\//.test(id) ? [basename(id)] : [])));
  return skills.filter((id) => ABSENT.has(id) || personas.has(id));
}

describe("deliberately absent entrypoints", () => {
  test("the catalog declares none of them as a skill", () => {
    const { catalog } = loadCatalog(ROOT);
    if (catalog === null) throw new Error("catalog.yaml did not load");
    const ids = (section: "skills" | "roles") => catalog.bySection(section).map((entry) => entry.id);
    expect(ids("skills")).toContain("autopilot");
    expect(forbiddenSkills(ids("skills"), ids("roles"))).toEqual([]);
  });

  test("excluded commands and review personas leave unrelated skills available", () => {
    const excluded = [
      "lfg",
      "build",
      "brainstorming",
      "writing-plans",
      "ce-plan",
      "ce-work",
      "ce-code-review",
      "ce-proof",
      "ce-doc-review",
      "executing-plans",
      "requesting-code-review",
      "test-driven-development",
      "using-git-worktrees",
      "security",
      "coherence",
    ];
    const skills = ["autopilot", "ce-export", "reflector", ...excluded];
    const roles = ["code-review/security", "doc-review/coherence", "learn/reflector"];
    expect(forbiddenSkills(skills, roles)).toEqual(excluded);
  });
});

const VENDORED = "tools/oxlint/anti-slop/";

/** One digest over path and bytes. `UPSTREAM.md` is ours and carries the digest, so it is left out. */
function treeDigest(files: ReadonlyArray<readonly [path: string, text: string]>): string {
  const hash = createHash("sha256");
  for (const [path, text] of files) hash.update(`${path}\0${text}\0`);
  return hash.digest("hex");
}

describe("files that are not edited in place", () => {
  onTree("the vendored lint plugin matches the digest its UPSTREAM.md records", () => {
    const files = tracked
      .filter((file) => file.startsWith(VENDORED) && file !== `${VENDORED}UPSTREAM.md`)
      .toSorted((a, b) => (a < b ? -1 : 1));
    expect(files.length).toBeGreaterThan(0);
    const digest = treeDigest(files.map((file) => [file, read(file)]));
    // Changed on purpose? Follow "Updating" in UPSTREAM.md. A local rule belongs beside the directory.
    expect(read(`${VENDORED}UPSTREAM.md`)).toContain(`Tree digest: \`${digest}\``);
  });

  test("one changed byte or one renamed file changes the digest", () => {
    const digest = treeDigest([["a.ts", "1"]]);
    expect(treeDigest([["a.ts", "2"]])).not.toBe(digest);
    expect(treeDigest([["b.ts", "1"]])).not.toBe(digest);
  });

  test("the reflect eval's input still has the sha256 its recorded receipt pins", () => {
    const bytes = readFileSync(join(ROOT, "tests/learn/evals/reflect/fixtures.json"));
    const result: unknown = JSON.parse(read("research/evals/2026-09-25-results/b2-reflect.json"));
    expect(result).toMatchObject({ receipt: { fixture_set_sha256: createHash("sha256").update(bytes).digest("hex") } });
  });
});

describe("a checkout that turns text into CRLF", () => {
  onTree("keeps the pinned files byte for byte and still yields every layout row", () => {
    const pinned = tracked.filter((file) => file.startsWith(VENDORED) || /^tests\/learn\/evals\/.*\.json$/.test(file));
    const root = processScratch("ak-crlf-");
    const git = (...args: string[]) => {
      const run = spawnSync("git", ["-c", "core.autocrlf=true", "-c", "core.safecrlf=false", ...args], {
        cwd: root,
        encoding: "utf8",
      });
      expect(run.status, run.stderr).toBe(0);
    };
    const files = [".gitattributes", "AGENTS.md", ...pinned];
    for (const file of files) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      copyFileSync(join(ROOT, file), join(root, file));
    }
    git("init", "-q");
    git("add", "-A");
    for (const file of files) rmSync(join(root, file));
    git("checkout-index", "-a");

    const guide = readFileSync(join(root, "AGENTS.md"), "utf8");
    expect(guide).toContain("\r\n");
    expect(layoutRows(guide)).toEqual(layoutRows(read("AGENTS.md")));
    expect(pinned.length).toBeGreaterThan(0);
    expect(pinned.filter((file) => !readFileSync(join(root, file)).equals(readFileSync(join(ROOT, file))))).toEqual([]);
  });
});

/** The inventory can also report a directive quoted inside a string. */
const ALLOWED_DIRECTIVES = ["src/learn/review/maintain.ts: eslint/no-control-regex"];

function directives(file: string, text: string): string[] {
  const directive =
    /\/(?:\/[^\S\r\n]*|\*\s*)(?:ox|es)lint-(?:disable(?:-next-line|-line)?|enable)(?=\s|\*\/|$).*?(?=\*\/|$)/gm;
  return [...text.matchAll(directive)].map(([value]) => {
    const found = value.slice(2).trim();
    const rule = /^(?:ox|es)lint-disable-next-line (\S+) -- \S/.exec(found)?.[1];
    return `${file}: ${rule ?? found}`;
  });
}

describe("lint directives", () => {
  onTree("no linted file turns a rule off beyond the recorded one", () => {
    const linted = tracked.filter((file) => /^(?:src|tests|tools)\/.*\.[cm]?[jt]sx?$/.test(file));
    const found = linted
      .filter((file) => !file.startsWith(VENDORED) && !file.startsWith("tests/fixtures/"))
      .flatMap((file) => directives(file, read(file)));
    expect(found).toEqual(ALLOWED_DIRECTIVES);
  });

  test("a file-wide directive and one with no reason are reported as written", () => {
    const block = "/*";
    const line = "//";
    const source = `${block} oxlint-disable */\n${line} eslint-disable-next-line no-var\n${block} eslint-enable */`;
    expect(directives("src/a.ts", source)).toEqual([
      "src/a.ts: oxlint-disable",
      "src/a.ts: eslint-disable-next-line no-var",
      "src/a.ts: eslint-enable",
    ]);
  });

  test("a regex literal ending in a slash cannot hide a trailing directive", () => {
    const prefix = "const prefix = /^dist\\//; //";
    expect(directives("src/a.ts", `${prefix} oxlint-disable-line no-unused-vars`)).toEqual([
      "src/a.ts: oxlint-disable-line no-unused-vars",
    ]);
  });
});

const INSTRUCTIONS = new Set(["AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "CLAUDE.local.md", "GEMINI.md"]);
const QUOTED_TREES = /^(?:provenance\/donor-snapshots|tests\/fixtures|evals\/(?:.*\/)?_fixtures|\.cursor)\//;

/** Instruction files a host loads by name that `tools/budget/surfaces.ts` does not measure. */
function unmeasured(files: readonly string[], measured: readonly string[]): string[] {
  return files.filter(
    (file) => INSTRUCTIONS.has(basename(file)) && !QUOTED_TREES.test(file) && !measured.includes(file),
  );
}

describe("instruction files", () => {
  onTree("every one a host loads by name has a token-budget pin", () => {
    expect(unmeasured(tracked, REPO_INSTRUCTIONS)).toEqual([]);
  });

  test("working directories require pins only for supported host filenames", () => {
    const required = [
      "research/probes/AGENTS.md",
      "provenance/AGENTS.override.md",
      "evals/CLAUDE.md",
      "src/CLAUDE.local.md",
      "GEMINI.md",
    ];
    const files = [
      ...required,
      "AGENTS.local.md",
      "CLAUDE.override.md",
      "GEMINI.override.md",
      "GEMINI.local.md",
      "provenance/donor-snapshots/example/AGENTS.md",
      "tests/fixtures/CLAUDE.md",
      "evals/_fixtures/AGENTS.md",
      "evals/super-build/_fixtures/example/GEMINI.md",
      ".cursor/AGENTS.md",
    ];
    expect(unmeasured(files, [])).toEqual(required);
    expect(unmeasured(files, required)).toEqual([]);
  });

  test("a nested instruction file is reported only until registered", () => {
    const files = ["AGENTS.md", "src/CLAUDE.md"];
    expect(unmeasured(files, ["AGENTS.md"])).toEqual(["src/CLAUDE.md"]);
    expect(unmeasured(files, ["AGENTS.md", "src/CLAUDE.md"])).toEqual([]);
  });
});
