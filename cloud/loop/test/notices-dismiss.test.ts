import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as P from "@cycle/protocol/loop";
import { ApiError, type ApiTracker, LoopApiHandler } from "../src/api.ts";
import { openDb, SqliteStore } from "../src/db/store.ts";
import { RunRecordSchema } from "../src/store.ts";
import { FakeTracker, issue } from "./helpers.ts";

const tmp = () => mkdtemp(join(tmpdir(), "al-notice-dismiss-"));

const makeApi = (
  projects: { projectKey: string; store: SqliteStore; tracker?: FakeTracker | ApiTracker }[],
  now: () => Date,
  logs: string[] = [],
) =>
  new LoopApiHandler({
    version: "test",
    startedAt: now(),
    now,
    log: (line) => logs.push(line),
    projects: projects.map((p) => ({
      projectKey: p.projectKey,
      tracker: (p.tracker ?? new FakeTracker([])) as unknown as ApiTracker,
      store: p.store,
      labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
      workers: 1,
    })),
  });

const listNotices = async (api: LoopApiHandler, project: string) =>
  P.LoopNoticesListResultSchema.parse(await api.call(P.LOOP_NOTICES_LIST, { project })).notices;

test("protocol schemas validate loop/notices/dismiss params and result", () => {
  expect(P.LOOP_NOTICES_DISMISS).toBe("loop/notices/dismiss");
  expect(
    P.LoopNoticesDismissParamsSchema.safeParse({
      project: "CYC",
      ids: ["CYC:notice:1"],
      actor: "alice",
      actorKind: "desktop",
    }).success,
  ).toBe(true);
  expect(
    P.LoopNoticesDismissParamsSchema.safeParse({
      project: "CYC",
      kind: "operator",
      actor: "alice",
      actorKind: "desktop",
    }).success,
  ).toBe(true);
  expect(
    P.LoopNoticesDismissParamsSchema.safeParse({
      project: "CYC",
      ids: [],
      actor: "alice",
      actorKind: "desktop",
    }).success,
  ).toBe(false);
  expect(
    P.LoopNoticesDismissParamsSchema.safeParse({
      project: "CYC",
      ids: ["CYC:notice:1"],
      kind: "operator",
      actor: "alice",
      actorKind: "desktop",
    }).success,
  ).toBe(false);
  expect(
    P.LoopNoticesDismissParamsSchema.safeParse({
      project: "CYC",
      actor: "alice",
      actorKind: "desktop",
    }).success,
  ).toBe(false);
  expect(
    P.LoopNoticesDismissParamsSchema.safeParse({
      project: "CYC",
      kind: "supervisor",
      actor: "alice",
      actorKind: "desktop",
    }).success,
  ).toBe(false);
  expect(P.LoopNoticesDismissResultSchema.parse({ dismissed: 2 })).toEqual({ dismissed: 2 });
});

test("dismisses supervisor and operator notices persistently across DB reopen and allows new notices after dismissal", async () => {
  const dir = await tmp();
  let t = Date.parse("2026-12-08T01:00:00.000Z");
  const now = () => new Date(t);
  const logs: string[] = [];

  const store1 = SqliteStore.open(dir, now);
  store1.notice("CYC", "supervisor", "digest changed since startup", "git-tamper:CYC:1");
  store1.notice("CYC", "operator", "no new anomalies", "operator:idle:1");

  const api1 = makeApi([{ projectKey: "CYC", store: store1 }], now, logs);
  const before = await listNotices(api1, "CYC");
  expect(before.map((n) => n.kind).sort()).toEqual(["operator", "supervisor"]);

  t = Date.parse("2026-12-08T02:30:00.000Z");
  const res = P.LoopNoticesDismissResultSchema.parse(
    await api1.call(P.LOOP_NOTICES_DISMISS, {
      project: "CYC",
      ids: before.map((n) => n.id),
      actor: "Alice (alice@example.com)",
      actorKind: "desktop",
    }),
  );
  expect(res).toEqual({ dismissed: 2 });
  expect(logs).toContain("loop api loop/notices/dismiss dismissed=2");
  expect(await listNotices(api1, "CYC")).toEqual([]);

  // Idempotent on repeat dismiss
  t = Date.parse("2026-12-08T03:00:00.000Z");
  expect(
    await api1.call(P.LOOP_NOTICES_DISMISS, {
      project: "CYC",
      ids: before.map((n) => n.id),
      actor: "Bob (bob@example.com)",
      actorKind: "desktop",
    }),
  ).toEqual({ dismissed: 0 });

  // Audit fields stored on notice rows and actions table
  const stored = store1.notices();
  expect(stored).toHaveLength(2);
  for (const row of stored) {
    expect(row.dismissedAt).toBe("2026-12-08T02:30:00.000Z");
    expect(row.dismissedBy).toBe("Alice (alice@example.com)");
  }
  const actions = store1.actions().filter((a) => a.kind === "notice_dismiss");
  expect(actions).toHaveLength(2);
  expect(actions.map((a) => a.data)).toEqual(
    stored.map((row) => ({
      noticeId: row.id,
      kind: row.kind,
      actor: "Alice (alice@example.com)",
      actorKind: "desktop",
      at: "2026-12-08T02:30:00.000Z",
    })),
  );
  store1.close();

  // Reopen DB from disk: dismissed notices stay hidden, newly created notice still appears
  const store2 = SqliteStore.open(dir, now);
  const api2 = makeApi([{ projectKey: "CYC", store: store2 }], now);
  expect(await listNotices(api2, "CYC")).toEqual([]);

  t = Date.parse("2026-12-08T04:00:00.000Z");
  store2.notice("CYC", "supervisor", "digest changed since startup", "git-tamper:CYC:2");
  store2.notice("CYC", "operator", "no new anomalies", "operator:idle:2");
  const after = await listNotices(api2, "CYC");
  expect(after).toHaveLength(2);
  expect(after.map((n) => n.kind).sort()).toEqual(["operator", "supervisor"]);
  store2.close();
});

test("dismiss-all only dismisses operator notices for the target project", async () => {
  const dir = await tmp();
  const now = () => new Date("2026-12-08T05:00:00.000Z");
  const db = openDb(dir);
  const storeA = SqliteStore.forProject(db, dir, "CYC", now);
  const storeB = SqliteStore.forProject(db, dir, "OTHER", now);

  storeA.notice("CYC", "operator", "op 1", "op:1");
  storeA.notice("CYC-7", "operator", "op 2", "op:2");
  storeA.notice("CYC", "supervisor", "sup 1", "sup:1");
  storeA.notice("CYC-8", "review", "rev 1", "rev:1");
  storeB.notice("OTHER", "operator", "other op", "op:1");

  const api = makeApi(
    [
      { projectKey: "CYC", store: storeA },
      { projectKey: "OTHER", store: storeB },
    ],
    now,
  );

  const res = P.LoopNoticesDismissResultSchema.parse(
    await api.call(P.LOOP_NOTICES_DISMISS, {
      project: "CYC",
      kind: "operator",
      actor: "alice",
      actorKind: "desktop",
    }),
  );
  expect(res).toEqual({ dismissed: 2 });

  const remainingA = await listNotices(api, "CYC");
  expect(remainingA.map((n) => n.kind).sort()).toEqual(["review", "supervisor"]);
  const remainingB = await listNotices(api, "OTHER");
  expect(remainingB.map((n) => n.kind)).toEqual(["operator"]);

  await expect(
    api.call(P.LOOP_NOTICES_DISMISS, {
      project: "CYC",
      kind: "supervisor",
      actor: "alice",
      actorKind: "desktop",
    }),
  ).rejects.toMatchObject({ code: -32602, reason: "invalid_params" });

  db.close();
});

test("rejects non-dismissable kinds, requires actor, and leaves run phase untouched", async () => {
  const dir = await tmp();
  let t = Date.parse("2026-12-08T06:00:00.000Z");
  const now = () => new Date(t);
  const store = SqliteStore.open(dir, now);

  const blocked = RunRecordSchema.parse({
    key: "CYC-1",
    kind: "dev",
    issueId: 1,
    issueNumber: 1,
    title: "Blocked issue",
    phase: "blocked",
    blockedReason: "needs input",
    remoteBranch: "auto/cyc-1",
    startedAt: now().toISOString(),
    updatedAt: now().toISOString(),
  });
  store.put(blocked);

  t = Date.parse("2026-12-08T06:05:00.000Z");
  store.notice("CYC-1", "operator", "operator note on blocked run", "op:cyc-1");
  store.notice("CYC-2", "review", "needs human review", "rev:cyc-2");
  store.notice("CYC-3", "permission", "needs approval", "perm:cyc-3");

  const api = makeApi([{ projectKey: "CYC", store }], now);
  const notices = await listNotices(api, "CYC");
  const byKind = (kind: P.LoopNoticeKind) => {
    const found = notices.find((n) => n.kind === kind);
    if (!found) throw new Error(`missing ${kind} notice`);
    return found;
  };
  const opNotice = byKind("operator");
  const revNotice = byKind("review");
  const permNotice = byKind("permission");
  const blockedNotice = byKind("blocked");

  await expect(
    api.call(P.LOOP_NOTICES_DISMISS, {
      project: "CYC",
      ids: [opNotice.id],
    }),
  ).rejects.toThrow(ApiError);
  await expect(
    api.call(P.LOOP_NOTICES_DISMISS, {
      project: "CYC",
      ids: [opNotice.id],
    }),
  ).rejects.toMatchObject({ code: -32602, reason: "actor_required" });

  // Non-dismissable notice IDs are ignored
  expect(
    await api.call(P.LOOP_NOTICES_DISMISS, {
      project: "CYC",
      ids: [revNotice.id, permNotice.id, blockedNotice.id, "OTHER:notice:1"],
      actor: "alice",
      actorKind: "desktop",
    }),
  ).toEqual({ dismissed: 0 });

  // Dismissing operator notice linked to CYC-1 leaves run phase unchanged
  t = Date.parse("2026-12-08T06:10:00.000Z");
  expect(
    await api.call(P.LOOP_NOTICES_DISMISS, {
      project: "CYC",
      ids: [opNotice.id],
      actor: "alice",
      actorKind: "desktop",
    }),
  ).toEqual({ dismissed: 1 });

  const afterNotices = await listNotices(api, "CYC");
  expect(afterNotices.map((n) => n.kind).sort()).toEqual(["blocked", "permission", "review"]);
  const runAfter = store.load("CYC-1");
  expect(runAfter?.phase).toBe("blocked");
  expect(runAfter?.blockedReason).toBe("needs input");

  store.close();
});

test("dismiss-all kind:operator only dismisses currently visible operator notices", async () => {
  const dir = await tmp();
  let t = Date.parse("2026-12-08T07:00:00.000Z");
  const now = () => new Date(t);
  const store = SqliteStore.open(dir, now);

  store.put(
    RunRecordSchema.parse({
      key: "CYC-10",
      kind: "dev",
      issueId: 10,
      issueNumber: 10,
      title: "Done issue",
      phase: "done",
      remoteBranch: "auto/cyc-10",
      startedAt: now().toISOString(),
      updatedAt: now().toISOString(),
    }),
  );
  store.put(
    RunRecordSchema.parse({
      key: "CYC-11",
      kind: "dev",
      issueId: 11,
      issueNumber: 11,
      title: "Active issue",
      phase: "blocked",
      blockedReason: "waiting",
      remoteBranch: "auto/cyc-11",
      startedAt: now().toISOString(),
      updatedAt: now().toISOString(),
    }),
  );

  t = Date.parse("2026-12-08T07:05:00.000Z");
  store.notice("CYC-10", "operator", "hidden done run operator note", "op:done-10");
  store.notice("CYC-11", "operator", "stale operator note", "op:stale-11");
  store.notice("CYC", "operator", "visible project operator note", "op:vis-proj");

  t = Date.parse("2026-12-08T07:10:00.000Z");
  store.put(
    RunRecordSchema.parse({
      key: "CYC-11",
      kind: "dev",
      issueId: 11,
      issueNumber: 11,
      title: "Active issue",
      phase: "blocked",
      blockedReason: "still waiting",
      remoteBranch: "auto/cyc-11",
      startedAt: "2026-12-08T07:00:00.000Z",
      updatedAt: now().toISOString(),
    }),
  );

  const api = makeApi([{ projectKey: "CYC", store }], now);
  const visibleBefore = await listNotices(api, "CYC");
  expect(visibleBefore.filter((n) => n.kind === "operator")).toHaveLength(1);

  t = Date.parse("2026-12-08T07:15:00.000Z");
  const res = P.LoopNoticesDismissResultSchema.parse(
    await api.call(P.LOOP_NOTICES_DISMISS, {
      project: "CYC",
      kind: "operator",
      actor: "alice",
      actorKind: "desktop",
    }),
  );
  expect(res).toEqual({ dismissed: 1 });
  expect(store.actions().filter((a) => a.kind === "notice_dismiss")).toHaveLength(1);
  const hiddenRows = store.notices().filter((n) => n.dedupe !== "op:vis-proj");
  expect(hiddenRows.every((n) => n.dismissedAt === null)).toBe(true);

  store.close();
});

test("loop/notices/list omits review notices for issues that have left In Review", async () => {
  const dir = await tmp();
  let t = Date.parse("2026-12-08T08:00:00.000Z");
  const now = () => new Date(t);
  const store = SqliteStore.open(dir, now);

  const todoIssue = issue({ id: 637, number: 637, key: "CYC-637", columnId: 22 });
  const reviewIssue = issue({ id: 638, number: 638, key: "CYC-638", columnId: 34 });
  const fake = new FakeTracker([todoIssue, reviewIssue]);
  const tracker = Object.assign(fake, {
    async getProject() {
      return {
        data: {
          columns: [
            { id: 22, name: "Todo", stateType: "unstarted", position: 0 },
            { id: 23, name: "Doing", stateType: "started", position: 0 },
            { id: 34, name: "In Review", stateType: "started", position: 1 },
          ],
        },
      };
    },
  }) as unknown as ApiTracker;

  store.put(
    RunRecordSchema.parse({
      key: "CYC-637",
      kind: "dev",
      issueId: 637,
      issueNumber: 637,
      title: "Returned to Todo",
      phase: "done",
      round: 2,
      remoteBranch: "auto/cyc-637",
      startedAt: now().toISOString(),
      updatedAt: now().toISOString(),
    }),
  );
  store.put(
    RunRecordSchema.parse({
      key: "CYC-638",
      kind: "dev",
      issueId: 638,
      issueNumber: 638,
      title: "Still In Review",
      phase: "done",
      round: 2,
      remoteBranch: "auto/cyc-638",
      startedAt: now().toISOString(),
      updatedAt: now().toISOString(),
    }),
  );

  t = Date.parse("2026-12-08T08:05:00.000Z");
  store.notice("CYC-637", "review", "stale review notice", "review:CYC-637:sha637:escalate:1");
  store.notice("CYC-638", "review", "active review notice", "review:CYC-638:sha638:escalate:1");

  const api = makeApi([{ projectKey: "CYC", store, tracker }], now);
  const first = await listNotices(api, "CYC");
  expect(first.map((n) => [n.kind, n.key])).toEqual([["review", "CYC-638"]]);

  await fake.move(reviewIssue, "todo");
  const second = await listNotices(api, "CYC");
  expect(second).toEqual([]);

  store.close();
});
