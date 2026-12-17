import { describe, expect, test } from "bun:test";

import {
  classifyCleanup,
  parseWorktreePorcelain,
  SKIPPED_SLICE_REASON,
  STALE_MS,
  tempPrefixOf,
  type AkOwnedMarker,
  type CleanupListings,
  type Liveness,
  type PlanItem,
  type TempDirEntry,
  type WorkDirEntry,
  type WorktreeFacts,
} from "../../src/cleanup/classify.ts";

const NOW = 1_700_000_000_000;
const OWNED: AkOwnedMarker = {
  tool: "ak",
  class: "ak-temp",
  run_id: "run-1",
  created_at: "2020-01-01T00:00:00.000Z",
};
const DEAD: Liveness = { cwdInside: false, heartbeatRecent: false };

function item(items: PlanItem[], path: string): PlanItem | undefined {
  for (const row of items) {
    if (row.path === path) return row;
  }
  return undefined;
}

function skipped(items: PlanItem[], classId: string): PlanItem | undefined {
  for (const row of items) {
    if (row.class === classId && row.action === "skip") return row;
  }
  return undefined;
}

function temp(partial: Partial<TempDirEntry> & Pick<TempDirEntry, "name" | "path">): TempDirEntry {
  return {
    mtimeMs: NOW - STALE_MS - 1,
    marker: OWNED,
    live: DEAD,
    exists: true,
    escaped: false,
    ...partial,
  };
}

function workDir(partial: Partial<WorkDirEntry> & Pick<WorkDirEntry, "name" | "path">): WorkDirEntry {
  return {
    mtimeMs: NOW - STALE_MS - 1,
    live: DEAD,
    exists: true,
    escaped: false,
    ignored: true,
    tracked: false,
    ...partial,
  };
}

function porcelain(main: string, linked: string, branch = "feat"): string {
  return [
    `worktree ${main}`,
    "HEAD abcdef",
    "branch refs/heads/main",
    "",
    `worktree ${linked}`,
    "HEAD fedcba",
    `branch refs/heads/${branch}`,
    "",
  ].join("\n");
}

function facts(path: string, partial: Partial<WorktreeFacts> = {}): WorktreeFacts {
  return {
    path,
    owned: { ...OWNED, class: "git-worktree" },
    dirty: false,
    stash: false,
    mergedIntoOriginHead: true,
    openPr: false,
    live: DEAD,
    exists: true,
    escaped: false,
    locked: false,
    bare: false,
    ...partial,
  };
}

function listings(partial: Partial<CleanupListings> = {}): CleanupListings {
  return {
    nowMs: NOW,
    temps: [],
    workDirs: [],
    porcelain: porcelain("/repo", "/wt"),
    worktreeFacts: [facts("/repo"), facts("/wt")],
    workParent: null,
    tmpdirUnsafe: false,
    tmpdirPath: "/tmp",
    ...partial,
  };
}

describe("temp prefixes", () => {
  test("matches the longest src/ mkdtemp prefix", () => {
    expect(tempPrefixOf("ak-review-isolation-xyz")).toBe("ak-review-isolation-");
    expect(tempPrefixOf("ak-review-xyz")).toBe("ak-review-");
    expect(tempPrefixOf("ak-doctor-index-xyz")).toBe("ak-doctor-index-");
    expect(tempPrefixOf("ak-index-xyz")).toBe("ak-index-");
    expect(tempPrefixOf("ak-other-xyz")).toBe(null);
  });
});

describe("ak temp dirs", () => {
  test("a stale unmarked prefix is removable", () => {
    const row = item(
      classifyCleanup(listings({ temps: [temp({ name: "ak-review-a", path: "/tmp/ak-review-a", marker: null })] })),
      "/tmp/ak-review-a",
    );
    expect(row).toMatchObject({ action: "remove", class: "ak-temp", command: "rm -rf -- /tmp/ak-review-a" });
  });

  test("a young unmarked prefix is held", () => {
    const row = item(
      classifyCleanup(
        listings({
          temps: [temp({ name: "ak-cgi-a", path: "/tmp/ak-cgi-a", marker: null, mtimeMs: NOW - 1000 })],
        }),
      ),
      "/tmp/ak-cgi-a",
    );
    expect(row).toMatchObject({ action: "hold", holdReason: "too-recent" });
  });

  test("a young marked prefix is removable when unused", () => {
    const row = item(
      classifyCleanup(
        listings({
          temps: [temp({ name: "ak-council-a", path: "/tmp/ak-council-a", mtimeMs: NOW - 1000, marker: OWNED })],
        }),
      ),
      "/tmp/ak-council-a",
    );
    expect(row).toMatchObject({ action: "remove", class: "ak-temp" });
  });

  test("a live cwd is held", () => {
    const row = item(
      classifyCleanup(
        listings({
          temps: [
            temp({ name: "ak-ignore-a", path: "/tmp/ak-ignore-a", live: { cwdInside: true, heartbeatRecent: false } }),
          ],
        }),
      ),
      "/tmp/ak-ignore-a",
    );
    expect(row).toMatchObject({ action: "hold", holdReason: "live" });
  });

  test("a recent heartbeat is held", () => {
    const row = item(
      classifyCleanup(
        listings({
          temps: [
            temp({
              name: "ak-fm-index-a",
              path: "/tmp/ak-fm-index-a",
              live: { cwdInside: false, heartbeatRecent: true },
            }),
          ],
        }),
      ),
      "/tmp/ak-fm-index-a",
    );
    expect(row).toMatchObject({ action: "hold", holdReason: "live" });
  });

  test("unsure liveness is held", () => {
    const row = item(
      classifyCleanup(
        listings({
          temps: [
            temp({
              name: "ak-index-a",
              path: "/tmp/ak-index-a",
              live: { cwdInside: "unsure", heartbeatRecent: false },
            }),
          ],
        }),
      ),
      "/tmp/ak-index-a",
    );
    expect(row).toMatchObject({ action: "hold", holdReason: "unsure-liveness" });
  });

  test("an invalid marker is held", () => {
    const row = item(
      classifyCleanup(
        listings({ temps: [temp({ name: "ak-doctor-index-a", path: "/tmp/ak-doctor-index-a", marker: "invalid" })] }),
      ),
      "/tmp/ak-doctor-index-a",
    );
    expect(row).toMatchObject({ action: "hold", holdReason: "parse-error" });
  });

  test("an unknown name is held", () => {
    const row = item(
      classifyCleanup(listings({ temps: [temp({ name: "ak-other-a", path: "/tmp/ak-other-a" })] })),
      "/tmp/ak-other-a",
    );
    expect(row).toMatchObject({ action: "hold", holdReason: "unknown-name" });
  });

  test("a symlink out of the temp parent is held", () => {
    const row = item(
      classifyCleanup(listings({ temps: [temp({ name: "ak-review-a", path: "/tmp/ak-review-a", escaped: true })] })),
      "/tmp/ak-review-a",
    );
    expect(row).toMatchObject({ action: "hold", holdReason: "path-escape" });
  });

  test("a missing path is absent", () => {
    const row = item(
      classifyCleanup(listings({ temps: [temp({ name: "ak-review-a", path: "/tmp/ak-review-a", exists: false })] })),
      "/tmp/ak-review-a",
    );
    expect(row).toMatchObject({ action: "absent", reason: "already gone" });
  });
});

describe(".work entries", () => {
  test("an old unused entry is removable", () => {
    const row = item(
      classifyCleanup(listings({ workDirs: [workDir({ name: "run-1", path: "/repo/.work/run-1" })] })),
      "/repo/.work/run-1",
    );
    expect(row).toMatchObject({ action: "remove", class: "work-dir" });
  });

  test("a young entry is held", () => {
    const row = item(
      classifyCleanup(listings({ workDirs: [workDir({ name: "run-1", path: "/repo/.work/run-1", mtimeMs: NOW })] })),
      "/repo/.work/run-1",
    );
    expect(row).toMatchObject({ action: "hold", holdReason: "too-recent" });
  });

  test("a live cwd is held", () => {
    const row = item(
      classifyCleanup(
        listings({
          workDirs: [
            workDir({ name: "run-1", path: "/repo/.work/run-1", live: { cwdInside: true, heartbeatRecent: false } }),
          ],
        }),
      ),
      "/repo/.work/run-1",
    );
    expect(row).toMatchObject({ action: "hold", holdReason: "live" });
  });

  test("F11 reserved names are held", () => {
    for (const name of ["orca", "herdr", "tmux", "chrome", "chromium", "ORCA"]) {
      const path = `/repo/.work/${name}`;
      const row = item(classifyCleanup(listings({ workDirs: [workDir({ name, path })] })), path);
      expect(row).toMatchObject({ action: "hold", holdReason: "reserved-name" });
    }
  });
});

describe("git worktrees", () => {
  test("the main tree is held", () => {
    expect(item(classifyCleanup(listings()), "/repo")).toMatchObject({ action: "hold", holdReason: "main-tree" });
  });

  test("an unmarked tree is held unowned", () => {
    const plan = classifyCleanup(listings({ worktreeFacts: [facts("/repo"), facts("/wt", { owned: null })] }));
    expect(item(plan, "/wt")).toMatchObject({ action: "hold", holdReason: "unowned" });
  });

  test("a merged clean owned tree is removable", () => {
    expect(item(classifyCleanup(listings()), "/wt")).toMatchObject({
      action: "remove",
      class: "git-worktree",
      command: "git worktree remove -- /wt",
    });
  });

  test("unmerged commits are held", () => {
    const plan = classifyCleanup(
      listings({ worktreeFacts: [facts("/repo"), facts("/wt", { mergedIntoOriginHead: false })] }),
    );
    expect(item(plan, "/wt")).toMatchObject({ action: "hold", holdReason: "unmerged" });
  });

  test("unsure merge status is held", () => {
    const plan = classifyCleanup(
      listings({ worktreeFacts: [facts("/repo"), facts("/wt", { mergedIntoOriginHead: "unsure" })] }),
    );
    expect(item(plan, "/wt")).toMatchObject({ action: "hold", holdReason: "unmerged" });
  });

  test("a dirty tree is held", () => {
    const plan = classifyCleanup(listings({ worktreeFacts: [facts("/repo"), facts("/wt", { dirty: true })] }));
    expect(item(plan, "/wt")).toMatchObject({ action: "hold", holdReason: "dirty" });
  });

  test("a stash is held", () => {
    const plan = classifyCleanup(listings({ worktreeFacts: [facts("/repo"), facts("/wt", { stash: true })] }));
    expect(item(plan, "/wt")).toMatchObject({ action: "hold", holdReason: "stash" });
  });

  test("an open pull request is held", () => {
    const plan = classifyCleanup(listings({ worktreeFacts: [facts("/repo"), facts("/wt", { openPr: true })] }));
    expect(item(plan, "/wt")).toMatchObject({ action: "hold", holdReason: "open-pr" });
  });

  test("T3 open-pr unsure is held", () => {
    const plan = classifyCleanup(listings({ worktreeFacts: [facts("/repo"), facts("/wt", { openPr: "unsure" })] }));
    expect(item(plan, "/wt")).toMatchObject({ action: "hold", holdReason: "open-pr" });
  });

  test("gh failure is held", () => {
    const plan = classifyCleanup(listings({ worktreeFacts: [facts("/repo"), facts("/wt", { openPr: "gh-failure" })] }));
    expect(item(plan, "/wt")).toMatchObject({ action: "hold", holdReason: "gh-failure" });
  });

  test("a live cwd is held", () => {
    const plan = classifyCleanup(
      listings({
        worktreeFacts: [facts("/repo"), facts("/wt", { live: { cwdInside: true, heartbeatRecent: false } })],
      }),
    );
    expect(item(plan, "/wt")).toMatchObject({ action: "hold", holdReason: "live" });
  });

  test("a locked tree is held live", () => {
    const plan = classifyCleanup(listings({ worktreeFacts: [facts("/repo"), facts("/wt", { locked: true })] }));
    expect(item(plan, "/wt")).toMatchObject({ action: "hold", holdReason: "live" });
  });

  test("unreadable porcelain is held", () => {
    const plan = classifyCleanup(listings({ porcelain: "not porcelain", worktreeFacts: [] }));
    expect(item(plan, "-")).toMatchObject({ action: "hold", class: "git-worktree", holdReason: "parse-error" });
  });

  test("a path not from porcelain is ignored", () => {
    const plan = classifyCleanup(listings({ worktreeFacts: [facts("/repo"), facts("/wt"), facts("/hand-typed")] }));
    expect(item(plan, "/hand-typed")).toBeUndefined();
  });
});

describe("skipped classes", () => {
  test("orca, herdr, tmux and chrome are skip, never remove", () => {
    const plan = classifyCleanup(listings());
    for (const classId of ["orca", "herdr", "tmux", "chrome"]) {
      const row = skipped(plan, classId);
      expect(row).toMatchObject({ action: "skip", reason: SKIPPED_SLICE_REASON, command: null });
    }
  });
});

describe("worktree porcelain", () => {
  test("the first block is the main tree", () => {
    const trees = parseWorktreePorcelain(porcelain("/a", "/b"));
    expect(trees).not.toBe("invalid");
    if (trees === "invalid") return;
    expect(trees[0]).toMatchObject({ path: "/a", main: true, branch: "main" });
    expect(trees[1]).toMatchObject({ path: "/b", main: false, branch: "feat" });
  });

  test("an unknown field is invalid", () => {
    expect(parseWorktreePorcelain("worktree /a\nmystery\n")).toBe("invalid");
  });
});
