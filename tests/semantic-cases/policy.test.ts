import { describe, expect, test } from "bun:test";

import { admitProperty, asContract, generateFamily, recordShadow } from "../../src/semantic-cases/family.ts";
import { BIN_HOLD } from "../../src/semantic-cases/tables.ts";
import { artifactHash } from "../../src/util/hash.ts";
import type { JsonObject } from "../../src/lifecycle/behavior-policy.ts";

interface TicketDoc extends JsonObject {
  schema: string;
  schema_version: number;
  id: string;
  status: string;
  title: string;
  type: string;
  acceptance_criteria: { id: string; text: string }[];
  stop_conditions: string[];
  approvals: { role: string; artifact_hash: string }[];
}

const ticket: TicketDoc = {
  schema: "ticket",
  schema_version: 1,
  id: "semver-ticket",
  status: "approved",
  title: "Refuse locked south",
  type: "implementation",
  acceptance_criteria: [{ id: "AC-1", text: "Locked south refuses a transfer." }],
  stop_conditions: ["locked south is refused"],
  approvals: [],
};

function withApproval(doc: TicketDoc): TicketDoc {
  const hash = artifactHash(doc);
  return { ...doc, approvals: [{ role: "human", artifact_hash: hash }] };
}

describe("intent and shadow", () => {
  test("accepted intent resolves; proposed, link-only, and unresolved do not", () => {
    const approved = withApproval(ticket);
    const lookup = (id: string) => (id === approved.id ? { schema: "ticket", id, doc: approved } : undefined);
    const accepted = asContract({
      schema: "behavior-contract",
      id: "bin-hold",
      requirements: [
        {
          id: "req-lock",
          statement: "Locked south refuses a transfer.",
          intent: "accepted",
          sources: [{ kind: "ticket", ref: approved.id, hash: artifactHash(approved) }],
        },
      ],
      properties: [{ id: "locked-bin-transfer", requirement_ids: ["req-lock"] }],
    });
    expect(admitProperty(accepted, lookup).admitted).toBe(true);

    const proposedProperty = asContract({
      ...accepted,
      requirements: [
        {
          id: "req-lock",
          statement: "Locked south refuses a transfer.",
          intent: "proposed",
          sources: [{ kind: "ticket", ref: approved.id, hash: artifactHash(approved) }],
        },
      ],
    });
    expect(admitProperty(proposedProperty, lookup).admitted).toBe(false);

    const linkOnly = asContract({
      ...accepted,
      requirements: [
        {
          id: "req-lock",
          statement: "Locked south refuses a transfer.",
          intent: "accepted",
          sources: [{ kind: "ticket", ref: "https://example.invalid/pr/1" }],
        },
      ],
    });
    expect(admitProperty(linkOnly, lookup).admitted).toBe(false);
  });

  test("shadow records without changing a gate; off records nothing", () => {
    const family = generateFamily(BIN_HOLD);
    expect(recordShadow("off", family)).toEqual({ recorded: false, gateChanged: false, mode: "off", cells: [] });
    const shadow = recordShadow("shadow", family);
    expect(shadow.recorded).toBe(true);
    expect(shadow.gateChanged).toBe(false);
    expect(shadow.cells).toEqual(family);
    const on = recordShadow("on", family);
    expect(on.gateChanged).toBe(false);
    expect(on.recorded).toBe(true);
  });
});
