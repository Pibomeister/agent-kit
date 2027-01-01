/**
 * Issue #226: four skill bodies sat exactly at the 300-line cap (`AUTHORING.md` §1), so the clause
 * naming kb.read-only and kb.in-repo-missing was widened onto one long line instead of wrapped.
 * Each of the four now moves one passage behind a `references/` file, the cap's intended remedy, and
 * the coverage-limit sentence wraps at the file's normal width. The wording itself stays pinned by
 * `tests/kb-in-repo-text.test.ts` and `tests/kb-coverage-limit.test.ts`; this file pins the shape.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

const REPO = join(import.meta.dir, "..");

/** The widest line the four bodies wrap their prose at. */
const WIDTH = 100;
const CAP = 300;

function lines(path: string): string[] {
  return readFileSync(join(REPO, path), "utf8").replaceAll("\r\n", "\n").split("\n");
}

function flat(path: string): string {
  return lines(path).join(" ").replaceAll("`", "").replaceAll(/\s+/g, " ");
}

/** Each skill, the reference its moved passage now lives in, and a phrase from that passage. */
const MOVES = [
  {
    skill: "super-bound",
    reference: "skills/super-bound/references/publication.md",
    link: "references/publication.md",
    phrase: "the knowledgebase record identity and the published artifact's hash",
  },
  {
    skill: "super-build",
    reference: "skills/super-build/references/gate-run.md",
    link: "references/gate-run.md",
    phrase: "the gate does not tell an earlier task's unclosed run from this one",
  },
  {
    skill: "super-review",
    reference: "skills/super-review/references/panel.md",
    link: "references/panel.md",
    phrase: "rule-or-cause plus location-or-symbol plus evidence, never the line number",
  },
  {
    skill: "super-ship",
    reference: "skills/super-ship/references/ship-evidence.md",
    link: "references/ship-evidence.md",
    phrase: "which remote effects were performed, the idempotency key each carried",
  },
] as const;

describe.each(MOVES)("$skill", ({ skill, reference, link, phrase }) => {
  const body = `skills/${skill}/SKILL.md`;

  test("stays under the line cap with room to spare", () => {
    expect(lines(body).length).toBeLessThan(CAP);
  });

  test("wraps the coverage-limit sentence at the file's normal width", () => {
    const all = lines(body);
    const start = all.findIndex((line) => line.includes("knowledgebase coverage limit —"));
    const end = all.findIndex((line, i) => i >= start && line.includes("only exit 1 stops"));
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const wide = all.slice(start, end + 1).filter((line) => line.length > WIDTH);
    expect(wide).toEqual([]);
  });

  test("moves its passage behind a reference and links it", () => {
    expect(flat(body)).not.toContain(phrase);
    expect(flat(reference)).toContain(phrase);
    expect(lines(body).join("\n")).toContain(link);
  });
});
