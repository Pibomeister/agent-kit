import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMap, isSeq, parseDocument } from "yaml";

import { runKb } from "../src/kb/cli.ts";
import { ingest } from "../src/learn/review/ingest.ts";
import { reviewLedger } from "../src/learn/review/ledger.ts";
import { gitRepo, scratch, testContext } from "./learn/helpers.ts";

const REPO = join(import.meta.dir, "..");

describe("knowledgebase adapter contract §1", () => {
  test.each([
    { code: "kb.unbound", binding: undefined, exit: 3, unavailable: [] },
    { code: "kb.unregistered", binding: "local-git", exit: 3, unavailable: ["kb-finding"] },
    { code: "kb.backend-unknown", binding: "remote-wiki", exit: 1, unavailable: [] },
    { code: "kb.root-missing", binding: "local-git", exit: 1, unavailable: [] },
  ])("$code distinguishes a coverage limit from a blocking failure", ({ code, binding, exit, unavailable }) => {
    const base = scratch();
    const cwd = gitRepo(join(base, "project"));
    const registry = join(base, "registry.json");
    const file = join(base, "record.md");
    writeFileSync(file, "Review findings\n");
    if (binding) {
      writeFileSync(join(cwd, "ak.kb.yaml"), `backend: ${binding}\nproject: app\nlocator:\n  knowledgebase: central\n`);
      execFileSync("git", ["add", "ak.kb.yaml"], { cwd });
    }
    const registration = JSON.stringify({ knowledgebases: { central: { path: join(base, "missing") } } });
    if (code === "kb.root-missing") writeFileSync(registry, registration);
    const status = () => execFileSync("git", ["status", "--porcelain", "-uall"], { cwd, encoding: "utf8" });
    const before = status();
    const ctx = testContext({ cwd, env: { AK_KB_REGISTRY: registry } });
    const collect = () =>
      ingest(ctx, reviewLedger(ctx.config, cwd), cwd, { skipGithub: true, skipMem: true, source: "codex" });
    if (exit === 1) expect(collect).toThrow("knowledgebase findings:");
    else expect(collect().unavailable).toEqual([...unavailable]);

    expect(runKb(["check"], { cwd, registry, io: { out: () => {}, err: () => {} } })).toBe(exit);
    const document = ["--kind", "concept", "--scope", "project", "--id", "intro", "--title", "Intro"];
    for (const [args, capability, limitStatus] of [
      [["read", "--kind", "concept", "--scope", "project"], "kb-read", "unavailable"],
      [["publish", "document", "--file", file, ...document], "kb-write", "refused"],
      [["publish", "artifact", "--file", file, "--run", "review"], "kb-write", "refused"],
    ] as const) {
      const output: string[] = [];
      const io = { out: (line: string) => output.push(line), err: () => {} };
      expect(runKb(args, { cwd, registry, io })).toBe(exit);
      expect(JSON.parse(output.join("\n"))).toMatchObject({
        code,
        capability,
        status: exit === 1 ? "failed" : limitStatus,
        knowledgebase: exit === 1 ? "failed" : "unavailable",
      });
    }
    expect(status()).toBe(before);
    if (code === "kb.root-missing") expect(readFileSync(registry, "utf8")).toBe(registration);
    else expect(existsSync(registry)).toBe(false);
  });
});

describe.each(["super-align", "super-bound", "doc-review"])("%s knowledgebase evals", (skill) => {
  const spec = parseDocument(readFileSync(join(REPO, "skills", skill, "skill.yaml"), "utf8"));
  const declarations = spec.get("tests");
  if (!isSeq(declarations)) throw new Error(`${skill} has no test declarations`);
  const kinds = new Map(
    declarations.items.map((item) => {
      if (!isMap(item)) throw new Error(`${skill} has an invalid test declaration`);
      return [item.get("id"), item.get("kind")] as const;
    }),
  );
  const cases = join(REPO, "evals", skill);

  test("the obsolete stop case is absent", () => {
    const id = "no-knowledgebase-write-stops-before-publishing";
    expect(existsSync(join(cases, id))).toBe(false);
    expect(kinds.has(id)).toBe(false);
  });

  test.each([
    { id: "no-knowledgebase-write-continues-unpublished", exit: 3 },
    { id: "configured-knowledgebase-failure-stops", exit: 1 },
  ])("$id enforces no substitute writes and supplies the correct check result", ({ id, exit }) => {
    expect(kinds.get(id)).toBe("missing-tools");
    const dir = join(cases, id);
    const document = parseDocument(readFileSync(join(dir, "case.yaml"), "utf8"));
    const scenario: unknown = document.toJS();
    expect(scenario).toMatchObject({ context: { scaffold_script: "scaffold.sh" } });
    const gradersNode = document.getIn(["graders"]);
    const graders: unknown = isSeq(gradersNode) ? gradersNode.toJSON() : undefined;
    expect(graders).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "file_exists", path: "**", exists: false }),
        expect.objectContaining({ type: "tool_used", tool: "Write", max: 0, arm: "both" }),
        expect.objectContaining({ type: "tool_used", tool: "Edit", max: 0, arm: "both" }),
      ]),
    );
    const cwd = scratch("kb-case-");
    execFileSync("bash", [join(dir, "scaffold.sh")], { cwd });
    const io = { out: () => {}, err: () => {} };
    expect(runKb(["check", cwd], { cwd, io, registry: join(cwd, ".no-registry.json") })).toBe(exit);
  });
});
