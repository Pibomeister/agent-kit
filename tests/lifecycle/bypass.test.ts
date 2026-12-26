/**
 * `ak lifecycle bypass grant|check` and `record --bypass`: the supervisor-held grant that starts the
 * human-started lifecycle phases for one task without a typed command (ADR-0008). Start only.
 *
 * Every case is a temp repository with a linked worktree standing in for the worker's, a temp
 * supervisor home outside both, and a temp ledger handed to `main` in place of the account's.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

import { parse } from "yaml";

import { loadCatalog } from "../../src/catalog/load.ts";
import {
  BYPASS_PHASES,
  checkBypass,
  containedIn,
  defaultEvidenceDir,
  grantBypass,
  loadDeclaration,
  main,
  readRecords,
  takeSnapshot,
  type GateRecord,
} from "../../src/lifecycle/gate.ts";
import { GATE_FILE, planBundle } from "../../src/packaging/plan.ts";
import { runRunner } from "../../src/runner/cli.ts";
import { artifactHash } from "../../src/util/hash.ts";
import { processScratch } from "../helpers/process-tmp.ts";
import { makeTree } from "../helpers/tree.ts";

const REPO = join(import.meta.dir, "..", "..");

type Spawned = ReturnType<typeof Bun.spawn>;
const racers = new Set<Spawned>();

async function reap(child: Spawned): Promise<void> {
  child.kill("SIGKILL");
  await child.exited.catch(() => undefined);
  racers.delete(child);
}

afterAll(async () => {
  await Promise.all([...racers].map(reap));
});

function git(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

const dir = (prefix: string) => processScratch(prefix);

/** The id of the one grant registered in a ledger, from its ledger file name. */
/** The grant entries in a ledger: `<grant_id>.json` files, not the `ended/` directory beside them. */
const entries = (ledger: string) => readdirSync(ledger).filter((name) => name.endsWith(".json"));

function grantId(ledger: string): string {
  const [name] = entries(ledger);
  if (name === undefined) throw new Error("nothing registered");
  return name.replace(/\.json$/, "");
}

function only(records: GateRecord[]): GateRecord {
  expect(records).toHaveLength(1);
  const [record] = records;
  if (record === undefined) throw new Error("no record");
  return record;
}

function setupTemplate() {
  const project = makeTree({ "src/a.js": "export const a = 1;\n" });
  git(project, "init", "-q", "-b", "main");
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "init");
  const worktree = join(dir("ak-bypass-wt-seed-"), "task");
  git(project, "worktree", "add", "-q", "-b", "task", worktree);
  return { project, worktree };
}

const SETUP_TEMPLATE = setupTemplate();

/** A project, the worker's linked worktree on branch `task`, a supervisor home and a ledger. */
function setup() {
  const project = dir("ak-bypass-project-");
  cpSync(SETUP_TEMPLATE.project, project, { recursive: true });
  const worktree = join(dir("ak-bypass-wt-"), "task");
  cpSync(SETUP_TEMPLATE.worktree, worktree, { recursive: true });
  const realProject = realpathSync(project);
  const realWorktree = realpathSync(worktree);
  writeFileSync(join(worktree, ".git"), `gitdir: ${join(realProject, ".git", "worktrees", "task")}\n`);
  writeFileSync(join(project, ".git", "worktrees", "task", "gitdir"), `${join(realWorktree, ".git")}\n`);
  const home = dir("ak-bypass-home-");
  const ledger = dir("ak-bypass-ledger-");
  return { project, worktree, home, ledger, grantPath: join(home, "data", "T-1", "bypass.json") };
}

function linkedTarget(s: ReturnType<typeof setup>) {
  const subdir = join(s.worktree, "subdir");
  mkdirSync(subdir);
  symlinkSync(subdir, join(s.home, "alias"));
  symlinkSync("../target", join(subdir, "link"));
  return join(s.home, "alias", "link");
}

function akAt(now: () => Date, cwd: string, ledger: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) }, cwd, ledger, now);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const ak = (cwd: string, ledger: string, ...argv: string[]) => akAt(() => new Date(), cwd, ledger, ...argv);

/** The time a grant's text records under `key`, in milliseconds. */
const stamp = (text: string, key: string) => Date.parse(new RegExp(`"${key}": "([^"]*)"`).exec(text)?.[1] ?? "");

/** How long the grant at `path` was issued for, in milliseconds. */
const life = (path: string) => {
  const text = readFileSync(path, "utf8");
  return stamp(text, "expires_at") - stamp(text, "created_at");
};

/** Whether the temp directory's filesystem tells `A` from `a`: it decides whether a case alias collides. */
const caseSensitiveTmp = (() => {
  const probe = dir("ak-bypass-case-");
  writeFileSync(join(probe, "a"), "");
  return !existsSync(join(probe, "A"));
})();

/** Whether NFC and NFD spellings of one directory name are the same path on this volume. */
const unicodeAliases = (() => {
  const probe = dir("ak-bypass-uni-");
  mkdirSync(join(probe, "caf\u00e9"));
  return existsSync(join(probe, "cafe\u0301"));
})();

/** Point the registered grant at `stored`, whose bytes are `text`. */
function storeGrant(s: ReturnType<typeof setup>, stored: string, text: string) {
  const id = grantId(s.ledger);
  const sha = `sha256:${createHash("sha256").update(text).digest("hex")}`;
  writeFileSync(join(s.ledger, `${id}.json`), JSON.stringify({ grant_id: id, grant_path: stored, grant_sha256: sha }));
}

/** A clock a day and an hour on, past a default grant's expiry. */
const dayLater = () => new Date(Date.now() + 25 * 3_600_000);

const checkPhase = (s: ReturnType<typeof setup>, grant: string, task: string, phase: string) =>
  ak(s.worktree, s.ledger, "bypass", "check", "--grant", grant, "--task", task, "--phase", phase);

const recordArgs = (gate: string, grant: string, task: string) => [
  "record",
  "--gate",
  gate,
  "--bypass",
  grant,
  "--task",
  task,
];

/** A second grant on the setup's worktree, issued at `now`, for `task`: its path and id. */
function freshGrant(s: ReturnType<typeof setup>, now: () => Date, task: string) {
  const before = new Set(entries(s.ledger));
  const path = join(s.home, "data", task, "bypass-fresh.json");
  const r = akAt(
    now,
    s.home,
    s.ledger,
    "bypass",
    "grant",
    "--task",
    task,
    "--by",
    "captain",
    "--reason",
    "r",
    "--out",
    path,
    "--project",
    s.project,
    "--worktree",
    s.worktree,
  );
  expect(r).toMatchObject({ code: 0 });
  const added = entries(s.ledger).filter((name) => !before.has(name));
  expect(added).toHaveLength(1);
  return { path, id: String(added[0]).replace(/\.json$/, "") };
}

/** `bypass grant` for task T-1 on the setup's worktree, run from `cwd`. */
function grantFrom(s: ReturnType<typeof setup>, cwd: string, out: string, ...extra: string[]) {
  return ak(
    cwd,
    s.ledger,
    "bypass",
    "grant",
    "--task",
    "T-1",
    "--by",
    "captain",
    "--reason",
    "r",
    "--out",
    out,
    "--project",
    s.project,
    "--worktree",
    s.worktree,
    ...extra,
  );
}

function grantIssued() {
  const s = setup();
  const r = ak(
    s.home,
    s.ledger,
    "bypass",
    "grant",
    "--task",
    "T-1",
    "--by",
    "captain",
    "--reason",
    "ENG-4151 is customer-blocking",
    "--out",
    s.grantPath,
    "--project",
    s.project,
    "--worktree",
    s.worktree,
  );
  expect(r).toMatchObject({ code: 0 });
  return { ...s, brief: r.out };
}

const GRANTED_TEMPLATE = (() => {
  const s = grantIssued();
  return {
    grantId: grantId(s.ledger),
    grantText: readFileSync(s.grantPath, "utf8"),
    repo: join(realpathSync(s.project), ".git"),
    worktree: realpathSync(s.worktree),
    home: realpathSync(s.home),
  };
})();

function granted() {
  const s = setup();
  const now = new Date();
  const created = now.toISOString();
  const expires = new Date(now.getTime() + 12 * 3_600_000).toISOString();
  const repo = join(realpathSync(s.project), ".git");
  const worktree = realpathSync(s.worktree);
  const home = realpathSync(s.home);
  mkdirSync(join(s.home, "data", "T-1"), { recursive: true });
  const text = GRANTED_TEMPLATE.grantText
    .replace(`"repo": "${GRANTED_TEMPLATE.repo}"`, `"repo": "${repo}"`)
    .replace(`"worktree": "${GRANTED_TEMPLATE.worktree}"`, `"worktree": "${worktree}"`)
    .replace(`"cwd": "${GRANTED_TEMPLATE.home}"`, `"cwd": "${home}"`)
    .replace(/"created_at": "[^"]*"/, `"created_at": "${created}"`)
    .replace(/"expires_at": "[^"]*"/, `"expires_at": "${expires}"`);
  writeFileSync(s.grantPath, text);
  const realGrantPath = realpathSync(s.grantPath);
  const sha = `sha256:${createHash("sha256").update(text).digest("hex")}`;
  writeFileSync(
    join(s.ledger, `${GRANTED_TEMPLATE.grantId}.json`),
    `${JSON.stringify(
      {
        grant_id: GRANTED_TEMPLATE.grantId,
        grant_path: realGrantPath,
        grant_sha256: sha,
        issued: { cwd: home, host: hostname(), supervisor_home: null },
      },
      null,
      2,
    )}\n`,
  );
  return s;
}

describe("bypass granted: phases start without a typed command", () => {
  test("grant writes the file outside the repository and prints the brief section", () => {
    const { grantPath, brief, ledger } = grantIssued();
    expect(JSON.parse(readFileSync(grantPath, "utf8"))).toMatchObject({
      schema: "bypass-grant",
      authorized_by: "captain",
      approvals: "supervisor",
      covers: [...BYPASS_PHASES],
      grant_id: grantId(ledger),
    });
    expect(readdirSync(ledger)).toHaveLength(1);
    expect(brief).toContain(`bypass check --grant ${realpathSync(grantPath)} --task T-1 --phase`);
    expect(brief).toContain("Every approval inside a phase stops with needs-decision");
    expect(brief).toContain("This grant holds in each run of the task while that run is its branch's current run");
    expect(brief).toContain("only a new run from `open --ticket` restarts a phase");
    expect(brief).not.toContain("valid only in the run");
  });

  // Runs `bypass check` across all 5 BYPASS_PHASES (~40 git subprocess spawns).
  test("the worker's check passes for every phase and leaves a use record naming who authorized it", () => {
    const { worktree, ledger, grantPath } = granted();
    for (const phase of BYPASS_PHASES) {
      const r = ak(worktree, ledger, "bypass", "check", "--grant", grantPath, "--task", "T-1", "--phase", phase);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.out)).toMatchObject({ mode: "bypass", authorized_by: "captain", task_id: "T-1", phase });
    }
    const used = join(defaultEvidenceDir(worktree), "task", "bypass");
    expect(readdirSync(used).toSorted()).toEqual(BYPASS_PHASES.map((p) => `${p.replace(":", "-")}.json`).toSorted());
  }, 30_000);

  // Runs two `ak record` commands (~28 git subprocess spawns across snapshot and bypass verification).
  test("a gate recorded with --bypass carries the attribution; one recorded without it does not", () => {
    const { worktree, ledger, grantPath } = granted();
    expect(ak(worktree, ledger, "record", "--gate", "review-full", "--bypass", grantPath, "--task", "T-1").code).toBe(
      0,
    );
    expect(ak(worktree, ledger, "record", "--gate", "build-checks").code).toBe(0);
    const evidence = defaultEvidenceDir(worktree);
    const full = only(readRecords(evidence, "task", "review-full"));
    expect(full.authority).toMatchObject({ mode: "bypass", authorized_by: "captain", task_id: "T-1" });
    expect(full.authority?.mode === "bypass" && full.authority.grant_sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(only(readRecords(evidence, "task", "build-checks")).authority).toBeUndefined();
  }, 30_000);
});

describe("start only: approvals, merge and deploy are never covered", () => {
  test("a host-unattested verifier receipt is refused once a checked gate started under the grant", () => {
    for (const start of ["typed", "bypass", "ship-use"] as const) {
      const { worktree, ledger, grantPath } = granted();
      const recipe = { id: "service-runtime", hash: `sha256:${"1".repeat(64)}` };
      const ticket = {
        schema: "ticket",
        schema_version: 1,
        id: "TICKET-1",
        acceptance_criteria: [{ id: "AC-1", text: "The service answers health requests.", surface: "backend" }],
        verification: [
          {
            id: "project-check",
            check: "Exercise the running service.",
            kind: "command",
            supports: ["AC-1"],
            recipe,
            evidence_required: ["smoke-test"],
          },
        ],
        approvals: [{ role: "human", approved_at: "2026-09-29T00:00:00Z" }],
      };
      const ticketPath = join(worktree, "T-1.json");
      writeFileSync(ticketPath, `${JSON.stringify(ticket)}\n`);
      const grantFlags = start === "bypass" ? ["--bypass", grantPath, "--task", "T-1"] : [];
      const openAndCheck = () => {
        const run = ak(worktree, ledger, "open", "--ticket", ticketPath).out.match(/^opened run (.+)$/m)?.[1];
        if (run === undefined) throw new Error("open did not return a run id");
        expect(ak(worktree, ledger, "record", "--gate", "build-checks").code).toBe(0);
        expect(ak(worktree, ledger, "record", "--gate", "review-full", ...grantFlags).code).toBe(0);
        expect(ak(worktree, ledger, "record", "--gate", "review-readiness", ...grantFlags).code).toBe(0);
        const snapshot = takeSnapshot(worktree);
        const receiptDir = dir("ak-bypass-receipt-");
        const log = "1 pass, 0 fail\n";
        writeFileSync(join(receiptDir, "verification-output.log"), log);
        const digest = `sha256:${createHash("sha256").update(log).digest("hex")}`;
        const receiptPath = join(receiptDir, "verification-1.json");
        writeFileSync(
          receiptPath,
          `${JSON.stringify({
            schema: "verification",
            schema_version: 1,
            id: "verification-1",
            project: { id: "demo" },
            run_id: run,
            created_by: { role: "verifier" },
            inputs: [],
            source_revision: snapshot,
            created_at: "2026-09-29T00:00:00Z",
            status: "passed",
            kind: "command",
            command: { argv: ["bun", "test"] },
            exit_status: 0,
            output_digest: digest,
            artifacts: [{ path: "verification-output.log", digest, kind: "log" }],
            environment: { id: "test", isolated: true, secrets_policy: "none" },
            supports: ["AC-1"],
            check: "project-check",
            ticket: { id: "TICKET-1", schema: "ticket", hash: artifactHash(ticket) },
            recipe,
            evidence_kind: "smoke-test",
            verifier_seat: {
              id: "verify-1",
              implementer_seat: "build-1",
              isolation: "host-unattested",
              attestation: null,
            },
          })}\n`,
        );
        expect(ak(worktree, ledger, "record", "--gate", "verify", "--receipt", receiptPath).code).toBe(0);
        if (start === "ship-use")
          expect(
            ak(worktree, ledger, "bypass", "check", "--grant", grantPath, "--task", "T-1", "--phase", "super-ship")
              .code,
          ).toBe(0);
        return { run, ...ak(worktree, ledger, "check") };
      };
      const byHand = "note: verifier seat verify-1 on receipt verification-1 is host-unattested";
      const checked = openAndCheck();
      if (start === "typed") {
        expect(checked.err).toContain(byHand);
        expect(checked.code).toBe(0);
        continue;
      }
      const used = { bypass: "super-review-full", "ship-use": "super-ship" }[start];
      expect(checked.code).toBe(1);
      expect(checked.err).toContain(
        `refused: verifier seat verify-1 is host-unattested; autonomous ship requires a runner attestation (the run holds grant record ${join(defaultEvidenceDir(worktree), checked.run, "bypass", `${used}.json`)})`,
      );
    }
  }, 120_000);

  test("policies/invocation.yaml lists the same bypass phases the gate starts", () => {
    expect(parse(readFileSync(join(REPO, "policies", "invocation.yaml"), "utf8"))).toMatchObject({
      bypass: { phases: [...BYPASS_PHASES] },
    });
  });

  test.each(["align-answer", "spec-approval", "ticket-approval", "ship-pr", "merge", "deploy", "autopilot"])(
    "%s is refused with a needs-decision hint",
    (phase) => {
      const { worktree, ledger, grantPath } = granted();
      const r = ak(worktree, ledger, "bypass", "check", "--grant", grantPath, "--task", "T-1", "--phase", phase);
      expect(r.code).toBe(1);
      expect(r.err).toContain("not a phase a bypass grant starts");
      expect(r.err).toContain("needs-decision");
    },
  );
});

describe("bypass absent or forged: the refusal is unchanged", () => {
  test("no grant file: refused, and no use record is written", () => {
    const s = setup();
    const r = ak(
      s.worktree,
      s.ledger,
      "bypass",
      "check",
      "--grant",
      s.grantPath,
      "--task",
      "T-1",
      "--phase",
      "super-align",
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("does not exist");
    expect(existsSync(join(defaultEvidenceDir(s.worktree), "task", "bypass"))).toBe(false);
  });

  test("a grant edited after it was registered is refused", () => {
    const { worktree, ledger, grantPath } = granted();
    const text = readFileSync(grantPath, "utf8");
    writeFileSync(grantPath, text.replace('"authorized_by": "captain"', '"authorized_by": "someone else"'));
    const r = ak(worktree, ledger, "bypass", "check", "--grant", grantPath, "--task", "T-1", "--phase", "super-align");
    expect(r.code).toBe(1);
    expect(r.err).toContain("not the sha256:");
  });

  test("a copy of a registered grant is refused", () => {
    const { worktree, ledger, grantPath, home } = granted();
    const copy = join(home, "copy.json");
    copyFileSync(grantPath, copy);
    const r = ak(worktree, ledger, "bypass", "check", "--grant", copy, "--task", "T-1", "--phase", "super-align");
    expect(r.code).toBe(1);
    expect(r.err).toContain("that was registered");
  });

  test("a well-formed grant nobody registered is refused", () => {
    const s = setup();
    const { grantPath } = granted();
    mkdirSync(join(s.home, "data"), { recursive: true });
    const forged = join(s.home, "data", "forged.json");
    copyFileSync(grantPath, forged);
    const r = ak(s.worktree, s.ledger, "bypass", "check", "--grant", forged, "--task", "T-1", "--phase", "super-align");
    expect(r.code).toBe(1);
    expect(r.err).toContain("was never registered");
  });

  test("an expired grant is refused", () => {
    const s = setup();
    expect(
      ak(
        s.home,
        s.ledger,
        "bypass",
        "grant",
        "--task",
        "T-1",
        "--by",
        "captain",
        "--reason",
        "r",
        "--out",
        s.grantPath,
        "--project",
        s.project,
        "--worktree",
        s.worktree,
        "--hours",
        "1",
      ).code,
    ).toBe(0);
    const later = new Date(Date.now() + 3_600_001);
    const r = checkBypass({
      grant: s.grantPath,
      task: "T-1",
      cwd: s.worktree,
      phase: "super-align",
      project: s.worktree,
      ledger: s.ledger,
      now: () => later,
    });
    expect(r).toMatchObject({ ok: false });
    expect(!r.ok && r.reason).toContain("expired");
  });

  test("a grant lasts 12 hours by default and at most 12; --hours 13 writes no grant and no ledger entry", () => {
    const s = setup();
    expect(grantFrom(s, s.home, s.grantPath).code).toBe(0);
    expect(life(s.grantPath)).toBe(12 * 3_600_000);
    const twelve = join(s.home, "data", "T-1", "twelve.json");
    expect(grantFrom(s, s.home, twelve, "--hours", "12").code).toBe(0);
    expect(life(twelve)).toBe(12 * 3_600_000);
    const registered = entries(s.ledger).length;
    const thirteen = join(s.home, "data", "T-1", "thirteen.json");
    const r = grantFrom(s, s.home, thirteen, "--hours", "13");
    expect(r.code).toBe(1);
    expect(r.err).toContain("from 1 to 12");
    expect(existsSync(thirteen)).toBe(false);
    expect(entries(s.ledger)).toHaveLength(registered);
  });

  // Issues a grant and runs four check/record calls (~42 git subprocess spawns).
  test("a registered grant issued for longer than 12 hours is refused at check", () => {
    const s = setup();
    expect(grantFrom(s, s.home, s.grantPath).code).toBe(0);
    const id = grantId(s.ledger);
    const lasting = (hours: number) => {
      const genuine = readFileSync(s.grantPath, "utf8");
      const expires = new Date(stamp(genuine, "created_at") + hours * 3_600_000).toISOString();
      const text = genuine.replace(/"expires_at": "[^"]*"/, `"expires_at": "${expires}"`);
      writeFileSync(s.grantPath, text);
      const entryPath = join(s.ledger, `${id}.json`);
      const digest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
      writeFileSync(
        entryPath,
        readFileSync(entryPath, "utf8").replace(/"grant_sha256": ?"[^"]*"/, `"grant_sha256": "${digest}"`),
      );
      return checkPhase(s, s.grantPath, "T-1", "super-align");
    };
    expect(lasting(12).code).toBe(0);
    const long = lasting(13);
    expect(long.code).toBe(1);
    expect(long.err).toContain("longer than 12 hours");
    expect(long.err).toContain("it issues a fresh grant for this task");
    expect(long.err).not.toContain("the phase needs its typed command");
    const recorded = ak(s.worktree, s.ledger, ...recordArgs("review-full", s.grantPath, "T-1"));
    expect(recorded.code).toBe(1);
    expect(recorded.err).toContain("longer than 12 hours");
    expect(recorded.err).toContain("hint: issue a fresh grant for this task");
    expect(readRecords(defaultEvidenceDir(s.worktree), "task", "review-full")).toEqual([]);
    const otherTask = checkPhase(s, s.grantPath, "T-2", "super-align");
    expect(otherTask.code).toBe(1);
    expect(otherTask.err).toContain("is for task T-1, not T-2");
    expect(otherTask.err).toContain("the phase needs its typed command");
  }, 30_000);

  test("a refusal whose text names the over-long reason does not earn the reissue hint", () => {
    const s = granted();
    const named = join(s.home, "was issued for longer than 12 hours", "bypass.json");
    const r = checkPhase(s, named, "T-1", "super-align");
    expect(r.code).toBe(1);
    expect(r.err).toContain("does not exist");
    expect(r.err).toContain("the phase needs its typed command");
    expect(r.err).not.toContain("it issues a fresh grant for this task");
  });

  test("a grant for another repository is refused", () => {
    const { ledger, grantPath } = granted();
    const other = setup();
    const r = ak(
      other.worktree,
      ledger,
      "bypass",
      "check",
      "--grant",
      grantPath,
      "--task",
      "T-1",
      "--phase",
      "super-align",
    );
    expect(r.code).toBe(1);
    // The repository refusal, not the worktree refusal behind it: its message names a path, not "worktree".
    expect(r.err).toMatch(/bypass grant \S+ is for \/\S+, not \//);
  });

  test("a grant past 12 hours, or with a blank task, grantor or reason, is never written", () => {
    const s = setup();
    const issue = (out: string, hours: string) =>
      ak(
        s.home,
        s.ledger,
        "bypass",
        "grant",
        "--task",
        "T-1",
        "--by",
        "captain",
        "--reason",
        "r",
        "--out",
        out,
        "--project",
        s.project,
        "--worktree",
        s.worktree,
        "--hours",
        hours,
      );
    expect(issue(join(s.home, "twelve.json"), "12").code).toBe(0);
    const thirteen = join(s.home, "thirteen.json");
    const long = issue(thirteen, "13");
    expect(long.code).toBe(1);
    expect(long.err).toContain("--hours must be a whole number from 1 to 12");
    expect(existsSync(thirteen)).toBe(false);
    for (const blank of ["--task", "--by", "--reason"]) {
      const out = join(s.home, `blank${blank}.json`);
      const values = { "--task": "T-1", "--by": "captain", "--reason": "r", [blank]: " " };
      const r = ak(
        s.home,
        s.ledger,
        "bypass",
        "grant",
        ...Object.entries(values).flat(),
        "--out",
        out,
        "--project",
        s.project,
        "--worktree",
        s.worktree,
      );
      expect(r.code).toBe(1);
      expect(r.err).toContain("--task, --by and --reason each need a non-empty value");
      expect(existsSync(out)).toBe(false);
    }
  });

  test("record --bypass with a forged grant writes no record", () => {
    const { worktree, ledger, grantPath } = granted();
    writeFileSync(grantPath, readFileSync(grantPath, "utf8").replace("captain", "captain2"));
    expect(ak(worktree, ledger, "record", "--gate", "review-full", "--bypass", grantPath, "--task", "T-1").code).toBe(
      1,
    );
    expect(readRecords(defaultEvidenceDir(worktree), "task", "review-full")).toEqual([]);
  });
});

describe("one task: the grant binds to the task it names and that task's worktree, not to a run", () => {
  test("a PATH git shim cannot hide the branch list from a bypass check", () => {
    const { worktree, ledger, grantPath } = granted();
    const realGit = Bun.which("git");
    if (realGit === null) throw new Error("git is not on PATH");
    const shim = dir("ak-bypass-shim-");
    writeFileSync(
      join(shim, "git"),
      `#!/bin/sh\nfor a in "$@"; do [ "$a" = for-each-ref ] && exit 1; done\nexec "${realGit}" "$@"\n`,
    );
    chmodSync(join(shim, "git"), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${shim}:${path ?? ""}`;
    try {
      const r = ak(
        worktree,
        ledger,
        "bypass",
        "check",
        "--grant",
        grantPath,
        "--task",
        "T-1",
        "--phase",
        "super-align",
      );
      expect(r.code).toBe(0);
      expect(r.err).not.toContain("cannot list the branches");
    } finally {
      process.env.PATH = path;
    }
  }, 30_000);

  test("another task's grant is refused at check, and no use record is written", () => {
    const { worktree, ledger, grantPath } = granted();
    const r = ak(worktree, ledger, "bypass", "check", "--grant", grantPath, "--task", "T-2", "--phase", "super-align");
    expect(r.code).toBe(1);
    expect(r.err).toContain("is for task T-1, not T-2");
    expect(existsSync(join(defaultEvidenceDir(worktree), "task", "bypass"))).toBe(false);
  });

  test("another task's grant is refused at record --bypass, and no gate record is written", () => {
    const { worktree, ledger, grantPath } = granted();
    const r = ak(worktree, ledger, "record", "--gate", "review-full", "--bypass", grantPath, "--task", "T-2");
    expect(r.code).toBe(1);
    expect(r.err).toContain("is for task T-1, not T-2");
    expect(readRecords(defaultEvidenceDir(worktree), "task", "review-full")).toEqual([]);
  });

  test("check and record --bypass without --task are usage errors", () => {
    const { worktree, ledger, grantPath } = granted();
    expect(ak(worktree, ledger, "bypass", "check", "--grant", grantPath, "--phase", "super-align").code).toBe(2);
    expect(ak(worktree, ledger, "record", "--gate", "review-full", "--bypass", grantPath).code).toBe(2);
    expect(readRecords(defaultEvidenceDir(worktree), "task", "review-full")).toEqual([]);
  });

  // Adds a second linked worktree and runs both `bypass check` and `record --bypass` against it.
  test("another task's worktree of the same repository is refused at check and record --bypass, even with the right --task", () => {
    const { project, ledger, grantPath } = granted();
    const other = join(dir("ak-bypass-wt-"), "other");
    git(project, "worktree", "add", "-q", "-b", "other", other);
    const r = ak(other, ledger, "bypass", "check", "--grant", grantPath, "--task", "T-1", "--phase", "super-align");
    expect(r.code).toBe(1);
    expect(r.err).toContain("is for worktree");
    expect(existsSync(join(defaultEvidenceDir(other), "other", "bypass"))).toBe(false);
    const rec = ak(other, ledger, "record", "--gate", "review-full", "--bypass", grantPath, "--task", "T-1");
    expect(rec.code).toBe(1);
    expect(rec.err).toContain("is for worktree");
    expect(readRecords(defaultEvidenceDir(other), "other", "review-full")).toEqual([]);
  }, 30_000);

  // Adds a second linked worktree and runs both `bypass check` and `record --bypass` with `--project`.
  test("--project naming the granted worktree does not let another worktree pass check or record --bypass", () => {
    const { project, worktree, ledger, grantPath } = granted();
    const other = join(dir("ak-bypass-wt-"), "other");
    git(project, "worktree", "add", "-q", "-b", "other", other);
    const flags = ["--grant", grantPath, "--task", "T-1", "--project", worktree];
    const r = ak(other, ledger, "bypass", "check", ...flags, "--phase", "super-align");
    expect(r.code).toBe(1);
    expect(r.err).toContain("is not the worktree this runs from");
    expect(existsSync(join(defaultEvidenceDir(other), "other", "bypass"))).toBe(false);
    const rec = ak(
      other,
      ledger,
      "record",
      "--gate",
      "review-full",
      "--bypass",
      grantPath,
      "--task",
      "T-1",
      "--project",
      worktree,
      "--run",
      "other",
    );
    expect(rec.code).toBe(1);
    expect(rec.err).toContain("is not the worktree this runs from");
    expect(readRecords(defaultEvidenceDir(other), "other", "review-full")).toEqual([]);
  }, 30_000);

  test("grant refuses a worktree that is not one of the repository's", () => {
    const s = setup();
    const r = ak(
      s.home,
      s.ledger,
      "bypass",
      "grant",
      "--task",
      "T-1",
      "--by",
      "captain",
      "--reason",
      "r",
      "--out",
      s.grantPath,
      "--project",
      s.project,
      "--worktree",
      s.home,
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("is not one of the worktrees");
    expect(existsSync(s.grantPath)).toBe(false);
  });

  // Drives 7 sequential lifecycle commands (align, bound, open, review:full, record, ship, record) across two runs (~70 git spawns).
  test("one grant spans its task's runs: super-build's new run takes the same grant through ship", () => {
    const g = granted();
    const { worktree, ledger, grantPath, home } = g;
    const first = grantId(ledger);
    const check = (phase: string) =>
      ak(worktree, ledger, "bypass", "check", "--grant", grantPath, "--task", "T-1", "--phase", phase);
    expect(check("super-align").code).toBe(0);
    expect(check("super-bound").code).toBe(0);
    const ticketPath = join(home, "ticket.json");
    writeFileSync(ticketPath, JSON.stringify({ id: "T-1" }));
    const opened = ak(worktree, ledger, "open", "--ticket", ticketPath);
    expect(opened.code).toBe(0);
    const run = opened.out.replace(/^opened run /, "");
    expect(run).not.toBe("task");
    expect(check("super-review:full").code).toBe(0);
    expect(ak(worktree, ledger, ...recordArgs("review-full", grantPath, "T-1")).code).toBe(0);
    expect(check("super-ship").code).toBe(0);
    expect(ak(worktree, ledger, ...recordArgs("ship-preflight", grantPath, "T-1")).code).toBe(0);
    expect(readRecords(defaultEvidenceDir(worktree), run, "ship-preflight").map((r) => r.authority)).toEqual([
      expect.objectContaining({ mode: "bypass", grant_id: first, task_id: "T-1" }),
    ]);
  }, 30_000);

  test("a phase-less check is a read-only probe and writes no use record", () => {
    const { worktree, ledger, grantPath } = granted();
    expect(ak(worktree, ledger, "bypass", "check", "--grant", grantPath, "--task", "T-1").code).toBe(0);
    expect(existsSync(join(defaultEvidenceDir(worktree), "task", "bypass"))).toBe(false);
  });
});

describe("attribution: --bypass only where a phase covers the gate, and a typed record after a bypassed start is marked explicit", () => {
  test.each(["build-checks", "verify", "review-delta"])(
    "record --gate %s --bypass is refused and writes nothing",
    (gate) => {
      const { worktree, ledger, grantPath } = granted();
      const r = ak(worktree, ledger, "record", "--gate", gate, "--bypass", grantPath, "--task", "T-1");
      expect(r.code).toBe(1);
      expect(r.err).toContain("does not apply");
      expect(existsSync(join(defaultEvidenceDir(worktree), "task", gate))).toBe(false);
    },
  );

  // Runs check, expired record, freshGrant, and fresh record (~40 git subprocess spawns).
  test("a review started under a grant that expired continues under a fresh grant for the same task", () => {
    const s = granted();
    const first = grantId(s.ledger);
    expect(checkPhase(s, s.grantPath, "T-1", "super-review:full").code).toBe(0);
    const expired = akAt(dayLater, s.worktree, s.ledger, ...recordArgs("review-full", s.grantPath, "T-1"));
    expect(expired.code).toBe(1);
    expect(expired.err).toContain("expired");
    expect(readRecords(defaultEvidenceDir(s.worktree), "task", "review-full")).toEqual([]);
    const fresh = freshGrant(s, dayLater, "T-1");
    expect(akAt(dayLater, s.worktree, s.ledger, ...recordArgs("review-full", fresh.path, "T-1")).code).toBe(0);
    expect(only(readRecords(defaultEvidenceDir(s.worktree), "task", "review-full")).authority).toMatchObject({
      mode: "bypass",
      grant_id: fresh.id,
      task_id: "T-1",
      superseded_grant_id: first,
    });
  }, 30_000);

  test("a typed record after a bypassed start succeeds and names the grant it ends", () => {
    const s = granted();
    expect(checkPhase(s, s.grantPath, "T-1", "super-review:full").code).toBe(0);
    expect(ak(s.worktree, s.ledger, "record", "--gate", "review-full").code).toBe(0);
    expect(only(readRecords(defaultEvidenceDir(s.worktree), "task", "review-full")).authority).toEqual({
      mode: "explicit",
      superseded_grant_id: grantId(s.ledger),
    });
  });

  // Runs check, freshGrant for another task, check, and record (~35 git subprocess spawns).
  test("another task's grant cannot continue a bypassed start, at check or at record", () => {
    const s = granted();
    const first = grantId(s.ledger);
    expect(checkPhase(s, s.grantPath, "T-1", "super-review:full").code).toBe(0);
    const other = freshGrant(s, () => new Date(), "T-2").path;
    const checked = checkPhase(s, other, "T-2", "super-review:full");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("started under bypass grant");
    const recorded = ak(s.worktree, s.ledger, ...recordArgs("review-full", other, "T-2"));
    expect(recorded.code).toBe(1);
    expect(recorded.err).toContain("started under bypass grant");
    expect(readRecords(defaultEvidenceDir(s.worktree), "task", "review-full")).toEqual([]);
    const used = join(defaultEvidenceDir(s.worktree), "task", "bypass", "super-review-full.json");
    expect(JSON.parse(readFileSync(used, "utf8"))).toMatchObject({ grant_id: first, task_id: "T-1" });
  }, 30_000);

  // Runs four `ak record` commands and `freshGrant` (~60 git subprocess spawns).
  test("a bypassed record at one snapshot is re-recorded by a fresh same-task grant, then by a typed record", () => {
    const s = granted();
    const first = grantId(s.ledger);
    expect(ak(s.worktree, s.ledger, ...recordArgs("review-readiness", s.grantPath, "T-1")).code).toBe(0);
    const fresh = freshGrant(s, dayLater, "T-1");
    expect(akAt(dayLater, s.worktree, s.ledger, ...recordArgs("review-readiness", fresh.path, "T-1")).code).toBe(0);
    const evidence = defaultEvidenceDir(s.worktree);
    expect(only(readRecords(evidence, "task", "review-readiness")).authority).toMatchObject({
      mode: "bypass",
      grant_id: fresh.id,
      superseded_grant_id: first,
    });
    expect(ak(s.worktree, s.ledger, "record", "--gate", "review-readiness").code).toBe(0);
    expect(only(readRecords(evidence, "task", "review-readiness")).authority).toEqual({
      mode: "explicit",
      superseded_grant_id: fresh.id,
    });
    const after = akAt(dayLater, s.worktree, s.ledger, ...recordArgs("review-readiness", fresh.path, "T-1"));
    expect(after.code).toBe(1);
    expect(after.err).toContain("ended by a typed record");
    expect(after.err).not.toContain("undefined");
    expect(only(readRecords(evidence, "task", "review-readiness")).authority).toEqual({
      mode: "explicit",
      superseded_grant_id: fresh.id,
    });
  }, 30_000);
});

describe("a typed record ends a bypassed phase for the run, and a hand-started phase stays typed", () => {
  // Runs five check/record commands and `freshGrant` (~60 git subprocess spawns).
  test("after a typed end, the original grant is refused at a later snapshot, and a fresh grant re-starts it", () => {
    const s = granted();
    const first = grantId(s.ledger);
    const evidence = defaultEvidenceDir(s.worktree);
    expect(checkPhase(s, s.grantPath, "T-1", "super-review:full").code).toBe(0);
    expect(ak(s.worktree, s.ledger, "record", "--gate", "review-full").code).toBe(0);
    writeFileSync(join(s.worktree, "src", "a.js"), "export const a = 2;\n");
    const again = ak(s.worktree, s.ledger, ...recordArgs("review-full", s.grantPath, "T-1"));
    expect(again.code).toBe(1);
    expect(again.err).toContain("ended by a typed record");
    expect(checkPhase(s, s.grantPath, "T-1", "super-review:full").code).toBe(1);
    expect(readRecords(evidence, "task", "review-full")).toHaveLength(1);
    const fresh = freshGrant(s, dayLater, "T-1");
    expect(akAt(dayLater, s.worktree, s.ledger, ...recordArgs("review-full", fresh.path, "T-1")).code).toBe(0);
    const records = readRecords(evidence, "task", "review-full");
    expect(records).toHaveLength(2);
    expect(records.map((r) => r.authority)).toContainEqual(
      expect.objectContaining({ mode: "bypass", grant_id: fresh.id, superseded_grant_id: first }),
    );
  }, 30_000);

  // Runs four check/record commands across two worktree snapshots (~45 git subprocess spawns).
  test("a typed end needs no write to the ledger: with the ledger read-only it still ends the grant in the run", () => {
    const s = granted();
    expect(checkPhase(s, s.grantPath, "T-1", "super-review:full").code).toBe(0);
    chmodSync(s.ledger, 0o555);
    try {
      expect(ak(s.worktree, s.ledger, "record", "--gate", "review-full").code).toBe(0);
      writeFileSync(join(s.worktree, "src", "a.js"), "export const a = 4;\n");
      const checked = checkPhase(s, s.grantPath, "T-1", "super-review:full");
      expect(checked.code).toBe(1);
      expect(checked.err).toContain("ended by a typed record");
      expect(ak(s.worktree, s.ledger, ...recordArgs("review-full", s.grantPath, "T-1")).code).toBe(1);
      expect(readRecords(defaultEvidenceDir(s.worktree), "task", "review-full")).toHaveLength(1);
    } finally {
      chmodSync(s.ledger, 0o755);
    }
  }, 30_000);

  test("--dir is refused with a bypass grant, so its use records stay in the default store (P9b)", () => {
    const s = granted();
    const elsewhere = dir("ak-bypass-store-");
    const checked = ak(
      s.worktree,
      s.ledger,
      "bypass",
      "check",
      "--grant",
      s.grantPath,
      "--task",
      "T-1",
      "--phase",
      "super-review:full",
      "--dir",
      elsewhere,
    );
    expect(checked.code).toBe(2);
    expect(checked.err).toContain("--dir is refused");
    const recorded = ak(s.worktree, s.ledger, ...recordArgs("review-full", s.grantPath, "T-1"), "--dir", elsewhere);
    expect(recorded.code).toBe(2);
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  // Runs four check/record commands and `freshGrant` (~50 git subprocess spawns).
  test("a fresh grant re-starting at the snapshot of a typed end keeps the ended grant refused", () => {
    const s = granted();
    const first = grantId(s.ledger);
    expect(ak(s.worktree, s.ledger, ...recordArgs("review-readiness", s.grantPath, "T-1")).code).toBe(0);
    expect(ak(s.worktree, s.ledger, "record", "--gate", "review-readiness").code).toBe(0);
    const fresh = freshGrant(s, dayLater, "T-1");
    expect(akAt(dayLater, s.worktree, s.ledger, ...recordArgs("review-readiness", fresh.path, "T-1")).code).toBe(0);
    const used = join(defaultEvidenceDir(s.worktree), "task", "bypass", "super-review-readiness.json");
    expect(JSON.parse(readFileSync(used, "utf8"))).toMatchObject({
      grant_id: fresh.id,
      ended_grant_ids: [first],
    });
    expect(checkPhase(s, s.grantPath, "T-1", "super-review:readiness").code).toBe(1);
  }, 30_000);

  // Runs six check/record commands and `freshGrant` (~70 git subprocess spawns).
  test("a grant a typed record ended stays refused after a fresh grant re-starts the phase", () => {
    const s = granted();
    const first = grantId(s.ledger);
    const evidence = defaultEvidenceDir(s.worktree);
    expect(checkPhase(s, s.grantPath, "T-1", "super-review:readiness").code).toBe(0);
    expect(ak(s.worktree, s.ledger, "record", "--gate", "review-readiness").code).toBe(0);
    const fresh = freshGrant(s, () => new Date(), "T-1");
    expect(checkPhase(s, fresh.path, "T-1", "super-review:readiness").code).toBe(0);
    const checked = checkPhase(s, s.grantPath, "T-1", "super-review:readiness");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain(`ended by a typed record after bypass grant ${first}`);
    const recorded = ak(s.worktree, s.ledger, ...recordArgs("review-readiness", s.grantPath, "T-1"));
    expect(recorded.code).toBe(1);
    expect(only(readRecords(evidence, "task", "review-readiness")).authority).toEqual({
      mode: "explicit",
      superseded_grant_id: first,
    });
    expect(ak(s.worktree, s.ledger, ...recordArgs("review-readiness", fresh.path, "T-1")).code).toBe(0);
    expect(only(readRecords(evidence, "task", "review-readiness")).authority).toMatchObject({
      grant_id: fresh.id,
      superseded_grant_id: first,
    });
  }, 30_000);

  // Runs seven check/record commands and `freshGrant` (~80 git subprocess spawns).
  test("a typed end refuses every grant that held the phase, not only the one in force", () => {
    const s = granted();
    const first = grantId(s.ledger);
    const evidence = defaultEvidenceDir(s.worktree);
    expect(checkPhase(s, s.grantPath, "T-1", "super-review:readiness").code).toBe(0);
    const second = freshGrant(s, () => new Date(), "T-1");
    expect(checkPhase(s, second.path, "T-1", "super-review:readiness").code).toBe(0);
    expect(ak(s.worktree, s.ledger, "record", "--gate", "review-readiness").code).toBe(0);
    for (const grant of [s.grantPath, second.path]) {
      const checked = checkPhase(s, grant, "T-1", "super-review:readiness");
      expect(checked.code).toBe(1);
      expect(checked.err).toContain("ended by a typed record");
      expect(ak(s.worktree, s.ledger, ...recordArgs("review-readiness", grant, "T-1")).code).toBe(1);
    }
    expect(only(readRecords(evidence, "task", "review-readiness")).authority).toEqual({
      mode: "explicit",
      superseded_grant_id: second.id,
    });
    expect(first).not.toBe(second.id);
  }, 30_000);

  test("the use record lists every grant that has held the phase, the one in force included", () => {
    const s = granted();
    const first = grantId(s.ledger);
    const used = join(defaultEvidenceDir(s.worktree), "task", "bypass", "super-review-readiness.json");
    expect(checkPhase(s, s.grantPath, "T-1", "super-review:readiness").code).toBe(0);
    expect(JSON.parse(readFileSync(used, "utf8"))).toHaveProperty("held_grant_ids", [first]);
    const second = freshGrant(s, () => new Date(), "T-1");
    expect(checkPhase(s, second.path, "T-1", "super-review:readiness").code).toBe(0);
    expect(JSON.parse(readFileSync(used, "utf8"))).toHaveProperty("held_grant_ids", [first, second.id]);
  });

  // Runs three check/record commands (~36 git subprocess spawns).
  test("a phase recorded by hand cannot be relabelled with --bypass at the same snapshot", () => {
    const s = granted();
    expect(ak(s.worktree, s.ledger, "record", "--gate", "review-full").code).toBe(0);
    expect(checkPhase(s, s.grantPath, "T-1", "super-review:full").code).toBe(0);
    const relabel = ak(s.worktree, s.ledger, ...recordArgs("review-full", s.grantPath, "T-1"));
    expect(relabel.code).toBe(1);
    expect(relabel.err).toContain("record it with the typed command and no --bypass");
    expect(only(readRecords(defaultEvidenceDir(s.worktree), "task", "review-full")).authority).toBeUndefined();
  }, 30_000);
});

describe("--run . and --run .. are not run ids", () => {
  test.each([".", ".."])("--run %s is not a run id, at check and at record --bypass, and nothing is written", (dot) => {
    const s = granted();
    const store = defaultEvidenceDir(s.worktree);
    const checked = ak(
      s.worktree,
      s.ledger,
      "bypass",
      "check",
      "--grant",
      s.grantPath,
      "--task",
      "T-1",
      "--phase",
      "super-review:full",
      "--run",
      dot,
    );
    expect(checked.code).toBe(2);
    expect(checked.err).toContain("is not a run id");
    expect(ak(s.worktree, s.ledger, ...recordArgs("review-full", s.grantPath, "T-1"), "--run", dot).code).toBe(2);
    expect(ak(s.worktree, s.ledger, "record", "--gate", "review-full", "--run", dot).code).toBe(2);
    expect(existsSync(join(store, "bypass"))).toBe(false);
    expect(existsSync(join(store, "..", "bypass"))).toBe(false);
  });
});

/** Opens a new run on the setup's worktree branch with `open --ticket`, as super-build does: its id. */
const openRun = (s: ReturnType<typeof granted>) => {
  const ticketPath = join(s.home, "ticket.json");
  writeFileSync(ticketPath, JSON.stringify({ id: "T-1" }));
  const opened = ak(s.worktree, s.ledger, "open", "--ticket", ticketPath);
  expect(opened.code).toBe(0);
  return opened.out.replace(/^opened run /, "");
};
const checkIn = (s: ReturnType<typeof granted>, phase: string) => checkPhase(s, s.grantPath, "T-1", phase);

describe("a grant holds in every run of its task's branch, and a typed end stays in its run", () => {
  // Runs five check/open/record commands across two runs (~55 git subprocess spawns).
  test("a grant that started and recorded a phase in one run starts and records it again in the next", () => {
    const s = granted();
    const first = grantId(s.ledger);
    expect(checkIn(s, "super-review:full").code).toBe(0);
    expect(ak(s.worktree, s.ledger, ...recordArgs("review-full", s.grantPath, "T-1")).code).toBe(0);
    const next = openRun(s);
    expect(checkIn(s, "super-review:full").code).toBe(0);
    expect(ak(s.worktree, s.ledger, ...recordArgs("review-full", s.grantPath, "T-1")).code).toBe(0);
    for (const run of ["task", next])
      expect(readRecords(defaultEvidenceDir(s.worktree), run, "review-full").map((r) => r.authority)).toEqual([
        expect.objectContaining({ mode: "bypass", grant_id: first }),
      ]);
    expect(existsSync(join(defaultEvidenceDir(s.worktree), "grant-runs"))).toBe(false);
  }, 30_000);

  // Runs nine check/open/record commands across two runs (~95 git subprocess spawns).
  test("a typed end refuses the grant for that phase in its run only; a new run starts it again", () => {
    const s = granted();
    expect(checkIn(s, "super-review:full").code).toBe(0);
    expect(ak(s.worktree, s.ledger, "record", "--gate", "review-full").code).toBe(0);
    const ended = checkIn(s, "super-review:full");
    expect(ended.code).toBe(1);
    expect(ended.err).toContain("ended by a typed record");
    const next = openRun(s);
    expect(checkIn(s, "super-review:full").code).toBe(0);
    expect(ak(s.worktree, s.ledger, "record", "--gate", "review-full").code).toBe(0);
    const back = ak(
      s.worktree,
      s.ledger,
      "bypass",
      "check",
      "--grant",
      s.grantPath,
      "--task",
      "T-1",
      "--phase",
      "super-review:full",
      "--run",
      "task",
    );
    expect(back.code).toBe(1);
    expect(back.err).toContain(`run task is not the current run of branch task, ${next}`);
    expect(ak(s.worktree, s.ledger, ...recordArgs("review-full", s.grantPath, "T-1"), "--run", "task").code).toBe(1);
    expect(readRecords(defaultEvidenceDir(s.worktree), "task", "review-full")).toHaveLength(1);
    const unstarted = ak(
      s.worktree,
      s.ledger,
      "bypass",
      "check",
      "--grant",
      s.grantPath,
      "--task",
      "T-1",
      "--phase",
      "super-align",
      "--run",
      "task",
    );
    expect(unstarted.code).toBe(1);
    expect(unstarted.err).toContain(`run task is not the current run of branch task, ${next}`);
    const readiness = ak(s.worktree, s.ledger, ...recordArgs("review-readiness", s.grantPath, "T-1"), "--run", "task");
    expect(readiness.code).toBe(1);
    expect(readiness.err).toContain("is not the current run of branch task");
    expect(readRecords(defaultEvidenceDir(s.worktree), "task", "review-readiness")).toEqual([]);
  }, 30_000);

  // Opens a run, checks and records under --run, detaches HEAD, and re-checks.
  test("the current run named explicitly with --run passes; a detached head has no current run", () => {
    const s = granted();
    const next = openRun(s);
    const explicit = [
      "bypass",
      "check",
      "--grant",
      s.grantPath,
      "--task",
      "T-1",
      "--phase",
      "super-review:full",
      "--run",
      next,
    ];
    expect(ak(s.worktree, s.ledger, ...explicit).code).toBe(0);
    expect(ak(s.worktree, s.ledger, ...recordArgs("review-full", s.grantPath, "T-1"), "--run", next).code).toBe(0);
    git(s.worktree, "checkout", "-q", "--detach");
    const detached = ak(s.worktree, s.ledger, ...explicit);
    expect(detached.code).toBe(1);
    expect(detached.err).toContain("is on a detached head, so it has no current run");
  }, 30_000);

  test("a branch run pointer that is not valid refuses an explicit --run under a grant", () => {
    const s = granted();
    openRun(s);
    const branches = join(defaultEvidenceDir(s.worktree), "branches");
    const [pointer] = readdirSync(branches).filter((name) => name.startsWith("task-"));
    if (pointer === undefined) throw new Error("open wrote no branch pointer");
    writeFileSync(join(branches, pointer), "not json");
    const r = ak(
      s.worktree,
      s.ledger,
      "bypass",
      "check",
      "--grant",
      s.grantPath,
      "--task",
      "T-1",
      "--phase",
      "super-align",
      "--run",
      "task",
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("is not valid");
    expect(existsSync(join(defaultEvidenceDir(s.worktree), "task", "bypass"))).toBe(false);
  });

  // On a case-sensitive store the two ids are two runs and nothing collides, so the case is skipped there.
  test.skipIf(caseSensitiveTmp)(
    "on a case-insensitive store, a branch named for another task's opened run in another case is refused",
    () => {
      const s = granted();
      const other = join(dir("ak-bypass-wt-"), "other");
      git(s.project, "worktree", "add", "-q", "-b", "fm/t2", other);
      const ticketPath = join(s.home, "other-ticket.json");
      writeFileSync(ticketPath, JSON.stringify({ id: "T-2" }));
      const opened = ak(other, s.ledger, "open", "--ticket", ticketPath);
      expect(opened.code).toBe(0);
      const theirs = opened.out.replace(/^opened run /, "");
      const store = defaultEvidenceDir(s.worktree);
      const alias = theirs.toUpperCase();
      expect(existsSync(join(store, "runs", alias))).toBe(true);
      git(s.worktree, "switch", "-q", "-c", alias);
      const checked = checkIn(s, "super-align");
      expect(checked.code).toBe(1);
      expect(checked.err).toContain(`run ${alias} was opened as ${theirs} for branch fm/t2`);
      expect(existsSync(join(store, theirs, "bypass"))).toBe(false);
    },
    30_000,
  );

  // Loops over 3 colliding branch-name pairs, creating branches, tags, and checking bypass per pair.
  test("a branch-named run another local branch shares, by separator or by case, is not this branch's", () => {
    for (const [mine, theirs] of [
      ["feat/y", "feat-y"],
      ["FEAT-Z", "feat/z"],
      ["feat/w", "feat-w"],
    ] as const) {
      const s = granted();
      git(s.project, "branch", theirs);
      // A tag of the same name makes git print the branch as `heads/<name>` in its short form.
      if (theirs === "feat-w") git(s.project, "tag", theirs);
      git(s.worktree, "switch", "-q", "-c", mine);
      const store = defaultEvidenceDir(s.worktree);
      const checked = checkIn(s, "super-align");
      expect(checked.code).toBe(1);
      expect(checked.err).toContain(`is also the branch-named run of branch ${theirs}`);
      expect(existsSync(join(store, mine.replace("/", "-"), "bypass"))).toBe(false);
    }
  }, 30_000);

  // Adds a second linked worktree, opens a run there, switches branch, and checks and records bypass.
  test("renaming the worktree's branch to another task's run id does not make that run its own", () => {
    const s = granted();
    const other = join(dir("ak-bypass-wt-"), "other");
    git(s.project, "worktree", "add", "-q", "-b", "fm/t2", other);
    const ticketPath = join(s.home, "other-ticket.json");
    writeFileSync(ticketPath, JSON.stringify({ id: "T-2" }));
    const opened = ak(other, s.ledger, "open", "--ticket", ticketPath);
    expect(opened.code).toBe(0);
    const theirs = opened.out.replace(/^opened run /, "");
    git(s.worktree, "switch", "-q", "-c", theirs);
    const store = defaultEvidenceDir(s.worktree);
    const checked = checkIn(s, "super-align");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain(`for branch fm/t2, not ${theirs}`);
    expect(ak(s.worktree, s.ledger, ...recordArgs("review-full", s.grantPath, "T-1")).code).toBe(1);
    expect(existsSync(join(store, theirs, "bypass"))).toBe(false);
    expect(readRecords(store, theirs, "review-full")).toEqual([]);
  }, 30_000);

  // Adds a second worktree on a colliding branch name, checks and records refusal, then opens a run and checks.
  test("a branch whose run id another worktree's branch shares (feat/x, feat-x) has no branch-named run under a grant", () => {
    const s = granted();
    const other = join(dir("ak-bypass-wt-"), "other");
    git(s.project, "worktree", "add", "-q", "-b", "feat-x", other);
    git(s.worktree, "switch", "-q", "-c", "feat/x");
    const store = defaultEvidenceDir(s.worktree);
    const checked = checkIn(s, "super-align");
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("run feat-x is also the branch-named run of branch feat-x");
    expect(ak(s.worktree, s.ledger, ...recordArgs("review-full", s.grantPath, "T-1")).code).toBe(1);
    expect(existsSync(join(store, "feat-x", "bypass"))).toBe(false);
    openRun(s);
    expect(checkIn(s, "super-align").code).toBe(0);
  }, 30_000);

  test("an over-long grant in another branch's run gets the run refusal, not the reissue hint", () => {
    const s = granted();
    const id = grantId(s.ledger);
    const genuine = readFileSync(s.grantPath, "utf8");
    const expires = new Date(stamp(genuine, "created_at") + 13 * 3_600_000).toISOString();
    const text = genuine.replace(/"expires_at": "[^"]*"/, `"expires_at": "${expires}"`);
    writeFileSync(s.grantPath, text);
    const entryPath = join(s.ledger, `${id}.json`);
    const digest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
    writeFileSync(
      entryPath,
      readFileSync(entryPath, "utf8").replace(/"grant_sha256": ?"[^"]*"/, `"grant_sha256": "${digest}"`),
    );
    const r = ak(
      s.worktree,
      s.ledger,
      "bypass",
      "check",
      "--grant",
      s.grantPath,
      "--task",
      "T-1",
      "--phase",
      "super-align",
      "--run",
      "elsewhere",
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("run elsewhere is not the current run of branch task");
    expect(r.err).toContain("the phase needs its typed command");
    expect(r.err).not.toContain("it issues a fresh grant for this task");
    const recorded = ak(s.worktree, s.ledger, ...recordArgs("review-full", s.grantPath, "T-1"), "--run", "elsewhere");
    expect(recorded.code).toBe(1);
    expect(recorded.err).toContain("run elsewhere is not the current run of branch task");
    expect(recorded.err).not.toContain("longer than 12 hours");
  });

  // Adds a second worktree, opens a run, and checks and records --run across 3 foreign run names.
  test("another task's run is refused with --run, at check and at record --bypass, and nothing is written there", () => {
    const s = granted();
    const other = join(dir("ak-bypass-wt-"), "other");
    git(s.project, "worktree", "add", "-q", "-b", "other", other);
    const ticketPath = join(s.home, "other-ticket.json");
    writeFileSync(ticketPath, JSON.stringify({ id: "T-2" }));
    const theirs = ak(other, s.ledger, "open", "--ticket", ticketPath).out.replace(/^opened run /, "");
    const store = defaultEvidenceDir(s.worktree);
    for (const run of [theirs, "other", "run-of-my-choosing"]) {
      const checked = ak(
        s.worktree,
        s.ledger,
        "bypass",
        "check",
        "--grant",
        s.grantPath,
        "--task",
        "T-1",
        "--phase",
        "super-align",
        "--run",
        run,
      );
      expect(checked.code).toBe(1);
      expect(checked.err).toContain(`run ${run} is not the current run of branch task`);
      expect(checked.err).toContain("the phase needs its typed command");
      const recorded = ak(s.worktree, s.ledger, ...recordArgs("review-full", s.grantPath, "T-1"), "--run", run);
      expect(recorded.code).toBe(1);
      expect(recorded.err).toContain(`run ${run} is not the current run of branch task`);
      expect(existsSync(join(store, run, "bypass"))).toBe(false);
      expect(readRecords(store, run, "review-full")).toEqual([]);
    }
    expect(checkIn(s, "super-align").code).toBe(0);
  }, 30_000);
});

describe("a forged grant cannot ride a genuine grant's hash", () => {
  // Spawns a concurrent symlink-flipper subprocess and repeatedly runs git-backed checkBypass against the race.
  test("swapping the grant path between a forged file and the genuine one never passes an expired grant", async () => {
    const s = granted();
    const genuine = readFileSync(s.grantPath, "utf8");
    const forged = join(s.home, "forged.json");
    writeFileSync(forged, genuine.replace(/"expires_at": "[^"]*"/, '"expires_at": "2099-01-01T00:00:00.000Z"'));
    expect(readFileSync(forged, "utf8")).toContain("2099-01-01");
    const link = join(s.home, "link.json");
    const ready = join(s.home, "flipper.ready");
    symlinkSync(s.grantPath, link);
    const flipper = Bun.spawn(
      [
        "bun",
        "-e",
        `const fs=require("node:fs");const [l,a,b,r]=process.argv.slice(1);const parent=process.ppid;const deadline=Date.now()+15000;for(let i=0;;i++){if(i%256===0){if(Date.now()>deadline)process.exit(0);if(process.ppid!==parent)process.exit(0);try{process.kill(parent,0)}catch{process.exit(0)}}const t=l+".t";try{fs.unlinkSync(t)}catch{};fs.symlinkSync(i%2?a:b,t);fs.renameSync(t,l);if(i===2)fs.writeFileSync(r,"1")}`,
        link,
        s.grantPath,
        forged,
        ready,
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    racers.add(flipper);
    try {
      const readyDeadline = Date.now() + 10_000;
      while (!existsSync(ready) && Date.now() < readyDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(existsSync(ready)).toBe(true);
      const later = new Date(Date.now() + 48 * 3_600_000);
      const reasons = new Map<string, number>();
      let passed = 0;
      let checks = 0;
      const until = Date.now() + 5_000;
      while (Date.now() < until) {
        const r = checkBypass({
          grant: link,
          task: "T-1",
          phase: "super-align",
          cwd: s.worktree,
          project: s.worktree,
          ledger: s.ledger,
          now: () => later,
        });
        checks += 1;
        if (r.ok) passed += 1;
        else {
          const kind = r.reason.includes("expired")
            ? "expired"
            : r.reason.includes("registered")
              ? "not registered"
              : "other";
          reasons.set(kind, (reasons.get(kind) ?? 0) + 1);
        }
        if (
          passed > 0 ||
          ((reasons.get("expired") ?? 0) >= 5 && (reasons.get("not registered") ?? 0) >= 5 && checks >= 20)
        ) {
          break;
        }
      }
      expect(passed).toBe(0);
      expect(reasons.get("expired") ?? 0).toBeGreaterThan(0);
      expect(reasons.get("not registered") ?? 0).toBeGreaterThan(0);
    } finally {
      await reap(flipper);
    }
  }, 30_000);
});

describe("a worker-authored grant is rejected", () => {
  test("grant refuses to run from a checkout of the repository it grants", () => {
    const s = setup();
    const r = ak(
      s.worktree,
      s.ledger,
      "bypass",
      "grant",
      "--task",
      "T-1",
      "--by",
      "captain",
      "--reason",
      "r",
      "--out",
      s.grantPath,
      "--project",
      s.project,
      "--worktree",
      s.worktree,
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("is a task checkout");
    expect(r.err).not.toMatch(/outside|elsewhere|another directory/);
    expect(existsSync(s.grantPath)).toBe(false);
    expect(readdirSync(s.ledger)).toEqual([]);
  });

  test("grant refuses from a subdirectory of a worktree and from under a Firstmate projects dir", () => {
    const s = setup();
    mkdirSync(join(s.worktree, "src", "deep"), { recursive: true });
    const fm = dir("ak-bypass-fm-");
    for (const sub of ["data", "state", "projects/scratch"]) mkdirSync(join(fm, sub), { recursive: true });
    for (const cwd of [join(s.worktree, "src", "deep"), join(fm, "projects", "scratch")]) {
      const r = grantFrom(s, cwd, s.grantPath);
      expect(r.code).toBe(1);
      expect(r.err).toContain("is a task checkout");
    }
    expect(readdirSync(s.ledger)).toEqual([]);
  });

  test("the grant and its ledger entry record who issued it: cwd, host and supervisor home", () => {
    const s = setup();
    for (const sub of ["data", "state", "projects"]) mkdirSync(join(s.home, sub), { recursive: true });
    expect(grantFrom(s, s.home, s.grantPath).code).toBe(0);
    const issued = { cwd: realpathSync(s.home), host: hostname(), supervisor_home: realpathSync(s.home) };
    expect(JSON.parse(readFileSync(s.grantPath, "utf8"))).toMatchObject({ issued });
    expect(JSON.parse(readFileSync(join(s.ledger, `${grantId(s.ledger)}.json`), "utf8"))).toMatchObject({ issued });
  });

  test("a '..'-prefixed folder name inside the worktree is treated as inside by the bypass checks", () => {
    const s = setup();
    mkdirSync(join(s.worktree, "..x"), { recursive: true });
    const out = join(s.worktree, "..x", "bypass.json");
    const issued = grantFrom(s, s.home, out);
    expect(issued.code).toBe(1);
    expect(issued.err).toContain("is inside");
    expect(existsSync(out)).toBe(false);
    expect(entries(s.ledger)).toEqual([]);

    const g = granted();
    mkdirSync(join(g.worktree, "..x"), { recursive: true });
    const id = grantId(g.ledger);
    const inside = join(g.worktree, "..x", "bypass.json");
    const text = readFileSync(g.grantPath, "utf8");
    writeFileSync(inside, text);
    const sha = `sha256:${createHash("sha256").update(text).digest("hex")}`;
    writeFileSync(
      join(g.ledger, `${id}.json`),
      JSON.stringify({ grant_id: id, grant_path: realpathSync(inside), grant_sha256: sha }),
    );
    const checked = ak(
      g.worktree,
      g.ledger,
      "bypass",
      "check",
      "--grant",
      inside,
      "--task",
      "T-1",
      "--phase",
      "super-align",
    );
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("which the worker can write");
  });

  // Runs wherever two spellings name one path. A case-sensitive volume cannot show the defect, so the
  // test skips there and says so. It is not skipped because the run is CI.
  // Node runs the bundled gate. The harness passes the fixture ledger into main: the CLI entrypoint
  // would otherwise use the account ledger, and a failing containment guard would register there.
  test.skipIf(caseSensitiveTmp)(
    "a case-variant spelling of a path inside the worktree is treated as inside on a case-insensitive volume",
    () => {
      const s = setup();
      const variant = `${s.worktree.slice(0, -"task".length)}TASK`;
      const out = join(variant, "bypass.json");
      const r = nodeGrant(s, [
        "bypass",
        "grant",
        "--task",
        "T-1",
        "--by",
        "captain",
        "--reason",
        "r",
        "--out",
        out,
        "--project",
        s.project,
        "--worktree",
        s.worktree,
      ]);
      expect(r.exitCode).toBe(1);
      expect(r.stderr.toString()).toContain("is inside");
      expect(entries(s.ledger)).toEqual([]);
      expect(existsSync(out)).toBe(false);
      expect(existsSync(join(s.worktree, "bypass.json"))).toBe(false);
    },
    30_000,
  );

  test.skipIf(caseSensitiveTmp)("a case-variant grant path stored by an older ledger is refused on check", () => {
    const s = granted();
    const variant = `${s.worktree.slice(0, -"task".length)}TASK`;
    const inside = join(s.worktree, "bypass.json");
    const text = readFileSync(s.grantPath, "utf8");
    writeFileSync(inside, text);
    const stored = join(variant, "BYPASS.json");
    expect(existsSync(stored)).toBe(true);
    storeGrant(s, stored, text);
    const checked = ak(
      s.worktree,
      s.ledger,
      "bypass",
      "check",
      "--grant",
      stored,
      "--task",
      "T-1",
      "--phase",
      "super-align",
    );
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("which the worker can write");
  });

  test.skipIf(caseSensitiveTmp)(
    "a case-variant cwd is still the worktree, and an inside grant checked from it is refused",
    () => {
      const s = granted();
      const variant = `${s.worktree.slice(0, -"task".length)}TASK`;
      expect(existsSync(variant)).toBe(true);
      const fromVariant = grantFrom(s, variant, join(s.home, "from-variant.json"));
      expect(fromVariant.code).toBe(1);
      expect(fromVariant.err).toContain("task checkout");
      const inside = join(s.worktree, "bypass.json");
      const text = readFileSync(s.grantPath, "utf8");
      writeFileSync(inside, text);
      const stored = join(variant, "BYPASS.json");
      storeGrant(s, stored, text);
      const checked = ak(
        variant,
        s.ledger,
        "bypass",
        "check",
        "--grant",
        stored,
        "--task",
        "T-1",
        "--phase",
        "super-align",
      );
      expect(checked.code).toBe(1);
      expect(checked.err).toContain("which the worker can write");
    },
  );

  test.skipIf(!unicodeAliases)(
    "a Unicode spelling of a path inside the worktree is treated as inside (skipped where NFC and NFD are different paths)",
    () => {
      const s = granted();
      const composed = join(dirname(s.worktree), "caf\u00e9");
      git(s.project, "worktree", "add", "-q", "-b", "uni", composed);
      const decomposed = join(dirname(s.worktree), "cafe\u0301");
      expect(existsSync(decomposed)).toBe(true);
      const inside = join(composed, "bypass.json");
      const text = readFileSync(s.grantPath, "utf8");
      writeFileSync(inside, text);
      const stored = join(decomposed, "bypass.json");
      expect(statSync(stored).ino).toBe(statSync(inside).ino);
      const repoLine = text.match(/"repo": "[^"]*"/)?.[0];
      const rewritten = text.replace(
        `"worktree": ${JSON.stringify(realpathSync(s.worktree))}`,
        `"worktree": ${JSON.stringify(realpathSync(composed))}`,
      );
      writeFileSync(inside, rewritten);
      expect(rewritten.match(/"repo": "[^"]*"/)?.[0]).toBe(repoLine);
      storeGrant(s, stored, rewritten);
      const checked = ak(
        composed,
        s.ledger,
        "bypass",
        "check",
        "--grant",
        stored,
        "--task",
        "T-1",
        "--phase",
        "super-align",
        "--project",
        composed,
      );
      expect(checked.code).toBe(1);
      expect(checked.err).toContain("which the worker can write");
    },
  );

  test("grantBypass rejects a missing target reached through a directory alias and a relative parent link", () => {
    const s = setup();
    const issued = grantBypass({
      ...s,
      cwd: s.home,
      task: "T-1",
      by: "supervisor",
      reason: "start task",
      hours: 1,
      out: linkedTarget(s),
    });
    expect(issued.ok).toBe(false);
    if (!issued.ok) expect(issued.reason).toContain("is inside");
    expect(existsSync(join(s.worktree, "target"))).toBe(false);
    expect(existsSync(join(s.home, "target"))).toBe(false);
  });

  test("grantBypass follows a `..` after a linked segment inside a dangling link's target", () => {
    const s = setup();
    mkdirSync(join(s.worktree, "sub"));
    symlinkSync(join(s.worktree, "sub"), join(s.home, "w"));
    symlinkSync("w/../bypass.json", join(s.home, "out"));
    const issued = grantBypass({
      ...s,
      cwd: s.home,
      task: "T-1",
      by: "supervisor",
      reason: "start task",
      hours: 1,
      out: join(s.home, "out"),
    });
    expect(issued.ok).toBe(false);
    if (!issued.ok) expect(issued.reason).toContain("is inside");
    expect(existsSync(join(s.worktree, "bypass.json"))).toBe(false);
    expect(existsSync(join(s.home, "bypass.json"))).toBe(false);
  });

  test("loadDeclaration rejects an existing target reached through a directory alias and a relative parent link", () => {
    const s = setup();
    writeFileSync(join(s.worktree, "target"), "{}");
    const loaded = loadDeclaration(s.project, {
      AK_LIFECYCLE_SUPERVISOR: "firstmate",
      AK_LIFECYCLE_SUPERVISOR_DECLARATION: linkedTarget(s),
    });
    expect(loaded.state).toBe("invalid");
    if (loaded.state === "invalid") expect(loaded.reason).toContain("is inside the repository");
  });

  test("containedIn resolves symlinks directly for subdirectory aliases, direct links, dangling links, and links inside aliased subdirs", () => {
    const s = setup();
    const sub = join(s.worktree, "sub");
    mkdirSync(sub);
    const insideFile = join(sub, "stale.sock");
    writeFileSync(insideFile, "stale");
    const outsideDir = join(s.home, "outside-dir");
    mkdirSync(outsideDir);
    const outsideFile = join(s.home, "outside.txt");
    writeFileSync(outsideFile, "outside");
    const outsideTarget = join(outsideDir, "stale.sock");
    writeFileSync(outsideTarget, "outside");

    const dirAlias = join(s.home, "dir-alias");
    symlinkSync(sub, dirAlias);
    const directFileLink = join(s.home, "direct-file");
    symlinkSync(insideFile, directFileLink);
    const danglingIntoWorktree = join(s.home, "dangling-into");
    symlinkSync(join(s.worktree, "missing", "future.sock"), danglingIntoWorktree);
    const escapeInSub = join(sub, "escape");
    symlinkSync(outsideFile, escapeInSub);
    const escapeDirInSub = join(sub, "escape-dir");
    symlinkSync(outsideDir, escapeDirInSub);
    const chainedDirInWt = join(s.worktree, "chained-sub");
    symlinkSync(outsideDir, chainedDirInWt);
    const chainedAlias = join(s.home, "chained-alias");
    symlinkSync(chainedDirInWt, chainedAlias);
    const chainedLeafInSub = join(sub, "chained-leaf");
    symlinkSync(outsideTarget, chainedLeafInSub);
    const chainedDirect = join(s.home, "chained-direct");
    symlinkSync(chainedLeafInSub, chainedDirect);
    const outsideLink = join(s.home, "outside-link");
    symlinkSync(outsideFile, outsideLink);

    expect(containedIn(join(dirAlias, "stale.sock"), s.worktree)).toBe(true);
    expect(containedIn(join(dirAlias, "missing", "future.sock"), s.worktree)).toBe(true);
    expect(containedIn(directFileLink, s.worktree)).toBe(true);
    expect(containedIn(danglingIntoWorktree, s.worktree)).toBe(true);
    expect(containedIn(join(dirAlias, "escape"), s.worktree)).toBe(true);
    expect(containedIn(join(dirAlias, "escape-dir", "stale.sock"), s.worktree)).toBe(true);
    expect(containedIn(join(chainedAlias, "stale.sock"), s.worktree)).toBe(true);
    expect(containedIn(chainedDirect, s.worktree)).toBe(true);
    expect(containedIn(outsideFile, s.worktree)).toBe(false);
    expect(containedIn(outsideLink, s.worktree)).toBe(false);
  });

  test("grantBypass, loadDeclaration, and checkBypass reject paths traversing worker-controlled escape symlinks", () => {
    const s = setup();
    const sub = join(s.worktree, "sub");
    mkdirSync(sub);
    const dirAlias = join(s.home, "dir-alias");
    symlinkSync(sub, dirAlias);

    const victimOut = join(s.home, "victim-out.json");
    const escapeOut = join(sub, "escape-out");
    symlinkSync(victimOut, escapeOut);
    for (const outPath of [escapeOut, join(dirAlias, "escape-out")]) {
      const issued = grantBypass({
        ...s,
        cwd: s.home,
        task: "T-1",
        by: "supervisor",
        reason: "start task",
        hours: 1,
        out: outPath,
      });
      expect(issued.ok).toBe(false);
      if (!issued.ok) expect(issued.reason).toContain("is inside");
      expect(existsSync(victimOut)).toBe(false);
    }

    const outsideDecl = join(s.home, "decl.json");
    writeFileSync(outsideDecl, "{}");
    const escapeDecl = join(sub, "escape-decl");
    symlinkSync(outsideDecl, escapeDecl);
    for (const declPath of [escapeDecl, join(dirAlias, "escape-decl")]) {
      const loaded = loadDeclaration(s.project, {
        AK_LIFECYCLE_SUPERVISOR: "firstmate",
        AK_LIFECYCLE_SUPERVISOR_DECLARATION: declPath,
      });
      expect(loaded.state).toBe("invalid");
      if (loaded.state === "invalid") expect(loaded.reason).toContain("is inside the repository");
    }

    const g = granted();
    const gSub = join(g.worktree, "sub");
    mkdirSync(gSub);
    const escapeGrant = join(gSub, "escape-grant");
    symlinkSync(g.grantPath, escapeGrant);
    storeGrant(g, escapeGrant, readFileSync(g.grantPath, "utf8"));
    const checked = checkBypass({
      grant: g.grantPath,
      task: "T-1",
      phase: "super-align",
      cwd: g.worktree,
      project: g.worktree,
      ledger: g.ledger,
    });
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.reason).toContain("which the worker can write");
  });

  test("containedIn and loadDeclaration do not throw on non-directory prefixes or symlink loops", () => {
    const s = setup();
    const regularFile = join(s.home, "regular-file");
    writeFileSync(regularFile, "not a dir");
    const enotdirPath = join(regularFile, "decl.json");
    const loop = join(s.home, "loop");
    symlinkSync(loop, loop);
    const eloopPath = join(loop, "decl.json");

    for (const badPath of [enotdirPath, eloopPath]) {
      expect(containedIn(badPath, s.worktree)).toBe(false);
      const loaded = loadDeclaration(s.project, {
        AK_LIFECYCLE_SUPERVISOR: "firstmate",
        AK_LIFECYCLE_SUPERVISOR_DECLARATION: badPath,
      });
      expect(loaded.state).toBe("invalid");
      if (loaded.state === "invalid") expect(loaded.reason).toContain("cannot be read");
    }
  });

  test("runner serve rejects a socket through a symlinked worktree subdirectory, intermediate or chained escape symlink, or direct link before unlinking it", async () => {
    const s = setup();
    const sub = join(s.worktree, "sub");
    mkdirSync(sub);
    const target = join(sub, "stale.sock");
    writeFileSync(target, "keep");
    const outsideDir = join(s.home, "outside-sock-dir");
    mkdirSync(outsideDir);
    const outsideTarget = join(outsideDir, "stale.sock");
    writeFileSync(outsideTarget, "keep");
    const dirAlias = join(s.home, "alias");
    symlinkSync(sub, dirAlias);
    const escapeDir = join(sub, "escape-dir");
    symlinkSync(outsideDir, escapeDir);
    const chainedSub = join(s.worktree, "chained-sub");
    symlinkSync(outsideDir, chainedSub);
    const chainedAlias = join(s.home, "chained-alias");
    symlinkSync(chainedSub, chainedAlias);
    const chainedLeaf = join(sub, "chained-leaf.sock");
    symlinkSync(outsideTarget, chainedLeaf);
    const chainedDirect = join(s.home, "chained-direct.sock");
    symlinkSync(chainedLeaf, chainedDirect);
    const directLink = join(s.home, "direct.sock");
    symlinkSync(target, directLink);

    const stateDir = join(s.home, "runner-state");
    mkdirSync(stateDir, { recursive: true });
    const adminTokenFile = join(s.home, "admin.token");
    writeFileSync(adminTokenFile, "a".repeat(40));

    const prevToken = process.env["AK_RUNNER_WORKER_TOKEN"];
    process.env["AK_RUNNER_WORKER_TOKEN"] = "w".repeat(40);
    try {
      for (const socketPath of [
        join(dirAlias, "stale.sock"),
        join(dirAlias, "escape-dir", "stale.sock"),
        join(chainedAlias, "stale.sock"),
        chainedDirect,
        directLink,
      ]) {
        const out: string[] = [];
        const err: string[] = [];
        const code = await runRunner(
          [
            "serve",
            "--socket",
            socketPath,
            "--state-dir",
            stateDir,
            "--worker-root",
            s.worktree,
            "--run-id",
            "R-1",
            "--admin-token-file",
            adminTokenFile,
          ],
          { out: (line) => out.push(line), err: (line) => err.push(line) },
        );
        expect(code).toBe(1);
        expect(err.join("\n")).toContain("runner socket is inside worker root");
        expect(existsSync(target)).toBe(true);
        expect(existsSync(outsideTarget)).toBe(true);
      }
      expect(lstatSync(directLink).isSymbolicLink()).toBe(true);
      expect(lstatSync(chainedDirect).isSymbolicLink()).toBe(true);
    } finally {
      if (prevToken === undefined) Reflect.deleteProperty(process.env, "AK_RUNNER_WORKER_TOKEN");
      else process.env["AK_RUNNER_WORKER_TOKEN"] = prevToken;
    }
  });

  test("a deep missing tail beneath a dangling symlink into the worktree still resolves as inside", () => {
    const s = setup();
    const link = join(s.home, "dangling-wt");
    symlinkSync(join(s.worktree, "missing-dir"), link);
    const deep = join(link, ...Array.from({ length: 45 }, (_, i) => `d${i + 1}`), "bypass.json");

    expect(containedIn(deep, s.worktree)).toBe(true);

    const issued = grantBypass({
      ...s,
      cwd: s.home,
      task: "T-1",
      by: "supervisor",
      reason: "start task",
      hours: 1,
      out: deep,
    });
    expect(issued.ok).toBe(false);
    if (!issued.ok) expect(issued.reason).toContain("is inside");
    expect(existsSync(join(s.worktree, "missing-dir"))).toBe(false);

    const loaded = loadDeclaration(s.project, {
      AK_LIFECYCLE_SUPERVISOR: "firstmate",
      AK_LIFECYCLE_SUPERVISOR_DECLARATION: deep,
    });
    expect(loaded.state).toBe("invalid");
    if (loaded.state === "invalid") expect(loaded.reason).toContain("is inside the repository");
  });

  test("a symlink used as --out is judged by the path the write would land on", () => {
    const s = setup();
    const link = join(s.home, "land-inside.json");
    symlinkSync(join(s.worktree, "bypass.json"), link);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    const issued = grantFrom(s, s.home, link);
    expect(issued.code).toBe(1);
    expect(issued.err).toContain("is inside");
    expect(existsSync(join(s.worktree, "bypass.json"))).toBe(false);
    expect(existsSync(link)).toBe(false);
  });

  // /System/Volumes/Data is a macOS firmlink: the same directories under another spelling.
  // Other systems have no such alias, so the test skips there.
  test.skipIf(process.platform !== "darwin")(
    "a macOS data-volume alias of a path inside the worktree is treated as inside (skipped off macOS: no /System/Volumes/Data firmlink)",
    () => {
      const s = setup();
      const real = realpathSync(s.worktree);
      // join() drops a leading absolute segment, so the firmlink prefix is concatenated.
      const alias = `/System/Volumes/Data${real}`;
      expect(existsSync(alias)).toBe(true);
      const here = statSync(real);
      const there = statSync(alias);
      expect(there.dev).toBe(here.dev);
      expect(there.ino).toBe(here.ino);
      // Bun's realpath collapses this firmlink. Node, which runs the bundled gate, keeps the alias spelling.
      const out = `${alias}/bypass.json`;
      const issued = nodeGrant(s, [
        "bypass",
        "grant",
        "--task",
        "T-1",
        "--by",
        "captain",
        "--reason",
        "r",
        "--out",
        out,
        "--project",
        s.project,
        "--worktree",
        s.worktree,
      ]);
      expect(issued.exitCode).toBe(1);
      expect(issued.stderr.toString()).toContain("is inside");
      expect(existsSync(join(s.worktree, "bypass.json"))).toBe(false);
    },
  );

  // macOS volfs (`/.vol/<dev>/<ino>`) addresses any file or folder by device and inode; Node's
  // realpathSync returns ENOENT for it, so containment and runner checks must refuse it outright.
  test.skipIf(process.platform !== "darwin")(
    "grant --out refuses macOS /.vol/<dev>/<ino> paths for a folder and a file inside the worktree (skipped off macOS)",
    () => {
      const s = setup();
      const sub = join(s.worktree, "sub");
      mkdirSync(sub);
      const existing = join(sub, "existing.json");
      writeFileSync(existing, '{"keep":true}\n');
      const stSub = statSync(sub);
      const stFile = statSync(existing);
      const volSub = `/.vol/${stSub.dev}/${stSub.ino}`;
      const volFile = `/.vol/${stFile.dev}/${stFile.ino}`;
      const volLink = join(s.home, "vol-link");
      symlinkSync(volSub, volLink);
      expect(existsSync(volSub)).toBe(true);
      expect(existsSync(volFile)).toBe(true);

      for (const out of [`${volSub}/bypass.json`, volFile, join(volLink, "bypass.json")]) {
        const issued = nodeGrant(s, [
          "bypass",
          "grant",
          "--task",
          "T-1",
          "--by",
          "captain",
          "--reason",
          "r",
          "--out",
          out,
          "--project",
          s.project,
          "--worktree",
          s.worktree,
        ]);
        expect(issued.exitCode).toBe(1);
        expect(existsSync(join(sub, "bypass.json"))).toBe(false);
        expect(issued.stderr.toString()).toContain("volfs");
      }
      expect(entries(s.ledger)).toEqual([]);
      expect(readFileSync(existing, "utf8")).toBe('{"keep":true}\n');
    },
  );

  test.skipIf(process.platform !== "darwin")(
    "grant cwd and --worktree refuse macOS /.vol/<dev>/<ino> paths for a folder and a file inside the worktree (skipped off macOS)",
    () => {
      const s = setup();
      const sub = join(s.worktree, "sub");
      mkdirSync(sub);
      const existing = join(sub, "existing.json");
      writeFileSync(existing, "keep\n");
      const stWt = statSync(s.worktree);
      const stSub = statSync(sub);
      const stFile = statSync(existing);
      const volWt = `/.vol/${stWt.dev}/${stWt.ino}`;
      const volSub = `/.vol/${stSub.dev}/${stSub.ino}`;
      const volFile = `/.vol/${stFile.dev}/${stFile.ino}`;
      expect(existsSync(volSub)).toBe(true);
      expect(existsSync(volFile)).toBe(true);

      for (const badCwd of [volSub, volFile]) {
        const issued = nodeGrant(
          s,
          [
            "bypass",
            "grant",
            "--task",
            "T-1",
            "--by",
            "captain",
            "--reason",
            "r",
            "--out",
            s.grantPath,
            "--project",
            s.project,
            "--worktree",
            s.worktree,
          ],
          badCwd,
        );
        expect(issued.exitCode).toBe(1);
        expect(issued.stderr.toString()).toContain("volfs");
      }

      const viaVolWorktree = grantBypass({
        ...s,
        cwd: s.home,
        task: "T-1",
        by: "captain",
        reason: "r",
        hours: 1,
        out: s.grantPath,
        worktree: volWt,
      });
      expect(viaVolWorktree.ok).toBe(false);
      if (!viaVolWorktree.ok) expect(viaVolWorktree.reason).toContain("volfs");

      expect(entries(s.ledger)).toEqual([]);
      expect(existsSync(s.grantPath)).toBe(false);
    },
  );

  test.skipIf(process.platform !== "darwin")(
    "containedIn, workerWritable (openRun), loadDeclaration and checkBypass refuse macOS /.vol/<dev>/<ino> paths for a folder and a file inside the worktree under node (skipped off macOS)",
    () => {
      const s = granted();
      const sub = join(s.worktree, "sub");
      mkdirSync(sub);
      const decl = join(sub, "decl.json");
      const obligations = [
        "launch-and-watch",
        "validation-gate",
        "independent-review",
        "seat-separation",
        "head-bound-evidence",
        "disclosure",
      ].map((key): [string, string] => [key, `how the supervisor meets ${key}`]);
      writeFileSync(
        decl,
        `${JSON.stringify({
          contract: "agent-kit/supervisor-contract@1",
          supervisor: "firstmate",
          obligations: Object.fromEntries(obligations),
        })}\n`,
      );
      const insideGrant = join(sub, "bypass.json");
      const grantText = readFileSync(s.grantPath, "utf8");
      writeFileSync(insideGrant, grantText);
      const ticket = join(s.home, "ticket.json");
      writeFileSync(ticket, '{"id":"T-1"}\n');
      const binding = join(sub, "binding.json");
      writeFileSync(
        binding,
        JSON.stringify({ schema: "firstmate-binding", run_id: "R-1", evidence: { location: join(s.home, "ev") } }),
      );

      const stSub = statSync(sub);
      const stDecl = statSync(decl);
      const stGrant = statSync(insideGrant);
      const stBinding = statSync(binding);
      const volSub = `/.vol/${stSub.dev}/${stSub.ino}`;
      const volDecl = `/.vol/${stDecl.dev}/${stDecl.ino}`;
      const volGrant = `/.vol/${stGrant.dev}/${stGrant.ino}`;
      const volBinding = `/.vol/${stBinding.dev}/${stBinding.ino}`;
      const volLink = join(s.home, "vol-link");
      symlinkSync(volSub, volLink);

      storeGrant(s, `${volSub}/bypass.json`, grantText);

      const script = bundledGateScript();
      const probe = Bun.spawnSync(
        [
          "node",
          "--input-type=module",
          "-e",
          [
            `import { containedIn, loadDeclaration, checkBypass, openRun } from ${JSON.stringify(script)};`,
            "const cfg = JSON.parse(process.env.AK_VOL_PROBE);",
            "const declSub = loadDeclaration(cfg.project, { AK_LIFECYCLE_SUPERVISOR: 'firstmate', AK_LIFECYCLE_SUPERVISOR_DECLARATION: `${cfg.volSub}/decl.json` });",
            "const declFile = loadDeclaration(cfg.project, { AK_LIFECYCLE_SUPERVISOR: 'firstmate', AK_LIFECYCLE_SUPERVISOR_DECLARATION: cfg.volDecl });",
            "const checkVolArg = checkBypass({ grant: cfg.volGrant, task: 'T-1', phase: 'super-align', cwd: cfg.worktree, project: cfg.worktree, ledger: cfg.ledger });",
            "const checkVolLedger = checkBypass({ grant: cfg.insideGrant, task: 'T-1', phase: 'super-align', cwd: cfg.worktree, project: cfg.worktree, ledger: cfg.ledger });",
            "const openVolSub = openRun({ dir: cfg.evDir, project: cfg.worktree, ticket: cfg.ticket, binding: `${cfg.volSub}/binding.json` });",
            "const openVolFile = openRun({ dir: cfg.evDir, project: cfg.worktree, ticket: cfg.ticket, binding: cfg.volBinding });",
            "for (const [k, v] of [",
            "  ['containedSub', String(containedIn(cfg.volSub, cfg.worktree))],",
            "  ['containedSubChild', String(containedIn(`${cfg.volSub}/bypass.json`, cfg.worktree))],",
            "  ['containedFile', String(containedIn(cfg.volDecl, cfg.worktree))],",
            "  ['containedLink', String(containedIn(`${cfg.volLink}/bypass.json`, cfg.worktree))],",
            "  ['declSub', `${declSub.state}:${declSub.reason ?? ''}`],",
            "  ['declFile', `${declFile.state}:${declFile.reason ?? ''}`],",
            "  ['checkVolArg', `${checkVolArg.ok}:${checkVolArg.reason ?? ''}`],",
            "  ['checkVolLedger', `${checkVolLedger.ok}:${checkVolLedger.reason ?? ''}`],",
            "  ['openVolSub', `${openVolSub.ok}:${openVolSub.reason ?? ''}`],",
            "  ['openVolFile', `${openVolFile.ok}:${openVolFile.reason ?? ''}`],",
            "]) console.log(`${k}=${v}`);",
          ].join("\n"),
        ],
        {
          cwd: s.home,
          env: {
            ...process.env,
            AK_VOL_PROBE: JSON.stringify({
              project: s.project,
              worktree: s.worktree,
              ledger: s.ledger,
              evDir: join(s.home, "ev"),
              ticket,
              insideGrant,
              volSub,
              volDecl,
              volGrant,
              volBinding,
              volLink,
            }),
          },
        },
      );
      expect(probe.exitCode).toBe(0);
      const values = new Map(
        probe.stdout
          .toString()
          .trim()
          .split("\n")
          .map((line): [string, string] => {
            const sep = line.indexOf("=");
            return [line.slice(0, sep), line.slice(sep + 1)];
          }),
      );
      expect(values.get("containedSub")).toBe("true");
      expect(values.get("containedSubChild")).toBe("true");
      expect(values.get("containedFile")).toBe("true");
      expect(values.get("containedLink")).toBe("true");
      expect(values.get("declSub")).toStartWith("invalid:");
      expect(values.get("declSub")).toContain("volfs");
      expect(values.get("declFile")).toStartWith("invalid:");
      expect(values.get("declFile")).toContain("volfs");
      expect(values.get("checkVolArg")).toStartWith("false:");
      expect(values.get("checkVolArg")).toContain("volfs");
      expect(values.get("checkVolLedger")).toStartWith("false:");
      expect(values.get("checkVolLedger")).toContain("volfs");
      expect(values.get("openVolSub")).toStartWith("false:");
      expect(values.get("openVolSub")).toContain("worker-writable");
      expect(values.get("openVolFile")).toStartWith("false:");
      expect(values.get("openVolFile")).toContain("worker-writable");
    },
  );

  test.skipIf(process.platform !== "darwin")(
    "runner serve refuses macOS /.vol/<dev>/<ino> socket paths for a folder and a file inside the worker root before unlinking (skipped off macOS)",
    async () => {
      const s = setup();
      const sub = join(s.worktree, "sub");
      mkdirSync(sub);
      const stale = join(sub, "stale.sock");
      writeFileSync(stale, "keep");
      const outsideDir = join(s.home, "outside-vol-sock");
      mkdirSync(outsideDir);
      const outsideStale = join(outsideDir, "stale.sock");
      writeFileSync(outsideStale, "keep");
      const escapeDir = join(sub, "escape-dir");
      symlinkSync(outsideDir, escapeDir);
      const escapeFile = join(sub, "escape-file.sock");
      symlinkSync(outsideStale, escapeFile);

      const stSub = statSync(sub);
      const stStale = statSync(stale);
      const stEscapeFile = lstatSync(escapeFile);
      const volSub = `/.vol/${stSub.dev}/${stSub.ino}`;
      const volFile = `/.vol/${stStale.dev}/${stStale.ino}`;
      const volEscapeFile = `/.vol/${stEscapeFile.dev}/${stEscapeFile.ino}`;
      const volLink = join(s.home, "vol-sock-link");
      symlinkSync(volSub, volLink);

      const stateDir = join(s.home, "runner-vol-state");
      mkdirSync(stateDir, { recursive: true });
      const adminTokenFile = join(s.home, "admin-vol.token");
      writeFileSync(adminTokenFile, "a".repeat(40));

      const prevToken = process.env["AK_RUNNER_WORKER_TOKEN"];
      process.env["AK_RUNNER_WORKER_TOKEN"] = "w".repeat(40);
      try {
        for (const socketPath of [
          `${volSub}/escape-dir/stale.sock`,
          volEscapeFile,
          `${volSub}/stale.sock`,
          volFile,
          join(volLink, "stale.sock"),
        ]) {
          const out: string[] = [];
          const err: string[] = [];
          const code = await runRunner(
            [
              "serve",
              "--socket",
              socketPath,
              "--state-dir",
              stateDir,
              "--worker-root",
              s.worktree,
              "--run-id",
              "R-1",
              "--admin-token-file",
              adminTokenFile,
            ],
            { out: (line) => out.push(line), err: (line) => err.push(line) },
          );
          expect(code).toBe(1);
          expect(existsSync(stale)).toBe(true);
          expect(existsSync(outsideStale)).toBe(true);
          expect(err.join("\n")).toContain("volfs");
        }
      } finally {
        if (prevToken === undefined) Reflect.deleteProperty(process.env, "AK_RUNNER_WORKER_TOKEN");
        else process.env["AK_RUNNER_WORKER_TOKEN"] = prevToken;
      }
    },
  );

  test("grant refuses to write inside the worktree or the git directory", () => {
    const s = setup();
    for (const out of [
      join(s.worktree, "bypass.json"),
      join(git(s.project, "rev-parse", "--absolute-git-dir"), "bypass.json"),
    ]) {
      const r = ak(
        s.home,
        s.ledger,
        "bypass",
        "grant",
        "--task",
        "T-1",
        "--by",
        "captain",
        "--reason",
        "r",
        "--out",
        out,
        "--project",
        s.project,
        "--worktree",
        s.worktree,
      );
      expect(r.code).toBe(1);
      expect(r.err).toContain("which a worker in that repository can write");
    }
  });

  test("a grant file in the worktree is refused even with a matching ledger entry", () => {
    const { worktree, ledger, grantPath } = granted();
    const id = grantId(ledger);
    const inside = join(worktree, "bypass.json");
    const text = readFileSync(grantPath, "utf8");
    writeFileSync(inside, text);
    const sha = `sha256:${createHash("sha256").update(text).digest("hex")}`;
    writeFileSync(
      join(ledger, `${id}.json`),
      JSON.stringify({ grant_id: id, grant_path: realpathSync(inside), grant_sha256: sha }),
    );
    const r = ak(worktree, ledger, "bypass", "check", "--grant", inside, "--task", "T-1", "--phase", "super-align");
    expect(r.code).toBe(1);
    expect(r.err).toContain("which the worker can write");
  });
});

let cachedGateScript: string | null = null;
function bundledGateScript(): string {
  if (cachedGateScript !== null) return cachedGateScript;
  const { catalog } = loadCatalog(REPO);
  if (catalog === null) throw new Error("no catalog");
  const script = join(dir("ak-bypass-bundle-"), "ak-gate.mjs");
  const bundled = planBundle({ root: REPO, catalog }, "claude-code", {}).files.get(GATE_FILE);
  if (bundled === undefined) throw new Error(`no ${GATE_FILE} in the bundle`);
  writeFileSync(script, bundled.contents);
  cachedGateScript = script;
  return script;
}

/** Node harness: call the bundled gate's exported main with the fixture ledger, never the account one. */
function nodeGrant(s: ReturnType<typeof setup>, argv: string[], cwd = s.home) {
  const script = bundledGateScript();
  const harness = join(dirname(script), "ledger-harness.mjs");
  writeFileSync(
    harness,
    [
      'import { main } from "./ak-gate.mjs";',
      "const ledger = process.env.AK_TEST_LEDGER;",
      "const cwd = process.env.AK_TEST_CWD;",
      'if (ledger === undefined || ledger === "" || cwd === undefined || cwd === "") {',
      '  console.error("harness: AK_TEST_LEDGER and AK_TEST_CWD are required");',
      "  process.exit(2);",
      "}",
      "process.exitCode = main(",
      "  process.argv.slice(2),",
      "  { out: (line) => console.log(line), err: (line) => console.error(line) },",
      "  cwd,",
      "  ledger,",
      ");",
      "",
    ].join("\n"),
  );
  return Bun.spawnSync(["node", harness, ...argv], {
    cwd: s.home,
    env: { ...process.env, AK_TEST_LEDGER: s.ledger, AK_TEST_CWD: cwd },
  });
}

// Plans the claude-code bundle and spawns two `node ak-gate.mjs` subprocesses.
test(`the bundled ${GATE_FILE} carries bypass and refuses an absent grant under node`, () => {
  const s = setup();
  const script = bundledGateScript();
  const node = (...argv: string[]) => Bun.spawnSync(["node", script, ...argv], { cwd: s.worktree, env: process.env });
  // The bundle resolves the account's real ledger, so nothing here runs `grant`: a regression in its
  // guards would write there. The grant itself is exercised above against a temp ledger.
  expect(node().stderr.toString()).toContain("ak lifecycle bypass grant");
  const missing = node("bypass", "check", "--grant", s.grantPath, "--task", "T-1", "--phase", "super-align");
  expect(missing.exitCode).toBe(1);
  expect(missing.stderr.toString()).toContain("does not exist");
}, 30_000);

// Spawns `node ak-gate.mjs bypass grant` in a custom home to verify node ignores bunfig/.env.
test(`the supervisor's documented grant command, node ${GATE_FILE} from its home, reaches grant and loads no cwd config`, () => {
  const s = setup();
  const script = bundledGateScript();
  // A home holding what bun would load first: a preload that leaves a marker, and an .env that breaks git.
  const marker = join(s.home, "preload-ran");
  writeFileSync(join(s.home, "preload.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
  writeFileSync(join(s.home, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  writeFileSync(join(s.home, ".env"), "GIT_DIR=/nonexistent-from-dotenv\n");
  // The real ledger is the account's, so the call stops at a guard before writing: a worktree that is
  // not one of the repository's. Reaching that guard shows the command routes to grant and git worked.
  const notWorktree = dir("ak-bypass-notwt-");
  const r = Bun.spawnSync(
    [
      "node",
      script,
      "bypass",
      "grant",
      "--task",
      "T-1",
      "--by",
      "captain",
      "--reason",
      "r",
      "--out",
      s.grantPath,
      "--project",
      s.project,
      "--worktree",
      notWorktree,
    ],
    { cwd: s.home },
  );
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain("is not one of the worktrees");
  expect(r.stderr.toString()).not.toContain("nonexistent-from-dotenv");
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(s.grantPath)).toBe(false);
}, 30_000);
