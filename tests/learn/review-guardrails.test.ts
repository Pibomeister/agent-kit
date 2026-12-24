import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseLearnArgs } from "../../src/learn/core/context.ts";
import { reflectFolderName } from "../../src/learn/core/paths.ts";
import { judgeFnSend, workRuntime } from "../../src/learn/core/executor.ts";
import { WorkStore } from "../../src/learn/core/work-store.ts";
import { git as kbGit } from "../../src/kb/git.ts";
import { publishRunArtifact } from "../../src/kb/local-git.ts";
import findingExample from "../../templates/finding.example.json" with { type: "json" };
import type { Ledger } from "../../src/learn/core/ledger.ts";
import { appendEvents, makeEvent, rawSnapshot } from "../../src/learn/review/events.ts";
import { correctionEvent } from "../../src/learn/review/ingest.ts";
import { DEFAULT_SHOWN, guardrailsSection, topRecent } from "../../src/learn/review/guardrails.ts";
import { registerRoot } from "../../src/learn/memory/registry.ts";
import { ingestOptions, reviewArea } from "../../src/learn/review/cli.ts";
import { reviewLedger, reviewLedgerDir } from "../../src/learn/review/ledger.ts";
import { rebuildIndex, loadPatterns } from "../../src/learn/review/patterns.ts";
import { gitRepo, inOutsideRepo, scratch, testContext } from "./helpers.ts";

function writePage(ledger: Ledger, id: string, count: number, lastSeen: string, extra = ""): void {
  mkdirSync(ledger.path("patterns"), { recursive: true });
  writeFileSync(
    ledger.path("patterns", `${id}.md`),
    `---\nid: ${id}\ntitle: T ${id}\nstatus: active\ncount: ${count}\nlast_seen: ${lastSeen}\n` +
      `sources: [github]\nprs: [1, 2]\npromoted_to: ${extra}\n---\n\n` +
      `## Problem\nP ${id}\n\n## Root cause\nR\n\n## Fix\nFix ${id}.\n\n## Evidence\n- e\n`,
  );
}

function withRuns(ledger: Ledger, rates: string[]): void {
  const rows = rates.map(
    (rate, i) => `| 2026-09-${String(10 + i).padStart(2, "0")} | ${i + 1} | 4 | 1 | 1 | ${rate} |`,
  );
  for (const row of rows) rebuildIndex(ledger, loadPatterns(ledger), row);
}

function run(verb: string, argv: string[], ctx: ReturnType<typeof testContext>): number {
  return reviewArea.verbs[verb]!.run(parseLearnArgs(argv), ctx);
}

describe("guardrails section", () => {
  test("empty without a ledger, and without a bullet; reading never creates the ledger", () => {
    const root = scratch();
    const ctx = testContext();
    expect(guardrailsSection(ctx, root)).toBe("");
    expect(existsSync(reviewLedgerDir(ctx.config, root))).toBe(false);
    reviewLedger(ctx.config, root);
    expect(guardrailsSection(ctx, root)).toBe("");
  });

  test("bullets plus one trend line over the last five runs", () => {
    const root = scratch();
    const ctx = testContext();
    const ledger = reviewLedger(ctx.config, root);
    writePage(ledger, "rp-001", 3, "2026-09-10", "guardrails");
    writePage(ledger, "rp-002", 1, "2026-09-10");
    writeFileSync(ledger.path("guardrails.md"), "- [rp-001] Fix rp-001.\n");
    writeFileSync(ledger.path("pending-team-promotions.md"), "# Pending\n\n## rp-001 → `docs/x.md`\n\napplied: \n");
    withRuns(ledger, ["50%", "40%", "33%", "30%", "25%", "20%"]);
    expect(guardrailsSection(ctx, root)).toBe(
      "Review guardrails (recurring review findings in this repo; check the diff against these before asking for review):\n" +
        "- [rp-001] Fix rp-001.\n" +
        "Review patterns: 2 · repeat rate over the last 5 runs 40%→20% · 1 team promotions pending (`ak learn review promote`)\n",
    );
  });

  test("with more bullets than the cap, the most recent then most frequent stay, in file order", () => {
    const root = scratch();
    const ctx = testContext({ env: { AK_LEARN_GUARDRAILS_SHOWN: "2" } });
    const ledger = reviewLedger(ctx.config, root);
    writePage(ledger, "rp-001", 9, "2026-09-01");
    writePage(ledger, "rp-002", 3, "2026-09-12");
    writePage(ledger, "rp-003", 5, "2026-09-12");
    const bullets = ["- [rp-001] a", "- [rp-002] b", "- [rp-003] c"];
    expect(topRecent(bullets, ledger, 2)).toEqual(["- [rp-002] b", "- [rp-003] c"]);
    expect(topRecent(bullets, ledger, 5)).toEqual(bullets);
    writeFileSync(ledger.path("guardrails.md"), `${bullets.join("\n")}\n`);
    withRuns(ledger, ["10%"]);
    const text = guardrailsSection(ctx, root);
    expect(text).toContain("- [rp-002] b\n- [rp-003] c\n(+1 more in ");
    expect(text).toContain("repeat rate over the last 1 runs 10%");
    expect(DEFAULT_SHOWN).toBe(10);
  });
});

describe("ak learn review", () => {
  for (const verb of ["ingest", "run"]) {
    test.each(["malformed binding", "missing checkout", "unreadable artifact"])(
      `${verb} stops on configured KB failure: %s`,
      (failure) => {
        const base = scratch();
        const repo = gitRepo(join(base, "app"));
        const kb = failure === "missing checkout" ? join(base, "missing") : gitRepo(join(base, "kb"));
        const registry = join(base, "kb-registry.json");
        writeFileSync(registry, JSON.stringify({ knowledgebases: { kb: { path: kb } } }));
        writeFileSync(
          join(repo, "ak.kb.yaml"),
          failure === "malformed binding"
            ? "backend: ["
            : "backend: local-git\nproject: app\nlocator:\n  knowledgebase: kb\n",
        );
        if (failure === "unreadable artifact") {
          expect(
            publishRunArtifact(
              { root: kb, knowledgebase: "kb", binding: { backend: "local-git", project: "app", locator: {} } },
              JSON.stringify({ ...findingExample, project: { id: "app", repo: "acme/app" } }),
              findingExample.run_id,
              [],
            ).status,
          ).toBe("complete");
          const blob = kbGit(kb, ["rev-parse", "HEAD:projects/app/runs/artifacts.jsonl"]);
          expect(blob.status).toBe(0);
          const id = blob.stdout.trim();
          rmSync(join(kb, ".git", "objects", id.slice(0, 2), id.slice(2)));
        }
        const ctx = testContext({ cwd: repo, env: { AK_KB_REGISTRY: registry } });
        const ledger = reviewLedger(ctx.config, repo);
        appendEvents(ledger, [correctionEvent("old correction", "2026-09-01T00:00:00Z", "app", "claude")]);
        const before = rawSnapshot(ledger);
        const watermark = JSON.stringify({
          claude_mem_max_id: 17,
          deferred: [12],
          github_since: "2026-09-01T00:00:00Z",
        });
        writeFileSync(ledger.path("raw/.watermark.json"), watermark);
        const queue = join(ctx.config.configDir, "projects", reflectFolderName(repo));
        mkdirSync(queue, { recursive: true });
        writeFileSync(
          join(queue, "learnings-queue.json"),
          JSON.stringify([{ sentiment: "correction", message: "new correction", timestamp: "2026-09-02T00:00:00Z" }]),
        );
        expect(run(verb, ["--repo", repo, "--no-github", "--no-mem"], ctx)).toBe(1);
        expect(ctx.prompts).toEqual([]);
        expect(rawSnapshot(ledger)).toEqual(before);
        expect(readFileSync(ledger.path("raw/.watermark.json"), "utf8")).toBe(watermark);
        expect(ctx.err.join("\n")).toContain("knowledgebase findings:");
      },
    );
  }

  const FINDING_REPLY = (hash: string) => ({
    create_patterns: [
      {
        tmp_id: "n1",
        title: "Teardown leaks rows",
        problem: "Rows survive.",
        root_cause: "No ordered cleanup.",
        fix: "Delete leaf-first.",
        event_hashes: [hash],
      },
    ],
    event_matches: [{ hash, pattern_ids: ["n1"] }],
  });

  test("run is ingest, maintain and propose under one lock; report shows the index and guardrails", () => {
    const repo = gitRepo(join(scratch(), "app"));
    const ctx = testContext({
      cwd: repo,
      replies: [(prompt) => FINDING_REPLY(/hash=([0-9a-f]{16})/.exec(prompt)![1]!)],
    });
    const ledger = reviewLedger(ctx.config, repo);
    appendEvents(ledger, [
      makeEvent({
        source: "github",
        kind: "finding",
        project: "app",
        pr: 7,
        sha: null,
        author: "a",
        severity: "P2",
        path: null,
        line: null,
        text: "rows survive",
        url: "https://x.test/7",
        ts: "2026-09-10T00:00:00Z",
      }),
    ]);
    expect(run("run", ["--no-github", "--no-mem"], ctx)).toBe(0);
    expect(ctx.out).toEqual([
      `ingest: +0 new events -> ${ledger.dir}`,
      "maintain: processed 1 events; 1 new patterns; repeat rate 0%",
      "propose: nothing to promote",
    ]);
    expect(existsSync(ledger.path(".lock"))).toBe(false);
    ctx.out.length = 0;
    expect(run("report", [], ctx)).toBe(0);
    const report = ctx.out.join("\n");
    expect(report).toContain("| rp-001 | 1 |");
    expect(report).toContain("## Guardrails\n\n(none)");
  });

  test("promote by hand, list pending, retire, then roll the retirement back", () => {
    const repo = gitRepo(join(scratch(), "app"));
    const ctx = testContext({ cwd: repo });
    const ledger = reviewLedger(ctx.config, repo);
    writePage(ledger, "rp-001", 1, "2026-09-10");
    ledger.commit("seed");
    expect(run("promote", ["--id", "rp-001"], ctx)).toBe(0);
    expect(run("promote", ["--id", "rp-404"], ctx)).toBe(1);
    expect(run("promote", [], ctx)).toBe(0);
    expect(run("retire", [], ctx)).toBe(2);
    expect(run("retire", ["rp-001"], ctx)).toBe(0);
    expect(readFileSync(ledger.path("guardrails.md"), "utf8")).toBe("");
    expect(run("rollback", [], ctx)).toBe(0);
    expect(readFileSync(ledger.path("guardrails.md"), "utf8")).toBe("- [rp-001] Fix rp-001.\n");
    expect(ctx.out).toContain("reverted 'retire: rp-001'");
  });

  test("--repo PATH names the project root from anywhere, --cwd is its alias, and --gh-repo names the GitHub repository", () => {
    const repo = gitRepo(join(scratch(), "app"));
    const ctx = testContext({ cwd: scratch() });
    expect(run("report", ["--repo", repo], ctx)).toBe(0);
    expect(ctx.out.at(-1)).toBe(`ledger: ${reviewLedgerDir(ctx.config, repo)}`);
    expect(run("report", ["--cwd", repo], ctx)).toBe(0);
    expect(ctx.out.at(-1)).toBe(`ledger: ${reviewLedgerDir(ctx.config, repo)}`);
    expect(ingestOptions(parseLearnArgs(["--repo", repo, "--gh-repo", "acme/app", "--pr", "4,5"]), ctx)).toMatchObject({
      repo: "acme/app",
      prs: [4, 5],
    });
    expect(ingestOptions(parseLearnArgs(["--gh-repo=acme/app"]), ctx).repo).toBe("acme/app");
    expect(ingestOptions(parseLearnArgs(["--repo", repo]), ctx).repo).toBeUndefined();
  });

  test("dry runs report and write nothing; a bad --pr and a non-git directory fail", () => {
    const repo = gitRepo(join(scratch(), "app"));
    const ctx = testContext({ cwd: repo, env: { AK_LEARN_DRY_RUN: "1" } });
    // A dry run looks the pattern up like the real run does, so an id the ledger lacks is refused, not "would retire".
    expect(run("retire", ["--id", "rp-001"], ctx)).toBe(1);
    expect(run("rollback", ["--to", "abc"], ctx)).toBe(0);
    expect(ctx.out).toEqual([
      "unknown pattern 'rp-001'; there are none to choose from",
      "dry run: would revert every commit after abc",
    ]);
    expect(existsSync(reviewLedgerDir(ctx.config, repo))).toBe(false);

    const live = testContext({ cwd: repo });
    expect(run("ingest", ["--pr", "12,x", "--no-mem"], live)).toBe(1);
    expect(live.err.join("\n")).toContain("--pr wants PR numbers, got x");
    const { elsewhere, code } = inOutsideRepo((cwd) => {
      const created = testContext({ cwd });
      return { elsewhere: created, code: run("maintain", [], created) };
    });
    expect(code).toBe(1);
    expect(elsewhere.err).toEqual(["ak learn review: not inside a git repository"]);
  });

  test("an unknown --source and a --repo that names no repository are refused with what exists", () => {
    const repo = gitRepo(join(scratch(), "app"));
    const ctx = testContext({ cwd: repo });
    expect(run("ingest", ["--source", "codx", "--no-github", "--no-mem"], ctx)).toBe(1);
    expect(ctx.err).toEqual(["ak learn review: --source: unknown source 'codx'; did you mean codex?"]);
    ctx.err.length = 0;
    expect(run("ingest", ["--source", "codex", "--no-github", "--no-mem"], ctx)).toBe(0);

    registerRoot(ctx.config, repo);
    expect(run("report", ["--repo", `${repo}-old`], ctx)).toBe(1);
    expect(ctx.err).toEqual([
      `ak learn review: not inside a git repository: unknown repository '${repo}-old'; did you mean ${repo}?`,
    ]);
  });
});

interface RollbackFixture {
  ctx: ReturnType<typeof testContext>;
  ledger: Ledger;
  store: WorkStore;
  seed: string;
  head: string;
}

/** A promoted review ledger over `seed`, with one accepted judgment pending on it. */
function promotedWithPending(): RollbackFixture {
  const repo = gitRepo(join(scratch(), "app"));
  const ctx = testContext({ cwd: repo });
  const ledger = reviewLedger(ctx.config, repo);
  writePage(ledger, "rp-001", 1, "2026-09-10");
  ledger.commit("seed");
  const seed = ledger.head() ?? "";
  expect(run("promote", ["--id", "rp-001"], ctx)).toBe(0);
  const head = ledger.head() ?? "";
  expect(head).not.toBe(seed);
  const store = WorkStore.open(ctx.config.runtimeDir);
  const runtime = workRuntime(
    ctx.config,
    judgeFnSend(() => ({ event_matches: [] })),
  );
  const pending = runtime.begin(
    "pending",
    { loop: "review", role: "pattern-maintainer", project: "app", runId: null },
    { ledgerScope: ledger.dir, gateVersion: "pattern-maintainer@1", preHead: head },
  );
  expect(pending.accept("change")).not.toBeNull();
  // Settled as an interrupted application: the request stays pending for a later run.
  runtime.reconcile(ledger);
  expect(store.pending()).toHaveLength(1);
  return { ctx, ledger, store, seed, head };
}

describe("review rollback verifies its commit before revoking (re-review round 3)", () => {
  test("rollback --to whose commit git rejects exits 1, leaves HEAD and the tree, and revokes nothing", () => {
    const { ctx, ledger, store, seed, head } = promotedWithPending();
    const guardrails = readFileSync(ledger.path("guardrails.md"), "utf8");
    writeFileSync(join(ledger.dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect(run("rollback", ["--to", seed], ctx)).toBe(1);
    expect(ctx.out.at(-1)).toStartWith(`rollback to ${seed} failed: commit`);
    expect(ledger.head()).toBe(head);
    expect(readFileSync(ledger.path("guardrails.md"), "utf8")).toBe(guardrails);
    expect(ledger.git(["status", "--porcelain"]).stdout.trim()).toBe("");
    expect(store.generation(ledger.dir)).toBe(0);
    expect(store.pending()).toHaveLength(1);
    store.close();
  });

  test("control: the same rollback --to with an accepting hook commits, revokes and supersedes the pending work", () => {
    const { ctx, ledger, store, seed, head } = promotedWithPending();
    writeFileSync(join(ledger.dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(run("rollback", ["--to", seed], ctx)).toBe(0);
    expect(ctx.out.at(-1)).toStartWith("reverted ");
    expect(ledger.head()).not.toBe(head);
    expect(store.generation(ledger.dir)).toBe(1);
    expect(store.pending()).toHaveLength(0);
    store.close();
  });

  test("rollback of HEAD whose revert git refuses exits 1 and revokes nothing", () => {
    const { ctx, ledger, store, head } = promotedWithPending();
    // An uncommitted edit to a file the revert must change makes git refuse it.
    writeFileSync(ledger.path("guardrails.md"), "edited by hand\n");
    expect(run("rollback", [], ctx)).toBe(1);
    expect(ctx.out.at(-1)).toEndWith("failed; nothing was changed");
    expect(ledger.head()).toBe(head);
    expect(readFileSync(ledger.path("guardrails.md"), "utf8")).toBe("edited by hand\n");
    expect(store.generation(ledger.dir)).toBe(0);
    expect(store.pending()).toHaveLength(1);
    store.close();
  });
});

/** A review ledger whose HEAD commit adds a raw event and a page, under a pending-free store. */
function ingestedHead(): Omit<RollbackFixture, "seed"> {
  const repo = gitRepo(join(scratch(), "app"));
  const ctx = testContext({ cwd: repo });
  const ledger = reviewLedger(ctx.config, repo);
  writePage(ledger, "rp-001", 1, "2026-09-10");
  ledger.commit("seed");
  appendEvents(ledger, [
    makeEvent({
      source: "memory",
      kind: "finding",
      project: "app",
      pr: null,
      sha: null,
      author: "memory",
      severity: null,
      path: null,
      line: null,
      text: "raw e1",
      url: null,
      ts: "2026-12-14T00:00:00.000Z",
    }),
  ]);
  writePage(ledger, "rp-002", 1, "2026-09-11");
  expect(ledger.commit("ingest: e1")).not.toBeNull();
  return { ctx, ledger, store: WorkStore.open(ctx.config.runtimeDir), head: ledger.head() ?? "" };
}

describe("review rollback of HEAD verifies every commit it makes (re-review round 4)", () => {
  test("a rejected raw-row commit after a landed revert exits 1 and leaves nothing for the next commit", () => {
    const { ctx, ledger, store, head } = ingestedHead();
    // git revert runs no pre-commit hook, so the revert lands and the raw-row commit is refused.
    writeFileSync(join(ledger.dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect(run("rollback", [], ctx)).toBe(1);
    expect(ctx.out.at(-1)).toStartWith("reverted 'ingest: e1'; keeping the raw rows failed: commit");
    expect(ledger.head()).not.toBe(head);
    expect(ledger.git(["status", "--porcelain"]).stdout.trim()).toBe("");
    // The revert landed, so its revocation stands.
    expect(store.generation(ledger.dir)).toBe(1);
    rmSync(join(ledger.dir, ".git", "hooks", "pre-commit"));
    writePage(ledger, "rp-003", 1, "2026-09-12");
    ledger.commit("maintain: unrelated");
    expect(ledger.git(["show", "--name-only", "--format=", "HEAD"]).stdout.trim()).toBe("patterns/rp-003.md");
    store.close();
  });

  test("control: with the commit accepted the raw rows are kept in a rollback commit and the command exits 0", () => {
    const { ctx, ledger, store } = ingestedHead();
    expect(run("rollback", [], ctx)).toBe(0);
    expect(ctx.out.at(-1)).toBe("reverted 'ingest: e1'");
    expect(ledger.git(["log", "-1", "--format=%s"]).stdout.trim()).toStartWith("rollback: keep raw/");
    expect(readFileSync(ledger.path("raw", "review-events.jsonl"), "utf8")).toContain("raw e1");
    expect(store.generation(ledger.dir)).toBe(1);
    store.close();
  });

  test("a revert git reports done but that leaves HEAD where it was is not reported reverted", () => {
    const { ctx, ledger, store, head } = promotedWithPending();
    // A post-commit hook that drops the commit makes git revert exit 0 with HEAD unmoved.
    writeFileSync(join(ledger.dir, ".git", "hooks", "post-commit"), "#!/bin/sh\ngit reset -q --hard HEAD~1\n", {
      mode: 0o755,
    });
    expect(run("rollback", [], ctx)).toBe(1);
    expect(ledger.head()).toBe(head);
    expect(store.generation(ledger.dir)).toBe(0);
    expect(store.pending()).toHaveLength(1);
    store.close();
  });
});
