/**
 * `ak council run`: ask the council one question outside a runner and write
 * down what each seat answered (ADR-0015).
 *
 * The two primary seats answer the same blind payload. When they agree to
 * approve, the blind veto seat answers that same payload. All three must
 * approve before the record says `approve`; any other result is `decline`
 * when the pair agreed not to approve, and otherwise one escalation. The
 * payload holds only the card and the context files the caller named, after
 * the outbound gate admits them.
 *
 * The record grants no authority. It is evidence an owner or a runner may
 * read; it approves no checkpoint, ticket, merge or deploy.
 *
 * Before any launcher starts, the command reads quota-axi and seats three
 * distinct roster families that have spare quota. Fewer than three refuses
 * the run and names the missing seats.
 */

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import Ajv2020 from "ajv/dist/2020.js";

import { DEFAULT_TIMEOUT_MS, readCouncilConfig, rosterProblems, type CouncilSeat } from "./config.ts";
import { checkOutbound, describeRefusals, type OutboundItem } from "./outbound.ts";
import { readQuotaAxi, selectCouncilSeats, type QuotaReport } from "./quota.ts";
import { councilOutcome, type CouncilResult } from "./rule.ts";
import {
  collectDetached,
  killGroup,
  launchSeat,
  UNSPECIFIED,
  UNVERIFIED,
  type Attempt,
  type SeatResult,
  type Spawn,
} from "./seat.ts";

type Io = { out: (line: string) => void; err: (line: string) => void };

const USAGE =
  "usage: ak council run --card <card.json> --council-config <private roster> [--context <file>]... [--out <record.json>]";

interface CouncilCard {
  id: string;
  question: string;
  options: string[];
  approve: string;
}

const isCouncilCard = new Ajv2020({ strict: false }).compile<CouncilCard>({
  type: "object",
  additionalProperties: false,
  required: ["id", "question", "options", "approve"],
  properties: {
    id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]*$" },
    question: { type: "string", minLength: 1 },
    options: { type: "array", minItems: 2, uniqueItems: true, items: { type: "string", minLength: 1 } },
    approve: { type: "string", minLength: 1 },
  },
});

interface SeatEntry {
  role: "primary" | "veto";
  seat: string;
  actor: string | null;
  model_requested: string;
  model_served: string;
  choice: string | null;
  rationale: string | null;
  attempts: Attempt[];
}

function sha256(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

function seatEntry(role: SeatEntry["role"], seat: CouncilSeat, result: SeatResult): SeatEntry {
  if (!result.ok)
    return {
      role,
      seat: seat.seat,
      actor: null,
      model_requested: seat.chain[0]?.requested ?? UNSPECIFIED,
      model_served: UNVERIFIED,
      choice: null,
      rationale: null,
      attempts: result.attempts,
    };
  return {
    role,
    seat: seat.seat,
    actor: result.launcher.actor,
    model_requested: result.launcher.requested ?? UNSPECIFIED,
    model_served: result.answer.model_served ?? UNVERIFIED,
    choice: result.answer.choice,
    rationale: result.answer.rationale,
    attempts: result.attempts,
  };
}

/** What every launcher may see of the caller's environment. A roster adds more per launcher with `env`. */
const BASE_ENV = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TERM", "TMPDIR", "TZ"]);

/**
 * A launcher's environment: the base names, any `LC_` locale setting, and the
 * names its roster entry lists. Nothing else of the caller's environment
 * reaches a seat, and no runner credential ever does.
 */
export function seatEnv(names: readonly string[] = []): NodeJS.ProcessEnv {
  const allowed = new Set([...BASE_ENV, ...names]);
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("AK_RUNNER_") && (allowed.has(key) || key.startsWith("LC_")),
    ),
  );
}

function spawner(cwd: string, live: Set<number>): Spawn {
  return async (launcher, stdin) => {
    const child = Bun.spawn(launcher.command, {
      cwd,
      env: seatEnv(launcher.env),
      stdin: Buffer.from(stdin),
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
    return collectDetached(child, live, DEFAULT_TIMEOUT_MS, "launcher");
  };
}

interface RunArgs {
  card: string;
  config: string;
  context: string[];
  out: string | undefined;
}

type Parsed = { ok: true; args: RunArgs } | { ok: false; error: string };

function parseArgs(argv: readonly string[]): Parsed {
  let card: string | undefined;
  let config: string | undefined;
  let out: string | undefined;
  const context: string[] = [];
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) return { ok: false, error: `${name ?? "flag"} needs a value` };
    if (name === "--card") card = value;
    else if (name === "--council-config") config = value;
    else if (name === "--context") context.push(value);
    else if (name === "--out") out = value;
    else return { ok: false, error: `unknown flag ${name ?? ""}` };
  }
  if (card === undefined || config === undefined)
    return { ok: false, error: "--card and --council-config are required" };
  return { ok: true, args: { card, config, context, out } };
}

async function run(
  args: RunArgs,
  io: Io,
  readQuota: (env: NodeJS.ProcessEnv) => Promise<QuotaReport>,
): Promise<number> {
  const config = readCouncilConfig(args.config);
  const pair = config.pair;
  if (pair === undefined) throw new Error("a standalone council needs a pair in its council configuration");
  const problems = rosterProblems([...pair, config.veto]);
  if (problems.length > 0) throw new Error(`invalid council configuration: ${problems.join("; ")}`);
  const [primaryA, primaryB] = pair;
  if (primaryA === undefined || primaryB === undefined)
    throw new Error("a standalone council needs a pair in its council configuration");
  const cardValue: unknown = JSON.parse(readFileSync(args.card, "utf8"));
  if (!isCouncilCard(cardValue)) throw new Error(`invalid card: ${JSON.stringify(isCouncilCard.errors)}`);
  const card = cardValue;
  if (!card.options.includes(card.approve)) throw new Error("the card's approving option is not one of its options");
  const offered: [CouncilSeat, CouncilSeat, CouncilSeat] = [primaryA, primaryB, config.veto];
  let seated: [CouncilSeat, CouncilSeat, CouncilSeat];
  try {
    const quota = await readQuota(process.env);
    const selected = selectCouncilSeats(offered, quota);
    if (!selected.ok) {
      const names = selected.missing.map((item) => `${item.seat} (${item.reason})`).join(", ");
      throw new Error(`fewer than 3 families have spare quota; missing seats: ${names}`);
    }
    seated = selected.seats;
  } catch (cause) {
    if (cause instanceof Error && cause.message.startsWith("fewer than 3 families have spare quota")) throw cause;
    const names = offered.map((item) => item.seat).join(", ");
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`quota preflight failed: ${message}; missing seats: ${names}`, { cause });
  }
  const [seatedA, seatedB, seatedVeto] = seated;

  const context = args.context.map((path) => ({ path, name: basename(path), text: readFileSync(path, "utf8") }));
  const items: OutboundItem[] = [
    { label: "card", text: JSON.stringify(card) },
    ...context.map((entry) => ({ label: entry.name, path: entry.path, text: `${entry.name}\n${entry.text}` })),
  ];
  const payload = JSON.stringify({
    council: "blind",
    card,
    context: context.map((entry) => ({ name: entry.name, sha256: sha256(entry.text), text: entry.text })),
  });
  const refusals = checkOutbound(items, payload);
  const seats: SeatEntry[] = [];
  let decided: CouncilResult | null = null;
  if (refusals.length === 0) {
    const scratch = mkdtempSync(join(tmpdir(), "ak-council-"));
    const live = new Set<number>();
    const stopOn = (code: number) => () => {
      for (const pid of live) killGroup(pid);
      rmSync(scratch, { recursive: true, force: true });
      process.exit(code);
    };
    const stops = [
      ["SIGHUP", stopOn(129)],
      ["SIGINT", stopOn(130)],
      ["SIGTERM", stopOn(143)],
    ] as const;
    for (const [signal, stop] of stops) process.once(signal, stop);
    try {
      const spawn = spawner(scratch, live);
      const seatedPair = [seatedA, seatedB];
      const results = await Promise.all(
        seatedPair.map((seat) => launchSeat(seat, payload, card.options, spawn, card.approve)),
      );
      seats.push(...seatedPair.map((seat, i) => seatEntry("primary", seat, results[i] ?? { ok: false, attempts: [] })));
      const choices = seats.map((entry) => entry.choice);
      let veto: string | null | undefined;
      if (choices.every((choice) => choice === card.approve)) {
        const result = await launchSeat(seatedVeto, payload, card.options, spawn, card.approve);
        const entry = seatEntry("veto", seatedVeto, result);
        seats.push(entry);
        veto = entry.choice;
      }
      decided = councilOutcome(card.approve, choices, veto);
    } finally {
      for (const [signal, stop] of stops) process.off(signal, stop);
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  const disclosed =
    decided === null
      ? { card: { id: card.id } }
      : {
          card,
          payload: {
            sha256: sha256(payload),
            bytes: Buffer.byteLength(payload, "utf8"),
            context: context.map((entry) => ({
              name: entry.name,
              sha256: sha256(entry.text),
              bytes: Buffer.byteLength(entry.text, "utf8"),
            })),
          },
        };
  const record = {
    schema: "council-record",
    schema_version: 1,
    at: new Date().toISOString(),
    ...disclosed,
    seats,
    outcome: decided?.outcome ?? "refused",
    choice: decided?.choice ?? null,
    causes: decided?.causes ?? describeRefusals(refusals),
    grants: [],
    note: "This record grants no authority. It approves no checkpoint, ticket, merge or deploy.",
  };
  const text = `${JSON.stringify(record, null, 2)}\n`;
  if (args.out === undefined) io.out(text.trimEnd());
  else {
    writeFileSync(args.out, text, { mode: 0o600 });
    io.out(`council ${record.outcome}: ${args.out}`);
  }
  return record.outcome === "approve" || record.outcome === "decline" ? 0 : 1;
}

export async function runCouncil(
  argv: readonly string[],
  io: Io,
  deps: { readQuota?: (env: NodeJS.ProcessEnv) => Promise<QuotaReport> } = {},
): Promise<number> {
  if (argv[0] !== "run") {
    io.err(USAGE);
    return 2;
  }
  const parsed = parseArgs(argv.slice(1));
  if (!parsed.ok) {
    io.err(`ak council: ${parsed.error}`);
    io.err(USAGE);
    return 2;
  }
  try {
    return await run(parsed.args, io, deps.readQuota ?? readQuotaAxi);
  } catch (cause) {
    io.err(`ak council: ${cause instanceof Error ? cause.message : String(cause)}`);
    return 2;
  }
}
