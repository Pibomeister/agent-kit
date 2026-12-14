/**
 * What the runner tells the learning runtime about each judge binding, without secrets
 * (ADR-0019, AK-EFF-09). The runner owns binding selection, account scope and billing policy; this
 * module only carries its declarations into attempt metadata and breaker keys.
 *
 * `AK_LEARN_JUDGE_BINDING` is a JSON object (it describes the primary judge) or an array (one entry
 * per configured judge, primary first, then `AK_LEARN_JUDGE_FALLBACKS` in order). Each entry may set
 * `binding_id`, `account_scope`, `route` (`subscription` or `metered`), `config_revision` and
 * `capability_version`, all strings. Anything else, or text that does not parse, declares nothing:
 * the fields stay unknown and the binding is keyed by its command hash alone. A declaration never
 * adds a binding, never selects one and never changes which command runs.
 */
import { createHash } from "node:crypto";
import type { LearnConfig } from "./config.ts";
import type { BillingRoute, BindingDescriptor } from "./work.ts";

export interface BindingDeclaration {
  binding_id: string | null;
  account_scope: string | null;
  declared_route: BillingRoute;
  config_revision: string | null;
  capability_version: string | null;
}

const NONE: BindingDeclaration = {
  binding_id: null,
  account_scope: null,
  declared_route: "unknown",
  config_revision: null,
  capability_version: null,
};

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" && value.length <= 200 ? value.trim() : null;
}

function declaration(value: unknown): BindingDeclaration {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return NONE;
  const entry = value as Record<string, unknown>;
  const route = entry.route === "subscription" || entry.route === "metered" ? entry.route : "unknown";
  return {
    binding_id: text(entry.binding_id),
    account_scope: text(entry.account_scope),
    declared_route: route,
    config_revision: text(entry.config_revision),
    capability_version: text(entry.capability_version),
  };
}

export function bindingDeclarations(raw: string | undefined): BindingDeclaration[] {
  if (raw === undefined || raw.trim() === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(declaration) : [declaration(parsed)];
  } catch {
    return [];
  }
}

export function commandSha(command: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(command)).digest("hex");
}

/** The descriptor of the judge at `index`. `observed_route` is unknown until an adapter reports the route taken. */
export function bindingDescriptor(
  command: readonly string[],
  index: number,
  declarations: readonly BindingDeclaration[],
): BindingDescriptor {
  const declared = declarations[index] ?? NONE;
  return { command_sha256: commandSha(command), index, ...declared, observed_route: "unknown" };
}

/**
 * The binding-availability breaker key: the command, plus the declared binding and account scope
 * when the runner names them. Two prompts on one binding share it; another binding does not.
 */
export function bindingKey(descriptor: BindingDescriptor): string {
  return `binding:${descriptor.command_sha256}:${descriptor.binding_id ?? "-"}:${descriptor.account_scope ?? "-"}`;
}

/** What invalidates a configuration hold: the command and the declared revision. */
export function configRevision(descriptor: BindingDescriptor): string {
  return `${descriptor.command_sha256}:${descriptor.config_revision ?? "-"}`;
}

/** The descriptors of every configured binding, primary first. */
export function configuredBindings(config: LearnConfig): BindingDescriptor[] {
  return [config.judgeCommand, ...config.judgeFallbackCommands].map((command, index) =>
    bindingDescriptor(command, index, config.judgeBindings),
  );
}
