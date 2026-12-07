import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuningSchema } from "../src/config-file.ts";
import { SqliteStore } from "../src/db/store.ts";
import { Reconciler } from "../src/engine/reconcile.ts";
import {
  fireWaiting,
  PermissionNotices,
  permissionComment,
  tellWaiting,
} from "../src/permission-notice.ts";
import { DevStateSchema, type RunRecord } from "../src/store.ts";
import { config, FakeTracker, issue } from "./helpers.ts";

const NOW = new Date("2026-12-02T06:38:59Z");

const devRun = (tk: ReturnType<typeof issue>): RunRecord => ({
  key: tk.key,
  kind: "dev",
  dev: DevStateSchema.parse({}),
  issueId: tk.id,
  issueNumber: tk.number,
  title: tk.title,
  phase: "dev",
  round: 1,
  worktree: null,
  localBranch: null,
  remoteBranch: `auto/${tk.key.toLowerCase()}`,
  devSessionId: "s-1",
  qaSessionId: null,
  replacedSessions: [],
  blockedReason: null,
  resumeFrom: null,
  findings: null,
  cleanedAt: null,
  cleanupNote: null,
  startedAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
});

const fakeTimers = () => {
  const set = new Map<number, () => void>();
  let next = 0;
  return {
    setTimer: (fn: () => void, _ms: number) => {
      next++;
      set.set(next, fn);
      return next;
    },
    clearTimer: (h: unknown) => {
      set.delete(h as number);
    },
    size: () => set.size,
    fire: () => {
      const all = [...set.values()];
      set.clear();
      for (const fn of all) fn();
    },
  };
};

const notices = (delayMs: number) => {
  const timers = fakeTimers();
  const fired: string[] = [];
  const n = new PermissionNotices({
    delayMs: () => delayMs,
    now: () => NOW,
    fire: async (sessionId, title, since) => {
      fired.push(`${sessionId}|${title}|${since.toISOString()}`);
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  return { n, timers, fired };
};

test("off (0, the default): a wait sets no timer and tells nothing", () => {
  const { n, timers, fired } = notices(0);
  n.waiting("s-1", "Allow command?");
  expect(timers.size()).toBe(0);
  timers.fire();
  expect(fired).toEqual([]);
});

test("a wait not answered in time is told once; one stretch of waiting is one timer", () => {
  const { n, timers, fired } = notices(15 * 60_000);
  n.waiting("s-1", "Allow command?");
  n.waiting("s-1", "Allow another?");
  expect(timers.size()).toBe(1);
  timers.fire();
  expect(fired).toEqual([`s-1|Allow command?|${NOW.toISOString()}`]);
});

test("a wait answered in time tells nothing, and the next wait is timed afresh", () => {
  const { n, timers, fired } = notices(15 * 60_000);
  n.waiting("s-1", "first");
  n.answered("s-1");
  expect(timers.size()).toBe(0);
  n.waiting("s-1", "second");
  expect(timers.size()).toBe(1);
  n.close();
  expect(timers.size()).toBe(0);
  timers.fire();
  expect(fired).toEqual([]);
});

test("the comment names the phase, the session and the request's first lines, cut short", () => {
  const body = permissionComment({
    phase: "dev",
    minutes: 15,
    sessionKind: "dev",
    title: `Allow command?\n/bin/zsh -lc 'node web/check.mjs'\n\`\`\`x\nline four\n${"y".repeat(10)}`,
  });
  expect(body).toContain("自动化在「开发」等人批准一个请求，已等 15 分钟（dev 会话）");
  expect(body).toContain("/bin/zsh -lc 'node web/check.mjs'");
  expect(body).not.toContain("line four");
  expect(body.match(/```/g)).toHaveLength(2);
  expect(body).toContain("请在 Cycle 桌面端打开这个会话，允许或拒绝");
  const long = permissionComment({
    phase: "qa",
    minutes: 1,
    sessionKind: "qa",
    title: "z".repeat(500),
  });
  expect(long).toContain(`${"z".repeat(299)}…`);
  expect(long).not.toContain("z".repeat(300));
});

test("tuning: permissionNoticeMinutes is 0–1440 minutes", () => {
  expect(TuningSchema.safeParse({ permissionNoticeMinutes: 15 }).success).toBe(true);
  expect(TuningSchema.safeParse({ permissionNoticeMinutes: 1441 }).success).toBe(false);
  expect(TuningSchema.safeParse({ permissionNoticeMinutes: -1 }).success).toBe(false);
});

test("tellWaiting writes one comment and one permission_noticed event per wait, and sends it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "permission-notice-"));
  try {
    const store = SqliteStore.open(dir, () => NOW);
    const tk = issue({ key: "HUB-33", number: 33 });
    const tracker = new FakeTracker([tk]);
    const reconcile = new Reconciler(() => ({
      tracker,
      store,
      config: config({ stateDir: dir }),
      clock: { now: () => NOW },
      log: () => {},
    }));
    const run = devRun(tk);
    await store.save(run);
    const note = {
      body: "等人批准",
      dedupe: `permission_wait:s-1:${NOW.toISOString()}`,
      minutes: 15,
    };
    expect(await tellWaiting({ store, reconcile }, run, note)).toBe(true);
    expect(await tellWaiting({ store, reconcile }, run, note)).toBe(false);
    expect(tracker.comments).toHaveLength(1);
    expect(tracker.comments[0]).toStartWith("HUB-33:等人批准");
    const noticed = (await store.events()).filter((e) => e.kind === "permission_noticed");
    expect(noticed).toHaveLength(1);
    expect(noticed[0]?.minutes).toBe(15);
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a wait past the threshold posts its comment on the issue without waiting for the engine's turn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "permission-notice-"));
  try {
    const store = SqliteStore.open(dir, () => NOW);
    const tk = issue({ key: "HUB-39", number: 39 });
    const tracker = new FakeTracker([tk]);
    const reconcile = new Reconciler(() => ({
      tracker,
      store,
      config: config({ stateDir: dir }),
      clock: { now: () => NOW },
      log: () => {},
    }));
    await store.save(devRun(tk));
    const later = new Date(NOW.getTime() + 15 * 60_000);
    const waiting = new Set(["s-1"]);
    const timers = fakeTimers();
    let sent: Promise<boolean> = Promise.resolve(false);
    const n = new PermissionNotices({
      delayMs: () => 15 * 60_000,
      now: () => NOW,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      fire: async (sid, title, since) => {
        sent = fireWaiting(
          {
            store,
            reconcile,
            now: () => later,
            stillWaiting: (s) => waiting.has(s),
            sessionKind: (r, s) => (r.devSessionId === s ? "dev" : undefined),
          },
          sid,
          title,
          since,
        );
        await sent;
      },
    });
    n.waiting("s-1", "Bash: rm -rf build");
    timers.fire();
    expect(await sent).toBe(true);
    expect(tracker.comments).toHaveLength(1);
    expect(tracker.comments[0]).toContain("已等 15 分钟");
    expect((await store.transaction((tx) => tx.pendingIntents())).length).toBe(0);

    waiting.delete("s-1");
    n.waiting("s-1", "again");
    timers.fire();
    expect(await sent).toBe(false);
    expect(tracker.comments).toHaveLength(1);
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
