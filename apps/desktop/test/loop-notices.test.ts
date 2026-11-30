import { describe, expect, test } from "bun:test";
import type { LoopNotice, LoopNoticesAnswer } from "@cycle/ui/api";
import {
  type Alertable,
  dismissAlert,
  heldAlerts,
  newAlerts,
  noticePoller,
  showAlert,
} from "../src/main/loop-alerts.ts";

const noop = () => {};
const notice = (kind: LoopNotice["kind"], identifier: string): LoopNotice => ({
  id: `CYC:${kind}:${identifier}`,
  kind,
  identifier,
  text: "",
  session: null,
  at: "2026-11-26T00:00:00.000Z",
});

describe("system notifications", () => {
  const blocked = (id: string) => notice("blocked", id) as Alertable;
  const review = (id: string) => notice("review", id) as Alertable;
  const permission = (id: string) => notice("permission", id);

  test("the first read says nothing; a new Blocked, review, stuck or intent_stuck notice is told once", () => {
    expect(newAlerts(undefined, [blocked("CYC-1")])).toEqual([]);
    const before = new Set(["blocked:CYC-1"]);
    const stuck = notice("stuck", "CYC-4") as Alertable;
    const intentStuck = notice("intent_stuck", "CYC-5") as Alertable;
    const intentStuckDup = { ...intentStuck, id: "CYC:intent_stuck:2" } as Alertable;
    const supervisor = notice("supervisor", "CYC-6") as Alertable;
    const operator = notice("operator", "CYC-7");
    expect(
      newAlerts(before, [
        blocked("CYC-1"),
        blocked("CYC-2"),
        review("CYC-3"),
        stuck,
        intentStuck,
        intentStuckDup,
        supervisor,
        operator,
      ]),
    ).toEqual([blocked("CYC-2"), review("CYC-3"), stuck, intentStuck, supervisor]);
  });

  test("only a supervisor Notice may have no ticket", () => {
    const none = { ...notice("supervisor", "x"), identifier: null } as LoopNotice;
    expect(newAlerts(new Set(), [none, { ...none, kind: "stuck" }])).toEqual([none as Alertable]);
  });

  test("a session waiting on a permission is never told here", () => {
    expect(newAlerts(new Set(), [permission("CYC-4")])).toEqual([]);
  });

  test("the poller tells a new one once, not again while it stays, and again if it returns", async () => {
    let answer: LoopNoticesAnswer = { kind: "ok", notices: [] };
    const told: Alertable[] = [];
    const poller = noticePoller({
      projects: async () => [
        { name: "C", projectKey: "CYC", repo: { displayName: "o/r", forge: "github" } },
      ],
      read: async () => answer,
      alert: (_k, n) => told.push(n),
    });
    await poller.tick(); // first read: nothing
    answer = { kind: "ok", notices: [blocked("CYC-1"), permission("CYC-2")] };
    await poller.tick();
    await poller.tick();
    expect(told.map((n) => n.identifier)).toEqual(["CYC-1"]);
    answer = { kind: "unreachable" }; // a failed read changes nothing
    await poller.tick();
    answer = { kind: "ok", notices: [blocked("CYC-1")] };
    await poller.tick();
    expect(told).toHaveLength(1);
    answer = { kind: "ok", notices: [] };
    await poller.tick();
    answer = { kind: "ok", notices: [blocked("CYC-1")] };
    await poller.tick();
    expect(told).toHaveLength(2);
  });
});

describe("the notification itself", () => {
  const make = (focused: boolean) => {
    const shown: { title: string; body: string }[] = [];
    const opened: string[] = [];
    const tracked: string[] = [];
    let click = () => {};
    const win = {
      isFocused: () => focused,
      isDestroyed: () => false,
      isMinimized: () => false,
      restore: noop,
      show: noop,
      focus: noop,
    };
    const alert = showAlert({
      window: () => win,
      supported: () => true,
      create: (o) => {
        shown.push(o);
        return {
          show: noop,
          on: (e, l) => {
            if (e === "click") click = l;
          },
        };
      },
      activate: noop,
      say: (k) => `say ${k}`,
      open: (_p, id) => opened.push(id ?? ""),
      track: (k) => tracked.push(k),
    });
    return { alert, shown, opened, tracked, click: () => click() };
  };
  const blockedOne = { ...notice("blocked", "CYC-1"), text: "secret reason" } as Alertable;

  test("shown while the window is not in front; pressing it opens the ticket; only the kind is reported", () => {
    const m = make(false);
    m.alert("CYC", blockedOne);
    expect(m.shown).toEqual([{ title: "CYC · CYC-1", body: "say blocked" }]);
    m.click();
    expect(m.opened).toEqual(["CYC-1"]);
    expect(m.tracked).toEqual(["blocked"]);
    expect(JSON.stringify(m.tracked)).not.toContain("secret");
  });

  test("not shown while the window is in front", () => {
    const m = make(true);
    m.alert("CYC", blockedOne);
    expect(m.shown).toEqual([]);
  });
});

describe("overlapping ticks", () => {
  test("a tick that finds the last still reading does nothing, so a new Notice is told once", async () => {
    let release = () => {};
    let calls = 0;
    const told: string[] = [];
    let answer: LoopNoticesAnswer = { kind: "ok", notices: [] };
    const poller = noticePoller({
      projects: async () => [
        { name: "C", projectKey: "CYC", repo: { displayName: "o/r", forge: "github" } },
      ],
      read: async () => {
        calls += 1;
        if (calls === 2) await new Promise<void>((r) => (release = r));
        return answer;
      },
      alert: (_k, n) => told.push(n.identifier ?? ""),
    });
    await poller.tick();
    answer = {
      kind: "ok",
      notices: [notice("blocked", "CYC-1")],
    };
    const slow = poller.tick();
    await poller.tick();
    release();
    await slow;
    expect(told).toEqual(["CYC-1"]);
  });
});

describe("a Notice that was not shown", () => {
  test("is not offered again: the person saw it on the page", async () => {
    let answer: LoopNoticesAnswer = { kind: "ok", notices: [] };
    let offers = 0;
    const poller = noticePoller({
      projects: async () => [
        { name: "C", projectKey: "CYC", repo: { displayName: "o/r", forge: "github" } },
      ],
      read: async () => answer,
      alert: () => {
        offers += 1;
        return false; // the window is in front
      },
    });
    await poller.tick();
    answer = { kind: "ok", notices: [notice("blocked", "CYC-1")] };
    for (let i = 0; i < 4; i++) await poller.tick();
    expect(offers).toBe(1);
  });
});

describe("a Project that is no longer listed", () => {
  test("is forgotten, so listing it again is a first read", async () => {
    let listed = true;
    const told: string[] = [];
    let answer: LoopNoticesAnswer = { kind: "ok", notices: [] };
    const poller = noticePoller({
      projects: async () =>
        listed
          ? [{ name: "C", projectKey: "CYC", repo: { displayName: "o/r", forge: "github" } }]
          : [],
      read: async () => answer,
      alert: (_k, n) => told.push(n.identifier ?? ""),
    });
    await poller.tick();
    listed = false;
    await poller.tick();
    listed = true;
    answer = {
      kind: "ok",
      notices: [notice("blocked", "CYC-1")],
    };
    await poller.tick(); // first read again: what is there is not news
    expect(told).toEqual([]);
  });
});

describe("round 3 rules", () => {
  const project = {
    name: "C",
    projectKey: "CYC",
    repo: { displayName: "o/r", forge: "github" as const },
  };

  test("a Loop server that does not answer forgets nothing: what appeared meanwhile is told", async () => {
    let up = true;
    let answer: LoopNoticesAnswer = { kind: "ok", notices: [] };
    const told: string[] = [];
    const poller = noticePoller({
      projects: async () => {
        if (!up) throw new Error("no answer");
        return [project];
      },
      read: async () => answer,
      alert: (_k, n) => told.push(n.identifier ?? ""),
    });
    await poller.tick();
    up = false;
    await poller.tick();
    up = true;
    answer = {
      kind: "ok",
      notices: [notice("blocked", "CYC-1")],
    };
    await poller.tick();
    expect(told).toEqual(["CYC-1"]);
  });

  test("a Notice that goes away is dismissed, once", async () => {
    let answer: LoopNoticesAnswer = { kind: "ok", notices: [] };
    const gone: string[] = [];
    const poller = noticePoller({
      projects: async () => [project],
      read: async () => answer,
      alert: noop,
      dismiss: (p, n) => gone.push(`${p}/${n.kind}:${n.identifier}`),
    });
    await poller.tick();
    answer = { kind: "ok", notices: [notice("blocked", "CYC-1"), notice("review", "CYC-2")] };
    await poller.tick();
    answer = { kind: "ok", notices: [notice("review", "CYC-2")] };
    await poller.tick();
    await poller.tick();
    expect(gone).toEqual(["CYC/blocked:CYC-1"]);
  });
});

describe("titles, switch and withdrawal", () => {
  const make = (enabled = true) => {
    const shown: { title: string; body: string }[] = [];
    const opened: (string | null)[] = [];
    const closed: number[] = [];
    let n = 0;
    const win = {
      isFocused: () => false,
      isDestroyed: () => false,
      isMinimized: () => false,
      restore: noop,
      show: noop,
      focus: noop,
    };
    let click = () => {};
    const alert = showAlert({
      window: () => win,
      supported: () => true,
      create: (o) => {
        shown.push(o);
        const id = n++;
        return {
          show: noop,
          close: () => closed.push(id),
          on: (e, l) => {
            if (e === "click") click = l;
          },
        };
      },
      activate: noop,
      say: (k) => `say ${k}`,
      open: (_p, id) => opened.push(id),
      track: noop,
      enabled: () => enabled,
    });
    return { alert, shown, opened, closed, click: () => click() };
  };

  test("the title has the Project key; a supervisor note with no ticket says Loop and opens the Project", () => {
    const m = make();
    m.alert("CYC", notice("blocked", "CYC-558") as Alertable);
    const sup = { ...notice("supervisor", "x"), identifier: null } as Alertable;
    m.alert("CYC", sup);
    expect(m.shown.map((o) => o.title)).toEqual(["CYC · CYC-558", "CYC · Loop"]);
    m.click();
    expect(m.opened).toEqual([null]);
    dismissAlert("CYC", sup);
    dismissAlert("CYC", notice("blocked", "CYC-558"));
    expect(m.closed).toEqual([0]); // the pressed one was already let go of
    expect(heldAlerts()).toBe(0);
  });

  test("nothing is shown while Loop notifications are off", () => {
    const m = make(false);
    m.alert("CYC", notice("blocked", "CYC-1") as Alertable);
    expect(m.shown).toEqual([]);
  });

  test("CYC-598: stuck escalation and stale heartbeat still alert while a round-warning stuck Notice is visible", async () => {
    const project = {
      name: "C",
      projectKey: "CYC",
      repo: { displayName: "o/r", forge: "github" as const },
    };
    const roundWarn: LoopNotice = {
      ...notice("stuck", "CYC-1"),
      id: "CYC:notice:10",
      text: "已进入第 3/5 轮修复（仍在自动运行）",
    };
    const staleHeartbeat: LoopNotice = {
      ...notice("stuck", "CYC-1"),
      id: "CYC:stuck:CYC-1",
      text: "no sign of life since 2026-11-26T00:00:00.000Z",
    };
    const watchdogEscalation: LoopNotice = {
      ...notice("stuck", "CYC-1"),
      id: "CYC:notice:11",
      text: "任务连续超时两次，守护者不再自动取消，请人工介入。",
    };

    let answer: LoopNoticesAnswer = { kind: "ok", notices: [] };
    const alerted: string[] = [];
    const dismissed: string[] = [];
    const poller = noticePoller({
      projects: async () => [project],
      read: async () => answer,
      alert: (_p, n) => alerted.push(n.id),
      dismiss: (_p, n) => dismissed.push(n.id),
    });

    await poller.tick(); // first read: baseline
    answer = { kind: "ok", notices: [roundWarn] };
    await poller.tick();
    expect(alerted).toEqual(["CYC:notice:10"]);

    // While roundWarn stays up, a stale heartbeat arrives -> must still notify!
    answer = { kind: "ok", notices: [roundWarn, staleHeartbeat] };
    await poller.tick();
    expect(alerted).toEqual(["CYC:notice:10", "CYC:stuck:CYC-1"]);

    // While both stay up, a watchdog escalation arrives -> must still notify!
    answer = { kind: "ok", notices: [roundWarn, staleHeartbeat, watchdogEscalation] };
    await poller.tick();
    expect(alerted).toEqual(["CYC:notice:10", "CYC:stuck:CYC-1", "CYC:notice:11"]);

    // Stable across further polls: no repeats.
    await poller.tick();
    expect(alerted).toEqual(["CYC:notice:10", "CYC:stuck:CYC-1", "CYC:notice:11"]);

    // Only the gone Notice is dismissed.
    answer = { kind: "ok", notices: [staleHeartbeat, watchdogEscalation] };
    await poller.tick();
    expect(dismissed).toEqual(["CYC:notice:10"]);
  });
});
