import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LoopApiRunsListResultSchema,
  LoopBoardSchema,
  LoopNoticesListResultSchema,
  LoopOperatorActionsListResultSchema,
  LoopProjectsListResultSchema,
  LoopRunCancelResultSchema,
  LoopRunDetailSchema,
  LoopStatsGetResultSchema,
  LoopStatusResultSchema,
  type LoopTicketAction,
  type LoopTicketChat,
  LoopTicketDetailSchema,
  LoopTicketsActResultSchema,
} from "@cycle/protocol/loop";
import { type ApiTracker, type LoopApi, LoopApiHandler, sessionOfId } from "../src/api.ts";
import { SqliteStore } from "../src/db/store.ts";
import { toIssue } from "../src/plan-mcp.ts";
import type { StateDirOf } from "../src/server.ts";
import { answerLoopMessage, type Config, ConfigSchema } from "../src/server.ts";
import { computeStats } from "../src/stats.ts";
import { type RunRecord, RunRecordSchema } from "../src/store.ts";
import type { Issue, IssueComment, IssueDocument } from "../src/types.ts";
import { readyDescription } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "loop-api-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let clock = Date.parse("2026-11-26T10:00:00.000Z");
const now = () => new Date(clock);

/** An itsaplan that lives in memory: columns, labels, issues, comments. Label names can be changed under it. */
class FakeTracker implements ApiTracker {
  down = false;
  projectReads = 0;
  labels = [
    { id: 11, name: "auto" },
    { id: 12, name: "待批准" },
    { id: 13, name: "Loop 跳过" },
  ];
  columns = [
    { id: 1, name: "Backlog", stateType: "backlog", position: 0 },
    { id: 2, name: "Todo", stateType: "unstarted", position: 1 },
    { id: 3, name: "Doing", stateType: "started", position: 2 },
    { id: 4, name: "Done", stateType: "completed", position: 5 },
  ];
  issues = new Map<number, Record<string, unknown>>();
  issueDocuments = new Map<number, IssueDocument[] | Error>();
  comments: { number: number; text: string }[] = [];
  writes: string[] = [];
  seed(n: number, column: number, labelIds: number[], title = `ticket ${n}`, parent?: string) {
    this.issues.set(n, {
      id: 100 + n,
      sequenceNumber: n,
      title,
      columnId: column,
      labelIds,
      typeId: 20,
      priority: "high",
      ...(parent ? { parentId: 101, parent: { id: 101, identifier: "CYC-1", title: parent } } : {}),
    });
  }
  #check() {
    if (this.down) throw new Error("tracker request timed out");
  }
  async getProject() {
    this.#check();
    this.projectReads++;
    return {
      data: {
        columns: this.columns,
        labels: this.labels,
        issueTypes: [
          { id: 20, name: "Feature" },
          { id: 21, name: "Bug" },
          { id: 22, name: "Epic" },
        ],
      },
    };
  }
  async listRows(columnId: number) {
    this.#check();
    return [...this.issues.values()].filter((i) => i.columnId === columnId);
  }
  async get(number: number): Promise<Issue> {
    this.#check();
    const row = this.issues.get(number);
    if (row === undefined) throw new Error("not found 404");
    return toIssue(row, "CYC");
  }
  async listComments(): Promise<IssueComment[]> {
    this.#check();
    return [
      {
        id: 1,
        replyToId: null,
        authorId: "a",
        authorName: "loop",
        body: "## 拆分结果\n第二行",
        createdAt: "2026-11-26T09:00:00.000Z",
      },
    ];
  }
  async moveToColumn(issue: Pick<Issue, "id">, columnId: number) {
    this.#check();
    this.writes.push(`move ${issue.id} ${columnId}`);
    for (const row of this.issues.values()) if (row.id === issue.id) row.columnId = columnId;
  }
  async setLabelIds(issue: Pick<Issue, "id">, labelIds: number[]) {
    this.#check();
    this.writes.push(`labels ${issue.id} ${labelIds.join(",")}`);
    for (const row of this.issues.values()) if (row.id === issue.id) row.labelIds = labelIds;
  }
  async comment(issue: Issue, text: string) {
    this.#check();
    this.writes.push(`comment ${issue.number}`);
    this.comments.push({ number: issue.number, text });
  }
  async listIssueDocuments(issue: Pick<Issue, "id">): Promise<IssueDocument[]> {
    this.#check();
    const docs = this.issueDocuments.get(issue.id);
    if (docs instanceof Error) throw docs;
    return docs ?? [];
  }
}

const run = (key: string, over: Record<string, unknown> = {}): RunRecord =>
  RunRecordSchema.parse({
    key,
    kind: "dev",
    issueId: 1,
    issueNumber: Number(key.split("-")[1]),
    title: `run ${key}`,
    phase: "dev",
    round: 0,
    worktree: null,
    localBranch: null,
    remoteBranch: `auto/${key}`,
    devSessionId: null,
    qaSessionId: null,
    replacedSessions: [],
    blockedReason: null,
    resumeFrom: null,
    findings: null,
    startedAt: "2026-11-26T08:00:00.000Z",
    updatedAt: "2026-11-26T08:30:00.000Z",
    dev: {},
    ...over,
  });

const tracker = new FakeTracker();
let store: SqliteStore;
let server: InProcess;
const logs: string[] = [];

beforeAll(async () => {
  const configPath = join(dir, "loop.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      projects: [
        {
          name: "Cycle",
          projectKey: "CYC",
          repo: { url: "https://github.com/clawdot/cycle.git", forge: "github" },
          token: "ghp_SECRET_API",
        },
      ],
    }),
  );
  chmodSync(configPath, 0o600);
  store = SqliteStore.open(join(dir), now);
  server = await serve(
    ConfigSchema.parse(JSON.parse(readFileSync(configPath, "utf8"))),
    () => undefined,
    {
      version: "9.9.9",
      startedAt: new Date("2026-11-26T07:00:00.000Z"),
      now,
      log: (line) => logs.push(line),
      projects: [
        {
          projectKey: "CYC",
          tracker,
          store,
          labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
          workers: 2,
        },
      ],
    },
  );
});
afterAll(() => server.close());

type Reply = {
  result?: unknown;
  error?: { code: number; message: string; data?: { reason?: string } };
};

type InProcess = { ask: (method: string, params?: unknown) => Promise<Reply>; close: () => void };

/** The Loop's RPC answered in process, with the message round-tripped through JSON as a transport would. */
const serve = async (config: Config, stateDirOf: StateDirOf, api: LoopApi): Promise<InProcess> => {
  const handler = new LoopApiHandler(api);
  return {
    ask: async (method, params) =>
      JSON.parse(
        JSON.stringify(
          await answerLoopMessage(
            config,
            {
              id: 1,
              method,
              params: params === undefined ? undefined : JSON.parse(JSON.stringify(params)),
            },
            stateDirOf,
            handler,
            api,
          ),
        ),
      ) as Reply,
    close: () => {},
  };
};
const call = (method: string, params?: unknown): Promise<Reply> => server.ask(method, params);

describe("loop/ methods answer in their schemas", () => {
  test("projects, board, runs, run, notices, status", async () => {
    tracker.seed(1, 1, [12], "wait for approval");
    tracker.seed(2, 3, [11], "in doing", "the epic");
    tracker.seed(3, 4, [], "done one");
    await store.save(run("CYC-2", { phase: "qa", qaSessionId: "s-qa" }));
    await store.save(run("CYC-9", { phase: "done" }));
    for (let i = 0; i < 60; i++) await store.event("CYC-2", `e${i}`);

    const projects = await call("loop/projects/list");
    expect(LoopProjectsListResultSchema.parse(projects.result).projects).toHaveLength(1);
    expect(JSON.stringify(projects)).not.toContain("ghp_SECRET_API");

    const board = LoopBoardSchema.parse((await call("loop/board/get", { project: "CYC" })).result);
    expect(board.stale).toBe(false);
    expect(board.columns.map((c) => c.stateType)).toEqual([
      "backlog",
      "unstarted",
      "started",
      "completed",
    ]);
    const backlog = board.columns[0]?.cards[0];
    expect(backlog).toMatchObject({
      key: "CYC-1",
      type: "Feature",
      priority: "high",
      labels: ["待批准"],
      pendingReason: "拆分结果",
    });
    expect(backlog?.parent).toBeNull();
    expect(board.columns[2]?.cards[0]?.parent).toEqual({ key: "CYC-1", title: "the epic" });
    expect(board.columns[2]?.cards[0]?.phase).toEqual({
      name: "qa",
      since: "2026-11-26T10:00:00.000Z",
    });

    const all = LoopApiRunsListResultSchema.parse(
      (await call("loop/runs/list", { project: "CYC" })).result,
    );
    expect(all.runs.map((r) => r.key)).toEqual(["CYC-2", "CYC-9"]);
    const active = LoopApiRunsListResultSchema.parse(
      (await call("loop/runs/list", { project: "CYC", filter: { state: "active" } })).result,
    );
    expect(active.runs.map((r) => r.key)).toEqual(["CYC-2"]);

    store.beat("CYC-2", "qa");
    const detail = LoopRunDetailSchema.parse(
      (await call("loop/run/get", { project: "CYC", key: "CYC-2" })).result,
    );
    expect(detail.events).toHaveLength(50);
    expect(detail.events.at(-1)?.kind).toBe("e59");
    expect(detail.sessions).toEqual([{ kind: "qa", id: "s-qa" }]);
    expect(detail.heartbeat?.detail).toBe("qa");
    expect((await call("loop/run/get", { project: "CYC", key: "CYC-77" })).error?.code).toBe(
      -32602,
    );

    await store.save(
      run("CYC-2", {
        phase: "blocked",
        resumeFrom: "result_doc",
        blockedReason: "结果文档生成失败",
        qaSessionId: "s-qa",
        dev: { resultDocSessionId: "s-doc" },
      }),
    );
    const docDetail = LoopRunDetailSchema.parse(
      (await call("loop/run/get", { project: "CYC", key: "CYC-2" })).result,
    );
    expect(docDetail.sessions).toEqual([
      { kind: "qa", id: "s-qa" },
      { kind: "qa", id: "s-doc" },
    ]);
    const docNotices = LoopNoticesListResultSchema.parse(
      (await call("loop/notices/list", { project: "CYC" })).result,
    );
    expect(
      docNotices.notices.find((n) => n.key === "CYC-2" && n.kind === "blocked")?.session,
    ).toEqual({
      kind: "qa",
      id: "s-doc",
    });
    await store.save(
      run("CYC-2", {
        phase: "qa",
        resumeFrom: null,
        blockedReason: null,
        qaSessionId: "s-qa",
      }),
    );

    const status = LoopStatusResultSchema.parse((await call("loop/status")).result);
    expect(status.version).toBe("9.9.9");
    expect(status.projects[0]).toMatchObject({ project: "CYC", workers: 2 });
    expect(status.projects[0]?.working.map((w) => w.key)).toEqual(["CYC-2"]);

    expect((await call("loop/board/get", { project: "NOPE" })).error?.data?.reason).toBe(
      "unknown_project",
    );
    // Behaviour only: names and counts, nothing from a ticket.
    expect(logs.join("\n")).toContain("loop api loop/board/get cards=3 stale=false");
    expect(logs.join("\n")).not.toContain("wait for approval");
  });
});

describe("loop/stats/get", () => {
  test("matches computeStats, fits the schema and leaks nothing else", async () => {
    await store.event("CYC-71", "claimed", { runKind: "dev", title: "SECRET_TITLE" });
    await store.event("CYC-71", "verify");
    await store.event("CYC-71", "round_failed");
    await store.event("CYC-71", "delivered", { autoMerge: true, prUrl: "https://x.test/pr/1" });
    await store.event("CYC-72", "claimed", { runKind: "dev" });
    await store.event("CYC-72", "blocked");

    const reply = await call("loop/stats/get", { project: "CYC" });
    const result = LoopStatsGetResultSchema.parse(reply.result);
    const expected = computeStats(await store.events());
    expect(result.runs).toBeGreaterThanOrEqual(2);
    expect(result).toEqual({
      project: "CYC",
      runs: expected.runs,
      delivered: expected.delivered,
      autoMerged: expected.autoMerged,
      autonomousCompletionRate: expected.autonomousCompletionRate,
      interventionRate: expected.interventionRate,
      reworkRate: expected.reworkRate,
      firstPassRate: expected.firstPassRate,
      durationMs: expected.durationMs,
      reworkByStage: expected.reworkByStage,
    });
    expect(Object.keys(result.reworkByStage).sort()).toEqual([
      "ci",
      "other",
      "qa",
      "review",
      "verify",
    ]);
    expect(JSON.stringify(reply)).not.toContain("SECRET_TITLE");
    expect(JSON.stringify(reply)).not.toContain("x.test");
  });

  test("rejects unknown projects and bad params", async () => {
    expect((await call("loop/stats/get", { project: "NOPE" })).error?.data?.reason).toBe(
      "unknown_project",
    );
    expect((await call("loop/stats/get", {})).error?.code).toBe(-32602);
  });
});

describe("board cache", () => {
  test("a failed read returns the last board as stale; a first read that fails is an error", async () => {
    const fresh = new FakeTracker();
    fresh.seed(5, 1, []);
    const { LoopApiHandler } = await import("../src/api.ts");
    const handler = new LoopApiHandler({
      version: "x",
      startedAt: now(),
      now,
      log: () => {},
      projects: [
        {
          projectKey: "CYC",
          tracker: fresh,
          store,
          labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
          workers: 1,
        },
      ],
    });
    fresh.down = true;
    await expect(handler.call("loop/board/get", { project: "CYC" })).rejects.toMatchObject({
      code: -32603,
    });
    fresh.down = false;
    const first = LoopBoardSchema.parse(await handler.call("loop/board/get", { project: "CYC" }));
    expect(first.stale).toBe(false);
    fresh.down = true;
    // Inside 15 seconds the cache answers without a read.
    clock += 10_000;
    const reads = fresh.projectReads;
    expect(
      LoopBoardSchema.parse(await handler.call("loop/board/get", { project: "CYC" })).stale,
    ).toBe(false);
    expect(fresh.projectReads).toBe(reads);
    clock += 10_000;
    const stale = LoopBoardSchema.parse(await handler.call("loop/board/get", { project: "CYC" }));
    expect(stale.stale).toBe(true);
    expect(stale.readAt).toBe(first.readAt);
    expect(stale.columns).toEqual(first.columns);
  });
});

describe("loop/notices/list", () => {
  test("permission waits of Dev, QA and research sessions, and Blocked, carry the session kind and id", async () => {
    const dev = run("CYC-21", { devSessionId: "s-dev", qaSessionId: "s-qa" });
    const research = run("CYC-22", {
      kind: "research",
      phase: "research",
      devSessionId: "s-res",
      qaSessionId: "s-resqa",
      dev: undefined,
      research: {
        questions: [],
        output: null,
        docId: null,
        docLinked: false,
        conclusionDone: false,
        followups: [],
        commented: false,
      },
    });
    const blocked = run("CYC-23", {
      phase: "blocked",
      resumeFrom: "qa",
      blockedReason: "tests keep failing",
      devSessionId: "s-b-dev",
      qaSessionId: "s-b-qa",
    });
    for (const r of [dev, research, blocked]) await store.save(r);
    // What `assemble.ts` does when a session waits: the kind comes from the run, not from the title.
    for (const [r, id] of [
      [dev, "s-dev"],
      [dev, "s-qa"],
      [research, "s-resqa"],
    ] as const) {
      const session = sessionOfId(r, id);
      expect(session).toBeDefined();
      store.notice(r.key, "permission", "wants to run a command", `p:${id}`, session);
    }
    const { notices } = LoopNoticesListResultSchema.parse(
      (await call("loop/notices/list", { project: "CYC" })).result,
    );
    const by = (key: string) => notices.filter((n) => n.key === key);
    // One per run: the latest permission wait is the one to show.
    expect(by("CYC-21").map((n) => n.session)).toEqual([{ kind: "qa", id: "s-qa" }]);
    expect(by("CYC-22")[0]).toMatchObject({
      kind: "permission",
      session: { kind: "research_qa", id: "s-resqa" },
    });
    expect(by("CYC-23")[0]).toMatchObject({
      kind: "blocked",
      text: "tests keep failing",
      session: { kind: "qa", id: "s-b-qa" },
    });
    // A run that has moved on takes its permission Notice away.
    clock += 1000;
    await store.save(run("CYC-21", { devSessionId: "s-dev" }));
    const after = LoopNoticesListResultSchema.parse(
      (await call("loop/notices/list")).result,
    ).notices;
    expect(after.some((n) => n.key === "CYC-21")).toBe(false);
  });

  test("a Blocked run finished by cleanup (CYC-580) no longer has a blocked Notice", async () => {
    const blocked = run("CYC-24", { phase: "blocked", blockedReason: "conflict" });
    await store.save(blocked);
    const list = async () =>
      LoopNoticesListResultSchema.parse(
        (await call("loop/notices/list", { project: "CYC" })).result,
      ).notices;
    expect((await list()).some((n) => n.key === "CYC-24" && n.kind === "blocked")).toBe(true);
    clock += 1000;
    await store.save({ ...blocked, phase: "done", blockedReason: null, resumeFrom: null });
    expect((await list()).some((n) => n.key === "CYC-24")).toBe(false);
  });

  test("a supervisor Notice is about the Project: it names no work item", async () => {
    // `assemble.ts` and the updater write it with the project key as the run key.
    store.notice(
      "CYC",
      "supervisor",
      "守护者有新版本，需要你重启它。",
      "supervisor:new-version:CYC:abc",
    );
    const { notices } = LoopNoticesListResultSchema.parse(
      (await call("loop/notices/list", { project: "CYC" })).result,
    );
    expect(notices.find((n) => n.kind === "supervisor")).toMatchObject({
      key: null,
      session: null,
    });
  });

  test("a stuck intent is a Notice", async () => {
    store.intent("CYC-30", "move", {}, "stuck-1");
    const intent = store.pendingIntents().find((i) => i.dedupe === "stuck-1");
    store.markIntent(intent?.id ?? 0, "stuck", "tracker said no");
    const { notices } = LoopNoticesListResultSchema.parse(
      (await call("loop/notices/list", { project: "CYC" })).result,
    );
    expect(notices.find((n) => n.kind === "intent_stuck")).toMatchObject({
      key: "CYC-30",
      text: expect.stringContaining("tracker said no"),
    });
  });

  test("a stuck intent is one Notice, even when an older version also wrote one to the notices table", async () => {
    store.intent("CYC-31", "comment", {}, "stuck-2");
    const intent = store.pendingIntents().find((i) => i.dedupe === "stuck-2");
    store.markIntent(intent?.id ?? 0, "stuck", "error");
    store.transaction((tx) => tx.notice("CYC-31", "intent_stuck", "old text", "intent_stuck:old"));
    const { notices } = LoopNoticesListResultSchema.parse(
      (await call("loop/notices/list", { project: "CYC" })).result,
    );
    expect(notices.filter((n) => n.key === "CYC-31")).toHaveLength(1);
  });

  test("stale heartbeats skip waitingOn person and idle, while session and legacy plain-text heartbeats still report stuck (CYC-600)", async () => {
    const startClock = clock;
    const activeSession = run("CYC-32", { phase: "qa", qaSessionId: "s-32-qa" });
    const waitingPerson = run("CYC-33", { phase: "dev", devSessionId: "s-33-dev" });
    const waitingIdle = run("CYC-34", { phase: "dev", devSessionId: "s-34-dev" });
    const legacyBeat = run("CYC-35", { phase: "ci", devSessionId: "s-35-dev" });
    for (const r of [activeSession, waitingPerson, waitingIdle, legacyBeat]) await store.save(r);

    store.beat(
      "CYC-32",
      JSON.stringify({ phase: "qa", waitingOn: "session", deadline: "2026-11-26T10:35:00.000Z" }),
    );
    store.beat("CYC-33", JSON.stringify({ phase: "dev", waitingOn: "person", deadline: null }));
    store.beat("CYC-34", JSON.stringify({ phase: "dev", waitingOn: "idle", deadline: null }));
    store.beat("CYC-35", "Waiting for CI checks");

    // Advance 20 minutes past STALE_HEARTBEAT_MS (15m).
    clock = startClock + 20 * 60_000;
    const { notices } = LoopNoticesListResultSchema.parse(
      (await call("loop/notices/list", { project: "CYC" })).result,
    );
    const stuckKeys = notices.filter((n) => n.kind === "stuck").map((n) => n.key);
    expect(stuckKeys).toContain("CYC-32");
    expect(stuckKeys).toContain("CYC-35");
    expect(stuckKeys).not.toContain("CYC-33");
    expect(stuckKeys).not.toContain("CYC-34");

    // Clean up runs so later tests see a clean board/notices state.
    for (const r of [activeSession, waitingPerson, waitingIdle, legacyBeat]) {
      await store.save({ ...r, phase: "done" });
    }
  });
});

describe("loop/intents/retry", () => {
  const stick = (key: string, dedupe: string) => {
    store.intent(key, "comment", { issueId: 1, issueNumber: Number(key.slice(4)) }, dedupe);
    const id = store.pendingIntents().find((i) => i.dedupe === dedupe)?.id ?? 0;
    store.markIntent(id, "stuck", "error");
    return id;
  };
  const retry = (over: Record<string, unknown>) =>
    call("loop/intents/retry", {
      project: "CYC",
      actor: "james",
      actorKind: "desktop",
      ...over,
    });

  test("by id: back to pending with attempts cleared, one action, and the Notice is gone", async () => {
    const id = stick("CYC-70", "r-1");
    const before = store.actions("CYC-70").length;
    expect((await retry({ id })).result).toEqual({ retried: 1 });
    const intent = store.pendingIntents().find((i) => i.id === id);
    expect(intent).toMatchObject({ status: "pending", attempts: 0, nextAt: null });
    const actions = store.actions("CYC-70");
    expect(actions).toHaveLength(before + 1);
    expect(actions.at(-1)?.kind).toBe("intent_retry");
    const { notices } = LoopNoticesListResultSchema.parse(
      (await call("loop/notices/list", { project: "CYC" })).result,
    );
    expect(notices.some((n) => n.key === "CYC-70")).toBe(false);
  });

  test("by key: every stuck intent of the ticket, and no other ticket's", async () => {
    stick("CYC-71", "r-2");
    stick("CYC-71", "r-3");
    const other = stick("CYC-72", "r-4");
    expect((await retry({ key: "CYC-71" })).result).toEqual({ retried: 2 });
    expect(store.stuckIntents().some((i) => i.id === other)).toBe(true);
  });

  test("an intent that is not stuck is left alone", async () => {
    store.intent("CYC-73", "comment", {}, "r-5");
    const id = store.pendingIntents().find((i) => i.dedupe === "r-5")?.id ?? 0;
    expect((await retry({ id })).result).toEqual({ retried: 0 });
  });

  test("without actor, or with neither or both of id and key, nothing is changed", async () => {
    const id = stick("CYC-74", "r-6");
    const before = store.actions().length;
    for (const over of [
      { id, actor: undefined },
      { id, actorKind: "stranger" },
      { id, actor: "" },
    ])
      expect((await retry(over)).error).toMatchObject({
        code: -32602,
        data: { reason: "actor_required" },
      });
    for (const over of [{}, { id, key: "CYC-74" }])
      expect((await retry(over)).error).toMatchObject({
        code: -32602,
        data: { reason: "invalid_params" },
      });
    expect((await retry({ id: 999999 })).error).toMatchObject({ data: { reason: "not_found" } });
    expect(store.stuckIntents().some((i) => i.id === id)).toBe(true);
    expect(store.actions().length).toBe(before);
  });
});

describe("loop/tickets/act", () => {
  const act = (over: Record<string, unknown>) =>
    call("loop/tickets/act", {
      project: "CYC",
      verb: "approve",
      keys: ["CYC-40"],
      confirmed: true,
      actor: "james",
      actorKind: "desktop",
      ...over,
    });

  test("approve and return, one result per ticket, a moved one is skipped", async () => {
    tracker.writes.length = 0;
    tracker.comments.length = 0;
    tracker.seed(40, 1, [12, 5]);
    tracker.seed(41, 3, [12]);
    tracker.seed(42, 1, []);
    tracker.seed(43, 1, [12]);
    for (const n of [40, 42, 43]) {
      Object.assign(tracker.issues.get(n) ?? {}, { description: readyDescription });
    }
    const reply = await act({ keys: ["CYC-40", "CYC-41", "CYC-42", "CYC-99", "CYC-43"] });
    const { results } = LoopTicketsActResultSchema.parse(reply.result);
    expect(results).toEqual([
      { key: "CYC-40", status: "ok" },
      { key: "CYC-41", status: "skipped", reason: "not_in_backlog" },
      { key: "CYC-42", status: "ok" },
      { key: "CYC-99", status: "skipped", reason: "not_found" },
      { key: "CYC-43", status: "ok" },
    ]);
    expect(tracker.issues.get(40)).toMatchObject({ columnId: 2, labelIds: [5, 11] });
    expect(tracker.issues.get(41)).toMatchObject({ columnId: 3, labelIds: [12] });
    expect(tracker.issues.get(42)).toMatchObject({ columnId: 2, labelIds: [11] });
    expect(tracker.comments[0]?.text.endsWith("由 james 在桌面端批准")).toBe(true);
    expect(
      tracker.comments.find((c) => c.number === 42)?.text.endsWith("由 james 在桌面端批准"),
    ).toBe(true);

    const back = await act({ verb: "return", keys: ["CYC-44"], reason: "范围太大" });
    expect(LoopTicketsActResultSchema.parse(back.result).results).toEqual([
      { key: "CYC-44", status: "skipped", reason: "not_found" },
    ]);
    tracker.seed(45, 1, []);
    const notPending = await act({ verb: "return", keys: ["CYC-45"], reason: "范围太大" });
    expect(LoopTicketsActResultSchema.parse(notPending.result).results).toEqual([
      { key: "CYC-45", status: "skipped", reason: "not_pending" },
    ]);
    expect(tracker.issues.get(45)).toMatchObject({ columnId: 1, labelIds: [] });
    tracker.seed(44, 1, [12]);
    const returned = await act({ verb: "return", keys: ["CYC-44"], reason: "范围太大" });
    expect(LoopTicketsActResultSchema.parse(returned.result).results).toEqual([
      { key: "CYC-44", status: "ok" },
    ]);
    expect(tracker.issues.get(44)).toMatchObject({ columnId: 1, labelIds: [13] });
    expect(tracker.comments.at(-1)?.text).toBe("范围太大\n\n由 james 在桌面端退回");

    // One action per ticket asked, including those skipped.
    const actions = store.actions().filter((a) => a.kind.startsWith("ticket_"));
    expect(actions.map((a) => [a.runKey, (a.data as { status: string }).status])).toEqual([
      ["CYC-40", "ok"],
      ["CYC-41", "skipped"],
      ["CYC-42", "ok"],
      ["CYC-99", "skipped"],
      ["CYC-43", "ok"],
      ["CYC-44", "skipped"],
      ["CYC-45", "skipped"],
      ["CYC-44", "ok"],
    ]);
    expect(actions[0]?.data).toMatchObject({ actor: "james", actorKind: "desktop" });
  });

  test("CYC-584: Backlog leaves without 待批准 can be approved (Feature/Bug); Epics, disallowed types and parents are skipped with not_allowed", async () => {
    tracker.writes.length = 0;
    tracker.comments.length = 0;
    // Allowed Bug leaf without 待批准.
    tracker.seed(46, 1, [5]);
    Object.assign(tracker.issues.get(46) ?? {}, {
      typeId: 21,
      subtaskCount: 0,
      description: readyDescription,
    });
    // Epic in Backlog (without and with 待批准).
    tracker.seed(47, 1, []);
    Object.assign(tracker.issues.get(47) ?? {}, { typeId: 22, subtaskCount: 0 });
    // Unsupported type in Backlog.
    tracker.seed(48, 1, [12]);
    Object.assign(tracker.issues.get(48) ?? {}, { typeId: 99, subtaskCount: 0 });
    // Feature parent with active subtasks in Backlog.
    tracker.seed(49, 1, []);
    Object.assign(tracker.issues.get(49) ?? {}, {
      typeId: 20,
      subtasks: [{ id: 901, archived: false }],
    });
    // Unset type in Backlog.
    tracker.seed(53, 1, []);
    Object.assign(tracker.issues.get(53) ?? {}, { typeId: null, subtaskCount: 0 });

    // Refused tickets write nothing and return skipped/not_allowed.
    const refused = LoopTicketsActResultSchema.parse(
      (await act({ keys: ["CYC-47", "CYC-48", "CYC-49", "CYC-53"] })).result,
    );
    expect(refused.results).toEqual([
      { key: "CYC-47", status: "skipped", reason: "not_allowed" },
      { key: "CYC-48", status: "skipped", reason: "not_allowed" },
      { key: "CYC-49", status: "skipped", reason: "not_allowed" },
      { key: "CYC-53", status: "skipped", reason: "not_allowed" },
    ]);
    expect(tracker.writes).toEqual([]);
    expect(tracker.issues.get(47)).toMatchObject({ columnId: 1, labelIds: [] });
    expect(tracker.issues.get(48)).toMatchObject({ columnId: 1, labelIds: [12] });
    expect(tracker.issues.get(49)).toMatchObject({ columnId: 1, labelIds: [] });

    // Eligible Bug leaf without 待批准 succeeds.
    const approved = LoopTicketsActResultSchema.parse((await act({ keys: ["CYC-46"] })).result);
    expect(approved.results).toEqual([{ key: "CYC-46", status: "ok" }]);
    expect(tracker.issues.get(46)).toMatchObject({ columnId: 2, labelIds: [5, 11] });
    expect(
      tracker.comments.find((c) => c.number === 46)?.text.endsWith("由 james 在桌面端批准"),
    ).toBe(true);
  });

  test("a renamed label is found by its new name without a restart", async () => {
    tracker.seed(50, 1, [12]);
    // The label is renamed in the tracker and given a new id; the Loop's config still says 待批准 / auto.
    tracker.labels = [
      { id: 71, name: "auto" },
      { id: 72, name: "待批准" },
      { id: 73, name: "Loop 跳过" },
    ];
    tracker.seed(51, 1, [72]);
    Object.assign(tracker.issues.get(51) ?? {}, { description: readyDescription });
    const { results } = LoopTicketsActResultSchema.parse((await act({ keys: ["CYC-51"] })).result);
    expect(results[0]?.status).toBe("ok");
    expect(tracker.issues.get(51)?.labelIds).toEqual([71]);
    // Without 待批准: return fails with label_missing, while approve still works (only needs backlog, todo, auto).
    tracker.labels = tracker.labels.filter((l) => l.name !== "待批准");
    tracker.writes.length = 0;
    tracker.seed(52, 1, [72]);
    Object.assign(tracker.issues.get(52) ?? {}, { description: readyDescription });
    const goneReturn = LoopTicketsActResultSchema.parse(
      (await act({ verb: "return", keys: ["CYC-52"] })).result,
    );
    expect(goneReturn.results).toEqual([
      { key: "CYC-52", status: "failed", reason: "label_missing" },
    ]);
    expect(tracker.writes).toEqual([]);
    const approveNoPending = LoopTicketsActResultSchema.parse(
      (await act({ keys: ["CYC-52"] })).result,
    );
    expect(approveNoPending.results).toEqual([{ key: "CYC-52", status: "ok" }]);
    expect(tracker.issues.get(52)).toMatchObject({ columnId: 2, labelIds: [72, 71] });
    // Without auto: approve fails with label_missing and writes nothing.
    tracker.labels = tracker.labels.filter((l) => l.name !== "auto");
    tracker.writes.length = 0;
    tracker.seed(54, 1, []);
    const goneAuto = LoopTicketsActResultSchema.parse((await act({ keys: ["CYC-54"] })).result);
    expect(goneAuto.results).toEqual([
      { key: "CYC-54", status: "failed", reason: "label_missing" },
    ]);
    expect(tracker.writes).toEqual([]);
    // Restore labels for subsequent tests.
    tracker.labels = [
      { id: 71, name: "auto" },
      { id: 72, name: "待批准" },
      { id: 73, name: "Loop 跳过" },
    ];
  });

  test("a tracker that is down fails each ticket with a word", async () => {
    tracker.down = true;
    const { results } = LoopTicketsActResultSchema.parse(
      (await act({ keys: ["CYC-1", "CYC-2"] })).result,
    );
    tracker.down = false;
    expect(results).toEqual([
      { key: "CYC-1", status: "failed", reason: "offline" },
      { key: "CYC-2", status: "failed", reason: "offline" },
    ]);
  });

  test("a write without actor or actorKind is refused and nothing is written", async () => {
    tracker.seed(60, 1, [72]);
    tracker.writes.length = 0;
    const before = store.actions().length;
    for (const over of [
      { actor: undefined },
      { actorKind: undefined },
      { actorKind: "stranger" },
      { actor: "" },
    ]) {
      const reply = await act({ keys: ["CYC-60"], ...over });
      expect(reply.error).toMatchObject({ code: -32602, data: { reason: "actor_required" } });
    }
    const unconfirmed = await act({ keys: ["CYC-60"], confirmed: false });
    expect(unconfirmed.error?.data?.reason).toBe("unconfirmed");
    expect(tracker.writes).toEqual([]);
    expect(store.actions().length).toBe(before);
  });

  test("an operator cannot approve: refused, nothing is written", async () => {
    tracker.seed(61, 1, [72]);
    tracker.writes.length = 0;
    const before = store.actions().length;
    const reply = await act({ keys: ["CYC-61"], actorKind: "operator", actor: "ops" });
    expect(reply.error).toMatchObject({ code: -32602, data: { reason: "desktop_only" } });
    expect(tracker.writes).toEqual([]);
    expect(store.actions().length).toBe(before);
    const ok = await act({ keys: ["CYC-61"] });
    expect(ok.error).toBeUndefined();
  });
});

describe("loop/ticket/get and the move verbs", () => {
  const baseColumns = [...tracker.columns];
  const get = (key: string) => call("loop/ticket/get", { project: "CYC", key });
  const detail = async (key: string) => LoopTicketDetailSchema.parse((await get(key)).result);
  const act = (verb: string, keys: string[], over: Record<string, unknown> = {}) =>
    call("loop/tickets/act", {
      project: "CYC",
      verb,
      keys,
      confirmed: false,
      actor: "james",
      actorKind: "desktop",
      ...over,
    });
  const set = (n: number, over: Record<string, unknown>) => {
    tracker.issues.set(n, { ...tracker.issues.get(n), ...over });
  };

  beforeAll(() => {
    tracker.labels = [
      { id: 11, name: "auto" },
      { id: 12, name: "待批准" },
      { id: 13, name: "Loop 跳过" },
    ];
    tracker.columns = [
      // Paused is unstarted too, listed first but later on the board.
      { id: 8, name: "Paused", stateType: "unstarted", position: 2 },
      ...baseColumns,
      { id: 5, name: "Review", stateType: "started", position: 3 },
      { id: 6, name: "Blocked", stateType: "started", position: 4 },
    ];
  });
  afterAll(() => {
    tracker.columns = baseColumns;
  });

  test("actions and chat by column, with and without auto", async () => {
    const cases: [number, number, number[], LoopTicketAction[], LoopTicketChat][] = [
      [70, 1, [], ["approve"], "new"],
      [85, 1, [12], ["approve", "return"], "new"],
      [71, 2, [], ["to_backlog"], "new"],
      [72, 2, [11], ["to_backlog"], "none"],
      [73, 3, [], ["to_backlog", "to_todo"], "watch"],
      [74, 3, [11], [], "watch"],
      [75, 5, [11], [], "none"],
      [76, 6, [11], ["to_backlog", "to_todo"], "none"],
      [77, 4, [], [], "none"],
    ];
    for (const [n, column, labels, actions, chat] of cases) {
      tracker.seed(n, column, labels);
      const ticket = await detail(`CYC-${n}`);
      expect([n, ticket.actions, ticket.chat]).toEqual([n, actions, chat]);
    }
    expect((await detail("CYC-71")).column).toBe("Todo");
    expect((await get("CYC-9999")).error).toMatchObject({
      code: -32602,
      data: { reason: "not_found" },
    });
  });

  test("CYC-584: loop/ticket/get omits approve for Epic, unsupported types and parents with subtasks", async () => {
    tracker.seed(88, 1, []);
    set(88, { typeId: 22, subtaskCount: 0 });
    tracker.seed(89, 1, [12]);
    set(89, { typeId: 22, subtaskCount: 0 });
    tracker.seed(90, 1, []);
    set(90, { typeId: 20, subtasks: [{ id: 902, archived: false }] });
    tracker.seed(91, 1, []);
    set(91, { typeId: 99, subtaskCount: 0 });
    tracker.seed(92, 1, []);
    set(92, { typeId: 21, subtaskCount: 0 });

    expect((await detail("CYC-88")).actions).toEqual([]);
    expect((await detail("CYC-89")).actions).toEqual(["return"]);
    expect((await detail("CYC-90")).actions).toEqual([]);
    expect((await detail("CYC-91")).actions).toEqual([]);
    expect((await detail("CYC-92")).actions).toEqual(["approve"]);
  });

  test("CYC-653: loop/ticket/get returns legacyDocuments from tracker.listIssueDocuments and degrades on failure", async () => {
    tracker.seed(93, 1, []);
    tracker.seed(94, 1, []);
    tracker.seed(95, 1, []);
    tracker.issueDocuments.set(193, [
      { id: 10, title: "Spec", version: 2, locked: true, archived: false },
      { id: 11, title: "Old", version: 0, locked: false, archived: true },
    ]);
    tracker.issueDocuments.set(195, new Error("list_issue_documents failed"));
    try {
      const withDocs = await detail("CYC-93");
      expect(withDocs.legacyDocuments).toEqual([
        { id: 10, title: "Spec", version: 2, locked: true, archived: false },
        { id: 11, title: "Old", version: 0, locked: false, archived: true },
      ]);
      expect((await detail("CYC-94")).legacyDocuments).toBeUndefined();
      expect((await detail("CYC-95")).legacyDocuments).toBeUndefined();
    } finally {
      tracker.issueDocuments.delete(193);
      tracker.issueDocuments.delete(195);
    }
  });

  test("acceptance and links come out of the body", async () => {
    tracker.seed(78, 1, []);
    set(78, {
      description:
        "说明 https://github.com/a/b/pull/3 和 http://x.test/pull/4\n\n## 验收标准\n1. 第一条\n   续行\n- 第二条\n\n## 其他\n- 不算",
      development: [{ url: "https://gitlab.com/g/p/-/merge_requests/9" }],
    });
    const ticket = await detail("CYC-78");
    expect(ticket.acceptance).toEqual(["第一条 续行", "第二条"]);
    expect(ticket.links.sort()).toEqual([
      "https://github.com/a/b/pull/3",
      "https://gitlab.com/g/p/-/merge_requests/9",
    ]);
    expect(ticket.body).toContain("说明");
    expect(ticket.attention).toBeUndefined();
  });

  test("attention comes from the Loop's run, not comments; a hand-moved Blocked ticket has none", async () => {
    tracker.seed(79, 6, [11]);
    tracker.seed(80, 6, []);
    await store.save(
      run("CYC-79", {
        phase: "blocked",
        blockedReason: "tests fail",
        resumeFrom: "dev",
        devSessionId: "s-dev",
      }),
    );
    expect((await detail("CYC-79")).attention).toEqual({
      kind: "blocked",
      text: "tests fail",
      session: { kind: "dev", id: "s-dev" },
    });
    expect((await detail("CYC-80")).attention).toBeUndefined();
  });

  test("escalated review Notice stays visible while In Review and uncleaned, and drops after cleanup or reopen", async () => {
    tracker.seed(85, 5, [11]);
    tracker.seed(86, 5, [11]);
    tracker.seed(87, 5, [11]);
    await store.save(
      run("CYC-85", {
        phase: "done",
        dev: {
          ciRound: 0,
          ciFailedSha: null,
          nodeModulesReleased: false,
          conflictRound: 0,
          conflict: null,
          resolvedFiles: [],
          reviewSessionId: "s-rev-85",
          reviewCommented: "abc:escalate",
          prUrl: "https://github.com/o/r/pull/85",
          fullFlowDocs: [],
        },
      }),
    );
    store.notice("CYC-85", "review", "older escalated summary", "review:CYC-85:abc:escalate:1");
    clock += 500;
    store.notice(
      "CYC-85",
      "review",
      "needs human sign-off\n- scope question",
      "review:CYC-85:abc:escalate:2",
    );
    // Older escalated run without a stored Notice falls back to reviewCommented.
    await store.save(
      run("CYC-86", {
        phase: "done",
        dev: {
          ciRound: 0,
          ciFailedSha: null,
          nodeModulesReleased: false,
          conflictRound: 0,
          conflict: null,
          resolvedFiles: [],
          reviewSessionId: "s-rev-86",
          reviewCommented: "def:escalate",
          prUrl: "https://github.com/o/r/pull/86",
          fullFlowDocs: [],
        },
      }),
    );
    // Auto-merged run in In Review without a review Notice does not fabricate attention.
    await store.save(
      run("CYC-87", {
        phase: "done",
        dev: {
          ciRound: 0,
          ciFailedSha: null,
          nodeModulesReleased: false,
          conflictRound: 0,
          conflict: null,
          resolvedFiles: [],
          reviewSessionId: "s-rev-87",
          reviewCommented: "ghi:merge",
          prUrl: "https://github.com/o/r/pull/87",
          fullFlowDocs: [],
        },
      }),
    );

    const listed = LoopNoticesListResultSchema.parse(
      (await call("loop/notices/list", { project: "CYC" })).result,
    );
    expect(listed.notices.filter((n) => n.key === "CYC-85" && n.kind === "review")).toEqual([
      expect.objectContaining({
        key: "CYC-85",
        kind: "review",
        session: null,
        text: "needs human sign-off\n- scope question",
      }),
    ]);
    expect((await detail("CYC-85")).attention).toEqual({
      kind: "review",
      text: "needs human sign-off\n- scope question",
      prUrl: "https://github.com/o/r/pull/85",
    });
    expect((await detail("CYC-86")).attention).toEqual({
      kind: "review",
      text: "",
      prUrl: "https://github.com/o/r/pull/86",
    });
    expect((await detail("CYC-87")).attention).toBeUndefined();

    // Reopening the run (back to dev) drops the review Notice.
    clock += 1000;
    const reopened85 = await store.load("CYC-85");
    if (reopened85 !== undefined) {
      await store.save({ ...reopened85, phase: "dev" });
    }
    const afterReopen = LoopNoticesListResultSchema.parse(
      (await call("loop/notices/list", { project: "CYC" })).result,
    );
    expect(afterReopen.notices.filter((n) => n.key === "CYC-85" && n.kind === "review")).toEqual(
      [],
    );
    expect((await detail("CYC-85")).attention).toBeUndefined();

    // Escalating again brings back a fresh Notice, and cleanup after merge/Done drops it again.
    clock += 1000;
    const redone85 = await store.load("CYC-85");
    if (redone85 !== undefined) {
      await store.save({ ...redone85, phase: "done" });
    }
    store.notice("CYC-85", "review", "second review escalate", "review:CYC-85:abc:escalate:3");
    expect((await detail("CYC-85")).attention).toEqual({
      kind: "review",
      text: "second review escalate",
      prUrl: "https://github.com/o/r/pull/85",
    });

    clock += 1000;
    const current85 = await store.load("CYC-85");
    if (current85 !== undefined) {
      await store.save({ ...current85, cleanedAt: now().toISOString() });
    }
    const afterCleanup = LoopNoticesListResultSchema.parse(
      (await call("loop/notices/list", { project: "CYC" })).result,
    );
    expect(afterCleanup.notices.filter((n) => n.key === "CYC-85" && n.kind === "review")).toEqual(
      [],
    );
    expect((await detail("CYC-85")).attention).toBeUndefined();
  });

  test("to_backlog drops auto, to_todo goes to the first unstarted column, a moved one is skipped", async () => {
    tracker.writes.length = 0;
    tracker.comments.length = 0;
    tracker.seed(81, 6, [11, 5]);
    tracker.seed(82, 3, [5]);
    tracker.seed(83, 3, [11]);
    tracker.seed(84, 4, []);
    const before = store.actions().length;
    const back = LoopTicketsActResultSchema.parse(
      (await act("to_backlog", ["CYC-81", "CYC-84", "CYC-98"], { reason: "先细化" })).result,
    );
    expect(back.results).toEqual([
      { key: "CYC-81", status: "ok" },
      { key: "CYC-84", status: "skipped", reason: "not_allowed" },
      { key: "CYC-98", status: "skipped", reason: "not_found" },
    ]);
    expect(tracker.issues.get(81)).toMatchObject({ columnId: 1, labelIds: [5] });
    expect(tracker.comments).toEqual([
      { number: 81, text: "先细化\n\n由 james 在桌面端退回 Backlog" },
    ]);

    const todo = LoopTicketsActResultSchema.parse(
      (await act("to_todo", ["CYC-82", "CYC-83"], { actorKind: "operator" })).result,
    );
    expect(todo.results).toEqual([
      { key: "CYC-82", status: "ok" },
      { key: "CYC-83", status: "skipped", reason: "not_allowed" },
    ]);
    expect(tracker.issues.get(82)).toMatchObject({ columnId: 2, labelIds: [5] });
    expect(tracker.issues.get(83)).toMatchObject({ columnId: 3 });
    expect(tracker.comments).toHaveLength(1);

    const actions = store.actions().slice(before);
    expect(actions.map((a) => [a.runKey, a.kind, (a.data as { status: string }).status])).toEqual([
      ["CYC-81", "ticket_to_backlog", "ok"],
      ["CYC-84", "ticket_to_backlog", "skipped"],
      ["CYC-98", "ticket_to_backlog", "skipped"],
      ["CYC-82", "ticket_to_todo", "ok"],
      ["CYC-83", "ticket_to_todo", "skipped"],
    ]);
    expect(actions[0]?.data).toMatchObject({ actor: "james", actorKind: "desktop" });
  });
});

describe("runs and events", () => {
  test("runs/list and events/list read what the SqliteStore holds (CYC-573)", async () => {
    store.transaction((tx) => {
      tx.put({
        key: "CYC-573",
        kind: "dev",
        phase: "dev",
        round: 0,
        issueId: 1,
        issueNumber: 573,
        title: "secret title",
        worktree: join(dir, "wt"),
        dev: {},
        research: { reportUrl: null },
        startedAt: "2026-11-28T01:00:00.000Z",
        updatedAt: "2026-11-28T02:00:00.000Z",
      } as never);
    });
    store.event("CYC-573", "started", { path: "/Users/x/secret" });
    const runs = await call("runs/list");
    const mine = (
      runs.result as { projects: { runs: { key: string; state: string }[] }[] }
    ).projects[0]?.runs.find((r) => r.key === "CYC-573");
    expect(mine?.state).toBe("active");
    const events = await call("events/list", { projectKey: "CYC" });
    const result = events.result as { events: { run: string; kind: string }[]; lastSeq: number };
    expect(result.events.some((e) => e.run === "CYC-573" && e.kind === "started")).toBe(true);
    expect(JSON.stringify(result)).not.toContain("secret");
    const ahead = await call("events/list", { projectKey: "CYC", afterSeq: result.lastSeq + 50 });
    expect(ahead.error?.code).toBe(-32602);
    expect(ahead.error?.data?.reason).toBe("seq_ahead");
  });
});

describe("board cards: role, actions, statusSince, eligibility (CYC-557)", () => {
  class CountingTracker extends FakeTracker {
    gets: number[] = [];
    failGet = new Set<number>();
    override columns = [
      { id: 1, name: "Backlog", stateType: "backlog", position: 0 },
      { id: 2, name: "Todo", stateType: "unstarted", position: 1 },
      { id: 3, name: "Doing", stateType: "started", position: 2 },
      { id: 5, name: "Review", stateType: "started", position: 3 },
      { id: 6, name: "Blocked", stateType: "started", position: 4 },
      { id: 7, name: "Extra", stateType: "started", position: 5 },
      { id: 4, name: "Done", stateType: "completed", position: 8 },
    ];
    override async get(number: number): Promise<Issue> {
      this.gets.push(number);
      if (this.failGet.has(number)) throw new Error("boom with secret text");
      return super.get(number);
    }
    docReads = 0;
    override async listIssueDocuments() {
      this.docReads++;
      return [];
    }
    async getDocumentContent() {
      return "";
    }
    ready(n: number, column: number, labelIds: number[] = []) {
      this.seed(n, column, labelIds);
      Object.assign(this.issues.get(n) ?? {}, {
        description: readyDescription,
        subtaskCount: 0,
        links: [],
        updatedAt: "2026-11-26T09:00:00.000Z",
        statusSince: "2026-11-25T09:00:00.000Z",
      });
    }
    touch(n: number, updatedAt: string) {
      Object.assign(this.issues.get(n) ?? {}, { updatedAt });
    }
  }
  const t = new CountingTracker();
  let srv: InProcess;
  const ask = (method: string, params?: unknown): Promise<Reply> => srv.ask(method, params);
  const board = async (advance = 16_000) => {
    clock += advance; // past the board cache
    return LoopBoardSchema.parse((await ask("loop/board/get", { project: "CYC" })).result);
  };
  const cardOf = (b: Awaited<ReturnType<typeof board>>, key: string) =>
    b.columns.flatMap((c) => c.cards).find((c) => c.key === key);

  beforeAll(async () => {
    const sub = join(dir, "cards");
    mkdirSync(sub);
    const configPath = join(sub, "loop.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        projects: [
          {
            name: "Cycle",
            projectKey: "CYC",
            repo: { url: "https://github.com/clawdot/cycle.git", forge: "github" },
            token: "ghp_X",
          },
        ],
      }),
    );
    chmodSync(configPath, 0o600);
    srv = await serve(
      ConfigSchema.parse(JSON.parse(readFileSync(configPath, "utf8"))),
      () => undefined,
      {
        version: "9.9.9",
        startedAt: new Date("2026-11-26T07:00:00.000Z"),
        now,
        log: () => undefined,
        projects: [
          {
            projectKey: "CYC",
            tracker: t,
            store: SqliteStore.open(sub, now),
            labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
            workers: 1,
          },
        ],
      },
    );
    t.ready(10, 1);
    t.ready(11, 2, [11]);
    t.seed(12, 1, []); // no description
    Object.assign(t.issues.get(12) ?? {}, {
      subtaskCount: 0,
      links: [],
      updatedAt: "2026-11-26T09:00:00.000Z",
    });
    t.ready(13, 3, [11]);
    t.ready(14, 4);
    t.ready(15, 5);
    t.ready(16, 6);
  });
  afterAll(() => srv.close());

  test("columns carry role by started order; cards carry actions, chat and statusSince like ticket/get", async () => {
    const b = await board();
    expect(t.gets.sort()).toEqual([10, 11, 12]);
    expect(b.columns.map((c) => c.role)).toEqual([
      null,
      null,
      "progress",
      "review",
      "blocked",
      null,
      null,
    ]);
    for (const card of b.columns.flatMap((c) => c.cards)) {
      const d = LoopTicketDetailSchema.parse(
        (await ask("loop/ticket/get", { project: "CYC", key: card.key })).result,
      );
      expect([card.key, card.actions, card.chat]).toEqual([card.key, d.actions, d.chat]);
    }
    expect(cardOf(b, "CYC-10")?.statusSince).toBe("2026-11-25T09:00:00.000Z");
    expect(cardOf(b, "CYC-12")?.statusSince).toBeNull();
  });

  test("eligibility on Backlog and Todo only; started and closed columns cost no get", async () => {
    t.gets = [];
    const b = await board();
    expect(cardOf(b, "CYC-10")?.eligibility).toEqual({ ok: true, codes: [], summary: null });
    expect(cardOf(b, "CYC-11")?.eligibility?.ok).toBe(true);
    expect(cardOf(b, "CYC-12")?.eligibility?.codes).toContain("missing_description");
    for (const k of ["CYC-13", "CYC-14", "CYC-15", "CYC-16"])
      expect(cardOf(b, k)?.eligibility).toBeUndefined();
    // (10-12 were checked by the read before; started and closed cards never are.)
    expect(t.gets.filter((n) => n >= 13)).toEqual([]);
  });

  test("cached by updatedAt: a second read does not get again; a changed updatedAt does", async () => {
    await board(61_000); // every entry is old: this read checks them again and starts the clock
    t.gets = [];
    await board();
    expect(t.gets).toEqual([]);
    t.touch(10, "2026-11-26T09:30:00.000Z");
    await board();
    expect(t.gets).toEqual([10]);
  });

  test("a failing get is unknown, not cached, retried next read, and does not fail the board", async () => {
    t.ready(20, 2);
    t.failGet.add(20);
    const b = await board();
    const e = cardOf(b, "CYC-20")?.eligibility;
    expect(e).toEqual({ ok: false, codes: ["unknown"], summary: "暂未能检查，稍后刷新重试" });
    expect(JSON.stringify(b)).not.toContain("secret text");
    t.failGet.clear();
    t.gets = [];
    const again = await board();
    expect(cardOf(again, "CYC-20")?.eligibility?.ok).toBe(true);
    expect(t.gets).toContain(20);
  });

  test("a type the loop does not take, and an Epic parent, are decided without a get", async () => {
    t.ready(30, 1);
    Object.assign(t.issues.get(30) ?? {}, { typeId: 99 });
    t.ready(31, 1);
    t.seed(32, 1, [], "child", "epic");
    Object.assign(t.issues.get(32) ?? {}, {
      parentId: 131,
      parent: { id: 131, identifier: "CYC-31", title: "p" },
    });
    t.ready(33, 1, [12]);
    Object.assign(t.issues.get(33) ?? {}, { typeId: 22 });
    t.gets = [];
    const b = await board();
    expect(cardOf(b, "CYC-30")?.eligibility?.codes).toEqual(["unsupported_type"]);
    expect(cardOf(b, "CYC-31")?.eligibility?.codes).toEqual(["has_subtasks"]);
    expect(cardOf(b, "CYC-33")?.eligibility?.codes).toEqual(["unsupported_type"]);
    // CYC-584: board actions also omit `approve` for unsupported types, Epics and parents, while keeping `return` if pending.
    expect(cardOf(b, "CYC-30")?.actions).toEqual([]);
    expect(cardOf(b, "CYC-31")?.actions).toEqual([]);
    expect(cardOf(b, "CYC-32")?.actions).toEqual(["approve"]);
    expect(cardOf(b, "CYC-33")?.actions).toEqual(["return"]);
    expect(t.gets).not.toContain(30);
    expect(t.gets).not.toContain(31);
    expect(t.gets).not.toContain(33);
  });

  test("a blocker moving, with the card's updatedAt unchanged, is seen once the entry expires", async () => {
    t.ready(40, 2);
    Object.assign(t.issues.get(40) ?? {}, {
      links: [{ kind: "blocks", direction: "inward", columnId: 3 }],
    });
    expect(cardOf(await board(), "CYC-40")?.eligibility?.codes).toEqual(["blocked_by_issue"]);
    Object.assign(t.issues.get(40) ?? {}, {
      links: [{ kind: "blocks", direction: "inward", columnId: 4 }],
    });
    expect(cardOf(await board(), "CYC-40")?.eligibility?.codes).toEqual(["blocked_by_issue"]);
    expect(cardOf(await board(45_000), "CYC-40")?.eligibility).toEqual({
      ok: true,
      codes: [],
      summary: null,
    });
  });

  test("a 大档 card is checked again after 60 s", async () => {
    t.labels.push({ id: 77, name: "完整流程" });
    t.ready(50, 2, [77]);
    t.gets = [];
    t.docReads = 0;
    const b = await board();
    expect(cardOf(b, "CYC-50")?.eligibility?.codes).toContain("full_flow_docs");
    expect(t.docReads).toBe(1);
    await board();
    expect(t.docReads).toBe(1);
    await board(61_000);
    expect(t.docReads).toBe(2);
  });

  test("an over-budget or failing card keeps its earlier answer while unchanged", async () => {
    t.ready(60, 2);
    expect(cardOf(await board(), "CYC-60")?.eligibility?.ok).toBe(true);
    t.failGet.add(60);
    expect(cardOf(await board(61_000), "CYC-60")?.eligibility?.ok).toBe(true);
    t.failGet.clear();
  });

  test("past the budget, the rest are unknown", async () => {
    for (let n = 100; n < 150; n++) t.ready(n, 1);
    t.gets = [];
    const b = await board();
    const unknown = b.columns
      .flatMap((c) => c.cards)
      .filter((c) => c.eligibility?.codes.includes("unknown"));
    expect(t.gets.length).toBeLessThanOrEqual(40);
    expect(unknown.length).toBeGreaterThan(0);
  });
});

describe("loop/operator/actions", () => {
  test("list answers in the schema, undo needs confirmed and says why it refuses", async () => {
    const id = store.action("CYC-71", "operator_cancel_turn", {
      actor: "operator",
      actorKind: "operator",
      reason: "stuck in /Users/x/secret",
    });
    const listed = LoopOperatorActionsListResultSchema.parse(
      (await call("loop/operator/actions/list", { project: "CYC" })).result,
    );
    expect(listed.actions.find((a) => a.id === id)).toMatchObject({
      identifier: "CYC-71",
      verb: "cancel_turn",
      reversible: false,
      undoneAt: null,
      summary: "stuck in [path]",
    });
    expect(JSON.stringify(listed)).not.toContain("/Users");
    const unconfirmed = await call("loop/operator/actions/undo", { project: "CYC", actionId: id });
    expect(unconfirmed.error?.data?.reason).toBe("confirmation_required");
    const refused = await call("loop/operator/actions/undo", {
      project: "CYC",
      actionId: id,
      confirmed: true,
    });
    expect(refused.error?.data?.reason).toBe("not_undoable");
  });
});

describe("loop/run/cancel and loop/run/dismiss (CYC-484, CYC-590)", () => {
  const cancelTracker = new FakeTracker();
  const activeTurns = new Set<string>();
  const steppingKeys = new Set<string>();
  let lockBusy = false;
  let cancelStore: SqliteStore;
  let cancelSrv: InProcess;

  const ask = (method: string, params?: unknown): Promise<Reply> => cancelSrv.ask(method, params);

  const cancel = (over: Record<string, unknown>) =>
    ask("loop/run/cancel", {
      project: "CYC",
      key: "CYC-301",
      actor: "james",
      actorKind: "desktop",
      ...over,
    });

  const dismiss = (over: Record<string, unknown>) =>
    ask("loop/run/dismiss", {
      project: "CYC",
      key: "CYC-301",
      actor: "james",
      actorKind: "desktop",
      ...over,
    });

  beforeAll(async () => {
    const sub = join(dir, "cancel");
    mkdirSync(sub);
    const configPath = join(sub, "loop.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        projects: [
          {
            name: "Cycle",
            projectKey: "CYC",
            repo: { url: "https://github.com/clawdot/cycle.git", forge: "github" },
            token: "ghp_X",
          },
        ],
      }),
    );
    chmodSync(configPath, 0o600);
    cancelStore = SqliteStore.open(sub, now);
    cancelSrv = await serve(
      ConfigSchema.parse(JSON.parse(readFileSync(configPath, "utf8"))),
      () => undefined,
      {
        version: "9.9.9",
        startedAt: new Date("2026-11-26T07:00:00.000Z"),
        now,
        log: () => undefined,
        projects: [
          {
            projectKey: "CYC",
            tracker: cancelTracker,
            store: cancelStore,
            labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
            workers: 1,
            cancelRun: async (key) => activeTurns.delete(key),
            runIfInactive: async (key, fn) =>
              steppingKeys.has(key)
                ? { status: "active" as const }
                : lockBusy
                  ? { status: "busy" as const }
                  : { status: "ok" as const, value: await fn() },
          },
        ],
      },
    );
  });
  afterAll(() => cancelSrv.close());

  test("ends a blocked run to done with expect=blocked, records actor audit/event, removes blocked notice, and does not touch tracker", async () => {
    cancelTracker.seed(301, 4, []);
    cancelTracker.writes.length = 0;
    await cancelStore.save(
      run("CYC-301", {
        phase: "blocked",
        blockedReason: "worktree missing",
        resumeFrom: "dev",
        devSessionId: "s-301",
        cleanedAt: null,
      }),
    );

    const beforeNotices = LoopNoticesListResultSchema.parse(
      (await ask("loop/notices/list", { project: "CYC" })).result,
    ).notices;
    expect(beforeNotices.some((n) => n.key === "CYC-301" && n.kind === "blocked")).toBe(true);

    const beforeActions = cancelStore.actions("CYC-301").length;
    const beforeEvents = (await cancelStore.events()).filter((e) => e.run === "CYC-301").length;

    clock += 1000;
    const result = LoopRunCancelResultSchema.parse(
      (await cancel({ key: "CYC-301", expect: "blocked" })).result,
    );
    expect(result).toEqual({ cancelled: true, fromPhase: "blocked" });

    const saved = await cancelStore.load("CYC-301");
    expect(saved).toMatchObject({
      phase: "done",
      blockedReason: null,
      resumeFrom: null,
      cleanedAt: null,
    });

    const actions = cancelStore.actions("CYC-301");
    expect(actions).toHaveLength(beforeActions + 1);
    expect(actions.at(-1)).toMatchObject({
      kind: "run_cancel",
      data: {
        actor: "james",
        actorKind: "desktop",
        cancelled: true,
        fromPhase: "blocked",
      },
    });

    const events = (await cancelStore.events()).filter((e) => e.run === "CYC-301");
    expect(events).toHaveLength(beforeEvents + 1);
    expect(events.at(-1)).toMatchObject({
      run: "CYC-301",
      kind: "run_cancelled",
      actor: "james",
      actorKind: "desktop",
      fromPhase: "blocked",
    });

    const afterNotices = LoopNoticesListResultSchema.parse(
      (await ask("loop/notices/list", { project: "CYC" })).result,
    ).notices;
    expect(afterNotices.some((n) => n.key === "CYC-301")).toBe(false);

    // Tracker ticket column is untouched (already Done).
    expect(cancelTracker.writes).toEqual([]);
    expect(cancelTracker.issues.get(301)?.columnId).toBe(4);
  });

  test("active run cancel keeps current semantics and return contract without marking done, and never ends a blocked run", async () => {
    await cancelStore.save(run("CYC-302", { phase: "dev", devSessionId: "s-302" }));
    activeTurns.add("CYC-302");
    const beforeActions = cancelStore.actions("CYC-302").length;
    const beforeEvents = (await cancelStore.events()).filter((e) => e.run === "CYC-302").length;

    const result = LoopRunCancelResultSchema.parse(
      (await cancel({ key: "CYC-302", actor: "ops", actorKind: "operator" })).result,
    );
    expect(result).toEqual({ cancelled: true, fromPhase: "active" });
    expect(activeTurns.has("CYC-302")).toBe(false);

    // Active cancel interrupts the turn; it does not converge the run to done.
    const saved = await cancelStore.load("CYC-302");
    expect(saved?.phase).toBe("dev");

    const actions = cancelStore.actions("CYC-302");
    expect(actions).toHaveLength(beforeActions + 1);
    expect(actions.at(-1)).toMatchObject({
      kind: "run_cancel",
      data: { actor: "ops", actorKind: "operator", cancelled: true },
    });

    const events = (await cancelStore.events()).filter((e) => e.run === "CYC-302");
    expect(events).toHaveLength(beforeEvents);

    // Default expect="active" (operator / watchdog / drawer) must NEVER dismiss a blocked run.
    const blockedRun = await cancelStore.save(
      run("CYC-306", { phase: "blocked", blockedReason: "needs human", resumeFrom: "dev" }),
    );
    expect(
      LoopRunCancelResultSchema.parse(
        (await cancel({ key: "CYC-306", actor: "supervisor", actorKind: "supervisor" })).result,
      ),
    ).toEqual({ cancelled: false });
    expect(await cancelStore.load("CYC-306")).toEqual(blockedRun);
  });

  test("expect=blocked on a run with a live turn does not cancel the turn and returns cancelled:false with reason:not_blocked", async () => {
    await cancelStore.save(run("CYC-307", { phase: "dev", devSessionId: "s-307" }));
    activeTurns.add("CYC-307");
    const result = LoopRunCancelResultSchema.parse(
      (await cancel({ key: "CYC-307", expect: "blocked" })).result,
    );
    expect(result).toEqual({ cancelled: false, reason: "not_blocked" });
    expect(activeTurns.has("CYC-307")).toBe(true);
    expect((await cancelStore.load("CYC-307"))?.phase).toBe("dev");
    activeTurns.delete("CYC-307");
  });

  test("expect=blocked refuses with conflict while the engine is actively stepping the key", async () => {
    const blockedRun = await cancelStore.save(
      run("CYC-308", { phase: "blocked", blockedReason: "stuck", resumeFrom: "dev" }),
    );
    steppingKeys.add("CYC-308");
    try {
      const reply = await cancel({ key: "CYC-308", expect: "blocked" });
      expect(reply.error).toMatchObject({ code: -32602, data: { reason: "conflict" } });
      expect(await cancelStore.load("CYC-308")).toEqual(blockedRun);
    } finally {
      steppingKeys.delete("CYC-308");
    }
  });

  test("done or non-active non-blocked run returns cancelled:false and changes nothing", async () => {
    const doneRun = await cancelStore.save(run("CYC-303", { phase: "done" }));
    const idleDevRun = await cancelStore.save(run("CYC-304", { phase: "dev" }));
    const beforeDoneEvents = (await cancelStore.events()).filter((e) => e.run === "CYC-303").length;
    const beforeIdleEvents = (await cancelStore.events()).filter((e) => e.run === "CYC-304").length;

    clock += 5000;
    expect(
      LoopRunCancelResultSchema.parse((await cancel({ key: "CYC-303", expect: "blocked" })).result),
    ).toEqual({
      cancelled: false,
      reason: "not_blocked",
    });
    expect(LoopRunCancelResultSchema.parse((await cancel({ key: "CYC-304" })).result)).toEqual({
      cancelled: false,
    });
    expect(
      LoopRunCancelResultSchema.parse((await cancel({ key: "CYC-999", expect: "blocked" })).result),
    ).toEqual({
      cancelled: false,
      reason: "not_blocked",
    });

    expect(await cancelStore.load("CYC-303")).toEqual(doneRun);
    expect(await cancelStore.load("CYC-304")).toEqual(idleDevRun);
    expect((await cancelStore.events()).filter((e) => e.run === "CYC-303")).toHaveLength(
      beforeDoneEvents,
    );
    expect((await cancelStore.events()).filter((e) => e.run === "CYC-304")).toHaveLength(
      beforeIdleEvents,
    );
    expect(cancelStore.actions("CYC-303").at(-1)).toMatchObject({
      kind: "run_cancel",
      data: { actor: "james", actorKind: "desktop", cancelled: false },
    });
  });

  test("refuses missing or invalid actor / actorKind without modifying a blocked run", async () => {
    const blocked = await cancelStore.save(
      run("CYC-305", { phase: "blocked", blockedReason: "stuck", resumeFrom: "qa" }),
    );
    const beforeActions = cancelStore.actions("CYC-305").length;

    for (const over of [
      { key: "CYC-305", expect: "blocked", actor: undefined },
      { key: "CYC-305", expect: "blocked", actor: "" },
      { key: "CYC-305", expect: "blocked", actorKind: undefined },
      { key: "CYC-305", expect: "blocked", actorKind: "stranger" },
    ]) {
      const reply = await cancel(over);
      expect(reply.error).toMatchObject({ code: -32602, data: { reason: "actor_required" } });
    }

    expect(await cancelStore.load("CYC-305")).toEqual(blocked);
    expect(cancelStore.actions("CYC-305")).toHaveLength(beforeActions);
  });

  test("loop/run/dismiss ends a blocked run, never cancels active turns, and distinguishes conflict vs busy", async () => {
    cancelTracker.seed(309, 4, []);
    cancelTracker.writes.length = 0;
    const blocked = await cancelStore.save(
      run("CYC-309", {
        phase: "blocked",
        blockedReason: "needs human",
        resumeFrom: "dev",
        devSessionId: "s-309",
        cleanedAt: null,
      }),
    );

    // Busy lock returns busy (distinct from conflict for an active key) and leaves the run untouched.
    lockBusy = true;
    try {
      const busyReply = await dismiss({ key: "CYC-309" });
      expect(busyReply.error).toMatchObject({ code: -32602, data: { reason: "busy" } });
      expect(await cancelStore.load("CYC-309")).toEqual(blocked);
    } finally {
      lockBusy = false;
    }

    // Active key returns conflict and leaves the run untouched.
    steppingKeys.add("CYC-309");
    try {
      const conflictReply = await dismiss({ key: "CYC-309" });
      expect(conflictReply.error).toMatchObject({ code: -32602, data: { reason: "conflict" } });
      expect(await cancelStore.load("CYC-309")).toEqual(blocked);
    } finally {
      steppingKeys.delete("CYC-309");
    }

    // Missing/invalid actor returns actor_required.
    expect((await dismiss({ key: "CYC-309", actor: "" })).error).toMatchObject({
      code: -32602,
      data: { reason: "actor_required" },
    });

    // Idle blocked run converges to done, records action/event, removes notice, leaves tracker untouched.
    expect((await dismiss({ key: "CYC-309" })).result).toEqual({ dismissed: true });
    expect(await cancelStore.load("CYC-309")).toMatchObject({
      phase: "done",
      blockedReason: null,
      resumeFrom: null,
      cleanedAt: null,
    });
    expect(cancelTracker.writes).toEqual([]);
    const afterNotices = LoopNoticesListResultSchema.parse(
      (await ask("loop/notices/list", { project: "CYC" })).result,
    ).notices;
    expect(afterNotices.some((n) => n.key === "CYC-309")).toBe(false);

    // Already done or active turn -> dismissed:false with reason:not_blocked, active turn untouched.
    expect((await dismiss({ key: "CYC-309" })).result).toEqual({
      dismissed: false,
      reason: "not_blocked",
    });
    await cancelStore.save(run("CYC-310", { phase: "dev", devSessionId: "s-310" }));
    activeTurns.add("CYC-310");
    try {
      expect((await dismiss({ key: "CYC-310" })).result).toEqual({
        dismissed: false,
        reason: "not_blocked",
      });
      expect(activeTurns.has("CYC-310")).toBe(true);
    } finally {
      activeTurns.delete("CYC-310");
    }
  });
});

describe("team-prefixed projectKey (infra.CYC) ticket key normalization (CYC-622)", () => {
  const teamTracker = new FakeTracker();
  teamTracker.columns = [
    { id: 1, name: "Backlog", stateType: "backlog", position: 0 },
    { id: 2, name: "Todo", stateType: "unstarted", position: 1 },
    { id: 3, name: "In Progress", stateType: "started", position: 2 },
    { id: 4, name: "In Review", stateType: "started", position: 3 },
    { id: 5, name: "Blocked", stateType: "started", position: 4 },
    { id: 6, name: "Done", stateType: "completed", position: 5 },
  ];
  let teamStore: SqliteStore;
  let teamServer: InProcess;

  beforeAll(async () => {
    const teamDir = join(dir, "team-prefixed");
    mkdirSync(teamDir, { recursive: true });
    teamStore = SqliteStore.open(teamDir, now);
    teamServer = await serve(
      ConfigSchema.parse({
        projects: [
          {
            name: "Cycle",
            projectKey: "infra.CYC",
            repo: { url: "https://github.com/clawdot/cycle.git", forge: "github" },
            token: "ghp_SECRET_TEAM",
          },
        ],
      }),
      () => undefined,
      {
        version: "9.9.9",
        startedAt: new Date("2026-11-26T07:00:00.000Z"),
        now,
        log: () => {},
        projects: [
          {
            projectKey: "infra.CYC",
            tracker: teamTracker,
            store: teamStore,
            labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
            workers: 1,
          },
        ],
      },
    );
  });

  const actTeam = (verb: string, keys: string[], confirmed = false) =>
    teamServer.ask("loop/tickets/act", {
      project: "infra.CYC",
      verb,
      keys,
      confirmed,
      actor: "james",
      actorKind: "desktop",
    });

  test("loop/tickets/act accepts team-prefixed (case-insensitive) and short keys, rejects other teams/projects", async () => {
    teamTracker.seed(608, 5, [11], "blocked with auto");
    const res = LoopTicketsActResultSchema.parse(
      (await actTeam("to_todo", ["infra.CYC-608"])).result,
    );
    expect(res.results).toEqual([{ key: "infra.CYC-608", status: "ok" }]);
    expect(teamTracker.issues.get(608)).toMatchObject({ columnId: 2, labelIds: [11] });
    expect(teamStore.actions("infra.CYC-608").at(-1)).toMatchObject({
      kind: "ticket_to_todo",
      data: { actor: "james", actorKind: "desktop", status: "ok" },
    });

    teamTracker.seed(609, 2, [11], "in todo");
    const back = LoopTicketsActResultSchema.parse(
      (await actTeam("to_backlog", ["INFRA.CYC-609"])).result,
    );
    expect(back.results).toEqual([{ key: "INFRA.CYC-609", status: "ok" }]);
    expect(teamTracker.issues.get(609)).toMatchObject({ columnId: 1, labelIds: [] });

    teamTracker.seed(610, 1, [12], "backlog pending");
    Object.assign(teamTracker.issues.get(610) ?? {}, { description: readyDescription });
    const approved = LoopTicketsActResultSchema.parse(
      (await actTeam("approve", ["infra.CYC-610"], true)).result,
    );
    expect(approved.results).toEqual([{ key: "infra.CYC-610", status: "ok" }]);
    expect(teamTracker.issues.get(610)).toMatchObject({ columnId: 2, labelIds: [11] });

    teamTracker.seed(611, 1, [12], "backlog return");
    const returned = LoopTicketsActResultSchema.parse(
      (await actTeam("return", ["infra.CYC-611"])).result,
    );
    expect(returned.results).toEqual([{ key: "infra.CYC-611", status: "ok" }]);
    expect(teamTracker.issues.get(611)).toMatchObject({ columnId: 1, labelIds: [13] });

    teamTracker.seed(612, 5, [11], "short key blocked");
    const shortRes = LoopTicketsActResultSchema.parse(
      (await actTeam("to_todo", ["CYC-612"])).result,
    );
    expect(shortRes.results).toEqual([{ key: "CYC-612", status: "ok" }]);
    expect(teamTracker.issues.get(612)).toMatchObject({ columnId: 2, labelIds: [11] });

    teamTracker.seed(613, 5, [11], "other team untouched");
    teamTracker.writes.length = 0;
    const rejected = LoopTicketsActResultSchema.parse(
      (await actTeam("to_todo", ["other.CYC-613", "ABC-613"])).result,
    );
    expect(rejected.results).toEqual([
      { key: "other.CYC-613", status: "skipped", reason: "not_found" },
      { key: "ABC-613", status: "skipped", reason: "not_found" },
    ]);
    expect(teamTracker.writes).toEqual([]);
    expect(teamTracker.issues.get(613)).toMatchObject({ columnId: 5, labelIds: [11] });
  });

  test("loop/ticket/get accepts team-prefixed and short keys, rejects other teams/projects", async () => {
    teamTracker.seed(614, 5, [11], "detail ticket");
    for (const key of ["infra.CYC-614", "INFRA.CYC-614", "CYC-614"]) {
      const detail = LoopTicketDetailSchema.parse(
        (await teamServer.ask("loop/ticket/get", { project: "infra.CYC", key })).result,
      );
      expect(detail.title).toBe("detail ticket");
    }
    for (const key of ["other.CYC-614", "ABC-614"]) {
      const reply = await teamServer.ask("loop/ticket/get", { project: "infra.CYC", key });
      expect(reply.error).toMatchObject({ code: -32602, data: { reason: "not_found" } });
    }
  });

  test("loop/intents/retry matches stuck intents by team-prefixed and short key, ignores other teams", async () => {
    const stickTeam = (runKey: string, issueNumber: number, dedupe: string) => {
      teamStore.intent(runKey, "comment", { issueId: 1, issueNumber }, dedupe);
      const id = teamStore.pendingIntents().find((i) => i.dedupe === dedupe)?.id ?? 0;
      teamStore.markIntent(id, "stuck", "error");
      return id;
    };
    const retryTeam = (key: string) =>
      teamServer.ask("loop/intents/retry", {
        project: "infra.CYC",
        key,
        actor: "james",
        actorKind: "desktop",
      });

    const id620 = stickTeam("CYC-620", 620, "team-r-1");
    expect((await retryTeam("other.CYC-620")).result).toEqual({ retried: 0 });
    expect((await retryTeam("ABC-620")).result).toEqual({ retried: 0 });
    expect(teamStore.stuckIntents().some((i) => i.id === id620)).toBe(true);

    expect((await retryTeam("infra.CYC-620")).result).toEqual({ retried: 1 });
    expect(teamStore.stuckIntents().some((i) => i.id === id620)).toBe(false);
    expect(teamStore.pendingIntents().find((i) => i.id === id620)).toMatchObject({
      status: "pending",
      attempts: 0,
      nextAt: null,
    });

    const id621 = stickTeam("CYC-621", 621, "team-r-2");
    expect((await retryTeam("INFRA.CYC-621")).result).toEqual({ retried: 1 });
    expect(teamStore.pendingIntents().find((i) => i.id === id621)).toMatchObject({
      status: "pending",
      attempts: 0,
      nextAt: null,
    });

    const id622 = stickTeam("infra.CYC-622", 622, "team-r-3");
    expect((await retryTeam("CYC-622")).result).toEqual({ retried: 1 });
    expect(teamStore.pendingIntents().find((i) => i.id === id622)).toMatchObject({
      status: "pending",
      attempts: 0,
      nextAt: null,
    });
  });
});
