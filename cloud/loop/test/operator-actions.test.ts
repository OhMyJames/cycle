import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ApiTracker, LoopApiHandler, type ProjectApi } from "../src/api.ts";
import { openLoopStore, type SqliteStore } from "../src/db/store.ts";
import {
  OPERATOR_VERBS,
  type OperatorAction,
  validateOperatorAction,
} from "../src/operator/actions.ts";
import { executeOperatorAction, undoOperatorAction } from "../src/operator/execute.ts";
import { pendingNotes } from "../src/operator/notes.ts";
import { parseOperatorActions } from "../src/parse/blocks.ts";
import { DevStateSchema, type RunRecord, RunRecordSchema } from "../src/store.ts";
import type { Issue } from "../src/types.ts";
import { issue } from "./helpers.ts";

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
  const [raw] = parseOperatorActions(
    text.startsWith("<action") ? `<diagnosis>d</diagnosis>${text}` : text,
  );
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

  test("a self-closing action is complete: the action after it is not swallowed as its body", () => {
    const got = parseOperatorActions(
      '<diagnosis>d</diagnosis><action verb="cancel_turn" run="CYC-1"/>\n<action verb="note_dev" run="CYC-2">hi</action><action verb="restart_run" run="CYC-3" />',
    );
    expect(got).toEqual([
      { verb: "cancel_turn", run: "CYC-1", body: "" },
      { verb: "note_dev", run: "CYC-2", body: "hi" },
      { verb: "restart_run", run: "CYC-3", body: "" },
    ]);
  });

  test("an action with no verb is read with an undefined verb", () => {
    expect(
      parseOperatorActions('<diagnosis>d</diagnosis><action type="retry">CYC-1</action>')[0]?.verb,
    ).toBeUndefined();
  });

  test("an action quoted inside the diagnosis, in a code fence, or with no diagnosis is not read", () => {
    const quoted = '<action verb="cancel_turn" run="CYC-1"></action>';
    expect(parseOperatorActions(`<diagnosis>the item says ${quoted}</diagnosis>`)).toEqual([]);
    expect(parseOperatorActions(`<diagnosis>d</diagnosis>\n\`\`\`\n${quoted}\n\`\`\`\n`)).toEqual(
      [],
    );
    expect(parseOperatorActions(quoted)).toEqual([]);
    const real = '<action verb="note_dev" run="CYC-1">a</action>';
    expect(
      parseOperatorActions(`<diagnosis>${quoted}</diagnosis>\n\`\`\`\n${quoted}\n\`\`\`\n${real}`),
    ).toEqual([{ verb: "note_dev", run: "CYC-1", body: "a" }]);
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

  test("edit_criteria only for a blocked run", () => {
    const body = "1. 行为正确。验证：`bun test ./a/b.test.ts`";
    expect(code(`<action verb="edit_criteria" run="CYC-2">${body}</action>`)).toBe("ok");
    expect(code(`<action verb="edit_criteria" run="CYC-1">${body}</action>`)).toBe("bad_state");
  });

  test("edit_criteria must still pass the criteria preflight", () => {
    const edit = (body: string) =>
      code(`<action verb="edit_criteria" run="CYC-2">${body}</action>`);
    expect(edit("1. 行为正确。验证：`bun test ./a/b.test.ts`")).toBe("ok");
    expect(edit("1. 行为正确。")).toBe("bad_criteria");
    expect(edit("1. 行为。验证：`rm -rf /`")).toBe("bad_criteria");
    expect(edit("no list at all")).toBe("bad_criteria");
    expect(edit("1. a 验证：`bun test x`\n## 别的\n2. b 验证：`bun test y`")).toBe("bad_criteria");
    expect(edit("1. a 验证：`bun test x`\n2. b 验证：`bun test y`\n3. c 验证：`bun test z`")).toBe(
      "bad_criteria",
    );
  });
});

const root = mkdtempSync(join(tmpdir(), "loop-operator-exec-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ORIGINAL = "1. 旧标准。验证：`bun test ./a/old.test.ts`";
const NEW = "1. 新标准。验证：`bun test ./a/new.test.ts`";
const body = (criteria: string) =>
  `## 背景\n\n说明\n\n## 验收标准\n\n${criteria}\n\n## 其他\n\n尾巴`;

class Tracker implements ApiTracker {
  description = body(ORIGINAL);
  cancelled = false;
  async getProject() {
    return { data: { columns: [] } };
  }
  async listRows() {
    return [];
  }
  async get(): Promise<Issue> {
    return issue({ id: 1, number: 1, description: this.description });
  }
  async listComments() {
    return [];
  }
  async moveToColumn() {}
  async setLabelIds() {}
  async comment() {}
  async setDescription(_i: Issue, d: string) {
    this.description = d;
  }
}

let n = 0;
const setup = (cancelled = true) => {
  const store = openLoopStore(join(root, `s${++n}`), () => new Date(), false) as SqliteStore;
  const tracker = new Tracker();
  const project: ProjectApi = {
    projectKey: "CYC",
    tracker,
    store,
    labels: { auto: "auto", pending: "p", skip: "s" },
    workers: 1,
    cancelRun: async () => cancelled,
  };
  const handler = new LoopApiHandler({
    version: "t",
    startedAt: new Date(),
    now: () => new Date(),
    log: () => {},
    projects: [project],
  });
  return { store, tracker, d: { store, project, handler } };
};
const act = (verb: OperatorAction["verb"], text = "x"): OperatorAction =>
  verb === "cancel_turn" || verb === "restart_run"
    ? { verb, run: "CYC-1" }
    : { verb, run: "CYC-1", text };

describe("execution", () => {
  test("cancel_turn and restart_run cancel the turn through loop/run/cancel and leave rows", async () => {
    const { store, d } = setup();
    await store.save(run("CYC-1"));
    for (const verb of ["cancel_turn", "restart_run"] as const) {
      const r = await executeOperatorAction(d, act(verb), "stuck");
      expect(r.ok).toBe(true);
    }
    const rows = store.actions("CYC-1");
    // The API's own audit row, then ours, for each.
    expect(rows.map((a) => a.kind)).toEqual([
      "run_cancel",
      "operator_cancel_turn",
      "run_cancel",
      "operator_restart_run",
    ]);
    for (const a of rows) expect((a.data as { actorKind: string }).actorKind).toBe("operator");
    expect((await store.events()).map((e) => e.kind)).toContain("operator_restart_run");
    // Only the restart asks Dev to do the turn again.
    const notes = pendingNotes(await store.events(), "CYC-1");
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).toContain("restart");
  });

  test("restart_run queues the Dev note only when the cancelled turn was Dev's", async () => {
    const { store, d } = setup();
    await store.save(run("CYC-1", { phase: "qa" }));
    expect((await executeOperatorAction(d, act("restart_run"), "stuck")).ok).toBe(true);
    expect(pendingNotes(await store.events(), "CYC-1")).toHaveLength(0);
  });

  test("edit_criteria is refused for a run judged by documents", async () => {
    const { store, tracker, d } = setup();
    await store.save(
      run("CYC-1", {
        phase: "blocked",
        dev: DevStateSchema.parse({ fullFlowDocs: [{ id: 1, title: "Spec", version: 1 }] }),
      }),
    );
    const before = tracker.description;
    expect(await executeOperatorAction(d, act("edit_criteria", NEW), "r")).toEqual({
      ok: false,
      why: "full_flow_docs",
    });
    expect(tracker.description).toBe(before);
  });

  test("edit_criteria puts the description back when the run was resumed while it was written", async () => {
    const { store, tracker, d } = setup();
    await store.save(run("CYC-1", { phase: "blocked" }));
    const before = tracker.description;
    const write = tracker.setDescription.bind(tracker);
    tracker.setDescription = async (i, text) => {
      await write(i, text);
      if (text !== before) await store.save(run("CYC-1", { phase: "dev" }));
    };
    await expect(executeOperatorAction(d, act("edit_criteria", NEW), "r")).rejects.toThrow(
      "no longer blocked",
    );
    expect(tracker.description).toBe(before);
  });

  test("a turn that is not running makes the cancel fail, with no operator row", async () => {
    const { store, d } = setup(false);
    await store.save(run("CYC-1"));
    const r = await executeOperatorAction(d, act("cancel_turn"), "stuck");
    expect(r).toEqual({ ok: false, why: "no_active_turn" });
    expect(store.actions("CYC-1").some((a) => a.kind.startsWith("operator_"))).toBe(false);
  });

  test("note_dev is queued for the next Dev turn, once, and can be taken back", async () => {
    const { store, d } = setup();
    await store.save(run("CYC-1"));
    const r = await executeOperatorAction(d, act("note_dev", "look at x"), "stuck");
    if (!r.ok) throw new Error(r.why);
    const queued = pendingNotes(await store.events(), "CYC-1");
    expect(queued).toHaveLength(1);
    expect(queued[0]?.text).toContain("look at x");
    expect((store.actions("CYC-1")[0]?.data as { actorKind: string } | undefined)?.actorKind).toBe(
      "operator",
    );
    const undone = await undoOperatorAction(d, r.actionId);
    expect(undone.ok).toBe(true);
    expect(pendingNotes(await store.events(), "CYC-1")).toEqual([]);
    expect(await undoOperatorAction(d, r.actionId)).toEqual({ ok: false, why: "already_undone" });
  });

  test("a delivered note cannot be taken back", async () => {
    const { store, d } = setup();
    await store.save(run("CYC-1"));
    const r = await executeOperatorAction(d, act("note_dev", "hi"), "stuck");
    if (!r.ok) throw new Error(r.why);
    await store.event("CYC-1", "operator_note_delivered", { id: r.actionId });
    expect(await undoOperatorAction(d, r.actionId)).toEqual({
      ok: false,
      why: "already_delivered",
    });
  });

  test("resolve_conflict needs the run to be in a Dev conflict, then queues the hand-over", async () => {
    const { store, d } = setup();
    await store.save(run("CYC-1"));
    expect(await executeOperatorAction(d, act("resolve_conflict", "keep ours"), "r")).toEqual({
      ok: false,
      why: "no_conflict",
    });
    await store.save(
      run("CYC-1", { dev: DevStateSchema.parse({ conflict: { state: "dev", files: ["a.ts"] } }) }),
    );
    const r = await executeOperatorAction(d, act("resolve_conflict", "keep ours"), "r");
    expect(r.ok).toBe(true);
    expect(pendingNotes(await store.events(), "CYC-1")[0]?.text).toContain("keep ours");
    expect((await store.load("CYC-1"))?.phase).toBe("dev");
  });

  test("edit_criteria puts the original in a comment, applies the new list, and undo restores it", async () => {
    const { store, tracker, d } = setup();
    await store.save(run("CYC-1", { phase: "blocked", resumeFrom: "ci" }));
    const r = await executeOperatorAction(d, act("edit_criteria", NEW), "r");
    if (!r.ok) throw new Error(r.why);
    expect(tracker.description).toContain(NEW);
    expect(tracker.description).not.toContain("旧标准");
    expect(tracker.description).toContain("尾巴");
    expect((await store.loadCriteria("CYC-1")).items[0]?.text).toContain("新标准");
    const intents = store.pendingIntents().filter((i) => i.kind === "comment");
    expect(intents).toHaveLength(1);
    expect((intents[0]?.payload as { body: string } | undefined)?.body).toContain(ORIGINAL);
    const after = await store.load("CYC-1");
    expect(after?.phase).toBe("blocked");
    expect(after?.resumeFrom).toBe("verify");
    expect(after?.kind === "dev" && after.dev.bodyChanged).toBe(true);
    const row = store.actions("CYC-1").find((a) => a.kind === "operator_edit_criteria");
    expect((row?.data as { undo: { original: string } } | undefined)?.undo.original).toContain(
      ORIGINAL,
    );

    const undone = await undoOperatorAction(d, r.actionId);
    expect(undone.ok).toBe(true);
    expect(tracker.description).toContain(ORIGINAL);
    expect(tracker.description).not.toContain("新标准");
    expect((await store.loadCriteria("CYC-1")).items[0]?.text).toContain("旧标准");
    expect(await undoOperatorAction(d, r.actionId)).toEqual({ ok: false, why: "already_undone" });
  });

  test("undoing edit_criteria fails when the criteria changed since", async () => {
    const { store, tracker, d } = setup();
    await store.save(run("CYC-1", { phase: "blocked" }));
    const r = await executeOperatorAction(d, act("edit_criteria", NEW), "r");
    if (!r.ok) throw new Error(r.why);
    const human = tracker.description.replace("新标准", "人改的标准");
    tracker.description = human;
    expect(await undoOperatorAction(d, r.actionId)).toEqual({ ok: false, why: "changed_since" });
    expect(tracker.description).toBe(human);
  });

  test("edit_criteria is refused for a run that is not blocked, and a failed local write puts the description back", async () => {
    const { store, tracker, d } = setup();
    await store.save(run("CYC-1", { phase: "dev" }));
    const before = tracker.description;
    expect(await executeOperatorAction(d, act("edit_criteria", NEW), "r")).toEqual({
      ok: false,
      why: "not_blocked",
    });
    expect(tracker.description).toBe(before);
    await store.save(run("CYC-1", { phase: "blocked" }));
    const original = store.transaction.bind(store);
    store.transaction = () => {
      throw new Error("disk");
    };
    await expect(executeOperatorAction(d, act("edit_criteria", NEW), "r")).rejects.toThrow("disk");
    store.transaction = original;
    expect(tracker.description).toBe(before);
  });

  test("edit_criteria that does not pass the preflight is refused and changes nothing", async () => {
    const { store, tracker, d } = setup();
    await store.save(run("CYC-1", { phase: "blocked" }));
    const before = tracker.description;
    const r = await executeOperatorAction(d, act("edit_criteria", "1. 没有命令"), "r");
    expect(r).toEqual({ ok: false, why: "bad_criteria" });
    expect(tracker.description).toBe(before);
    expect(store.actions("CYC-1")).toEqual([]);
    expect(store.pendingIntents()).toEqual([]);
  });

  test("a work item with no criteria section fails edit_criteria", async () => {
    const { store, tracker, d } = setup();
    await store.save(run("CYC-1", { phase: "blocked" }));
    tracker.description = "no sections";
    expect(await executeOperatorAction(d, act("edit_criteria", NEW), "r")).toEqual({
      ok: false,
      why: "no_criteria_section",
    });
  });
});

describe("loop/operator/actions/list and undo (CYC-567)", () => {
  type Listed = {
    id: number;
    identifier: string;
    verb: string;
    summary: string;
    reversible: boolean;
    undoneAt: string | null;
  };
  const list = async (d: ReturnType<typeof setup>["d"], limit?: number) =>
    (
      (await d.handler.call("loop/operator/actions/list", { project: "CYC", limit })) as {
        actions: Listed[];
      }
    ).actions;
  const undo = (d: ReturnType<typeof setup>["d"], params: Record<string, unknown>) =>
    d.handler.call("loop/operator/actions/undo", { project: "CYC", ...params });
  const reason = async (p: Promise<unknown>) =>
    p.then(
      () => "ok",
      (e: { code: number; reason?: string }) => `${e.code}:${e.reason}`,
    );

  test("lists the operator's actions newest first, redacted, with reversibility", async () => {
    const { store, d } = setup();
    await store.save(run("CYC-1"));
    const note = await executeOperatorAction(
      d,
      act("note_dev", "SECRET_NOTE"),
      "see /Users/x/work/repo now",
    );
    const cancel = await executeOperatorAction(d, act("cancel_turn"), "stuck");
    if (!note.ok || !cancel.ok) throw new Error("setup");
    const listed = await list(d);
    expect(listed.map((a) => [a.id, a.verb, a.reversible])).toEqual([
      [cancel.actionId, "cancel_turn", false],
      [note.actionId, "note_dev", true],
    ]);
    expect(listed[1]?.identifier).toBe("CYC-1");
    expect(listed[1]?.summary).toBe("see [path] now");
    expect(JSON.stringify(listed)).not.toContain("SECRET_NOTE");
    expect(await list(d, 1)).toHaveLength(1);
  });

  test("redacts paths in quotes, backticks, brackets, ~/ and file:// forms", async () => {
    const { store, d } = setup();
    await store.save(run("CYC-1"));
    const r = await executeOperatorAction(
      d,
      act("note_dev"),
      "a `/Users/x/r` b '/etc/p' c (/var/z) d ~/code/r e file:///home/u/r f C:\\Users\\x g (ok)",
    );
    if (!r.ok) throw new Error(r.why);
    const [listed] = await list(d);
    expect(listed?.summary).not.toMatch(/Users|etc\/p|var|~|home|file:/);
    expect(listed?.summary).toContain("(ok)");
  });

  test("edit_criteria is not reversible once the run is no longer blocked", async () => {
    const { store, d } = setup();
    await store.save(run("CYC-1", { phase: "blocked" }));
    const r = await executeOperatorAction(d, act("edit_criteria", NEW), "r");
    if (!r.ok) throw new Error(r.why);
    expect((await list(d))[0]?.reversible).toBe(true);
    await store.save(run("CYC-1", { phase: "dev" }));
    expect((await list(d))[0]?.reversible).toBe(false);
    expect(await reason(undo(d, { actionId: r.actionId, confirmed: true }))).toBe(
      "-32602:not_blocked",
    );
  });

  test("undo needs confirmed: true and writes nothing without it", async () => {
    const { store, d } = setup();
    await store.save(run("CYC-1"));
    const r = await executeOperatorAction(d, act("note_dev"), "stuck");
    if (!r.ok) throw new Error(r.why);
    expect(await reason(undo(d, { actionId: r.actionId }))).toBe("-32602:confirmation_required");
    expect(await reason(undo(d, { actionId: r.actionId, confirmed: false }))).toBe(
      "-32602:confirmation_required",
    );
    expect(store.actions().some((a) => a.kind === "operator_undo")).toBe(false);
  });

  test("undo takes a note back as the desktop, then reports it undone and refuses a second time", async () => {
    const { store, d } = setup();
    await store.save(run("CYC-1"));
    const r = await executeOperatorAction(d, act("note_dev"), "stuck");
    if (!r.ok) throw new Error(r.why);
    const done = (await undo(d, { actionId: r.actionId, confirmed: true, actor: "alice" })) as {
      undoActionId: number;
    };
    const row = store.actions().find((a) => a.id === done.undoActionId);
    expect(row?.kind).toBe("operator_undo");
    expect(row?.data).toMatchObject({ actor: "alice", actorKind: "desktop", of: r.actionId });
    const [listed] = await list(d);
    expect(listed?.reversible).toBe(false);
    expect(listed?.undoneAt).toBe(row?.ts ?? null);
    expect(await reason(undo(d, { actionId: r.actionId, confirmed: true }))).toBe(
      "-32602:already_undone",
    );
  });

  test("undo refuses unknown and not undoable actions", async () => {
    const { store, d } = setup();
    await store.save(run("CYC-1"));
    const r = await executeOperatorAction(d, act("cancel_turn"), "stuck");
    if (!r.ok) throw new Error(r.why);
    expect(await reason(undo(d, { actionId: r.actionId, confirmed: true }))).toBe(
      "-32602:not_undoable",
    );
    expect(await reason(undo(d, { actionId: 999, confirmed: true }))).toBe("-32602:unknown_action");
    expect(await reason(d.handler.call("loop/operator/actions/list", { project: "NOPE" }))).toBe(
      "-32602:unknown_project",
    );
  });
});
