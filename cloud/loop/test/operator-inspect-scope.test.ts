import { describe, expect, test } from "bun:test";
import { OPERATOR_OUTPUT, operatorBrief } from "../src/prompts/index.ts";
import { loadRoles } from "../src/roles.ts";
import { computeStats } from "../src/stats.ts";

const OPERATOR = loadRoles().operator.instructions;
const BOUNDS = {
  exportDir: "/state/operator-export",
  readRoots: ["/repo", "/state/operator-export"],
};

describe("operator prompt scope and parallel commands", () => {
  test("OPERATOR_OUTPUT allows parallel read-only commands while keeping each command simple", () => {
    expect(OPERATOR_OUTPUT).not.toContain("run one command at a time");
    expect(OPERATOR_OUTPUT).toContain("single simple command");
    expect(OPERATOR_OUTPUT).toContain("no cd, no &&, no pipes, no globs");
    expect(OPERATOR_OUTPUT).toMatch(/parallel/i);
  });

  test("inspect brief scopes the operator to incremental changes since the last wake", () => {
    const brief = operatorBrief(
      OPERATOR,
      { reason: "inspect", sinceMinutes: 60, stats: computeStats([]) },
      BOUNDS,
    );
    expect(brief).not.toContain("run one command at a time");
    expect(brief).toMatch(/parallel/i);
    expect(brief).toContain("changes since the last");
    expect(brief).toMatch(/already[- ]reported/i);
    expect(brief).toContain("do not re-investigate");
    expect(brief).toContain("old branches");
    expect(brief).toContain("old commits");
  });

  test("stuck and blocked briefs keep their wake wording unchanged and omit inspect-only scope rules", () => {
    const stuck = operatorBrief(
      OPERATOR,
      { reason: "stuck", key: "CYC-9", detail: "no heartbeat" },
      BOUNDS,
    );
    expect(stuck).toContain(
      "The Loop's state was exported just now as JSON, in /state/operator-export: board.json, runs.json, notices.json, and events/<key>.json for each run involved. Read it first.",
    );
    expect(stuck).toContain(
      "You were woken because CYC-9 was reported stuck by the supervisor:\nno heartbeat\nDiagnose why it is stuck.",
    );
    expect(stuck).not.toContain("already-reported");
    expect(stuck).not.toContain("old branches");

    const blocked = operatorBrief(
      OPERATOR,
      { reason: "blocked", keys: ["CYC-1", "CYC-2"] },
      BOUNDS,
    );
    expect(blocked).toContain(
      "The Loop's state was exported just now as JSON, in /state/operator-export: board.json, runs.json, notices.json, and events/<key>.json for each run involved. Read it first.",
    );
    expect(blocked).toContain(
      "You were woken because 2 work items are Blocked: CYC-1, CYC-2.\nDiagnose why they are blocked and whether they share a cause.",
    );
    expect(blocked).not.toContain("already-reported");
    expect(blocked).not.toContain("old branches");
  });
});
