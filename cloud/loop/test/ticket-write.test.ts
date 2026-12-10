import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LOOP_BOARD_GET,
  LOOP_TICKET_GET,
  LOOP_TICKETS_CREATE,
  LOOP_TICKETS_UPDATE,
  LoopTicketDetailSchema,
  LoopTicketsCreateResultSchema,
  LoopTicketsUpdateResultSchema,
} from "@cycle/protocol/loop";
import { ApiError, type ApiTracker, LoopApiHandler } from "../src/api.ts";
import { SqliteStore } from "../src/db/store.ts";
import { toIssue } from "../src/plan-mcp.ts";
import type { Issue, NewIssue, Priority } from "../src/types.ts";

const dir = mkdtempSync(join(tmpdir(), "loop-ticket-write-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let clock = Date.parse("2026-12-09T10:00:00.000Z");
const now = () => new Date(clock);

type IssueRow = {
  id: number;
  sequenceNumber: number;
  title: string;
  description: string;
  columnId: number;
  labelIds: number[];
  typeId: number;
  priority: Priority | null;
  parentId: number | null;
  updatedAt: string | null;
};

class WriteFakeTracker implements ApiTracker {
  failWith: Error | null = null;
  writeFailWith: Error | null = null;
  nextNumber = 10;
  columns = [
    { id: 1, name: "Backlog", stateType: "backlog", position: 0 },
    { id: 2, name: "Todo", stateType: "unstarted", position: 1 },
    { id: 3, name: "Doing", stateType: "started", position: 2 },
    { id: 4, name: "Done", stateType: "completed", position: 3 },
  ];
  labels = [
    { id: 11, name: "auto" },
    { id: 12, name: "待批准" },
    { id: 13, name: "Loop 跳过" },
  ];
  issueTypes = [
    { id: 20, name: "Feature" },
    { id: 21, name: "Bug" },
    { id: 22, name: "Design" },
    { id: 23, name: "Research" },
    { id: 24, name: "Epic" },
  ];
  issues = new Map<number, IssueRow>();
  createdInputs: NewIssue[] = [];
  updatePatches: { id: number; patch: Record<string, unknown> }[] = [];

  seed(n: number, over: Partial<IssueRow> = {}) {
    this.issues.set(n, {
      id: 100 + n,
      sequenceNumber: n,
      title: `ticket ${n}`,
      description: `body ${n}`,
      columnId: 1,
      labelIds: [],
      typeId: 20,
      priority: "medium",
      parentId: null,
      updatedAt: "2026-12-09T09:00:00.000Z",
      ...over,
    });
  }

  #checkRead() {
    if (this.failWith) throw this.failWith;
  }

  #checkWrite() {
    if (this.failWith) throw this.failWith;
    if (this.writeFailWith) throw this.writeFailWith;
  }

  async getProject() {
    this.#checkRead();
    return {
      data: {
        columns: this.columns,
        labels: this.labels,
        issueTypes: this.issueTypes,
      },
    };
  }

  async listRows(columnId: number) {
    this.#checkRead();
    return [...this.issues.values()].filter((i) => i.columnId === columnId);
  }

  async get(number: number): Promise<Issue> {
    this.#checkRead();
    const row = this.issues.get(number);
    if (!row) throw new Error("not found 404");
    return toIssue(row, "CYC");
  }

  async listComments() {
    this.#checkRead();
    return [];
  }

  async moveToColumn(issue: Pick<Issue, "id">, columnId: number) {
    this.#checkWrite();
    for (const row of this.issues.values()) if (row.id === issue.id) row.columnId = columnId;
  }

  async setLabelIds(issue: Pick<Issue, "id">, labelIds: number[]) {
    this.#checkWrite();
    for (const row of this.issues.values()) if (row.id === issue.id) row.labelIds = labelIds;
  }

  async comment() {
    this.#checkWrite();
  }

  async createIssue(input: NewIssue): Promise<{ id: number; number: number }> {
    this.#checkWrite();
    this.createdInputs.push(input);
    const number = this.nextNumber++;
    const id = 100 + number;
    this.issues.set(number, {
      id,
      sequenceNumber: number,
      title: input.title,
      description: input.description,
      columnId: input.columnId,
      labelIds: [],
      typeId: input.typeId,
      priority: input.priority ?? null,
      parentId: input.parentId,
      updatedAt: now().toISOString(),
    });
    return { id, number };
  }

  async updateIssue(
    issue: Pick<Issue, "id">,
    patch: { title?: string; description?: string; priority?: Priority | null },
  ): Promise<void> {
    this.#checkWrite();
    this.updatePatches.push({ id: issue.id, patch });
    for (const row of this.issues.values()) {
      if (row.id !== issue.id) continue;
      if (patch.title !== undefined) row.title = patch.title;
      if (patch.description !== undefined) row.description = patch.description;
      if (patch.priority !== undefined) row.priority = patch.priority;
      clock += 1000;
      row.updatedAt = now().toISOString();
    }
  }
}

let tracker: WriteFakeTracker;
let store: SqliteStore;
let api: LoopApiHandler;
let dbSeq = 0;

beforeEach(() => {
  clock = Date.parse("2026-12-09T10:00:00.000Z");
  tracker = new WriteFakeTracker();
  const sub = join(dir, `t-${++dbSeq}`);
  mkdirSync(sub, { recursive: true });
  store = SqliteStore.open(sub, now);
  api = new LoopApiHandler({
    version: "test",
    startedAt: now(),
    now,
    log: () => {},
    projects: [
      {
        projectKey: "infra.CYC",
        tracker,
        store,
        workers: 1,
        labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
        eligibility: {
          maxCriteria: 8,
          featureType: "Feature",
          bugType: "Bug",
          designType: "Design",
          researchType: "Research",
        },
      },
    ],
  });
});

afterEach(() => {
  store?.close();
});

const actor = { actor: "alice (alice@test)", actorKind: "desktop" as const };

describe("loop/tickets/create", () => {
  test("creates a Backlog ticket with no auto/pending labels and no parent, and logs ticket_create", async () => {
    const res = LoopTicketsCreateResultSchema.parse(
      await api.call(LOOP_TICKETS_CREATE, {
        project: "infra.CYC",
        title: "  New board feature  ",
        body: "## 验收标准\n- done",
        priority: "high",
        ...actor,
      }),
    );
    expect(res).toEqual({ status: "ok", key: "CYC-10" });
    expect(tracker.createdInputs).toEqual([
      {
        typeId: 20,
        title: "New board feature",
        description: "## 验收标准\n- done",
        columnId: 1,
        parentId: null,
        priority: "high",
      },
    ]);
    const row = tracker.issues.get(10);
    expect(row).toMatchObject({
      columnId: 1,
      labelIds: [],
      parentId: null,
      typeId: 20,
      priority: "high",
    });

    const actions = store.actions("CYC-10");
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      runKey: "CYC-10",
      kind: "ticket_create",
      data: { actor: actor.actor, actorKind: "desktop", status: "ok" },
    });
  });

  test("supports Feature, Bug, Design, Research types and optional priority; rejects Epic", async () => {
    for (const [type, expectedTypeId] of [
      ["Feature", 20],
      ["Bug", 21],
      ["Design", 22],
      ["Research", 23],
    ] as const) {
      const res = LoopTicketsCreateResultSchema.parse(
        await api.call(LOOP_TICKETS_CREATE, {
          project: "infra.CYC",
          title: `ticket ${type}`,
          type,
          ...actor,
        }),
      );
      expect(res.status).toBe("ok");
      expect(tracker.createdInputs.at(-1)?.typeId).toBe(expectedTypeId);
      expect(tracker.createdInputs.at(-1)?.priority).toBeUndefined();
    }

    await expect(
      api.call(LOOP_TICKETS_CREATE, {
        project: "infra.CYC",
        title: "An epic",
        type: "Epic",
        ...actor,
      }),
    ).rejects.toMatchObject({ code: -32602, reason: "invalid_params" });
  });

  test("rejects empty/blank title, missing actor, and out-of-scope project", async () => {
    for (const title of ["", "   \n\t "]) {
      await expect(
        api.call(LOOP_TICKETS_CREATE, { project: "infra.CYC", title, ...actor }),
      ).rejects.toMatchObject({ code: -32602, reason: "invalid_params" });
    }
    await expect(
      api.call(LOOP_TICKETS_CREATE, { project: "infra.CYC", title: "Valid" }),
    ).rejects.toMatchObject({ code: -32602, reason: "actor_required" });
    await expect(
      api.call(
        LOOP_TICKETS_CREATE,
        { project: "infra.CYC", title: "Valid", ...actor },
        () => false,
      ),
    ).rejects.toMatchObject({ code: -32602, reason: "unknown_project" });
    expect(tracker.createdInputs).toHaveLength(0);
    expect(store.actions()).toHaveLength(0);
  });

  test("returns existing failure reason words (offline, forbidden, conflict, refused) and logs action", async () => {
    for (const [err, reason] of [
      [new Error("tracker request timed out"), "offline"],
      [new Error("tracker create_issue: HTTP 403"), "forbidden"],
      [new Error("tracker create_issue: HTTP 409"), "conflict"],
      [new Error("tracker create_issue: bad payload"), "refused"],
    ] as const) {
      tracker.writeFailWith = err;
      const res = LoopTicketsCreateResultSchema.parse(
        await api.call(LOOP_TICKETS_CREATE, {
          project: "infra.CYC",
          title: "Will fail",
          ...actor,
        }),
      );
      expect(res).toEqual({ status: "failed", reason });
    }
    const actions = store.actions().filter((a) => a.kind === "ticket_create");
    expect(actions.every((a) => a.runKey === "ticket:create")).toBe(true);
    expect(actions.map((a) => a.data)).toEqual([
      { actor: actor.actor, actorKind: "desktop", status: "failed", reason: "offline" },
      { actor: actor.actor, actorKind: "desktop", status: "failed", reason: "forbidden" },
      { actor: actor.actor, actorKind: "desktop", status: "failed", reason: "conflict" },
      { actor: actor.actor, actorKind: "desktop", status: "failed", reason: "refused" },
    ]);
  });

  test("invalidates board cache after creating a ticket", async () => {
    const before = (await api.call(LOOP_BOARD_GET, { project: "infra.CYC" })) as {
      columns: { stateType: string; cards: { key: string }[] }[];
    };
    expect(before.columns.find((c) => c.stateType === "backlog")?.cards).toEqual([]);

    await api.call(LOOP_TICKETS_CREATE, {
      project: "infra.CYC",
      title: "Fresh card",
      ...actor,
    });

    const after = (await api.call(LOOP_BOARD_GET, { project: "infra.CYC" })) as {
      columns: { stateType: string; cards: { key: string }[] }[];
    };
    expect(after.columns.find((c) => c.stateType === "backlog")?.cards.map((c) => c.key)).toEqual([
      "CYC-10",
    ]);
  });

  test("reuses the created key when retried with the same idempotencyKey and accepts bodies over 50k chars", async () => {
    const longBody = "a".repeat(60_000);
    const first = LoopTicketsCreateResultSchema.parse(
      await api.call(LOOP_TICKETS_CREATE, {
        project: "infra.CYC",
        title: "Idempotent ticket",
        body: longBody,
        idempotencyKey: "req-1",
        ...actor,
      }),
    );
    const retry = LoopTicketsCreateResultSchema.parse(
      await api.call(LOOP_TICKETS_CREATE, {
        project: "infra.CYC",
        title: "Idempotent ticket",
        body: longBody,
        idempotencyKey: "req-1",
        ...actor,
      }),
    );
    expect(first).toEqual({ status: "ok", key: "CYC-10" });
    expect(retry).toEqual({ status: "ok", key: "CYC-10" });
    expect(tracker.createdInputs).toHaveLength(1);
    expect(tracker.issues.get(10)?.description.length).toBe(60_000);
  });
});

describe("loop/tickets/update", () => {
  test("updates title, body, and priority of a Backlog ticket and logs ticket_update", async () => {
    tracker.seed(42, {
      columnId: 1,
      title: "Old title",
      description: "Old body",
      priority: "low",
      labelIds: [12],
      typeId: 21,
      updatedAt: "2026-12-09T09:00:00.000Z",
    });

    const detail = LoopTicketDetailSchema.parse(
      await api.call(LOOP_TICKET_GET, { project: "infra.CYC", key: "CYC-42" }),
    );
    expect(detail.updatedAt).toBe("2026-12-09T09:00:00.000Z");

    const res = LoopTicketsUpdateResultSchema.parse(
      await api.call(LOOP_TICKETS_UPDATE, {
        project: "infra.CYC",
        key: "CYC-42",
        title: "  Updated title  ",
        body: "## 验收标准\n- updated criterion",
        priority: "urgent",
        expectedUpdatedAt: detail.updatedAt,
        ...actor,
      }),
    );
    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      expect(res.key).toBe("CYC-42");
      expect(res.updatedAt).toBe("2026-12-09T10:00:01.000Z");
    }

    const row = tracker.issues.get(42);
    expect(row).toMatchObject({
      title: "Updated title",
      description: "## 验收标准\n- updated criterion",
      priority: "urgent",
      columnId: 1,
      labelIds: [12],
      typeId: 21,
    });

    const cleared = LoopTicketsUpdateResultSchema.parse(
      await api.call(LOOP_TICKETS_UPDATE, {
        project: "infra.CYC",
        key: "CYC-42",
        priority: null,
        expectedUpdatedAt: "2026-12-09T10:00:01.000Z",
        ...actor,
      }),
    );
    expect(cleared.status).toBe("ok");
    expect(tracker.issues.get(42)?.priority).toBeNull();

    const actions = store.actions("CYC-42");
    expect(actions.map((a) => ({ kind: a.kind, data: a.data }))).toEqual([
      {
        kind: "ticket_update",
        data: { actor: actor.actor, actorKind: "desktop", status: "ok" },
      },
      {
        kind: "ticket_update",
        data: { actor: actor.actor, actorKind: "desktop", status: "ok" },
      },
    ]);
  });

  test("returns not_allowed when ticket is not in Backlog and writes nothing", async () => {
    for (const [num, columnId] of [
      [50, 2],
      [51, 3],
      [52, 4],
    ] as const) {
      tracker.seed(num, { columnId, updatedAt: "2026-12-09T09:00:00.000Z" });
      const res = LoopTicketsUpdateResultSchema.parse(
        await api.call(LOOP_TICKETS_UPDATE, {
          project: "infra.CYC",
          key: `CYC-${num}`,
          title: "Attempted edit",
          expectedUpdatedAt: "2026-12-09T09:00:00.000Z",
          ...actor,
        }),
      );
      expect(res).toEqual({ status: "failed", reason: "not_allowed" });
      expect(tracker.issues.get(num)?.title).toBe(`ticket ${num}`);
    }
    expect(tracker.updatePatches).toHaveLength(0);
    expect(store.actions("CYC-50")[0]).toMatchObject({
      kind: "ticket_update",
      data: { actor: actor.actor, actorKind: "desktop", status: "failed", reason: "not_allowed" },
    });
  });

  test("returns conflict and writes nothing when expectedUpdatedAt differs from current updatedAt", async () => {
    tracker.seed(60, {
      columnId: 1,
      title: "Original",
      description: "Original body",
      priority: "medium",
      updatedAt: "2026-12-09T09:30:00.000Z",
    });

    const res = LoopTicketsUpdateResultSchema.parse(
      await api.call(LOOP_TICKETS_UPDATE, {
        project: "infra.CYC",
        key: "CYC-60",
        title: "Stale edit",
        body: "Stale body",
        priority: "urgent",
        expectedUpdatedAt: "2026-12-09T09:00:00.000Z",
        ...actor,
      }),
    );
    expect(res).toEqual({ status: "failed", reason: "conflict" });
    expect(tracker.updatePatches).toHaveLength(0);
    expect(tracker.issues.get(60)).toMatchObject({
      title: "Original",
      description: "Original body",
      priority: "medium",
    });
    expect(store.actions("CYC-60")[0]).toMatchObject({
      kind: "ticket_update",
      data: { actor: actor.actor, actorKind: "desktop", status: "failed", reason: "conflict" },
    });
  });

  test("returns conflict when server updatedAt is missing even if expectedUpdatedAt is null", async () => {
    tracker.seed(62, {
      columnId: 1,
      title: "No timestamp",
      updatedAt: null,
    });
    const res = LoopTicketsUpdateResultSchema.parse(
      await api.call(LOOP_TICKETS_UPDATE, {
        project: "infra.CYC",
        key: "CYC-62",
        title: "Overwrite attempt",
        expectedUpdatedAt: null,
        ...actor,
      }),
    );
    expect(res).toEqual({ status: "failed", reason: "conflict" });
    expect(tracker.updatePatches).toHaveLength(0);
    expect(tracker.issues.get(62)?.title).toBe("No timestamp");
  });

  test("returns conflict when ticket has an active run or pending intent", async () => {
    tracker.seed(63, { columnId: 1, updatedAt: "2026-12-09T09:00:00.000Z" });
    const guardedApi = new LoopApiHandler({
      version: "test",
      startedAt: now(),
      now,
      log: () => {},
      projects: [
        {
          projectKey: "infra.CYC",
          tracker,
          store,
          workers: 1,
          labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
          runIfInactive: async () => ({ status: "active" }),
        },
      ],
    });
    const activeRes = LoopTicketsUpdateResultSchema.parse(
      await guardedApi.call(LOOP_TICKETS_UPDATE, {
        project: "infra.CYC",
        key: "CYC-63",
        title: "During active run",
        expectedUpdatedAt: "2026-12-09T09:00:00.000Z",
        ...actor,
      }),
    );
    expect(activeRes).toEqual({ status: "failed", reason: "conflict" });
    expect(tracker.updatePatches).toHaveLength(0);

    store.intent("CYC-63", "move", { issueId: 163, issueNumber: 63, columnId: 2 }, "move:CYC-63:1");
    const intentRes = LoopTicketsUpdateResultSchema.parse(
      await api.call(LOOP_TICKETS_UPDATE, {
        project: "infra.CYC",
        key: "CYC-63",
        title: "During pending intent",
        expectedUpdatedAt: "2026-12-09T09:00:00.000Z",
        ...actor,
      }),
    );
    expect(intentRes).toEqual({ status: "failed", reason: "conflict" });
    expect(tracker.updatePatches).toHaveLength(0);
  });

  test("accepts updating a body longer than 50,000 characters", async () => {
    const longBody = "x".repeat(60_000);
    tracker.seed(64, { columnId: 1, description: longBody, updatedAt: "2026-12-09T09:00:00.000Z" });
    const res = LoopTicketsUpdateResultSchema.parse(
      await api.call(LOOP_TICKETS_UPDATE, {
        project: "infra.CYC",
        key: "CYC-64",
        body: `${longBody}!`,
        expectedUpdatedAt: "2026-12-09T09:00:00.000Z",
        ...actor,
      }),
    );
    expect(res.status).toBe("ok");
    expect(tracker.issues.get(64)?.description.length).toBe(60_001);
  });

  test("returns not_found for missing ticket and existing reason words on tracker errors", async () => {
    const missing = LoopTicketsUpdateResultSchema.parse(
      await api.call(LOOP_TICKETS_UPDATE, {
        project: "infra.CYC",
        key: "CYC-999",
        title: "Nope",
        expectedUpdatedAt: "2026-12-09T09:00:00.000Z",
        ...actor,
      }),
    );
    expect(missing).toEqual({ status: "failed", reason: "not_found" });

    tracker.seed(61, { columnId: 1, updatedAt: "2026-12-09T09:00:00.000Z" });
    tracker.failWith = new Error("tracker request timed out");
    const offline = LoopTicketsUpdateResultSchema.parse(
      await api.call(LOOP_TICKETS_UPDATE, {
        project: "infra.CYC",
        key: "CYC-61",
        title: "Offline",
        expectedUpdatedAt: "2026-12-09T09:00:00.000Z",
        ...actor,
      }),
    );
    expect(offline).toEqual({ status: "failed", reason: "offline" });

    tracker.failWith = null;
    tracker.writeFailWith = new Error("tracker update_issue: HTTP 403");
    const forbidden = LoopTicketsUpdateResultSchema.parse(
      await api.call(LOOP_TICKETS_UPDATE, {
        project: "infra.CYC",
        key: "CYC-61",
        title: "Forbidden",
        expectedUpdatedAt: "2026-12-09T09:00:00.000Z",
        ...actor,
      }),
    );
    expect(forbidden).toEqual({ status: "failed", reason: "forbidden" });
  });

  test("rejects invalid params (blank title, no fields, missing expectedUpdatedAt, missing actor, out-of-scope)", async () => {
    const base = {
      project: "infra.CYC",
      key: "CYC-1",
      expectedUpdatedAt: "2026-12-09T09:00:00.000Z",
      ...actor,
    };
    await expect(api.call(LOOP_TICKETS_UPDATE, { ...base, title: "   " })).rejects.toBeInstanceOf(
      ApiError,
    );
    await expect(api.call(LOOP_TICKETS_UPDATE, base)).rejects.toMatchObject({
      code: -32602,
      reason: "invalid_params",
    });
    await expect(
      api.call(LOOP_TICKETS_UPDATE, { project: "infra.CYC", key: "CYC-1", title: "x", ...actor }),
    ).rejects.toMatchObject({ code: -32602, reason: "invalid_params" });
    await expect(
      api.call(LOOP_TICKETS_UPDATE, {
        project: "infra.CYC",
        key: "CYC-1",
        title: "x",
        expectedUpdatedAt: "2026-12-09T09:00:00.000Z",
      }),
    ).rejects.toMatchObject({ code: -32602, reason: "actor_required" });
    await expect(
      api.call(LOOP_TICKETS_UPDATE, { ...base, title: "x" }, () => false),
    ).rejects.toMatchObject({ code: -32602, reason: "unknown_project" });
  });
});
