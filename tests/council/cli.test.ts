import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runCouncil } from "../../src/council/cli.ts";
import type { QuotaReport } from "../../src/council/quota.ts";
import { parseJson, updated, type JsonValue } from "../helpers/json.ts";
import { MIXED_ENDING_REJECT, MIXED_JSON_PLUS_VERDICT } from "../helpers/mixed-stdout.ts";
import { processScratch } from "../helpers/process-tmp.ts";

const transcriptLauncher = (actor: string, body: string) => ({
  actor,
  lineage: [actor],
  command: ["bun", "-e", `console.log(${JSON.stringify(body)})`],
  family: `family-${actor}`,
  runner: `runner-${actor}`,
});

const rejectTranscript = "This looks WORTHY at first glance.\nThe constructed failure still stands.\nVERDICT: REJECT";
const worthyTranscript = "Careful review, no blocking findings.\nVERDICT: WORTHY";

async function runTranscriptCouncil(
  body: string,
  cardBody = { id: "q2", question: "Merge it?", options: ["WORTHY", "REJECT"], approve: "WORTHY" },
) {
  const dir = processScratch("ak-council-verdict-");
  const config = join(dir, "council.json");
  writeFileSync(
    config,
    JSON.stringify({
      pair: [
        { seat: "primary-a", chain: [transcriptLauncher("a", body)] },
        { seat: "primary-b", chain: [transcriptLauncher("b", body)] },
      ],
      veto: { seat: "veto", chain: [transcriptLauncher("v", body)] },
    }),
    { mode: 0o600 },
  );
  const card = join(dir, "card.json");
  writeFileSync(card, JSON.stringify(cardBody));
  const out = join(dir, "record.json");
  const result = await run(["run", "--card", card, "--council-config", config, "--out", out]);
  return { result, out };
}

const answer = (choice: string, log: string) =>
  `const p=JSON.parse(await Bun.stdin.text());require('node:fs').appendFileSync(${JSON.stringify(log)},process.argv[1]+' '+Object.keys(p).sort().join(',')+'\\n');console.log(JSON.stringify({choice:${JSON.stringify(choice)},rationale:'blind',model_served:'served-'+process.argv[1]}));`;

function setup(vetoChoice = "yes", pairChoice = "yes") {
  const dir = processScratch("ak-council-");
  const log = join(dir, "seats.log");
  const launcher = (actor: string, choice: string) => ({
    actor,
    lineage: [actor],
    command: ["bun", "-e", answer(choice, log), actor],
    family: `family-${actor}`,
    runner: `runner-${actor}`,
  });
  const config = join(dir, "council.json");
  writeFileSync(
    config,
    JSON.stringify({
      pair: [
        { seat: "primary-a", chain: [{ ...launcher("a", pairChoice), requested: "label-a" }] },
        { seat: "primary-b", chain: [launcher("b", pairChoice)] },
      ],
      veto: {
        seat: "veto",
        chain: [
          {
            actor: "v0",
            lineage: ["v0"],
            command: ["bun", "-e", "process.exit(4)"],
            family: "family-v0",
            runner: "runner-v",
          },
          { ...launcher("v1", vetoChoice), family: "family-v", runner: "runner-v" },
        ],
      },
    }),
    { mode: 0o600 },
  );
  const card = join(dir, "card.json");
  writeFileSync(card, JSON.stringify({ id: "q1", question: "Adopt it?", options: ["yes", "no"], approve: "yes" }));
  const context = join(dir, "context.md");
  writeFileSync(context, "caller-supplied context");
  return { dir, log, config, card, context, out: join(dir, "record.json") };
}

function spareReport(runners = ["runner-a", "runner-b", "runner-v"]): QuotaReport {
  return {
    providers: runners.map((provider) => ({
      provider,
      state: { status: "fresh" },
      windows: [{ percentRemaining: 40 }],
    })),
  };
}

function quotaPath(quota: QuotaReport | Error): string {
  const dir = processScratch("ak-council-quota-");
  const body =
    quota instanceof Error ? `echo ${shQuote(quota.message)} >&2\nexit 1` : `echo ${shQuote(JSON.stringify(quota))}`;
  writeFileSync(join(dir, "quota-axi"), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  return dir;
}

async function run(argv: string[], quota: QuotaReport | Error = spareReport()) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCouncil(
    argv,
    { out: (line) => out.push(line), err: (line) => err.push(line) },
    { PATH: quotaPath(quota) },
  );
  return { code, out, err };
}

function record(path: string): JsonValue {
  return parseJson(readFileSync(path, "utf8"));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

type Spawned = ReturnType<typeof Bun.spawn>;
const liveChildren = new Set<Spawned>();

async function reap(child: Spawned): Promise<void> {
  child.kill("SIGKILL");
  await child.exited.catch(() => undefined);
  liveChildren.delete(child);
}

afterAll(async () => {
  await Promise.all([...liveChildren].map(reap));
});

/** Hang until killed, argv[3] (the test runner) exits, or 120s pass. Immediate ppid is not watched. Writes argv[2] atomically. */
const HANG_UNTIL_REAPED = `const fs = require("node:fs");
const pidFile = process.argv[2];
const keeper = Number(process.argv[3]);
const deadline = Date.now() + 120000;
const tmp = pidFile + "." + process.pid;
fs.writeFileSync(tmp, String(process.pid));
fs.renameSync(tmp, pidFile);
setInterval(function () {
  if (Date.now() > deadline) process.exit(0);
  try {
    process.kill(keeper, 0);
  } catch {
    process.exit(0);
  }
}, 200);
`;

function writeHangHelper(dir: string): string {
  const script = join(dir, "hang-until-reaped.js");
  writeFileSync(script, HANG_UNTIL_REAPED);
  return script;
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function readLivePid(pidFile: string): number {
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  expect(alive(pid)).toBe(true);
  return pid;
}

describe("ak council run", () => {
  test("three approvals approve, and the record logs requested and served models and grants nothing", async () => {
    const s = setup();
    const result = await run([
      "run",
      "--card",
      s.card,
      "--council-config",
      s.config,
      "--context",
      s.context,
      "--out",
      s.out,
    ]);
    expect(result.code).toBe(0);
    const r = record(s.out);
    expect(r).toMatchObject({ outcome: "approve", choice: "yes", grants: [] });
    expect(r).toHaveProperty("seats");
    expect(r).toMatchObject({
      seats: [
        { role: "primary", seat: "primary-a", actor: "a", model_requested: "label-a", model_served: "served-a" },
        { role: "primary", seat: "primary-b", actor: "b", model_requested: "unspecified", model_served: "served-b" },
        {
          role: "veto",
          actor: "v1",
          model_requested: "unspecified",
          attempts: [{ actor: "v0" }, { actor: "v1" }],
        },
      ],
    });
    expect(JSON.stringify(r)).toContain("launcher exited 4");
    // Every seat saw the same blind payload: the card and the context, never another answer.
    expect(readFileSync(s.log, "utf8").trim().split("\n").toSorted()).toEqual([
      "a card,context,council",
      "b card,context,council",
      "v1 card,context,council",
    ]);
  });

  test("garbage, empty, and exit-0-without-verdict transcripts refuse and the seats escalate", async () => {
    for (const body of ["{{{ not json and not a verdict", "", "Looks fine. Ship it."]) {
      const { result, out } = await runTranscriptCouncil(body);
      expect(result.code).toBe(1);
      expect(record(out)).toMatchObject({
        outcome: "escalate",
        choice: null,
        causes: ["a primary seat was unavailable"],
        seats: [
          { seat: "primary-a", choice: null },
          { seat: "primary-b", choice: null },
        ],
      });
    }
  });

  test("a valid final VERDICT: WORTHY from every seat escalates rather than approving", async () => {
    const { result, out } = await runTranscriptCouncil(worthyTranscript);
    expect(result.code).toBe(1);
    expect(record(out)).toMatchObject({
      outcome: "escalate",
      choice: null,
      causes: ["a primary seat was unavailable"],
    });
  });

  test("a pure JSON WORTHY from every seat approves", async () => {
    const body = JSON.stringify({ choice: "WORTHY", rationale: "evidence holds" });
    const { result, out } = await runTranscriptCouncil(body);
    expect(result.code).toBe(0);
    expect(record(out)).toMatchObject({ outcome: "approve", choice: "WORTHY" });
  });

  test("a pure JSON REJECT from every seat declines", async () => {
    const body = JSON.stringify({ choice: "REJECT", rationale: "the constructed failure stands" });
    const { result, out } = await runTranscriptCouncil(body);
    expect(result.code).toBe(0);
    expect(record(out)).toMatchObject({ outcome: "decline", choice: "REJECT" });
  });

  test("mixed JSON-plus-VERDICT stdout from every seat escalates rather than approving", async () => {
    for (const [name, body] of MIXED_JSON_PLUS_VERDICT) {
      const { result, out } = await runTranscriptCouncil(body);
      expect(result.code, name).toBe(1);
      expect(record(out), name).toMatchObject({
        outcome: "escalate",
        choice: null,
        causes: ["a primary seat was unavailable"],
        seats: [
          { seat: "primary-a", choice: null },
          { seat: "primary-b", choice: null },
        ],
      });
    }
  });

  test("a 3-seat council with a prefixed JSON REJECT then VERDICT: WORTHY escalates", async () => {
    const body = 'INFO: {"choice":"REJECT","rationale":"x"}\nVERDICT: WORTHY\n';
    const { result, out } = await runTranscriptCouncil(body);
    expect(result.code).toBe(1);
    expect(record(out)).toMatchObject({
      outcome: "escalate",
      choice: null,
      causes: ["a primary seat was unavailable"],
      seats: [
        { seat: "primary-a", choice: null },
        { seat: "primary-b", choice: null },
      ],
    });
  });

  test("a yes/no card with a well-formed VERDICT: WORTHY escalates rather than recording WORTHY", async () => {
    const { result, out } = await runTranscriptCouncil(worthyTranscript, {
      id: "q2",
      question: "Adopt it?",
      options: ["yes", "no"],
      approve: "yes",
    });
    expect(result.code).toBe(1);
    expect(record(out)).toMatchObject({
      outcome: "escalate",
      choice: null,
      causes: ["a primary seat was unavailable"],
    });
  });

  test("early WORTHY prose with a final VERDICT: REJECT declines as REJECT", async () => {
    const { result, out } = await runTranscriptCouncil(rejectTranscript);
    expect(result.code).toBe(0);
    expect(record(out)).toMatchObject({
      outcome: "decline",
      choice: "REJECT",
      seats: [
        { seat: "primary-a", choice: "REJECT" },
        { seat: "primary-b", choice: "REJECT" },
      ],
    });
  });

  test("mixed stdout ending VERDICT: REJECT declines as REJECT", async () => {
    for (const [name, body] of MIXED_ENDING_REJECT) {
      const { result, out } = await runTranscriptCouncil(body);
      expect(result.code, name).toBe(0);
      expect(record(out), name).toMatchObject({
        outcome: "decline",
        choice: "REJECT",
        seats: [
          { seat: "primary-a", choice: "REJECT" },
          { seat: "primary-b", choice: "REJECT" },
        ],
      });
    }
  });

  test("a transcript WORTHY when REJECT is the card approve option escalates", async () => {
    const { result, out } = await runTranscriptCouncil(worthyTranscript, {
      id: "q2",
      question: "Merge it?",
      options: ["WORTHY", "REJECT"],
      approve: "REJECT",
    });
    expect(result.code).toBe(1);
    expect(record(out)).toMatchObject({
      outcome: "escalate",
      choice: null,
      causes: ["a primary seat was unavailable"],
    });
  });

  test("a transcript REJECT when REJECT is the card approve option escalates", async () => {
    const { result, out } = await runTranscriptCouncil(rejectTranscript, {
      id: "q2",
      question: "Merge it?",
      options: ["WORTHY", "REJECT"],
      approve: "REJECT",
    });
    expect(result.code).toBe(1);
    expect(record(out)).toMatchObject({
      outcome: "escalate",
      choice: null,
      causes: ["a primary seat was unavailable"],
      seats: [
        { seat: "primary-a", choice: null },
        { seat: "primary-b", choice: null },
      ],
    });
  });

  test("a non-approving veto escalates", async () => {
    const s = setup("no");
    const result = await run(["run", "--card", s.card, "--council-config", s.config, "--out", s.out]);
    expect(result.code).toBe(1);
    expect(record(s.out)).toMatchObject({ outcome: "escalate", choice: null });
  });

  test("a pair that agrees not to approve declines and the veto is never launched", async () => {
    const s = setup("yes", "no");
    const result = await run(["run", "--card", s.card, "--council-config", s.config, "--out", s.out]);
    expect(result.code).toBe(0);
    expect(record(s.out)).toMatchObject({ outcome: "decline", choice: "no" });
    expect(readFileSync(s.log, "utf8")).not.toContain("v1");
  });

  test("a deny-listed context path is refused before any seat launches", async () => {
    const s = setup();
    const secret = join(s.dir, ".env");
    writeFileSync(secret, "NAME=value");
    const result = await run([
      "run",
      "--card",
      s.card,
      "--council-config",
      s.config,
      "--context",
      secret,
      "--out",
      s.out,
    ]);
    expect(result.code).toBe(1);
    expect(record(s.out)).toMatchObject({ outcome: "refused", seats: [] });
    expect(() => readFileSync(s.log)).toThrow();
  });

  test("a refused record carries the card id and the refusal, never the refused content or its digests", async () => {
    const s = setup();
    const token = `ghp_${"a1B2".repeat(10)}`;
    writeFileSync(
      s.card,
      JSON.stringify({ id: "q1", question: `Is ${token} live?`, options: ["yes", "no"], approve: "yes" }),
    );
    const secret = join(s.dir, ".env");
    writeFileSync(secret, "NAME=value");
    const result = await run(["run", "--card", s.card, "--council-config", s.config, "--context", secret]);
    expect(result.code).toBe(1);
    const text = result.out.join("\n");
    expect(text).not.toContain(token);
    expect(text).not.toContain("sha256");
    const emitted = parseJson(text);
    expect(emitted).toMatchObject({ outcome: "refused", card: { id: "q1" }, seats: [] });
    expect(emitted).not.toHaveProperty("card.question");
    expect(emitted).not.toHaveProperty("payload");
    expect(JSON.stringify(emitted)).toContain("deny-list");
    expect(JSON.stringify(emitted)).toContain("outbound secret: card");
  });

  for (const [name, wrap] of [
    ["after a newline", (token: string) => `Is this live?\n${token}`],
    ["after a tab", (token: string) => `Is this live?\t${token}`],
    ["in quotes", (token: string) => `Is "${token}" live?`],
  ] as const)
    test(`a credential ${name} in the card is refused before any seat launches`, async () => {
      const s = setup();
      const token = `ghp_${"a1B2".repeat(10)}`;
      writeFileSync(
        s.card,
        JSON.stringify({ id: "q1", question: wrap(token), options: ["yes", "no"], approve: "yes" }),
      );
      const result = await run(["run", "--card", s.card, "--council-config", s.config, "--out", s.out]);
      expect(result.code).toBe(1);
      expect(record(s.out)).toMatchObject({ outcome: "refused", seats: [] });
      expect(JSON.stringify(record(s.out))).toContain("outbound secret: card");
      expect(() => readFileSync(s.log)).toThrow();
    });

  test("an escaped credential in a JSON context file is refused before any seat launches", async () => {
    const s = setup();
    const token = `ghp_${"a1B2".repeat(10)}`;
    writeFileSync(s.context, JSON.stringify({ log: `token:\n${token}` }));
    const result = await run([
      "run",
      "--card",
      s.card,
      "--council-config",
      s.config,
      "--context",
      s.context,
      "--out",
      s.out,
    ]);
    expect(result.code).toBe(1);
    expect(record(s.out)).toMatchObject({ outcome: "refused", seats: [] });
    expect(JSON.stringify(record(s.out))).toContain("outbound secret: context.md");
    expect(JSON.stringify(record(s.out))).not.toContain(token);
    expect(() => readFileSync(s.log)).toThrow();
  });

  const fixedOptions: [string, JsonValue][] = [
    ["limits", { max_bytes: 1 << 30 }],
    ["deny", ["private-*"]],
  ];
  for (const [name, option] of fixedOptions)
    test(`a roster naming ${name} is refused: the gate's limits are fixed`, async () => {
      const s = setup();
      writeFileSync(s.config, JSON.stringify(updated(record(s.config), [name], () => option)), { mode: 0o600 });
      const result = await run(["run", "--card", s.card, "--council-config", s.config]);
      expect(result.code).toBe(2);
      expect(result.err.join("\n")).toContain("invalid council configuration");
    });

  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)
    test(`${signal} ends a hung seat's whole process group`, async () => {
      const s = setup();
      const pidFile = join(s.dir, "descendant.pid");
      const hang = writeHangHelper(s.dir);
      const hung = updated(record(s.config), ["pair", 0, "chain"], () => [
        {
          actor: "a",
          lineage: ["a"],
          family: "family-a",
          runner: "runner-a",
          command: ["sh", "-c", `node ${shQuote(hang)} ${shQuote(pidFile)} ${process.pid} & wait`],
        },
      ]);
      writeFileSync(s.config, JSON.stringify(hung), { mode: 0o600 });
      const child = Bun.spawn(["bun", "src/cli.ts", "council", "run", "--card", s.card, "--council-config", s.config], {
        cwd: join(import.meta.dir, "..", ".."),
        env: { ...process.env, PATH: `${quotaPath(spareReport())}:${process.env.PATH}` },
        stdout: "ignore",
        stderr: "ignore",
      });
      liveChildren.add(child);
      try {
        const ready = Date.now() + 10_000;
        while (Date.now() < ready) {
          if (existsSync(pidFile)) {
            const pid = Number(readFileSync(pidFile, "utf8").trim());
            if (Number.isInteger(pid) && pid > 0 && alive(pid)) break;
          }
          await Bun.sleep(25);
        }
        const descendant = readLivePid(pidFile);
        child.kill(signal);
        expect(await child.exited).toBe(code);
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline && alive(descendant)) await Bun.sleep(25);
        expect(alive(descendant)).toBe(false);
      } finally {
        await reap(child);
      }
    }, 60_000);

  test("a roster others can read is refused", async () => {
    const s = setup();
    chmodSync(s.config, 0o644);
    const result = await run(["run", "--card", s.card, "--council-config", s.config]);
    expect(result.code).toBe(2);
    expect(result.err.join("\n")).toContain("owner only");
  });

  for (const [path, problem] of [
    [["pair", 0, "chain", 0, "family"], "primary-a launcher a missing family"],
    [["pair", 1, "chain", 0, "runner"], "primary-b launcher b missing runner"],
    [["veto", "chain", 0, "runner"], "veto launcher v0 missing runner"],
    [["veto", "chain", 1, "family"], "veto launcher v1 missing family"],
  ] as const) {
    test(`rejects an incomplete roster before reading quota when ${problem}`, async () => {
      const s = setup();
      const incomplete = updated(record(s.config), [...path], () => undefined);
      writeFileSync(s.config, JSON.stringify(incomplete));
      const result = await run(["run", "--card", s.card, "--council-config", s.config], new Error("quota offline"));
      expect(result.code).toBe(2);
      expect(result.err.join("\n")).toContain(`invalid council configuration: seat ${problem}`);
      expect(existsSync(s.log)).toBe(false);
    });
  }

  test("three spare families cannot fill two primaries that both require the same family", async () => {
    const s = setup();
    const conflict = updated(record(s.config), ["pair", 1, "chain", 0, "family"], () => "family-a");
    writeFileSync(s.config, JSON.stringify(conflict));
    const result = await run(["run", "--card", s.card, "--council-config", s.config, "--out", s.out]);
    expect(result.code).toBe(2);
    expect(result.err).toEqual([
      "ak council: no distinct three-seat assignment with spare quota; missing seats: primary-b (family already seated)",
    ]);
    expect(existsSync(s.log)).toBe(false);
    expect(existsSync(s.out)).toBe(false);
  });

  test("primaries [A], [B,C] leave B for veto [A,B] and approve in A/C/B order", async () => {
    const s = setup();
    const candidate = (actor: string, family: string, runner: string) => ({
      actor,
      lineage: [actor],
      family,
      runner,
      command: ["bun", "-e", answer("yes", s.log), actor],
    });
    const roster = {
      pair: [
        { seat: "primary-a", chain: [candidate("first-a", "A", "runner-a")] },
        { seat: "primary-b", chain: [candidate("second-b", "B", "runner-b"), candidate("second-c", "C", "runner-v")] },
      ],
      veto: { seat: "veto", chain: [candidate("veto-a", "A", "runner-a"), candidate("veto-b", "B", "runner-b")] },
    };
    writeFileSync(s.config, JSON.stringify(roster));
    const result = await run(["run", "--card", s.card, "--council-config", s.config, "--out", s.out]);
    expect(result.code).toBe(0);
    expect(record(s.out)).toMatchObject({
      outcome: "approve",
      seats: [{ actor: "first-a" }, { actor: "second-c" }, { actor: "veto-b" }],
    });
    expect(
      readFileSync(s.log, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split(" ")[0]),
    ).toEqual(["first-a", "second-c", "veto-b"]);
  });

  test("a shared primary family waits for the first answer and excludes that family from the second", async () => {
    const s = setup();
    const requireFirst = `if (!require("node:fs").existsSync(${JSON.stringify(s.log)})) process.exit(1);`;
    const roster = updated(record(s.config), ["pair", 1, "chain"], () =>
      ["a", "b"].map((family) => ({
        actor: `second-${family}`,
        lineage: [`second-${family}`],
        family: `family-${family}`,
        runner: `runner-${family}`,
        command: ["bun", "-e", requireFirst + answer("yes", s.log), `second-${family}`],
      })),
    );
    writeFileSync(s.config, JSON.stringify(roster));
    const result = await run(["run", "--card", s.card, "--council-config", s.config, "--out", s.out]);
    expect(result.code).toBe(0);
    expect(record(s.out)).toMatchObject({
      outcome: "approve",
      seats: [{ actor: "a" }, { actor: "second-b", attempts: [{ actor: "second-b" }] }, { actor: "v1" }],
    });
  });

  test("a failed second primary can use the first primary's unused substitute family", async () => {
    const s = setup();
    const backup = (actor: string) => ({
      actor,
      lineage: [actor],
      command: ["bun", "-e", answer("yes", s.log), actor],
      family: "shared",
      runner: "runner-b",
    });
    const append = (actor: string) => (chain: JsonValue | undefined) => {
      if (!Array.isArray(chain)) throw new Error("expected a primary chain");
      return [...chain, backup(actor)];
    };
    const first = updated(record(s.config), ["pair", 0, "chain"], append("a1"));
    const second = updated(first, ["pair", 1, "chain"], append("b1"));
    const roster = updated(second, ["pair", 1, "chain", 0, "command"], () => ["bun", "-e", "process.exit(4)"]);
    writeFileSync(s.config, JSON.stringify(roster));
    const result = await run(["run", "--card", s.card, "--council-config", s.config, "--out", s.out]);
    expect(result.code).toBe(0);
    expect(record(s.out)).toMatchObject({
      outcome: "approve",
      seats: [{ actor: "a" }, { actor: "b1", attempts: [{ actor: "b" }, { actor: "b1" }] }, { actor: "v1" }],
    });
  });

  for (const primary of [0, 1]) {
    for (const fails of [false, true]) {
      test(`veto skips only the family that answered primary ${primary} when its holder fails: ${fails}`, async () => {
        const s = setup();
        const holder = primary === 0 ? "a" : "b";
        const candidate = (actor: string, family: string, fail = false) => ({
          actor,
          lineage: [actor],
          family,
          runner: "runner-v",
          command: fail ? ["bun", "-e", "process.exit(4)"] : ["bun", "-e", answer("yes", s.log), actor],
        });
        const pair = updated(record(s.config), ["pair", primary, "chain"], () => [
          candidate(holder, "holder", fails),
          candidate("sub", "shared"),
        ]);
        const roster = updated(pair, ["veto", "chain"], () => [
          candidate("v0", "independent", true),
          candidate("v1", "shared"),
          candidate("v2", "holder"),
        ]);
        writeFileSync(s.config, JSON.stringify(roster));
        const result = await run(["run", "--card", s.card, "--council-config", s.config, "--out", s.out]);
        expect(result.code).toBe(0);
        const veto = fails ? "v2" : "v1";
        expect(record(s.out)).toMatchObject({
          outcome: "approve",
          seats: [
            { role: "primary" },
            { role: "primary" },
            { actor: veto, attempts: [{ actor: "v0" }, { actor: veto }] },
          ],
        });
      });
    }
  }

  test("fewer than 3 families with spare quota refuses before any seat starts and names the missing seat", async () => {
    const s = setup();
    const dry = spareReport();
    dry.providers[1] = { provider: "runner-b", state: { status: "fresh" }, windows: [{ percentRemaining: 0 }] };
    const result = await run(["run", "--card", s.card, "--council-config", s.config, "--out", s.out], dry);
    expect(result.code).toBe(2);
    expect(result.err.join("\n")).toContain("missing seats: primary-b (no spare quota)");
    expect(existsSync(s.log)).toBe(false);
    expect(existsSync(s.out)).toBe(false);
  });

  test("a quota read failure refuses before any seat starts and names every seat", async () => {
    const s = setup();
    const result = await run(
      ["run", "--card", s.card, "--council-config", s.config, "--out", s.out],
      new Error("down"),
    );
    expect(result.code).toBe(2);
    expect(result.err.join("\n")).toContain(
      "quota preflight failed: quota-axi exited 1: down; missing seats: primary-a, primary-b, veto",
    );
    expect(existsSync(s.log)).toBe(false);
    expect(existsSync(s.out)).toBe(false);
  });

  test("a roster whose veto shares a lineage with the pair is refused", async () => {
    const s = setup();
    const shared = updated(record(s.config), ["veto"], () => ({
      seat: "veto",
      chain: [{ actor: "v", lineage: ["v", "a"], command: ["true"] }],
    }));
    writeFileSync(s.config, JSON.stringify(shared), { mode: 0o600 });
    const result = await run(["run", "--card", s.card, "--council-config", s.config]);
    expect(result.code).toBe(2);
    expect(result.err.join("\n")).toContain("share a lineage");
  });
});
