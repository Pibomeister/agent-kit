/**
 * skills/receiving-feedback: the shipped body passes the body-shape check, and stops passing when
 * a part of it is removed.
 *
 * Two layers. The ten required sections and the anti-rationalization table are the validator's
 * own rules, so each removal is run through `runValidation` on a copy of the shipped file and has
 * to come back as a `body.*` error. The parts that are this skill's own (the verdict vocabulary,
 * the table's columns, the stop rule, the template shapes) are not known to the validator, so they
 * are pinned here by `missingParts`. A pin compares text with its whitespace collapsed, so
 * re-wrapping a paragraph does not break one; rewording the rule does, which is the point.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ANTI_RATIONALIZATION_HEADER, SKILL_SECTIONS } from "../src/validation/bodies.ts";
import { runValidation } from "../src/validation/run.ts";
import type { Issue } from "../src/validation/types.ts";
import { makeTree } from "./helpers/tree.ts";

const REPO = join(import.meta.dir, "..");
const SKILL_FILE = "skills/receiving-feedback/SKILL.md";
const TEMPLATES_FILE = "skills/receiving-feedback/references/templates.md";

const read = (file: string): string => readFileSync(join(REPO, file), "utf8").replaceAll("\r\n", "\n");
const SKILL = read(SKILL_FILE);
const TEMPLATES = read(TEMPLATES_FILE);

const CATALOG = `schema_version: 1
package:
  id: ak
  name: agent-kit
  version: 0.1.0
  namespace: "/ak:"
  default_profile: core
skills:
  - id: receiving-feedback
    status: authored
    invocation: M
`;

/** The `body.*` errors the validator's body check raises on `skill` as this skill's canonical body. */
function bodyErrors(skill: string): Issue[] {
  const root = makeTree({ "catalog.yaml": CATALOG, [SKILL_FILE]: skill });
  return runValidation(root, { only: ["body-shapes"] }).issues.filter(
    (issue) => issue.severity === "error" && issue.file === SKILL_FILE && issue.rule.startsWith("body."),
  );
}

/** `text` without the `## heading` section: the heading line through the line before the next `## `. */
function withoutSection(text: string, heading: string): string {
  const lines = text.split("\n");
  const start = lines.indexOf(heading);
  if (start === -1) throw new Error(`no section ${heading}`);
  let end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  if (end === -1) end = lines.length;
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n");
}

/** A part the skill must carry: the file it lives in and the exact text that states it. */
interface Part {
  name: string;
  file: "skill" | "templates";
  text: string;
}

const PARTS: ReadonlyArray<Part> = [
  { name: "the cause is the unit of work", file: "skill", text: "The unit of work is the cause, not the comment." },
  {
    name: "every comment is read before any edit",
    file: "skill",
    text: "Read every comment in the round before editing anything.",
  },
  { name: "the five verdicts", file: "skill", text: "`valid`, `partly valid`, `mistaken`, `unclear` or `stale`" },
  { name: "the other-locations column", file: "skill", text: "the other locations with the same cause" },
  {
    name: "a suggested fix is evidence",
    file: "skill",
    text: "A suggested fix is evidence about the problem, not the change to make.",
  },
  {
    name: "unclear comments are asked about first",
    file: "skill",
    text: "Ask about every `unclear` row, and edit nothing that row could affect until it is answered.",
  },
  { name: "one change per cause", file: "skill", text: "state one change per cause" },
  { name: "the three kinds of change", file: "skill", text: "`restart from base`: the approach is wrong" },
  { name: "pinning tests before a refactor", file: "skill", text: "first add tests that pin current behavior" },
  {
    name: "the cause is fixed everywhere inside the change",
    file: "skill",
    text: "Fix the cause at every location in code this change adds or modifies.",
  },
  {
    name: "locations outside the change are listed, not edited",
    file: "skill",
    text: "The same cause outside it is listed for the human and not edited.",
  },
  { name: "evidence must be able to fail", file: "skill", text: "Gate: a check that cannot fail is not evidence." },
  {
    name: "the re-review only where a reviewer context exists",
    file: "skill",
    text: "Where none exists, say that no re-review happened and go on to step 11.",
  },
  {
    name: "the author's re-read is not a re-review",
    file: "skill",
    text: "Gate: the author's own re-read is never reported as a re-review.",
  },
  { name: "the round record", file: "templates", text: "> Round record: <pull request>, round <n>" },
  {
    name: "one corrective pass, not closed by the author",
    file: "skill",
    text: "Gate: one corrective pass, and the author does not close it.",
  },
  {
    name: "the corrective delta gets one independent check",
    file: "skill",
    text: "hand that delta alone to the reviewer context once",
  },
  {
    name: "an unconfirmed corrective fix is not complete",
    file: "skill",
    text: "is reported `fixed, not independently verified`",
  },
  {
    name: "every valid comment is answered whatever its size",
    file: "skill",
    text: "Every `valid` or `partly valid` comment gets a fix or a reasoned decline, whatever its size.",
  },
  {
    name: "a repeated cause goes to the human",
    file: "skill",
    text: "Gate: a cause repeated from an earlier round is a design decision, not another patch",
  },
  {
    name: "findings are re-checked at the current head",
    file: "skill",
    text: "Re-check each returned finding against the current head",
  },
  {
    name: "one reply per thread",
    file: "skill",
    text: "Draft one reply per thread: cause, change, locations covered and anything left open.",
  },
  { name: "the stop is not zero findings", file: "skill", text: "Zero findings is not the condition." },
  {
    name: "the verdict table template",
    file: "templates",
    text: "| # | Comment | Verdict | Evidence | Cause | Other locations with the same cause |",
  },
  { name: "the change plan template", file: "templates", text: "## Change plan" },
  { name: "the reply templates", file: "templates", text: "## Replies" },
  {
    name: "the declined reply carries evidence and tradeoff",
    file: "templates",
    text: "> Not changing this. Evidence:",
  },
  { name: "isolated is an allowed cause", file: "templates", text: "`isolated` is a real answer." },
];

/** `text` with every run of whitespace collapsed to one space, so a pin survives re-wrapping. */
const flat = (text: string): string => text.replaceAll(/\s+/g, " ");

/** The names of the parts whose text is absent from the file that should carry it. */
function missingParts(skill: string, templates: string): string[] {
  const files = { skill: flat(skill), templates: flat(templates) };
  return PARTS.flatMap((part) => (files[part.file].includes(flat(part.text)) ? [] : [part.name]));
}

describe("receiving-feedback: the validator's required sections", () => {
  test("the shipped body raises no body error", () => {
    expect(bodyErrors(SKILL)).toEqual([]);
  });

  test.each([...SKILL_SECTIONS])("removing %s fails validation as a missing section", (heading) => {
    const issues = bodyErrors(withoutSection(SKILL, heading));
    expect(issues.some((issue) => issue.rule === "body.missing-section" && issue.message.includes(heading))).toBe(true);
  });

  test("removing the anti-rationalization table fails validation", () => {
    const lines = SKILL.split("\n");
    const start = lines.indexOf(ANTI_RATIONALIZATION_HEADER);
    expect(start).toBeGreaterThan(-1);
    let end = start;
    while (end < lines.length && lines[end]?.startsWith("|")) end += 1;
    const withoutTable = [...lines.slice(0, start), ...lines.slice(end)].join("\n");
    expect(bodyErrors(withoutTable).map((issue) => issue.rule)).toContain("body.missing-anti-rationalization-table");
  });

  test("moving a required section out of order fails validation", () => {
    const limits = "## Limits";
    const start = SKILL.indexOf(`\n${limits}\n`);
    expect(start).toBeGreaterThan(-1);
    const moved = SKILL.slice(0, start).replace("\n## Workflow\n", `${SKILL.slice(start)}\n## Workflow\n`);
    expect(bodyErrors(moved).length).toBeGreaterThan(0);
  });
});

describe("receiving-feedback: the parts of the procedure", () => {
  test("the shipped skill and templates carry every part", () => {
    expect(missingParts(SKILL, TEMPLATES)).toEqual([]);
  });

  test("a pin holds when its paragraph is wrapped at a different column", () => {
    const rewrapped = flat(SKILL).replaceAll(" ", "\n");
    expect(missingParts(rewrapped, TEMPLATES)).toEqual([]);
  });

  test("the templates file is the one the body links to", () => {
    expect(SKILL).toContain("(references/templates.md)");
  });
});

/**
 * The same research changed four texts outside the skill. Each rule below is pinned by its words,
 * with whitespace collapsed, in the file that carries it: dropping one changes what a review loop
 * does and no schema would notice.
 */
describe("review response outside the skill: the rules the harness carries", () => {
  const root = join(import.meta.dir, "..");
  const collapsed = (path: string): string => readFileSync(join(root, path), "utf8").replaceAll(/\s+/g, " ");
  const pinned: [string, string, string][] = [
    [
      "apply-findings checks a finding against the current head",
      "protocols/apply-findings/PROTOCOL.md",
      "Check each eligible finding against the current head.",
    ],
    [
      "apply-findings applies a reopened finding",
      "protocols/apply-findings/PROTOCOL.md",
      "A finding the delta pass reopened is applied like any other",
    ],
    [
      "apply-findings escalates only what both cycles reopened",
      "protocols/apply-findings/PROTOCOL.md",
      "A cause other than `isolated` that both cycles reopened is named there as the design question; a cause reopened once is fixed in the second cycle, not escalated.",
    ],
    [
      "apply-findings makes one change per cause inside the change",
      "protocols/apply-findings/PROTOCOL.md",
      "apply it at every location inside code the change under review adds or modifies, and nothing else.",
    ],
    [
      "authorization covers same-cause locations inside the change only",
      "protocols/apply-findings/PROTOCOL.md",
      "A finding's authorization covers those locations and none outside the change.",
    ],
    [
      "the receipt lists the locations edited",
      "protocols/apply-findings/PROTOCOL.md",
      "The receipt lists every location the change edited for that finding's cause, and its checks cover them.",
    ],
    [
      "outside locations are listed without blocking",
      "protocols/apply-findings/PROTOCOL.md",
      "are not edited; listing them does not block the run.",
    ],
    [
      "the earlier cause table is an input",
      "protocols/apply-findings/PROTOCOL.md",
      "The cause table the earlier cycle returned, when this is not the first cycle.",
    ],
    [
      "the pull request description carries the record after the disclosure",
      "skills/super-ship/SKILL.md",
      "written once (after the disclosure where one is required)",
    ],
    [
      "the reviewer packet carries review themes",
      "skills/super-review/references/panel.md",
      "also carries the project's recorded review themes as requirements",
    ],
    [
      "themes pass without the author's verdict",
      "skills/super-review/references/panel.md",
      "without the author's verdict on any of them",
    ],
    ["a theme is never invented", "skills/super-review/references/panel.md", "a theme is never invented"],
    [
      "the stop is resolved findings",
      "references/review-response/REFERENCE.md",
      "The condition is every important finding fixed or declined with a stated reason. It is not zero findings",
    ],
    [
      "the full diff is reviewed once",
      "references/review-response/REFERENCE.md",
      "The full diff is reviewed once. Every later pass reads only the changes made in response",
    ],
    [
      "findings are checked against the current commit",
      "references/review-response/REFERENCE.md",
      "A finding is checked against the current commit before it is acted on.",
    ],
    [
      "a review run escalates on two consecutive cycles",
      "references/review-response/REFERENCE.md",
      "In a review run that is two consecutive cycles reopening the same theme",
    ],
    [
      "human review steps back at the second round",
      "references/review-response/REFERENCE.md",
      "In human review it is the second round on the same cause",
    ],
    [
      "the pre-review record is written once",
      "references/review-response/REFERENCE.md",
      "Written once, before the first review is requested",
    ],
    [
      "a proposed check is never added by the run that noticed",
      "references/review-response/REFERENCE.md",
      "is never added by the run that noticed the repeat",
    ],
    [
      "comment resolution rate is not a measure",
      "references/review-response/REFERENCE.md",
      "Comment resolution rate is not a measure.",
    ],
    [
      "only the theme phrase passes to a reviewer",
      "references/review-response/REFERENCE.md",
      "Only that phrase and its source pass to the reviewer.",
    ],
  ];
  for (const [name, path, text] of pinned) {
    test(name, () => {
      expect(collapsed(path)).toContain(text);
    });
  }

  test("apply-findings no longer escalates a cause at its first repeat", () => {
    const protocol = collapsed("protocols/apply-findings/PROTOCOL.md");
    expect(protocol).not.toContain("is not applied again");
    expect(protocol).not.toContain("a cause repeats an earlier cycle's");
  });
});
