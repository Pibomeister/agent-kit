/**
 * Memory ledgers resolve from the config directory that owns the learn runtime store, so hosts
 * started with different `CLAUDE_CONFIG_DIR` values that share that store read one set of lessons.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../src/learn/core/config.ts";
import { loopDir, memoryHome, memoryLedgerDir, projectFolderName } from "../../src/learn/core/paths.ts";
import { ensureMemoryLedger, memoryDir, writeLesson } from "../../src/learn/memory/ledger.ts";
import { sessionStartBlock } from "../../src/learn/memory/session-context.ts";
import { gitRepo, scratch, testContext } from "./helpers.ts";

interface Homes {
  base: string;
  first: string;
  linkedStore: string;
  linkedProjects: string;
  root: string;
}

/**
 * Three config directories: the first owns the store; the second links `agent-kit` to the first's
 * and keeps a real `projects/`; the third keeps its own store but links `projects/` to the first's.
 */
function homes(): Homes {
  const base = realpathSync(scratch());
  const first = join(base, "claude");
  mkdirSync(join(first, "agent-kit", "learn"), { recursive: true });
  mkdirSync(join(first, "projects"), { recursive: true });
  const linkedStore = join(base, "claude-second");
  mkdirSync(join(linkedStore, "projects"), { recursive: true });
  symlinkSync(join(first, "agent-kit"), join(linkedStore, "agent-kit"));
  const linkedProjects = join(base, "claude-third");
  mkdirSync(join(linkedProjects, "agent-kit", "learn"), { recursive: true });
  symlinkSync(join(first, "projects"), join(linkedProjects, "projects"));
  return { base, first, linkedStore, linkedProjects, root: gitRepo(join(base, "shop")) };
}

function seedLesson(dir: string, statement: string): void {
  const ledger = ensureMemoryLedger(dir);
  writeFileSync(ledger.path("memory.md"), "## Current state\n- seeded [obs:1]\n");
  writeLesson(
    ledger.path("lessons", "ls-001.md"),
    { id: "ls-001", statement, status: "confirmed", confidence: "0.90" },
    "\n",
  );
}

function blockUnder(configDir: string, root: string): string {
  return sessionStartBlock(testContext({ cwd: root, env: { CLAUDE_CONFIG_DIR: configDir } }));
}

describe("memory home", () => {
  test("a single config directory keeps its ledger path, spelled as configured", () => {
    const { first, root } = homes();
    const config = loadConfig({ CLAUDE_CONFIG_DIR: first });
    expect(memoryHome(config)).toBe(first);
    expect(memoryDir(config, root)).toBe(join(first, "projects", projectFolderName(root), "agent-kit", "memory"));
    expect(loopDir(config, root, "review")).toBe(
      join(first, "projects", projectFolderName(root), "agent-kit", "review"),
    );
  });

  test("a config directory without a store yet resolves to itself", () => {
    const lone = join(realpathSync(scratch()), "fresh");
    expect(memoryHome(loadConfig({ CLAUDE_CONFIG_DIR: lone }))).toBe(lone);
  });

  test("a second config directory sharing the store reads the first's lessons; its review ledger stays its own", () => {
    const { first, linkedStore, root } = homes();
    seedLesson(memoryDir(loadConfig({ CLAUDE_CONFIG_DIR: first }), root), "shared lesson text");
    const second = loadConfig({ CLAUDE_CONFIG_DIR: linkedStore });
    expect(memoryHome(second)).toBe(first);
    expect(loopDir(second, root, "review").startsWith(join(linkedStore, "projects"))).toBe(true);
    const fromFirst = blockUnder(first, root);
    const fromSecond = blockUnder(linkedStore, root);
    expect(fromFirst).toContain("- shared lesson text [ls-001]");
    expect(fromSecond).toContain("- shared lesson text [ls-001]");
    expect(existsSync(join(linkedStore, "projects", projectFolderName(root), "agent-kit", "memory"))).toBe(false);
  });

  test("a config directory whose projects/ links to the first's reads the same lessons", () => {
    const { first, linkedProjects, root } = homes();
    seedLesson(memoryDir(loadConfig({ CLAUDE_CONFIG_DIR: first }), root), "linked projects lesson");
    expect(blockUnder(linkedProjects, root)).toContain("- linked projects lesson [ls-001]");
  });

  test("a ledger only at the legacy per-config-dir location is still read, and nothing is moved", () => {
    const { first, linkedStore, root } = homes();
    const legacy = join(linkedStore, "projects", projectFolderName(root), "agent-kit", "memory");
    seedLesson(legacy, "legacy lesson text");
    const second = loadConfig({ CLAUDE_CONFIG_DIR: linkedStore });
    expect(memoryLedgerDir(second, root)).toBe(legacy);
    expect(blockUnder(linkedStore, root)).toContain("- legacy lesson text [ls-001]");
    const canonical = join(first, "projects", projectFolderName(root), "agent-kit", "memory");
    expect(existsSync(canonical)).toBe(false);
    seedLesson(canonical, "canonical lesson text");
    expect(memoryLedgerDir(second, root)).toBe(canonical);
    expect(blockUnder(linkedStore, root)).toContain("- canonical lesson text [ls-001]");
  });
});
