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
import Ajv from "ajv";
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

interface DeclaredEntry {
  binding_id?: string;
  account_scope?: string;
  route?: "subscription" | "metered";
  config_revision?: string;
  capability_version?: string;
}

const field = { type: "string", minLength: 1, maxLength: 200 } as const;
const entrySchema = {
  type: "object",
  properties: {
    binding_id: field,
    account_scope: field,
    route: { enum: ["subscription", "metered"] },
    config_revision: field,
    capability_version: field,
  },
} as const;
const ajv = new Ajv({ strict: false });
const isEntry = ajv.compile<DeclaredEntry>(entrySchema);
const isList = ajv.compile<unknown[]>({ type: "array" });

/** One schema-checked entry. */
function declaration(value: DeclaredEntry): BindingDeclaration {
  return {
    binding_id: value.binding_id ?? null,
    account_scope: value.account_scope ?? null,
    declared_route: value.route ?? "unknown",
    config_revision: value.config_revision ?? null,
    capability_version: value.capability_version ?? null,
  };
}

export function bindingDeclarations(raw: string | undefined): BindingDeclaration[] {
  if (raw === undefined || raw.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  // An entry that does not match the schema declares nothing.
  const entries = isList(parsed) ? parsed : [parsed];
  return entries.map((entry) => (isEntry(entry) ? declaration(entry) : NONE));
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
