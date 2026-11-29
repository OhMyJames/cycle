import { expect, test } from "bun:test";
import { readOnlyMode } from "../src/ports/sessions.ts";
import {
  operatorBrief,
  parseOperatorReply,
  parseOperatorUnreadable,
} from "../src/prompts/index.ts";
import { loadRoles } from "../src/roles.ts";
import { computeStats } from "../src/stats.ts";

const OPERATOR = loadRoles().operator.instructions;

test("the operator role is read-only like research (CYC-486)", () => {
  expect(readOnlyMode("operator", "claude")).toBe(readOnlyMode("research", "claude") ?? "");
  expect(readOnlyMode("operator", "claude")).toBe("default");
});

test("stats counts operator_woken events as operatorWakes", () => {
  const ev = (kind: string) => ({ ts: "2026-01-01T00:00:00Z", run: "CYC-1", kind });
  expect(computeStats([]).operatorWakes).toBe(0);
  expect(
    computeStats([ev("operator_woken"), ev("operator_woken"), ev("operator_inspected")])
      .operatorWakes,
  ).toBe(2);
});

test("the reply parser takes the last diagnosis and flags any action", () => {
  expect(parseOperatorReply("x <diagnosis>old</diagnosis> <diagnosis> new </diagnosis>")).toEqual({
    diagnosis: "new",
    actionIgnored: false,
  });
  expect(parseOperatorReply('<diagnosis>d</diagnosis><action type="retry">CYC-1</action>')).toEqual(
    {
      diagnosis: "d",
      actionIgnored: true,
    },
  );
  expect(parseOperatorReply("<diagnosis> </diagnosis>").diagnosis).toBeNull();
  expect(parseOperatorReply("no blocks")).toEqual({ diagnosis: null, actionIgnored: false });
});

test("the briefs name the wake reason; an inspection carries the stats summary", () => {
  const bounds = {
    exportDir: "/state/operator-export",
    readRoots: ["/repo", "/state/operator-export"],
  };
  const stuck = operatorBrief(
    OPERATOR,
    { reason: "stuck", key: "CYC-9", detail: "no heartbeat" },
    bounds,
  );
  // The operator Role Profile's instructions come first (cloud/loop/roles/operator.md).
  expect(stuck.startsWith(OPERATOR)).toBe(true);
  expect(stuck).toContain("READ-ONLY");
  expect(stuck).toContain("CYC-9");
  expect(stuck).toContain("/state/operator-export");
  const inspect = operatorBrief(
    OPERATOR,
    { reason: "inspect", sinceMinutes: 60, stats: computeStats([]) },
    bounds,
  );
  expect(inspect).toContain("scheduled inspection");
  expect(inspect).toContain("rework rate");
  expect(
    operatorBrief(OPERATOR, { reason: "blocked", keys: ["CYC-1", "CYC-2", "CYC-3"] }, bounds),
  ).toContain("CYC-1, CYC-2, CYC-3");
});

test("the brief describes the five verbs and the action format, and no longer says actions are ignored (CYC-487)", () => {
  const brief = operatorBrief(
    OPERATOR,
    { reason: "stuck", key: "CYC-9", detail: "x" },
    { exportDir: "/e", readRoots: ["/e"] },
  );
  for (const verb of [
    "cancel_turn",
    "restart_run",
    "note_dev",
    "edit_criteria",
    "resolve_conflict",
  ])
    expect(brief).toContain(verb);
  expect(brief).toContain('<action verb="VERB" run="KEY">body</action>');
  expect(brief).toContain("After the closing </diagnosis>");
  expect(brief).not.toContain("ignores them");
  expect(brief).not.toContain("you cannot act");
});

test("the unreadable parser takes the last non-empty block, else null", () => {
  expect(parseOperatorUnreadable("<unreadable>a</unreadable> <unreadable> b </unreadable>")).toBe(
    "b",
  );
  expect(parseOperatorUnreadable("<unreadable> </unreadable>")).toBeNull();
  expect(parseOperatorUnreadable("<diagnosis>d</diagnosis>")).toBeNull();
});

test("the brief tells the operator how to report an unreadable export", () => {
  const brief = operatorBrief(
    OPERATOR,
    { reason: "stuck", key: "CYC-9", detail: "x" },
    { exportDir: "/s/operator-export", readRoots: ["/s/operator-export"] },
  );
  expect(brief).toContain("<unreadable>");
  expect(brief).toContain("no cd");
});
