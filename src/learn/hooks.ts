/**
 * `ak learn hook <event>` — the only entry the host's hook configuration calls.
 *
 * A hook never blocks or fails a session: every handler is wrapped, errors go
 * to stderr, and the exit code is always 0.
 *
 * With a repo scope set, a session whose root is out of it is a strict no-op:
 * the check runs before the hook's span opens, so it leaves no row either.
 * A prompt from a client lane (`review/client-lanes.ts`) is the same strict
 * no-op, checked at the same point.
 *
 * A session start draws the session's holdout arm first (`memory/holdout.ts`): a control session
 * is shown guardrails and the roster only. The arm goes on the span, and one row per start goes to
 * the ledger's `raw/outcomes.jsonl` (`memory/outcomes.ts`).
 */
import Ajv from "ajv";
import { createHash } from "node:crypto";
import { repoAllowed } from "./core/config.ts";
import { flag, type LearnArea, type LearnArgs, type LearnContext } from "./core/context.ts";
import { mainRepoRoot } from "./core/paths.ts";
import { tokens } from "./core/store.ts";
import { sessionKey, span } from "./core/trace.ts";
import { codexBudget, type FitReport, serializedChars } from "./memory/capped-block.ts";
import { type CarrierHost, claim, delivered, isCarrierHost, rearm } from "./memory/delivery.ts";
import { type Arm, type UnitAssignment, assignUnit, fallbackKey, unitTask } from "./memory/holdout.ts";
import { memoryDir } from "./memory/ledger.ts";
import { ledgerId, pathId, recordOutcome, taskKey } from "./memory/outcomes.ts";
import { sessionRoot, sessionStart, sessionStartWithin } from "./memory/session-context.ts";
import { payloadCwd, promptHook, promptLane, stopHook } from "./review/hooks.ts";

export interface HookPayload {
  cwd?: string;
  prompt?: string;
  user_prompt?: string;
  session_id?: string;
  stop_hook_active?: boolean;
  [key: string]: unknown;
}

export function parsePayload(stdin: string | undefined): HookPayload {
  if (stdin === undefined || stdin.trim() === "") return {};
  try {
    const parsed = JSON.parse(stdin) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as HookPayload) : {};
  } catch {
    return {};
  }
}

type HookLabel = "session-start" | "stop" | "prompt";

/** The root each verb acts on, resolved the way that verb resolves it; the prompt entry resolves its own. */
const HOOK_ROOT: Record<Exclude<HookLabel, "prompt">, (cwd: string) => string | null> = {
  "session-start": sessionRoot,
  stop: mainRepoRoot,
};

/** Whether the session's root is in the repo scope. Unscoped, nothing is resolved. */
function inScope(label: Exclude<HookLabel, "prompt">, ctx: LearnContext): boolean {
  if (ctx.config.repos === null) return true;
  const payload = parsePayload(ctx.stdin);
  return repoAllowed(ctx.config, HOOK_ROOT[label](payloadCwd(payload, ctx.cwd)));
}

/** Runs `body` when `admitted` holds; a throw is reported on stderr and the hook still exits 0. */
function reported(label: HookLabel, ctx: LearnContext, admitted: () => boolean, body: () => void): number {
  try {
    if (!admitted()) return 0;
    body();
  } catch (error) {
    ctx.io.err(`ak learn ${label}: ${(error as Error).message}`);
  }
  return 0;
}

/** Runs `body` as the hook's span when the session is in scope, reported as above. */
function guarded(label: Exclude<HookLabel, "prompt">, ctx: LearnContext, body: (ctx: LearnContext) => void): number {
  return reported(
    label,
    ctx,
    () => inScope(label, ctx),
    () => span(ctx, `hook.${label}`, "hook", body),
  );
}

/**
 * The prompt hook's entry. The root is resolved at most once, for the scope, the client lane and
 * the capture, and only when one of them needs it: with no scope and no client lanes a prompt that
 * is not a correction costs no git call. An out-of-scope root or a client lane is left out before
 * the span opens, so it leaves no row.
 */
function promptEntry(args: LearnArgs, ctx: LearnContext): number {
  const payload = parsePayload(ctx.stdin);
  let root: string | null | undefined;
  const rootOf = (): string | null => (root === undefined ? (root = mainRepoRoot(payloadCwd(payload, ctx.cwd))) : root);
  return reported(
    "prompt",
    ctx,
    () => {
      if (ctx.config.repos === null && ctx.config.clientLanes.length === 0) return true;
      const resolved = rootOf();
      return repoAllowed(ctx.config, resolved) && (resolved === null || promptLane(ctx, resolved) === null);
    },
    () =>
      span(ctx, "hook.prompt", "hook", (hook) => {
        const { session_id, sessionId } = parseSessionPayload(ctx.stdin);
        recordSession(hook, session_id ?? sessionId);
        promptHook(hook, payload, args, rootOf);
      }),
  );
}

interface ShownIds {
  guardrails: string[];
  lessons: string[];
}

/** The guardrail and lesson ids a printed block carries: guardrail bullets open with `- [rp-N]`, lesson rows end with `[ls-N]`. */
function shownIds(block: string): ShownIds {
  return {
    guardrails: [...block.matchAll(/^- \[(rp-\d{1,6})\]/gm)].map((match) => match[1] ?? ""),
    lessons: [...block.matchAll(/\[(ls-\d{1,6})\]$/gm)].map((match) => match[1] ?? ""),
  };
}

/** The memory ledger's id for a block built from `root`; null outside a repository. */
function blockLedger(ctx: LearnContext, root: string | null): string | null {
  return root === null ? null : ledgerId(memoryDir(ctx.config, root));
}

/** The session's salted key on the hook's span, when the host named the session. */
function recordSession(ctx: LearnContext, hostSessionId: string | undefined): void {
  const session = sessionKey(ctx.config, hostSessionId ?? "");
  if (session !== null) ctx.span?.attr("session", session);
}

/**
 * What the session was shown, read back from the printed block. Lesson ids are
 * qualified by the memory ledger they came from (`<ledger_id>:ls-N`), so the
 * same `ls-001` in two repositories stays two ids. The span also carries the
 * session's key when the host named the session, which is what the episode
 * builder joins on (`memory/exposure.ts`).
 */
function recordExposure(
  ctx: LearnContext,
  block: string,
  hostSessionId: string | undefined,
  ledger: string | null,
  fit: FitReport | null = null,
  capped = 0,
): void {
  recordSession(ctx, hostSessionId);
  const { guardrails, lessons } = shownIds(block);
  const qualified = ledger === null ? lessons : lessons.map((lesson) => `${ledger}:${lesson}`);
  ctx.span?.attr("shown", [...guardrails, ...qualified]);
  ctx.span?.attr("guardrails", guardrails.length);
  ctx.span?.attr("lessons", lessons.length);
  ctx.span?.attr("block_tokens", tokens(block));
  recordDelivery(ctx, block, ledger, fit, capped);
  if (block.trim() === "") ctx.span?.status("nothing");
}

const sha = (text: string, chars: number) => createHash("sha256").update(text).digest("hex").slice(0, chars);

/**
 * The delivery receipt (AK-EFF-06): what this hook serialized, not what the host finally showed the
 * model, which no hook can observe. Each lesson is recorded with the hash of the line it was shown
 * as, so a later edit of the lesson is a different exposure. A required control that did not fit
 * the host budget is said on stderr as well as recorded. The hook still exits 0.
 */
function recordDelivery(
  ctx: LearnContext,
  block: string,
  ledger: string | null,
  fit: FitReport | null,
  capped: number,
): void {
  ctx.span?.attr("payload_chars", serializedChars(block));
  ctx.span?.attr("rendered", sha(block, 16));
  const revisions = [...block.matchAll(/^- .*\[(ls-\d{1,6})\]$/gm)].map(
    (match) => `${ledger === null ? "" : `${ledger}:`}${match[1] ?? ""}@${sha(match[0], 8)}`,
  );
  ctx.span?.attr("shown_rev", revisions);
  if (fit === null) {
    if (capped === 0) return;
    ctx.span?.attr("required_dropped", capped);
    ctx.io.err(
      `ak learn session-start: ${capped} guardrail(s) did not fit the memory cap; raise AK_LEARN_MEMORY_TOKENS or retire guardrails`,
    );
    return;
  }
  ctx.span?.attr("budget_chars", fit.budget);
  ctx.span?.attr("cut", fit.cut.length);
  ctx.span?.attr("omitted", fit.omitted.length);
  ctx.span?.attr("required_dropped", fit.guardrailsDropped);
  if (fit.guardrailsDropped > 0)
    ctx.io.err(
      capped > 0
        ? `ak learn session-start: ${fit.guardrailsDropped} guardrail(s) did not fit (${capped} cut by the memory cap); raise AK_LEARN_MEMORY_TOKENS or AK_LEARN_CODEX_CHARS, or retire guardrails`
        : `ak learn session-start: ${fit.guardrailsDropped} guardrail(s) did not fit the ${fit.budget}-character host limit; raise AK_LEARN_CODEX_CHARS or retire guardrails`,
    );
}

/**
 * The session's holdout arm, drawn before the block is built: the arm its unit already holds, or a
 * new draw recorded for it (`memory/holdout.ts`). A runner names the unit with `AK_LEARN_TASK_ID`;
 * without it, Firstmate's `FM_TASK_ID` does (`unitTask`), save for a session that already holds
 * its own session unit's arm, which keeps it.
 */
function drawArm(ctx: LearnContext, host: string, hostSessionId: string | undefined): UnitAssignment {
  const fallback = fallbackKey(host, sessionRoot(ctx.cwd) ?? ctx.cwd);
  const task = unitTask(ctx.env);
  return assignUnit(ctx.config, ctx.env, hostSessionId, fallback, task?.id, task?.source === "firstmate");
}

/**
 * The task this session works on, for the task ledger (`task-ledger.ts`): the runner's
 * `AK_LEARN_TASK_ID`, else the `FM_TASK_ID` Firstmate gives every worker it launches. Only the first
 * one is also the holdout unit (`drawArm`), so reading the second moves no session's arm.
 */
function sessionTask(ctx: LearnContext): string | null {
  return taskKey(ctx.config, ctx.env.AK_LEARN_TASK_ID) ?? taskKey(ctx.config, ctx.env.FM_TASK_ID);
}

/** The arm on the span and one outcome row in the ledger the block was built from (`memory/outcomes.ts`). */
function recordArm(
  ctx: LearnContext,
  host: string,
  assignment: UnitAssignment,
  built: { block: string; root: string | null; found: string | null },
): void {
  ctx.span?.attr("arm", assignment.arm);
  ctx.span?.attr("arm_basis", assignment.basis);
  if (assignment.unit_basis !== null) ctx.span?.attr("unit_basis", assignment.unit_basis);
  if (built.root === null) return;
  const ledger = memoryDir(ctx.config, built.root);
  const id = ledgerId(ledger);
  const { guardrails, lessons } = shownIds(built.block);
  recordOutcome(ledger, {
    sid: sessionKey(ctx.config, assignment.key),
    host,
    sid_basis: assignment.basis,
    experiment: assignment.experiment,
    unit: assignment.unit,
    task: sessionTask(ctx),
    unit_basis: assignment.unit_basis,
    config_dir_id: pathId(ctx.config.configDir),
    root_key: pathId(built.found ?? built.root),
    ledger_id: id,
    arm: assignment.arm,
    shown: lessons.map((lesson) => `${id}:${lesson}`),
    block_chars: built.block.length,
    block_tokens_est: tokens(built.block),
    lessons_shown: lessons.length,
    guardrails_shown: guardrails.length,
    ts: new Date().toISOString(),
  });
}

/** What a session-start call reads from the host's payload. Grok names the session in camel case, the others in snake case. */
interface SessionPayload {
  cwd?: string;
  session_id?: string;
  sessionId?: string;
}

const isSessionPayload = new Ajv({ strict: false }).compile<SessionPayload>({
  type: "object",
  properties: { cwd: { type: "string" }, session_id: { type: "string" }, sessionId: { type: "string" } },
});

function parseSessionPayload(stdin: string | undefined): SessionPayload {
  if (stdin === undefined || stdin.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(stdin);
    return isSessionPayload(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Grok clips a hook's `additionalContext` at this many characters. */
export const GROK_CONTEXT_CHARS = 10_000;

/**
 * How a carrier host names the session and takes the block. Grok reads it
 * from a PostToolUse hook's `additionalContext`; Kimi appends a
 * UserPromptSubmit hook's stdout to the context as it is.
 */
const CARRIERS: Record<
  CarrierHost,
  {
    sessionId: (payload: SessionPayload) => string | undefined;
    block: (
      ctx: LearnContext,
      arm: Arm,
    ) => { block: string; root: string | null; found: string | null; guardrailsCapped: number };
    render: (block: string) => string;
  }
> = {
  grok: {
    sessionId: (payload) => payload.sessionId,
    block: (ctx, arm) => sessionStartWithin(ctx, GROK_CONTEXT_CHARS, arm),
    render: (block) =>
      JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: block } }),
  },
  kimi: {
    sessionId: (payload) => payload.session_id,
    block: (ctx, arm) => sessionStart(ctx, undefined, { arm }),
    render: (block) => block,
  },
};

/**
 * `session-start --host H`: print the block on the session's first carrier
 * call and nothing after it; with `--arm`, clear the mark instead. A payload
 * that names no session prints nothing, because a block that cannot be marked
 * delivered would be repeated on every call. Only the call that builds the
 * block is a span: one that arms, or finds the mark, leaves no row.
 */
function carrierHook(ctx: LearnContext, host: CarrierHost, payload: SessionPayload, arm: boolean): void {
  const carrier = CARRIERS[host];
  const sessionId = carrier.sessionId(payload) ?? "";
  if (sessionId === "") return;
  if (arm) {
    rearm(ctx.config, host, sessionId);
    return;
  }
  if (delivered(ctx.config, host, sessionId)) return;
  span(ctx, "hook.session-start", "hook", (traced) => {
    const assignment = drawArm(traced, host, sessionId);
    const built = carrier.block(traced, assignment.arm);
    const block = built.block.trimEnd();
    const printed = claim(traced.config, host, sessionId) ? block : "";
    if (printed !== "") traced.io.out(carrier.render(printed));
    recordExposure(
      traced,
      printed,
      sessionId,
      blockLedger(traced, built.root),
      null,
      printed === "" ? 0 : built.guardrailsCapped,
    );
    if (printed !== "") recordArm(traced, host, assignment, { ...built, block: printed });
  });
}

function sessionStartHook(args: LearnArgs, ctx: LearnContext): void {
  const payload = parseSessionPayload(ctx.stdin);
  const session = { ...ctx, cwd: payloadCwd(parsePayload(ctx.stdin), ctx.cwd) };
  const host = flag(args, "host");
  if (isCarrierHost(host)) {
    carrierHook(session, host, payload, args.flags.has("arm"));
    return;
  }
  if (host !== undefined) {
    ctx.io.err(`ak learn session-start: --host is ${Object.keys(CARRIERS).join(" or ")}`);
    return;
  }
  span(session, "hook.session-start", "hook", (traced) => {
    const source = flag(args, "source");
    // Codex clips the developer message it builds from this output, so its block is fitted whole.
    const budgetChars = source === "codex" ? codexBudget(traced.env) : 0;
    const hostSessionId = payload.session_id ?? payload.sessionId;
    const assignment = drawArm(traced, source ?? "claude-code", hostSessionId);
    const built = sessionStart(traced, source === "codex" || source === "droid" ? source : undefined, {
      budgetChars,
      arm: assignment.arm,
    });
    if (built.block.trim() !== "") traced.io.out(built.block.trimEnd());
    recordExposure(
      traced,
      built.block,
      hostSessionId,
      blockLedger(traced, built.root),
      built.fit,
      built.guardrailsCapped,
    );
    recordArm(traced, source ?? "claude-code", assignment, built);
  });
}

export const hookArea: LearnArea = {
  summary: "entry points for host hooks; never blocks a session",
  verbs: {
    "session-start": {
      usage:
        "hook session-start [--source codex|droid] [--host grok|kimi [--arm]]  print the merged context block (guardrails, memory, lessons, roster); --source codex|droid: name human-only commands in that host's form (codex: fitted to AK_LEARN_CODEX_CHARS, default 9000, 0 uncapped), --host: once per session, --arm: allow it again; AK_LEARN_HOLDOUT_PERCENT (default 20) of sessions get guardrails and roster only",
      run: (args, ctx) =>
        reported(
          "session-start",
          ctx,
          () => inScope("session-start", ctx),
          () => sessionStartHook(args, ctx),
        ),
    },
    stop: {
      usage: "hook stop [--source codex]    debounced: detach the review pipeline for this project",
      run: (args, ctx) => guarded("stop", ctx, (hook) => stopHook(hook, parsePayload(hook.stdin), args)),
    },
    prompt: {
      usage:
        "hook prompt [--source codex] [--machine-only]  capture a correction from a submitted prompt by fingerprint, never its text: a person's unless --machine-only, a machine's with its class",
      run: promptEntry,
    },
  },
};
