import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LOOP_BOARD_GET,
  LOOP_TICKET_GET,
  LOOP_TICKETS_ACT,
  LoopBoardSchema,
  LoopTicketDetailSchema,
  type LoopTicketDocument,
  type LoopTicketDocumentPin,
  type LoopTicketDocumentPinInput,
  LoopTicketsActResultSchema,
} from "@cycle/protocol/loop";
import { ApiError, type ApiTracker, LoopApiHandler } from "../src/api.ts";
import { SqliteStore } from "../src/db/store.ts";
import { toIssue } from "../src/plan-mcp.ts";
import { createGatewayTicketDocuments, type TicketDocumentsPort } from "../src/ports/documents.ts";
import type { Issue, Priority } from "../src/types.ts";

const dir = mkdtempSync(join(tmpdir(), "loop-ticket-approve-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let clock = Date.parse("2026-12-10T10:00:00.000Z");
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

class ApproveFakeTracker implements ApiTracker {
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
    { id: 22, name: "Epic" },
  ];
  issues = new Map<number, IssueRow>();
  writes: string[] = [];
  comments: { number: number; text: string }[] = [];
  failMoveWith: Error | null = null;
  failLabelsWith: Error | null = null;
  omitDescriptionInList = false;

  seed(n: number, over: Partial<IssueRow> = {}) {
    this.issues.set(n, {
      id: 100 + n,
      sequenceNumber: n,
      title: `ticket ${n}`,
      description: "## 背景\n说明\n\n## 验收标准\n1. 第一条\n2. 第二条\n",
      columnId: 1,
      labelIds: [],
      typeId: 20,
      priority: "high",
      parentId: null,
      updatedAt: "2026-12-10T09:00:00.000Z",
      ...over,
    });
  }

  async getProject() {
    return {
      data: {
        columns: this.columns,
        labels: this.labels,
        issueTypes: this.issueTypes,
      },
    };
  }

  async listRows(columnId: number) {
    return [...this.issues.values()]
      .filter((i) => i.columnId === columnId)
      .map((row) => (this.omitDescriptionInList ? { ...row, description: "" } : { ...row }));
  }

  async get(number: number): Promise<Issue> {
    const row = this.issues.get(number);
    if (!row) throw new Error("not found 404");
    return toIssue(row, "infra.CYC");
  }

  async listComments() {
    return [];
  }

  async moveToColumn(issue: Pick<Issue, "id">, columnId: number) {
    if (this.failMoveWith) throw this.failMoveWith;
    this.writes.push(`move:${issue.id}:${columnId}`);
    for (const row of this.issues.values()) if (row.id === issue.id) row.columnId = columnId;
  }

  async setLabelIds(issue: Pick<Issue, "id">, labelIds: number[]) {
    if (this.failLabelsWith) throw this.failLabelsWith;
    this.writes.push(`labels:${issue.id}:${labelIds.join(",")}`);
    for (const row of this.issues.values()) if (row.id === issue.id) row.labelIds = [...labelIds];
  }

  async comment(issue: Issue, text: string) {
    this.writes.push(`comment:${issue.number}`);
    this.comments.push({ number: issue.number, text });
  }
}

class FakeTicketDocumentsPort implements TicketDocumentsPort {
  docs = new Map<string, LoopTicketDocument[]>();
  pins = new Map<string, Map<string, { version: number; pinnedBy: string; pinnedAt: string }>>();
  failListWith: Error | null = null;
  failPinWith: Error | null = null;
  failPinAfterFirst = false;
  failReleaseWith: Error | null = null;
  listCalls: string[] = [];
  pinCalls: {
    projectKey: string;
    ticketKey: string;
    pins: readonly LoopTicketDocumentPinInput[] | undefined;
  }[] = [];
  releaseCalls: string[] = [];

  #key(projectKey: string, ticketKey: string) {
    return `${projectKey}::${ticketKey}`;
  }

  linkDoc(projectKey: string, ticketKey: string, id: string, path: string, latestVersion = 1) {
    const k = this.#key(projectKey, ticketKey);
    const list = this.docs.get(k) ?? [];
    list.push({
      id,
      projectKey,
      path,
      createdBy: "alice",
      createdAt: "2026-12-10T08:00:00.000Z",
      latestVersion,
      linkedBy: "alice",
      linkedAt: "2026-12-10T08:05:00.000Z",
    });
    this.docs.set(k, list);
  }

  bumpDocVersion(projectKey: string, ticketKey: string, id: string, nextVersion: number) {
    const list = this.docs.get(this.#key(projectKey, ticketKey)) ?? [];
    const found = list.find((d) => d.id === id);
    if (!found) throw new Error(`doc ${id} not found`);
    found.latestVersion = nextVersion;
  }

  async listTicketDocuments(projectKey: string, ticketKey: string): Promise<LoopTicketDocument[]> {
    this.listCalls.push(`${projectKey}:${ticketKey}`);
    if (this.failListWith) throw this.failListWith;
    return (this.docs.get(this.#key(projectKey, ticketKey)) ?? []).map((d) => ({ ...d }));
  }

  async listTicketDocumentPins(
    projectKey: string,
    ticketKey: string,
  ): Promise<LoopTicketDocumentPin[]> {
    const k = this.#key(projectKey, ticketKey);
    const docs = this.docs.get(k) ?? [];
    const pinMap = this.pins.get(k);
    if (!pinMap) return [];
    const out: LoopTicketDocumentPin[] = [];
    for (const [docId, pin] of pinMap) {
      const doc = docs.find((d) => d.id === docId);
      if (!doc) continue;
      out.push({
        projectKey,
        ticketKey,
        documentId: docId,
        path: doc.path,
        pinnedVersion: pin.version,
        latestVersion: doc.latestVersion,
        updatedAfterPin: doc.latestVersion > pin.version,
        pinnedBy: pin.pinnedBy,
        pinnedAt: pin.pinnedAt,
      });
    }
    return out;
  }

  async pinTicketDocuments(
    projectKey: string,
    ticketKey: string,
    pins?: readonly LoopTicketDocumentPinInput[],
    pinnedBy = "desktop",
  ): Promise<LoopTicketDocumentPin[]> {
    this.pinCalls.push({ projectKey, ticketKey, pins });
    const k = this.#key(projectKey, ticketKey);
    if (this.failPinWith && !this.failPinAfterFirst) throw this.failPinWith;
    const targetPins =
      pins ??
      (this.docs.get(k) ?? []).map((doc) => ({ documentId: doc.id, version: doc.latestVersion }));
    const pinMap = new Map<string, { version: number; pinnedBy: string; pinnedAt: string }>();
    this.pins.set(k, pinMap);
    for (let i = 0; i < targetPins.length; i++) {
      const pin = targetPins[i];
      if (!pin) continue;
      pinMap.set(pin.documentId, {
        version: pin.version,
        pinnedBy,
        pinnedAt: now().toISOString(),
      });
      if (this.failPinAfterFirst && i === 0) {
        throw this.failPinWith ?? new Error("partial pin failure");
      }
    }
    return this.listTicketDocumentPins(projectKey, ticketKey);
  }

  async releaseTicketDocumentPins(projectKey: string, ticketKey: string): Promise<number> {
    this.releaseCalls.push(`${projectKey}:${ticketKey}`);
    if (this.failReleaseWith) throw this.failReleaseWith;
    const k = this.#key(projectKey, ticketKey);
    const prev = this.pins.get(k)?.size ?? 0;
    this.pins.delete(k);
    return prev;
  }

  async readTicketDocumentContent(
    projectKey: string,
    ticketKey: string,
    documentId: string,
    version?: number,
  ) {
    const pins = await this.listTicketDocumentPins(projectKey, ticketKey);
    const pin = pins.find((p) => p.documentId === documentId);
    if (!pin) throw new Error("not_found");
    const target = version ?? pin.pinnedVersion;
    if (target !== pin.pinnedVersion) {
      throw new Error(`pinned version ${target} not found for document ${documentId}`);
    }
    const docs = this.docs.get(this.#key(projectKey, ticketKey)) ?? [];
    const doc = docs.find((d) => d.id === documentId);
    if (!doc) throw new Error("not_found");
    return {
      pin,
      document: {
        id: doc.id,
        projectKey: doc.projectKey,
        path: doc.path,
        createdBy: doc.createdBy,
        createdAt: doc.createdAt,
        latestVersion: doc.latestVersion,
      },
      version: {
        documentId: doc.id,
        version: target,
        size: 0,
        sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        contentType: "text/markdown",
        createdBy: doc.createdBy,
        sessionId: null,
        createdAt: doc.createdAt,
        via: "api",
      },
      encoding: "utf8" as const,
      content: "",
    };
  }
}

let seq = 0;
let tracker: ApproveFakeTracker;
let docsPort: FakeTicketDocumentsPort;
let store: SqliteStore;
let logs: string[];
let handler: LoopApiHandler;

beforeEach(() => {
  seq += 1;
  clock = Date.parse("2026-12-10T10:00:00.000Z");
  const stateDir = join(dir, `run-${seq}`);
  mkdirSync(stateDir, { recursive: true });
  tracker = new ApproveFakeTracker();
  docsPort = new FakeTicketDocumentsPort();
  store = SqliteStore.open(stateDir, now);
  logs = [];
  handler = new LoopApiHandler({
    version: "test",
    startedAt: now(),
    now,
    log: (line) => logs.push(line),
    ticketDocuments: docsPort,
    projects: [
      {
        projectKey: "infra.CYC",
        tracker,
        store,
        workers: 1,
        labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
      },
    ],
  });
});

afterEach(() => {
  store.close();
});

const approve = (keys: string[], over: Record<string, unknown> = {}) =>
  handler.call(LOOP_TICKETS_ACT, {
    project: "infra.CYC",
    verb: "approve",
    keys,
    confirmed: true,
    actor: "Alice (alice@example.com)",
    actorKind: "desktop",
    ...over,
  });

const act = (verb: string, keys: string[], over: Record<string, unknown> = {}) =>
  handler.call(LOOP_TICKETS_ACT, {
    project: "infra.CYC",
    verb,
    keys,
    confirmed: true,
    actor: "Alice (alice@example.com)",
    actorKind: "desktop",
    ...over,
  });

describe("CYC-654 n2: approve readiness check, atomic document pinning, release and card data", () => {
  test("pins all linked documents at current version, moves to Todo and sets auto in one step", async () => {
    tracker.seed(10, { labelIds: [12] });
    docsPort.linkDoc("infra.CYC", "infra.CYC-10", "doc-spec", "tickets/infra.CYC-10/spec.md", 2);
    docsPort.linkDoc(
      "infra.CYC",
      "infra.CYC-10",
      "doc-design",
      "tickets/infra.CYC-10/design.md",
      1,
    );

    const res = LoopTicketsActResultSchema.parse(await approve(["CYC-10"]));
    expect(res.results).toEqual([{ key: "CYC-10", status: "ok" }]);
    expect(tracker.issues.get(10)).toMatchObject({ columnId: 2, labelIds: [11] });

    const pins = await docsPort.listTicketDocumentPins("infra.CYC", "infra.CYC-10");
    expect(pins.map((p) => [p.documentId, p.pinnedVersion, p.updatedAfterPin])).toEqual([
      ["doc-spec", 2, false],
      ["doc-design", 1, false],
    ]);
    expect(docsPort.listCalls).toEqual([]);
    expect(docsPort.pinCalls).toEqual([
      { projectKey: "infra.CYC", ticketKey: "infra.CYC-10", pins: undefined },
    ]);
  });

  test("preserves Loop 跳过 label on approve and supports parseCriteria headings while ignoring fenced code blocks", async () => {
    tracker.seed(15, {
      labelIds: [13],
      description: "### 验收标准：\n- [ ] 第一条\n- [x] 第二条\n",
    });
    tracker.seed(16, {
      description: "```md\n## 验收标准\n1. 代码块里的示例不算\n```\n",
    });

    const okRes = LoopTicketsActResultSchema.parse(await approve(["CYC-15"]));
    expect(okRes.results).toEqual([{ key: "CYC-15", status: "ok" }]);
    expect(tracker.issues.get(15)).toMatchObject({ columnId: 2, labelIds: [13, 11] });

    const fencedRes = LoopTicketsActResultSchema.parse(await approve(["CYC-16"]));
    expect(fencedRes.results).toEqual([
      expect.objectContaining({
        key: "CYC-16",
        status: "failed",
        reason: "missing_criteria",
        missing: ["missing_criteria"],
      }),
    ]);
    expect(tracker.issues.get(16)?.columnId).toBe(1);
  });

  test("rejects tickets missing priority or acceptance criteria, naming what is missing, without writing or pinning", async () => {
    tracker.seed(11, { priority: null });
    docsPort.linkDoc("infra.CYC", "infra.CYC-11", "doc-11", "tickets/infra.CYC-11/spec.md", 1);

    tracker.seed(12, { description: "## 背景\n只有背景没有标准\n" });
    docsPort.linkDoc("infra.CYC", "infra.CYC-12", "doc-12", "tickets/infra.CYC-12/spec.md", 1);

    tracker.seed(13, { priority: null, description: "空壳工单" });
    docsPort.linkDoc("infra.CYC", "infra.CYC-13", "doc-13", "tickets/infra.CYC-13/spec.md", 1);

    const res = LoopTicketsActResultSchema.parse(await approve(["CYC-11", "CYC-12", "CYC-13"]));
    expect(res.results[0]).toMatchObject({
      key: "CYC-11",
      status: "failed",
      reason: "missing_priority",
      missing: ["missing_priority"],
    });
    expect(res.results[0]?.status === "failed" && res.results[0].message).toBeTruthy();

    expect(res.results[1]).toMatchObject({
      key: "CYC-12",
      status: "failed",
      reason: "missing_criteria",
      missing: ["missing_criteria"],
    });
    expect(res.results[1]?.status === "failed" && res.results[1].message).toBeTruthy();

    expect(res.results[2]).toMatchObject({
      key: "CYC-13",
      status: "failed",
      reason: "missing_priority",
      missing: ["missing_priority", "missing_criteria"],
    });
    expect(res.results[2]?.status === "failed" && res.results[2].message).toBeTruthy();

    expect(tracker.writes).toEqual([]);
    for (const n of [11, 12, 13]) {
      expect(tracker.issues.get(n)?.columnId).toBe(1);
      expect(await docsPort.listTicketDocumentPins("infra.CYC", `infra.CYC-${n}`)).toEqual([]);
    }
  });

  test("approves a ready ticket with zero linked documents", async () => {
    tracker.seed(14);
    const res = LoopTicketsActResultSchema.parse(await approve(["CYC-14"]));
    expect(res.results).toEqual([{ key: "CYC-14", status: "ok" }]);
    expect(tracker.issues.get(14)).toMatchObject({ columnId: 2, labelIds: [11] });
    expect(await docsPort.listTicketDocumentPins("infra.CYC", "infra.CYC-14")).toEqual([]);
  });

  test("atomicity: if pinning fails, nothing moves and no half-pinned state remains", async () => {
    tracker.seed(20);
    docsPort.linkDoc("infra.CYC", "infra.CYC-20", "doc-a", "tickets/infra.CYC-20/a.md", 1);
    docsPort.linkDoc("infra.CYC", "infra.CYC-20", "doc-b", "tickets/infra.CYC-20/b.md", 2);

    docsPort.failPinWith = new Error("gateway documents unavailable");
    const directFailed = LoopTicketsActResultSchema.parse(await approve(["CYC-20"]));
    expect(directFailed.results).toEqual([
      {
        key: "CYC-20",
        status: "failed",
        reason: "pin_failed",
        message: "gateway documents unavailable",
      },
    ]);
    expect(tracker.writes).toEqual([]);
    expect(tracker.issues.get(20)?.columnId).toBe(1);

    docsPort.failPinAfterFirst = true;
    docsPort.failPinWith = new Error("version 2 not found on gateway");
    const pinFailed = LoopTicketsActResultSchema.parse(await approve(["CYC-20"]));
    expect(pinFailed.results).toEqual([
      {
        key: "CYC-20",
        status: "failed",
        reason: "pin_failed",
        message: "version 2 not found on gateway",
      },
    ]);
    expect(tracker.writes).toEqual([]);
    expect(tracker.issues.get(20)?.columnId).toBe(1);
    expect(await docsPort.listTicketDocumentPins("infra.CYC", "infra.CYC-20")).toEqual([]);
  });

  test("atomicity: if move or label write fails after pinning, pins and labels roll back with original reason", async () => {
    tracker.seed(21, { labelIds: [12] });
    docsPort.linkDoc("infra.CYC", "infra.CYC-21", "doc-a", "tickets/infra.CYC-21/a.md", 3);
    tracker.failMoveWith = new Error("tracker move failed 503");

    const moveFailed = LoopTicketsActResultSchema.parse(await approve(["CYC-21"]));
    expect(moveFailed.results).toEqual([
      {
        key: "CYC-21",
        status: "failed",
        reason: "offline",
        message: "tracker move failed 503",
      },
    ]);
    expect(tracker.issues.get(21)).toMatchObject({ columnId: 1, labelIds: [12] });
    expect(await docsPort.listTicketDocumentPins("infra.CYC", "infra.CYC-21")).toEqual([]);

    tracker.failMoveWith = null;
    tracker.failLabelsWith = new Error("tracker labels forbidden 403");
    const labelsFailed = LoopTicketsActResultSchema.parse(await approve(["CYC-21"]));
    expect(labelsFailed.results).toEqual([
      {
        key: "CYC-21",
        status: "failed",
        reason: "forbidden",
        message: "tracker labels forbidden 403",
      },
    ]);
    expect(tracker.issues.get(21)).toMatchObject({ columnId: 1, labelIds: [12] });
    expect(await docsPort.listTicketDocumentPins("infra.CYC", "infra.CYC-21")).toEqual([]);
  });

  test("to_backlog releases pins and re-approving pins the then-latest versions", async () => {
    tracker.seed(30);
    docsPort.linkDoc("infra.CYC", "infra.CYC-30", "doc-a", "tickets/infra.CYC-30/a.md", 1);
    docsPort.linkDoc("infra.CYC", "infra.CYC-30", "doc-b", "tickets/infra.CYC-30/b.md", 2);

    expect(LoopTicketsActResultSchema.parse(await approve(["CYC-30"])).results).toEqual([
      { key: "CYC-30", status: "ok" },
    ]);
    expect(
      (await docsPort.listTicketDocumentPins("infra.CYC", "infra.CYC-30")).map((p) => [
        p.documentId,
        p.pinnedVersion,
      ]),
    ).toEqual([
      ["doc-a", 1],
      ["doc-b", 2],
    ]);

    docsPort.bumpDocVersion("infra.CYC", "infra.CYC-30", "doc-a", 3);

    const boardUpdated = LoopBoardSchema.parse(
      await handler.call(LOOP_BOARD_GET, { project: "infra.CYC" }),
    );
    const todoCard = boardUpdated.columns[1]?.cards.find((c) => c.key === "CYC-30");
    expect(todoCard?.docUpdatedAfterPin).toBe(true);
    expect(todoCard?.documents?.map((d) => [d.id, d.pinnedVersion, d.updatedAfterPin])).toEqual([
      ["doc-a", 1, true],
      ["doc-b", 2, false],
    ]);

    const detailUpdated = LoopTicketDetailSchema.parse(
      await handler.call(LOOP_TICKET_GET, { project: "infra.CYC", key: "CYC-30" }),
    );
    expect(detailUpdated.docUpdatedAfterPin).toBe(true);
    expect(detailUpdated.documentPins).toHaveLength(2);
    expect(detailUpdated.documentPins?.find((p) => p.documentId === "doc-a")?.updatedAfterPin).toBe(
      true,
    );

    const movedBack = LoopTicketsActResultSchema.parse(await act("to_backlog", ["CYC-30"]));
    expect(movedBack.results).toEqual([{ key: "CYC-30", status: "ok" }]);
    expect(tracker.issues.get(30)).toMatchObject({ columnId: 1, labelIds: [] });
    expect(await docsPort.listTicketDocumentPins("infra.CYC", "infra.CYC-30")).toEqual([]);

    docsPort.bumpDocVersion("infra.CYC", "infra.CYC-30", "doc-b", 4);
    expect(LoopTicketsActResultSchema.parse(await approve(["CYC-30"])).results).toEqual([
      { key: "CYC-30", status: "ok" },
    ]);
    expect(
      (await docsPort.listTicketDocumentPins("infra.CYC", "infra.CYC-30")).map((p) => [
        p.documentId,
        p.pinnedVersion,
        p.updatedAfterPin,
      ]),
    ).toEqual([
      ["doc-a", 3, false],
      ["doc-b", 4, false],
    ]);
  });

  test("return verb on a backlog ticket also releases any leftover pins", async () => {
    tracker.seed(31, { labelIds: [12] });
    docsPort.linkDoc("infra.CYC", "infra.CYC-31", "doc-a", "tickets/infra.CYC-31/a.md", 1);
    await docsPort.pinTicketDocuments("infra.CYC", "infra.CYC-31", [
      { documentId: "doc-a", version: 1 },
    ]);

    const res = LoopTicketsActResultSchema.parse(await act("return", ["CYC-31"]));
    expect(res.results).toEqual([{ key: "CYC-31", status: "ok" }]);
    expect(await docsPort.listTicketDocumentPins("infra.CYC", "infra.CYC-31")).toEqual([]);
  });

  test("to_backlog rolls back move and labels if pin release fails, and keeps pins if move fails", async () => {
    tracker.seed(32);
    docsPort.linkDoc("infra.CYC", "infra.CYC-32", "doc-a", "tickets/infra.CYC-32/a.md", 2);
    expect(LoopTicketsActResultSchema.parse(await approve(["CYC-32"])).results).toEqual([
      { key: "CYC-32", status: "ok" },
    ]);

    tracker.failMoveWith = new Error("tracker move failed 503");
    const moveFailed = LoopTicketsActResultSchema.parse(await act("to_backlog", ["CYC-32"]));
    expect(moveFailed.results).toEqual([
      {
        key: "CYC-32",
        status: "failed",
        reason: "offline",
        message: "tracker move failed 503",
      },
    ]);
    expect(tracker.issues.get(32)).toMatchObject({ columnId: 2, labelIds: [11] });
    expect(await docsPort.listTicketDocumentPins("infra.CYC", "infra.CYC-32")).toHaveLength(1);

    tracker.failMoveWith = null;
    docsPort.failReleaseWith = new Error("gateway release unavailable");
    const releaseFailed = LoopTicketsActResultSchema.parse(await act("to_backlog", ["CYC-32"]));
    expect(releaseFailed.results).toEqual([
      {
        key: "CYC-32",
        status: "failed",
        reason: "pin_failed",
        message: "gateway release unavailable",
      },
    ]);
    expect(tracker.issues.get(32)).toMatchObject({ columnId: 2, labelIds: [11] });
    expect(await docsPort.listTicketDocumentPins("infra.CYC", "infra.CYC-32")).toHaveLength(1);
  });

  test("board card and ticket detail expose linked docs, priority, criteriaCount, readiness, and docUpdatedAfterPin", async () => {
    tracker.omitDescriptionInList = true;
    tracker.seed(40, {
      priority: "urgent",
      description: "## 验收标准\n1. A\n2. B\n3. C\n",
    });
    tracker.seed(41, {
      priority: null,
      description: "没有验收标准",
    });
    docsPort.linkDoc("infra.CYC", "infra.CYC-40", "doc-40", "tickets/infra.CYC-40/plan.md", 2);

    const board = LoopBoardSchema.parse(
      await handler.call(LOOP_BOARD_GET, { project: "infra.CYC" }),
    );
    const backlogCards = board.columns[0]?.cards ?? [];
    const c40 = backlogCards.find((c) => c.key === "CYC-40");
    const c41 = backlogCards.find((c) => c.key === "CYC-41");

    expect(c40).toMatchObject({
      priority: "urgent",
      criteriaCount: 3,
      readiness: { ok: true, missing: [] },
      docUpdatedAfterPin: false,
      actions: ["approve"],
    });
    expect(c40?.documents).toHaveLength(1);
    expect(c40?.documents?.[0]).toMatchObject({
      id: "doc-40",
      path: "tickets/infra.CYC-40/plan.md",
      latestVersion: 2,
      pinnedVersion: null,
      updatedAfterPin: false,
    });

    expect(c41).toMatchObject({
      priority: null,
      criteriaCount: 0,
      readiness: { ok: false, missing: ["missing_priority", "missing_criteria"] },
      docUpdatedAfterPin: false,
      actions: ["approve"],
    });
    expect(c41?.documents).toEqual([]);

    const d41 = LoopTicketDetailSchema.parse(
      await handler.call(LOOP_TICKET_GET, { project: "infra.CYC", key: "CYC-41" }),
    );
    expect(d41).toMatchObject({
      priority: null,
      acceptance: [],
      readiness: { ok: false, missing: ["missing_priority", "missing_criteria"] },
      documents: [],
      documentPins: [],
      docUpdatedAfterPin: false,
      actions: ["approve"],
    });
  });

  test("approve remains desktop-only and confirmed-only", async () => {
    tracker.seed(50);
    docsPort.linkDoc("infra.CYC", "infra.CYC-50", "doc-50", "tickets/infra.CYC-50/spec.md", 1);

    await expect(approve(["CYC-50"], { actorKind: "operator" })).rejects.toThrow(ApiError);
    await expect(approve(["CYC-50"], { confirmed: false })).rejects.toThrow(ApiError);
    expect(tracker.writes).toEqual([]);
    expect(await docsPort.listTicketDocumentPins("infra.CYC", "infra.CYC-50")).toEqual([]);
  });

  test("unfetched backlog cards beyond eligibility budget leave readiness and criteriaCount undefined when listing omits description", async () => {
    tracker.omitDescriptionInList = true;
    for (let i = 1; i <= 45; i++) {
      tracker.seed(100 + i, {
        priority: "high",
        description: "## 验收标准\n1. 可验证\n",
      });
    }

    const board = LoopBoardSchema.parse(
      await handler.call(LOOP_BOARD_GET, { project: "infra.CYC" }),
    );
    const backlogCards = board.columns[0]?.cards ?? [];
    expect(backlogCards).toHaveLength(45);

    const fetched = backlogCards.find((c) => c.key === "CYC-101");
    expect(fetched?.criteriaCount).toBe(1);
    expect(fetched?.readiness).toEqual({ ok: true, missing: [] });

    const unfetched = backlogCards.find((c) => c.key === "CYC-145");
    expect(unfetched?.criteriaCount).toBeUndefined();
    expect(unfetched?.readiness).toBeUndefined();
  });

  test("logs enum-only failure reason when return pin release or rollback fails", async () => {
    tracker.seed(61, { labelIds: [12] });
    docsPort.linkDoc("infra.CYC", "infra.CYC-61", "doc-61", "tickets/infra.CYC-61/spec.md", 1);
    docsPort.failReleaseWith = new Error("gateway 503 secret-details");

    const returned = LoopTicketsActResultSchema.parse(await act("return", ["CYC-61"]));
    expect(returned.results).toEqual([{ key: "CYC-61", status: "ok" }]);
    expect(
      logs.some(
        (line) =>
          line.includes("return") && line.includes("offline") && !line.includes("secret-details"),
      ),
    ).toBe(true);

    logs = [];
    tracker.seed(62);
    docsPort.linkDoc("infra.CYC", "infra.CYC-62", "doc-62", "tickets/infra.CYC-62/spec.md", 1);
    tracker.failMoveWith = new Error("tracker move 503");
    docsPort.failReleaseWith = new Error("gateway 403 secret-rollback-details");

    const moveFailed = LoopTicketsActResultSchema.parse(await approve(["CYC-62"]));
    expect(moveFailed.results).toEqual([
      { key: "CYC-62", status: "failed", reason: "offline", message: "tracker move 503" },
    ]);
    expect(
      logs.some(
        (line) =>
          line.includes("rollback") &&
          line.includes("forbidden") &&
          !line.includes("secret-rollback-details"),
      ),
    ).toBe(true);
  });

  test("createGatewayTicketDocuments calls n1 HTTP pin endpoints and surfaces gateway errors", async () => {
    const calls: { method: string; url: string; body?: unknown }[] = [];
    const pinRecord: LoopTicketDocumentPin = {
      projectKey: "infra.CYC",
      ticketKey: "CYC-60",
      documentId: "doc-60",
      path: "tickets/CYC-60/spec.md",
      pinnedVersion: 2,
      latestVersion: 2,
      updatedAfterPin: false,
      pinnedBy: "u1",
      pinnedAt: "2026-12-10T10:00:00.000Z",
    };
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      if (method === "GET" && url.endsWith("/documents")) {
        return new Response(
          JSON.stringify({
            documents: [
              {
                id: "doc-60",
                projectKey: "infra.CYC",
                path: "tickets/CYC-60/spec.md",
                createdBy: "u1",
                createdAt: "2026-12-10T09:00:00.000Z",
                latestVersion: 2,
                linkedBy: "u1",
                linkedAt: "2026-12-10T09:05:00.000Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (method === "POST" && url.endsWith("/documents/pins")) {
        return new Response(JSON.stringify({ pins: [pinRecord] }), { status: 200 });
      }
      if (method === "GET" && url.endsWith("/documents/pins")) {
        return new Response(JSON.stringify({ pins: [pinRecord] }), { status: 200 });
      }
      if (method === "DELETE" && url.endsWith("/documents/pins")) {
        return new Response(JSON.stringify({ released: 1 }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    }) as unknown as typeof fetch;

    const client = createGatewayTicketDocuments({
      baseUrl: "https://gw.example.com/",
      token: "tok-123",
      fetch: fakeFetch,
    });
    const docs = await client.listTicketDocuments("infra.CYC", "CYC-60");
    expect(docs).toHaveLength(1);
    const pinnedAll = await client.pinTicketDocuments("infra.CYC", "CYC-60");
    expect(pinnedAll).toEqual([pinRecord]);
    const pinned = await client.pinTicketDocuments("infra.CYC", "CYC-60", [
      { documentId: "doc-60", version: 2 },
    ]);
    expect(pinned).toEqual([pinRecord]);
    expect(await client.listTicketDocumentPins("infra.CYC", "CYC-60")).toEqual([pinRecord]);
    expect(await client.releaseTicketDocumentPins("infra.CYC", "CYC-60")).toBe(1);
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ["GET", "https://gw.example.com/v1/projects/infra.CYC/tickets/CYC-60/documents", undefined],
      ["POST", "https://gw.example.com/v1/projects/infra.CYC/tickets/CYC-60/documents/pins", {}],
      [
        "POST",
        "https://gw.example.com/v1/projects/infra.CYC/tickets/CYC-60/documents/pins",
        { pins: [{ documentId: "doc-60", version: 2 }] },
      ],
      [
        "GET",
        "https://gw.example.com/v1/projects/infra.CYC/tickets/CYC-60/documents/pins",
        undefined,
      ],
      [
        "DELETE",
        "https://gw.example.com/v1/projects/infra.CYC/tickets/CYC-60/documents/pins",
        undefined,
      ],
    ]);
  });
});
