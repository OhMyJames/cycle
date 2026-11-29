import { describe, expect, test } from "bun:test";
import { OPERATOR_VERBS, validateOperatorAction } from "../src/operator/actions.ts";
import { parseOperatorActions } from "../src/parse/blocks.ts";
import { type RunRecord, RunRecordSchema } from "../src/store.ts";

const run = (key: string, over: Partial<RunRecord> = {}): RunRecord =>
  RunRecordSchema.parse({
    key,
    kind: "dev",
    issueId: 1,
    issueNumber: 1,
    title: "t",
    phase: "dev",
    round: 0,
    worktree: "/w",
    localBranch: null,
    remoteBranch: `auto/${key}`,
    devSessionId: "s1",
    qaSessionId: null,
    replacedSessions: [],
    blockedReason: null,
    resumeFrom: null,
    findings: null,
    startedAt: "2026-11-28T01:00:00.000Z",
    updatedAt: "2026-11-28T01:00:00.000Z",
    dev: {},
    ...over,
  });

const runs = new Map<string, RunRecord>([
  ["CYC-1", run("CYC-1")],
  ["CYC-2", run("CYC-2", { phase: "blocked" })],
  ["CYC-3", run("CYC-3", { phase: "done" })],
  ["CYC-4", run("CYC-4", { devSessionId: null })],
]);
const deps = { run: (k: string) => runs.get(k), maxCriteria: 2 };
const check = (text: string) => {
  const [raw] = parseOperatorActions(text);
  if (raw === undefined) throw new Error("no action");
  return validateOperatorAction(raw, deps);
};
const code = (text: string) => {
  const r = check(text);
  return r.ok ? "ok" : r.code;
};

describe("parsing", () => {
  test("reads zero or more actions in order, with their attributes and body", () => {
    expect(parseOperatorActions("<diagnosis>d</diagnosis>")).toEqual([]);
    const got = parseOperatorActions(
      '<diagnosis>d</diagnosis><action verb="cancel_turn" run="CYC-1"></action>\n<action run="CYC-2" verb="note_dev"> hi \n</action>',
    );
    expect(got).toEqual([
      { verb: "cancel_turn", run: "CYC-1", body: "" },
      { verb: "note_dev", run: "CYC-2", body: "hi" },
    ]);
  });

  test("an action with no verb is read with an undefined verb", () => {
    expect(parseOperatorActions('<action type="retry">CYC-1</action>')[0]?.verb).toBeUndefined();
  });
});

describe("verbs", () => {
  test("only the five verbs exist; none for push, merge, config, columns, labels or deleting", () => {
    expect([...OPERATOR_VERBS]).toEqual([
      "cancel_turn",
      "restart_run",
      "note_dev",
      "edit_criteria",
      "resolve_conflict",
    ]);
    for (const verb of [
      "push",
      "merge",
      "auto_merge",
      "set_config",
      "move_column",
      "add_auto",
      "delete_issue",
      "",
    ])
      expect(code(`<action verb="${verb}" run="CYC-1">x</action>`)).toBe("unknown_verb");
    expect(code('<action run="CYC-1">x</action>')).toBe("unknown_verb");
  });
});

describe("validation", () => {
  test("cancel_turn and restart_run need a run in a live phase", () => {
    expect(check('<action verb="cancel_turn" run="CYC-1"/>'.replace("/>", "></action>")).ok).toBe(
      true,
    );
    expect(code('<action verb="restart_run" run="CYC-1"></action>')).toBe("ok");
    expect(code('<action verb="cancel_turn" run="CYC-2"></action>')).toBe("bad_state");
    expect(code('<action verb="restart_run" run="CYC-3"></action>')).toBe("bad_state");
    expect(code('<action verb="cancel_turn" run="CYC-9"></action>')).toBe("unknown_run");
    expect(code('<action verb="cancel_turn"></action>')).toBe("missing_run");
  });

  test("note_dev and resolve_conflict need text and a Dev session", () => {
    expect(check('<action verb="note_dev" run="CYC-1">look at x</action>')).toEqual({
      ok: true,
      action: { verb: "note_dev", run: "CYC-1", text: "look at x" },
    });
    expect(code('<action verb="note_dev" run="CYC-1"></action>')).toBe("missing_text");
    expect(code('<action verb="resolve_conflict" run="CYC-4">x</action>')).toBe("no_dev_session");
    expect(code('<action verb="resolve_conflict" run="CYC-3">x</action>')).toBe("bad_state");
    expect(code('<action verb="resolve_conflict" run="CYC-1">rebase</action>')).toBe("ok");
  });

  test("edit_criteria must still pass the criteria preflight", () => {
    const edit = (body: string) =>
      code(`<action verb="edit_criteria" run="CYC-1">${body}</action>`);
    expect(edit("1. 行为正确。验证：`bun test ./a/b.test.ts`")).toBe("ok");
    expect(edit("1. 行为正确。")).toBe("bad_criteria");
    expect(edit("1. 行为。验证：`rm -rf /`")).toBe("bad_criteria");
    expect(edit("no list at all")).toBe("bad_criteria");
    expect(edit("1. a 验证：`bun test x`\n2. b 验证：`bun test y`\n3. c 验证：`bun test z`")).toBe(
      "bad_criteria",
    );
  });
});
