import { expect, test } from "bun:test";
import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import type { AppEvent, PermissionRequest, SessionSnapshot, UpdateState } from "../src/api.ts";
import { DraftStore } from "../src/draft.ts";
import { applyUpdate, emptyConversation, reduce } from "../src/model/index.ts";
import { AppStore, BLANK_KEY, blankWorktreeOf, viewKey } from "../src/store/index.ts";

import { fakeBridge, idle, summary as summaryOf, text } from "./fake-bridge.ts";

const update = (version: number, u: SessionUpdate, sessionId = "s1"): AppEvent => ({
  type: "update",
  locationId: "local",
  sessionId,
  update: u,
  version,
});

const opened = async (script = fakeBridge({ connected: true }), drafts?: DraftStore) => {
  const store = new AppStore(script.bridge, drafts ?? new DraftStore(undefined));
  await store.start();
  await store.selectSession("local", "s1");
  return { store, ...script };
};

test("starts: reads the locations and what main has of them, and the agents of those that are connected", async () => {
  const { bridge, named } = fakeBridge({ connected: true });
  const store = new AppStore(bridge);
  await store.start();
  const s = store.getState();
  expect(s.ready).toBe(true);
  expect(s.selectedLocation).toBe("local");
  // Main connects every location: the page does not.
  expect(named("connect")).toHaveLength(0);
  expect(s.sessions.local?.map((x) => x.sessionId)).toEqual(["s1"]);
  expect(s.agents.local?.map((a) => a.id)).toEqual(["fake"]);
});

test("the agents of a host are read when it connects, not before", async () => {
  const script = fakeBridge({ connected: false });
  const store = new AppStore(script.bridge);
  await store.start();
  expect(store.getState().agents.local).toBeUndefined();
  expect(script.named("agents")).toEqual([]);
  script.emit({ type: "location-status", locationId: "local", state: "connected" });
  await Bun.sleep(5);
  expect(store.getState().agents.local?.map((a) => a.id)).toEqual(["fake"]);
});

test("a session of a host that is away cannot be opened unless it was already, and the person is told", async () => {
  const script = fakeBridge({ connected: false });
  const store = new AppStore(script.bridge);
  await store.start();
  // Its last list is there, from main, though the location is not connected.
  expect(store.getState().sessions.local?.map((x) => x.sessionId)).toEqual(["s1"]);
  await store.selectSession("local", "s1");
  expect(store.getState().error).toEqual({
    key: "session.awayCannotOpen",
    params: { location: "Local" },
  });
  expect(store.getState().selectedSession).toBeUndefined();
  expect(script.named("openSession")).toEqual([]);

  // Open while it was connected, then the location goes away: what was read can still be looked at.
  store.dismissError();
  script.emit({ type: "location-status", locationId: "local", state: "connected" });
  await store.selectSession("local", "s1");
  script.emit({ type: "location-status", locationId: "local", state: "closed" });
  await store.selectSession("local", "s1");
  expect(store.getState().error).toBeUndefined();
  expect(store.getState().selectedSession).toBe("s1");
  expect(script.named("openSession")).toHaveLength(1);
});

test("a host that is saved is connected, and one that is removed leaves nothing behind", async () => {
  const script = fakeBridge({ connected: true });
  const store = new AppStore(script.bridge);
  await store.start();
  await store.selectSession("local", "s1");
  await store.saveLocation({
    id: "box",
    name: "Box",
    kind: "remote",
    transport: { type: "ssh", host: "me@box" },
  });
  expect(script.named("connect")).toEqual([["connect", "box"]]);
  script.emit({
    type: "sessions",
    locationId: "box",
    sessions: [{ ...summaryOf("b1"), locationId: "box" }],
  });
  script.emit({ type: "location-status", locationId: "box", state: "connected" });
  await store.removeLocation("box");
  const s = store.getState();
  expect(s.sessions.box).toBeUndefined();
  expect(s.agents.box).toBeUndefined();
  expect(s.status.box).toBeUndefined();
  // What was open on another location stays open.
  expect(s.selectedSession).toBe("s1");
});

test("a host that cannot be connected says so in its status, not in an error to dismiss", async () => {
  const script = fakeBridge();
  script.bridge.connect = async () => {
    throw new Error("Host key verification failed");
  };
  const store = new AppStore(script.bridge);
  await store.start();
  await store.connectLocation("local");
  expect(store.getState().error).toBeUndefined();
});

test("opening a session shows what main has, and then each event in turn", async () => {
  const history = [text("Hel"), text("lo")].reduce(
    (c, u) => applyUpdate(c, u),
    emptyConversation(),
  );
  const { store, emit } = await opened(
    fakeBridge({ snapshot: () => ({ conversation: history, permissions: [], version: 2 }) }),
  );
  const key = viewKey("local", "s1");
  expect(store.getState().views[key]?.version).toBe(2);
  emit(update(3, text("!")));
  emit(update(4, idle({ stopReason: "end_turn" })));
  const view = store.getState().views[key];
  expect(view?.version).toBe(4);
  expect(view?.conversation.turns).toBe(1);
  expect(JSON.stringify(view?.conversation.items)).toContain("Hello!");
});

test("an event it has already seen is ignored", async () => {
  const { store, emit } = await opened(
    fakeBridge({
      snapshot: () => ({ conversation: emptyConversation(), permissions: [], version: 5 }),
    }),
  );
  emit(update(5, text("again")));
  emit(update(3, text("older")));
  expect(store.getState().views[viewKey("local", "s1")]?.conversation.items).toEqual([]);
});

test("a missed event makes it ask main for the session again", async () => {
  let version = 1;
  const script = fakeBridge({
    snapshot: () => ({
      conversation: [text(`v${version}`)].reduce((c, u) => applyUpdate(c, u), emptyConversation()),
      permissions: [],
      version,
    }),
  });
  const { store, emit, named } = await opened(script);
  expect(named("openSession")).toHaveLength(1);
  version = 9;
  emit(update(4, text("skipped ahead")));
  await Bun.sleep(10);
  expect(named("openSession")).toHaveLength(2);
  expect(store.getState().views[viewKey("local", "s1")]?.version).toBe(9);
});

test("a re-read that fails does not take the conversation away", async () => {
  let version = 1;
  let broken = false;
  const script = fakeBridge({
    snapshot: () => {
      if (broken) throw new Error("the connection dropped");
      return {
        conversation: [text("kept")].reduce((c, u) => applyUpdate(c, u), emptyConversation()),
        permissions: [],
        version,
      };
    },
  });
  const { store, emit, named } = await opened(script);
  broken = true;
  version = 9;
  emit(update(4, text("skipped ahead")));
  await Bun.sleep(10);
  expect(named("openSession")).toHaveLength(2);
  const view = store.getState().views[viewKey("local", "s1")];
  expect(view?.loading).toBe(false);
  // The next event asks again, instead of being applied to a conversation that is behind.
  expect(view?.version).toBe(-1);
  expect(view?.conversation.items.length).toBeGreaterThan(0);
});

test("events that come while a session is being read are applied after it, in order", async () => {
  let release: (s: SessionSnapshot) => void = () => {};
  const script = fakeBridge({
    snapshot: () => new Promise<SessionSnapshot>((resolve) => (release = resolve)),
  });
  const store = new AppStore(script.bridge);
  await store.start();
  const selecting = store.selectSession("local", "s1");
  await Bun.sleep(5);
  // Two events overtake the answer; one of them was already in the snapshot.
  script.emit(update(1, text("seen")));
  script.emit(update(2, text(" and new")));
  release({
    conversation: [text("seen")].reduce((c, u) => applyUpdate(c, u), emptyConversation()),
    permissions: [],
    version: 1,
  });
  await selecting;
  const view = store.getState().views[viewKey("local", "s1")];
  expect(view?.loading).toBe(false);
  expect(view?.version).toBe(2);
  expect(JSON.stringify(view?.conversation.items)).toContain("seen and new");
});

test("a permission request appears and closes", async () => {
  const request: PermissionRequest = {
    key: "local:s1:p1",
    locationId: "local",
    sessionId: "s1",
    title: "Allow Bash?",
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
  };
  const { store, emit, named } = await opened();
  emit({ type: "permission", request, version: 1 });
  expect(store.getState().views[viewKey("local", "s1")]?.permissions).toEqual([request]);
  await store.answerPermission(request.key, "allow");
  expect(named("answerPermission")).toEqual([["answerPermission", "local:s1:p1", "allow"]]);
  emit({
    type: "permission-closed",
    locationId: "local",
    sessionId: "s1",
    key: request.key,
    version: 2,
  });
  expect(store.getState().views[viewKey("local", "s1")]?.permissions).toEqual([]);
});

test("a request asked again keeps its place in the order they came", async () => {
  const ask = (key: string, title: string): PermissionRequest => ({
    key,
    locationId: "local",
    sessionId: "s1",
    title,
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
  });
  const { store, emit } = await opened();
  emit({ type: "permission", request: ask("a", "A"), version: 1 });
  emit({ type: "permission", request: ask("b", "B"), version: 2 });
  emit({ type: "permission", request: ask("a", "A again"), version: 3 });
  expect(store.getState().views[viewKey("local", "s1")]?.permissions.map((p) => p.title)).toEqual([
    "A again",
    "B",
  ]);
});

test("sends a prompt, ignoring an empty one, and can cancel", async () => {
  const { store, named } = await opened();
  const key = viewKey("local", "s1");
  store.drafts.setText(key, "   ");
  await store.send();
  expect(named("prompt")).toHaveLength(0);
  store.drafts.setText(key, "hello");
  await store.send();
  expect(named("prompt")).toEqual([["prompt", "local", "s1", [{ type: "text", text: "hello" }]]]);
  // The box is empty from the moment it went.
  expect(store.drafts.get(key).text).toBe("");
  await store.cancel();
  expect(named("cancel")).toHaveLength(1);
});

test("takes a queued prompt back, and an error says why it could not", async () => {
  const script = fakeBridge();
  script.bridge.dequeue = async (_host, _session, queueId) => {
    if (queueId === "gone")
      throw new Error(
        "Error invoking remote method 'cycle:dequeue': Error: That prompt is not waiting",
      );
    return [{ type: "text", text: "back" }];
  };
  const { store } = await opened(script);
  store.drafts.setText(viewKey("local", "s1"), "typing");
  expect(await store.dequeue("q1")).toEqual([{ type: "text", text: "back" }]);
  // It is in the box now, in front of what was being written.
  expect(store.drafts.get(viewKey("local", "s1")).text).toBe("back\n\ntyping");
  expect(await store.dequeue("gone")).toBeUndefined();
  expect(store.getState().error).toBe("That prompt is not waiting");
});

test("what goes wrong is kept for the user, without Electron's wrapping, and can be dismissed", async () => {
  const script = fakeBridge();
  script.bridge.prompt = async () => {
    throw new Error("Error invoking remote method 'cycle:prompt': Error: The session is working");
  };
  const { store } = await opened(script);
  store.drafts.setText(viewKey("local", "s1"), "hi");
  await store.send();
  expect(store.getState().error).toBe("The session is working");
  // What could not go is back in the box.
  expect(store.drafts.get(viewKey("local", "s1")).text).toBe("hi");
  store.dismissError();
  expect(store.getState().error).toBeUndefined();
});

test("a session that cannot be opened is not left half-shown", async () => {
  const script = fakeBridge({
    snapshot: () => {
      throw new Error("No such session");
    },
  });
  const store = new AppStore(script.bridge);
  await store.start();
  await store.selectSession("local", "gone");
  expect(store.getState().error).toBe("No such session");
  expect(store.getState().views[viewKey("local", "gone")]).toBeUndefined();
});

test("a new session is a blank conversation until its first message, which makes the session and sends it", async () => {
  const script = fakeBridge({ connected: true });
  script.bridge.agentDefaults = async () => ({ mode: "plan" });
  const { store, named } = await opened(script);
  store.openBlank({ locationId: "local", cwd: "/work" });
  // Nothing is asked of the daemon to open it: it is only here until something is said.
  expect(store.getState().selectedSession).toBeUndefined();
  expect(named("createSession")).toEqual([]);
  await Bun.sleep(1);
  expect(store.getState().blank).toMatchObject({ cwd: "/work", config: { mode: "plan" } });
  store.changeBlank({ setting: { key: "mode", value: "default" } });

  store.drafts.setText(BLANK_KEY, "hi");
  await store.send();
  expect(named("createSession")).toEqual([
    ["createSession", "local", { cwd: "/work", agent: "fake", config: { mode: "default" } }],
  ]);
  expect(named("prompt")).toEqual([["prompt", "local", "s2", [{ type: "text", text: "hi" }]]]);
  // The session is open in its place, and the box it was written in is empty for the next one.
  expect(store.getState().blank).toBeUndefined();
  expect(store.getState().selectedSession).toBe("s2");
  expect(store.drafts.get(BLANK_KEY).text).toBe("");

  await store.deleteSession("s2");
  expect(store.getState().selectedSession).toBeUndefined();
  expect(store.getState().views[viewKey("local", "s2")]).toBeUndefined();
});

test("the first message is shown while the session is made, and comes back to the box if it cannot be", async () => {
  const script = fakeBridge({ connected: true });
  let fail: (error: Error) => void = () => {};
  script.bridge.createSession = () =>
    new Promise((_, reject) => {
      fail = reject;
    });
  const { store, named } = await opened(script);
  store.openBlank({ locationId: "local", cwd: "/work" });
  await Bun.sleep(1);
  store.drafts.setText(BLANK_KEY, "hi");
  const sending = store.send();
  expect(store.getState().blank?.starting).toEqual([{ type: "text", text: "hi" }]);
  // Nothing about it changes while it starts.
  store.changeBlank({ cwd: "/elsewhere" });
  expect(store.getState().blank?.cwd).toBe("/work");
  fail(new Error("Error invoking remote method 'cycle:createSession': Error: No such folder"));
  await sending;
  expect(store.getState().error).toBe("No such folder");
  expect(store.getState().blank?.starting).toBeUndefined();
  expect(store.drafts.get(BLANK_KEY).text).toBe("hi");
  expect(named("prompt")).toEqual([]);
});

test("a session that was made but whose first message could not go is opened, with the message in its box", async () => {
  const script = fakeBridge({ connected: true });
  script.bridge.prompt = async () => {
    throw new Error("The agent cannot start");
  };
  const { store } = await opened(script);
  store.openBlank({ locationId: "local", cwd: "/work" });
  await Bun.sleep(1);
  store.drafts.setText(BLANK_KEY, "hi");
  await store.send();
  expect(store.getState().error).toBe("The agent cannot start");
  expect(store.getState().selectedSession).toBe("s2");
  expect(store.drafts.get(viewKey("local", "s2")).text).toBe("hi");
  expect(store.drafts.get(BLANK_KEY).text).toBe("");
});

test("a blank conversation does not start until it has a folder and its agent's defaults, and refuses a form it could not read", async () => {
  const script = fakeBridge({ connected: true });
  script.bridge.agentDefaults = async () => {
    throw new Error("cannot read");
  };
  const { store, named } = await opened(script);
  store.openBlank({ locationId: "local" });
  await Bun.sleep(1);
  expect(store.getState().blank?.unreadable).toBe(true);
  store.changeBlank({ cwd: "/work" });
  store.drafts.setText(BLANK_KEY, "hi");
  await store.send();
  expect(named("createSession")).toEqual([]);
  expect(store.drafts.get(BLANK_KEY).text).toBe("hi");
});

test("@ in a blank conversation looks in its folder, only on a daemon that can", async () => {
  const script = fakeBridge({
    connected: true,
    capabilities: { queue: true, files: true, folders: true, filesInFolder: true },
  });
  const { store, named } = await opened(script);
  store.openBlank({ locationId: "local" });
  // No folder yet: nothing to look in.
  expect(await store.searchFiles("a")).toBeUndefined();
  store.changeBlank({ cwd: "/work" });
  await store.searchFiles("a");
  expect(named("searchFiles")).toEqual([["searchFiles", "local", { cwd: "/work" }, "a"]]);

  const old = fakeBridge({ connected: true });
  const before = await opened(old);
  before.store.openBlank({ locationId: "local", cwd: "/work" });
  expect(await before.store.searchFiles("a")).toBeUndefined();
  expect(old.named("searchFiles")).toEqual([]);
  // In a session, as always.
  await before.store.selectSession("local", "s1");
  await before.store.searchFiles("a");
  expect(old.named("searchFiles")).toEqual([["searchFiles", "local", { sessionId: "s1" }, "a"]]);
});

test("leaving a blank conversation while it starts does not pull the person back to it", async () => {
  const script = fakeBridge({ connected: true });
  let made: (id: string) => void = () => {};
  script.bridge.createSession = () =>
    new Promise((resolve) => {
      made = resolve;
    });
  const { store, named } = await opened(script);
  store.openBlank({ locationId: "local", cwd: "/work" });
  await Bun.sleep(1);
  store.drafts.setText(BLANK_KEY, "hi");
  const sending = store.send();
  await store.selectSession("local", "s1");
  made("s2");
  await sending;
  expect(named("prompt")).toEqual([["prompt", "local", "s2", [{ type: "text", text: "hi" }]]]);
  expect(store.getState().selectedSession).toBe("s1");
  expect(store.getState().blank).toBeUndefined();
});

const userMsg = (t: string, id = "u1") =>
  ({
    sessionUpdate: "user_message",
    messageId: id,
    content: [{ type: "text", text: t }],
  }) as unknown as SessionUpdate;

test("promoting a blank conversation preloads the session before leaving blank, never flashes empty or loading, and replays live events seamlessly", async () => {
  let releaseOpen: (s: SessionSnapshot) => void = () => {};
  const script = fakeBridge({
    connected: true,
    snapshot: (_loc, id) => {
      if (id === "s2")
        return new Promise<SessionSnapshot>((resolve) => {
          releaseOpen = resolve;
        });
      return { conversation: emptyConversation(), permissions: [], version: 0 };
    },
  });
  const { store, emit, named } = await opened(script);
  store.openBlank({ locationId: "local", cwd: "/work" });
  await Bun.sleep(1);
  store.drafts.setText(BLANK_KEY, "hi");

  const key = viewKey("local", "s2");
  const seen: ReturnType<typeof store.getState>[] = [];
  const stop = store.subscribe(() => seen.push(store.getState()));

  const sending = store.send();
  for (let i = 0; i < 50 && !named("openSession").some((c) => c[2] === "s2"); i += 1)
    await Bun.sleep(1);
  expect(named("openSession").some((c) => c[2] === "s2")).toBe(true);

  // While openSession is pending, blank stays on screen with the first message and no loading placeholder is written.
  expect(store.getState().blank?.starting).toEqual([{ type: "text", text: "hi" }]);
  expect(store.getState().selectedSession).toBeUndefined();
  expect(store.getState().views[key]).toBeUndefined();

  // Live events arriving during openSession: v1 is already in the snapshot (must not duplicate), v2 is newer (must apply).
  emit(update(1, userMsg("hi", "u1"), "s2"));
  emit(update(2, text("Hel"), "s2"));

  releaseOpen({
    conversation: applyUpdate(emptyConversation(), userMsg("hi", "u1")),
    permissions: [],
    version: 1,
  });
  await sending;
  stop();

  // No intermediate state leaves blank without a ready, non-loading target view containing the first message.
  for (const state of seen) {
    const view = state.views[key];
    expect(view?.loading).not.toBe(true);
    if (state.blank === undefined) {
      expect(state.selectedSession).toBe("s2");
      expect(view).toBeDefined();
      expect(view?.loading).toBe(false);
      expect(view?.conversation.items.some((item) => item.kind === "user")).toBe(true);
    }
  }

  const promoted = store.getState().views[key];
  expect(promoted?.version).toBe(2);
  expect(promoted?.conversation.items.filter((i) => i.kind === "user")).toHaveLength(1);
  expect(JSON.stringify(promoted?.conversation.items)).toContain("Hel");

  // Subsequent live events continue seamlessly with no drops or duplicates.
  emit(update(3, text("lo"), "s2"));
  const after = store.getState().views[key];
  expect(after?.version).toBe(3);
  expect(after?.conversation.items.filter((i) => i.kind === "user")).toHaveLength(1);
  expect(JSON.stringify(after?.conversation.items)).toContain("Hello");
});

test("promoting a blank conversation seeds the first message when the snapshot is empty and replaces it cleanly once echoed", async () => {
  const script = fakeBridge({ connected: true });
  const { store, emit } = await opened(script);
  store.openBlank({ locationId: "local", cwd: "/work" });
  await Bun.sleep(1);
  store.drafts.setText(BLANK_KEY, "first message");

  const key = viewKey("local", "s2");
  const seen: ReturnType<typeof store.getState>[] = [];
  const stop = store.subscribe(() => seen.push(store.getState()));
  await store.send();
  stop();

  for (const state of seen) {
    expect(state.views[key]?.loading).not.toBe(true);
    if (state.blank === undefined) {
      expect(state.selectedSession).toBe("s2");
      expect(state.views[key]?.loading).toBe(false);
      expect(state.views[key]?.conversation.items).toHaveLength(1);
      expect(JSON.stringify(state.views[key]?.conversation.items)).toContain("first message");
    }
  }

  // Status update arrives before the daemon echoes user_message: seeded message stays visible.
  emit(update(1, { sessionUpdate: "state_update", state: "running" } as SessionUpdate, "s2"));
  expect(store.getState().views[key]?.conversation.status).toBe("running");
  expect(
    store.getState().views[key]?.conversation.items.filter((i) => i.kind === "user"),
  ).toHaveLength(1);

  // Daemon echoes the real user_message: replaces the seed without duplicating.
  emit(update(2, userMsg("first message", "real-1"), "s2"));
  emit(update(3, text("reply"), "s2"));
  const finalView = store.getState().views[key];
  expect(finalView?.version).toBe(3);
  const users = finalView?.conversation.items.filter((i) => i.kind === "user") ?? [];
  expect(users).toHaveLength(1);
  expect(users[0]?.id).toBe("real-1");
  expect(finalView?.conversation.items.map((i) => i.kind)).toEqual(["user", "agent"]);
});

test("leaving a blank conversation while its new session is preloading does not steal focus or lose an unsent draft", async () => {
  // Case 1: prompt succeeded, user switches away during openSession.
  let releaseA: (s: SessionSnapshot) => void = () => {};
  const scriptA = fakeBridge({
    connected: true,
    snapshot: (_loc, id) =>
      id === "s2"
        ? new Promise<SessionSnapshot>((resolve) => {
            releaseA = resolve;
          })
        : { conversation: emptyConversation(), permissions: [], version: 0 },
  });
  const a = await opened(scriptA);
  a.store.openBlank({ locationId: "local", cwd: "/work" });
  await Bun.sleep(1);
  a.store.drafts.setText(BLANK_KEY, "hi");
  const sendingA = a.store.send();
  for (let i = 0; i < 50 && !a.named("openSession").some((c) => c[2] === "s2"); i += 1)
    await Bun.sleep(1);
  await a.store.selectSession("local", "s1");
  releaseA({
    conversation: applyUpdate(emptyConversation(), userMsg("hi")),
    permissions: [],
    version: 1,
  });
  await sendingA;
  expect(a.store.getState().selectedSession).toBe("s1");
  expect(a.store.getState().blank).toBeUndefined();
  expect(a.store.getState().views[viewKey("local", "s2")]).toBeUndefined();

  // Case 2: prompt failed, user switches away during openSession -> draft goes back to BLANK_KEY.
  let releaseB: (s: SessionSnapshot) => void = () => {};
  const scriptB = fakeBridge({
    connected: true,
    snapshot: (_loc, id) =>
      id === "s2"
        ? new Promise<SessionSnapshot>((resolve) => {
            releaseB = resolve;
          })
        : { conversation: emptyConversation(), permissions: [], version: 0 },
  });
  scriptB.bridge.prompt = async () => {
    throw new Error("The agent cannot start");
  };
  const b = await opened(scriptB);
  b.store.openBlank({ locationId: "local", cwd: "/work" });
  await Bun.sleep(1);
  b.store.drafts.setText(BLANK_KEY, "retry me");
  const sendingB = b.store.send();
  for (let i = 0; i < 50 && !b.named("openSession").some((c) => c[2] === "s2"); i += 1)
    await Bun.sleep(1);
  await b.store.selectSession("local", "s1");
  releaseB({ conversation: emptyConversation(), permissions: [], version: 0 });
  await sendingB;
  expect(b.store.getState().selectedSession).toBe("s1");
  expect(b.store.drafts.get(BLANK_KEY).text).toBe("retry me");
  expect(b.store.drafts.get(viewKey("local", "s2")).text).toBe("");
});

test("a blank conversation whose new session fails to open clears starting and surfaces the error", async () => {
  const script = fakeBridge({
    connected: true,
    snapshot: (_loc, id) => {
      if (id === "s2") throw new Error("Session lost");
      return { conversation: emptyConversation(), permissions: [], version: 0 };
    },
  });
  const { store } = await opened(script);
  store.openBlank({ locationId: "local", cwd: "/work" });
  await Bun.sleep(1);
  store.drafts.setText(BLANK_KEY, "hi");
  await store.send();
  expect(store.getState().blank).toBeUndefined();
  expect(store.getState().error).toBe("Session lost");
  expect(store.getState().views[viewKey("local", "s2")]).toBeUndefined();
});

test("the update state is read at the start, follows main's events, and the user can ask for a check", async () => {
  const { bridge, named, emit } = fakeBridge();
  const store = new AppStore(bridge);
  await store.start();
  expect(store.getState().update).toEqual({ current: "0.1.0", kind: "idle" });
  emit({ type: "app-update", state: { current: "0.1.0", kind: "available", version: "0.2.0" } });
  expect(store.getState().update).toMatchObject({ kind: "available", version: "0.2.0" });
  await store.checkForUpdate();
  expect(named("checkForUpdate")).toHaveLength(1);
  expect(store.getState().update?.kind).toBe("up-to-date");
  await store.installUpdate();
  expect(named("installUpdate")).toHaveLength(1);
});

test("overlapping checks end with one answer, and a stopped store keeps nothing", async () => {
  const script = fakeBridge();
  const answers: ((state: UpdateState) => void)[] = [];
  script.bridge.checkForUpdate = () => new Promise<UpdateState>((r) => answers.push(r));
  const store = new AppStore(script.bridge);
  await store.start();
  const first = store.checkForUpdate();
  const second = store.checkForUpdate();
  // The second is told one is under way; the first brings the answer.
  answers[1]?.({ current: "0.1.0", kind: "checking" });
  await second;
  expect(store.getState().updateCheck).toBe("checking");
  answers[0]?.({ current: "0.1.0", kind: "up-to-date", checkedAt: 0 });
  await first;
  expect(store.getState().update?.kind).toBe("up-to-date");
  expect(store.getState().updateCheck).toBe("up-to-date");
  // A check that throws says it failed.
  script.bridge.checkForUpdate = () => Promise.reject(new Error("offline"));
  await store.checkForUpdate();
  expect(store.getState().updateCheck).toBe("failed");
  // One still out when the store stops is dropped.
  script.bridge.checkForUpdate = () => new Promise<UpdateState>((r) => answers.push(r));
  const pending = store.checkForUpdate();
  store.stop();
  answers[2]?.({ current: "0.1.0", kind: "up-to-date", checkedAt: 0 });
  await pending;
  expect(store.getState().updateCheck).toBe("checking");
});

test("an install that main refuses shows its reason, in the words main used", async () => {
  const script = fakeBridge();
  script.bridge.installUpdate = async () => {
    throw new Error("Error invoking remote method 'cycle:installUpdate': Error: no room");
  };
  const store = new AppStore(script.bridge);
  await store.start();
  await store.installUpdate();
  expect(store.getState().error).toBe("no room");
});

const handBack = (texts: string[], reason = "cancelled") => ({
  sessionUpdate: "_cycle/queue_update",
  entries: [],
  reason,
  returned: texts.map((text, i) => ({ queueId: `${text}-${i}`, prompt: [{ type: "text", text }] })),
});

test("what the daemon hands back goes into that session's box once, even for a session not in view", async () => {
  const { store, emit } = await opened();
  const key = viewKey("local", "s1");
  store.drafts.setText(key, "later");
  emit({
    type: "update",
    locationId: "local",
    sessionId: "s1",
    update: handBack(["one", "two"]) as never,
    version: 1,
  });
  expect(store.drafts.get(key).text).toBe("one\n\ntwo\n\nlater");
  // Another update does not put it there again.
  emit({
    type: "update",
    locationId: "local",
    sessionId: "s1",
    update: { sessionUpdate: "_cycle/queue_update", entries: [] } as never,
    version: 2,
  });
  expect(store.drafts.get(key).text).toBe("one\n\ntwo\n\nlater");
});

test("a page that opens a session whose hand-back it has already taken does not take it again", async () => {
  const snapshot = () => ({
    conversation: reduce([handBack(["gone"]) as never]),
    permissions: [],
    version: 1,
  });
  const drafts = new DraftStore(undefined);
  const key = viewKey("local", "s1");
  drafts.markHandled(key, "gone-0");
  const { store } = await opened(fakeBridge({ connected: true, snapshot }), drafts);
  expect(store.drafts.get(key).text).toBe("");
  // One it has not taken is put in the box when the session opens: it came while nobody looked.
  const other = new DraftStore(undefined);
  const again = await opened(fakeBridge({ connected: true, snapshot }), other);
  expect(again.store.drafts.get(key).text).toBe("gone");
});

test("deleting a session forgets what was written for it", async () => {
  const { store } = await opened();
  const key = viewKey("local", "s1");
  store.drafts.setText(key, "never sent");
  await store.deleteSession("s1");
  expect(store.drafts.get(key).text).toBe("");
});

test("a notification pressed shows that session, on whichever host", async () => {
  const script = fakeBridge({ connected: true });
  const store = new AppStore(script.bridge);
  await store.start();
  script.emit({ type: "focus-session", locationId: "local", sessionId: "s1" });
  // The focus is asked for without waiting (the event handler cannot); the session is opened a moment later.
  for (let i = 0; i < 100 && script.named("openSession").length === 0; i += 1) await Bun.sleep(5);
  expect(store.getState().selectedLocation).toBe("local");
  expect(store.getState().selectedSession).toBe("s1");
  expect(script.named("openSession").at(-1)).toEqual(["openSession", "local", "s1"]);
});

test("a notification pressed with a locating intent records the permission to bring into view", async () => {
  const script = fakeBridge({ connected: true });
  const store = new AppStore(script.bridge);
  await store.start();
  script.emit({
    type: "focus-session",
    locationId: "local",
    sessionId: "s1",
    focus: "pending-permission",
  });
  for (let i = 0; i < 100 && script.named("openSession").length === 0; i += 1) await Bun.sleep(5);
  expect(store.getState().locatePermission).toEqual({ locationId: "local", sessionId: "s1" });
  store.clearLocatePermission();
  expect(store.getState().locatePermission).toBeUndefined();
});

test("a notification pressed reports only whether the session was found", async () => {
  const script = fakeBridge({ connected: true });
  const store = new AppStore(script.bridge);
  await store.start();
  script.emit({ type: "focus-session", locationId: "local", sessionId: "s1" });
  script.emit({ type: "focus-session", locationId: "local", sessionId: "gone" });
  for (let i = 0; i < 100 && script.named("track").length < 2; i += 1) await Bun.sleep(5);
  expect(script.named("track")).toEqual(
    expect.arrayContaining([
      ["track", "notification_clicked", { outcome: "focused" }],
      ["track", "notification_clicked", { outcome: "missing" }],
    ]),
  );
  expect(script.named("track")).toHaveLength(2);
});

test("a notification without a locating intent leaves nothing to locate", async () => {
  const script = fakeBridge({ connected: true });
  const store = new AppStore(script.bridge);
  await store.start();
  await store.focusSession("local", "s1");
  expect(store.getState().locatePermission).toBeUndefined();
});

test("a notification about a session that is gone says so", async () => {
  const script = fakeBridge({ connected: true });
  const store = new AppStore(script.bridge);
  await store.start();
  await store.focusSession("local", "gone");
  expect(store.getState().selectedSession).toBeUndefined();
  expect(script.named("openSession")).toEqual([]);
  expect(store.getState().error).toEqual({ key: "session.notFound" });
  expect(store.getState().locatePermission).toBeUndefined();
});

test("a session deleted elsewhere takes its view, its draft and its place as the open one with it", async () => {
  const { store, emit } = await opened();
  const key = viewKey("local", "s1");
  store.drafts.setText(key, "half a thought");
  expect(store.getState().views[key]).toBeDefined();
  expect(store.drafts.get(key).text).toBe("half a thought");
  expect(store.getState().selectedSession).toBe("s1");

  emit({ type: "session-gone", locationId: "local", sessionId: "s1" });
  expect(store.getState().views[key]).toBeUndefined();
  expect(store.getState().selectedSession).toBeUndefined();
  expect(store.drafts.get(key).text).toBe("");
});

test("a session gone on another host does not close the one that is open here", async () => {
  const { store, emit } = await opened();
  emit({ type: "session-gone", locationId: "elsewhere", sessionId: "s1" });
  expect(store.getState().selectedSession).toBe("s1");
  expect(store.getState().views[viewKey("local", "s1")]).toBeDefined();
});

test("a blank conversation follows the agent's defaults when they change, under what was chosen on it", async () => {
  const script = fakeBridge({ connected: true });
  let defaults: Record<string, string> = { mode: "plan", model: "sonnet" };
  script.bridge.agentDefaults = async () => defaults;
  const { store } = await opened(script);
  store.openBlank({ locationId: "local", cwd: "/work" });
  await Bun.sleep(1);
  store.changeBlank({ setting: { key: "model", value: "opus" } });
  defaults = { mode: "default", model: "haiku" };
  script.emit({ type: "agent-defaults", locationId: "local", agent: "fake" });
  await Bun.sleep(1);
  expect(store.getState().blank?.config).toEqual({ mode: "default", model: "opus" });
});

test("a first message that could not go after the person left is kept in the blank conversation's box", async () => {
  const script = fakeBridge({ connected: true });
  let made: (id: string) => void = () => {};
  script.bridge.createSession = () =>
    new Promise((resolve) => {
      made = resolve;
    });
  script.bridge.prompt = async () => {
    throw new Error("The agent cannot start");
  };
  const { store } = await opened(script);
  store.openBlank({ locationId: "local", cwd: "/work" });
  await Bun.sleep(1);
  store.drafts.setText(BLANK_KEY, "hi");
  const sending = store.send();
  await store.selectSession("local", "s1");
  made("s2");
  await sending;
  expect(store.getState().selectedSession).toBe("s1");
  expect(store.drafts.get(BLANK_KEY).text).toBe("hi");
  expect(store.drafts.get(viewKey("local", "s2")).text).toBe("");
});

test("what the page counts goes to main as it is, and a failing report is not the page's trouble", async () => {
  const script = fakeBridge({ connected: true });
  const store = new AppStore(script.bridge, new DraftStore(undefined));
  await store.start();
  store.track("panel_opened", { panel: "search", via: "shortcut" });
  expect(script.calls.filter(([name]) => name === "track")).toEqual([
    ["track", "panel_opened", { panel: "search", via: "shortcut" }],
  ]);

  const broken = fakeBridge({ connected: true });
  broken.bridge.track = () => Promise.reject(new Error("main is gone"));
  const other = new AppStore(broken.bridge, new DraftStore(undefined));
  await other.start();
  expect(() => other.track("slash_command_used", {})).not.toThrow();
  await Bun.sleep(0);
  expect(other.getState().error).toBeUndefined();
});

test("connectors: a change elsewhere is read again only where the page has asked, and a failed read keeps what was read", async () => {
  const script = fakeBridge({ connected: true });
  const store = new AppStore(script.bridge, new DraftStore(undefined));
  await store.start();
  // Nobody has asked about this location's connectors: a change there is not read.
  script.emit({ type: "connectors", locationId: "local" });
  expect(script.named("listConnectors")).toHaveLength(0);
  await store.loadConnectors("local");
  expect(store.getState().connectors.local).toEqual({ list: [] });
  script.emit({ type: "connectors", locationId: "local" });
  await Bun.sleep(0);
  expect(script.named("listConnectors")).toHaveLength(2);

  const added = await store.addConnector("local", {
    name: "docs",
    transport: { type: "http", url: "https://docs.example/mcp" },
    auth: { type: "none" },
  });
  expect("connector" in added).toBe(true);
  expect(store.getState().connectors.local?.list?.map((c) => c.name)).toEqual(["docs"]);

  script.bridge.listConnectors = async () => {
    throw new Error("Error invoking remote method 'cycle:listConnectors': Error: Not connected");
  };
  await store.loadConnectors("local");
  expect(store.getState().connectors.local).toMatchObject({
    list: [{ name: "docs" }],
    error: "Not connected",
  });

  // What main throws is an answer the panel shows like the daemon's own words.
  script.bridge.removeConnector = async () => {
    throw new Error("Not connected to that location");
  };
  expect(await store.removeConnector("local", "c1")).toEqual({
    problem: "failed",
    message: "Not connected to that location",
  });
});

test("providers: a change is read again only where asked, the agents always, and a key is never kept", async () => {
  const script = fakeBridge({
    connected: true,
    providers: { list: [], kinds: [{ id: "openrouter", name: "OpenRouter" }] },
  });
  const store = new AppStore(script.bridge, new DraftStore(undefined));
  await store.start();
  // Nobody has asked about the providers: their menus are in the agents, which are read again, the list is not.
  script.emit({ type: "providers", locationId: "local" });
  await Bun.sleep(0);
  expect(script.named("listProviders")).toHaveLength(0);
  expect(script.named("agents").length).toBeGreaterThan(1);

  await store.loadProviders("local");
  expect(store.getState().providers.local?.read?.kinds).toEqual([
    { id: "openrouter", name: "OpenRouter" },
  ]);
  script.emit({ type: "providers", locationId: "local" });
  await Bun.sleep(0);
  expect(script.named("listProviders")).toHaveLength(2);

  const model = {
    id: "m1",
    name: "M1",
    reasoning: true,
    images: false,
    contextWindow: 1000,
    maxTokens: 100,
  };
  const saved = await store.saveProvider("local", {
    name: "Mine",
    kind: "custom",
    api: "openai-completions",
    baseUrl: "https://llm.example/v1",
    apiKey: "sk-secret",
    models: [model],
  });
  expect("provider" in saved && saved.provider.hasKey).toBe(true);
  const kept = store.getState().providers.local?.read?.providers ?? [];
  expect(kept.map((p) => p.name)).toEqual(["Mine"]);
  expect(JSON.stringify(store.getState())).not.toContain("sk-secret");

  // A key not given is kept at the same address; at another one it is not.
  const id = kept[0]?.id;
  const same = await store.saveProvider("local", {
    id,
    name: "Mine",
    kind: "custom",
    api: "openai-completions",
    baseUrl: "https://llm.example/v1",
    models: [model],
  });
  expect("provider" in same && same.provider.hasKey).toBe(true);
  const moved = await store.saveProvider("local", {
    id,
    name: "Mine",
    kind: "custom",
    api: "openai-completions",
    baseUrl: "https://other.example/v1",
    models: [model],
  });
  expect("provider" in moved && moved.provider.hasKey).toBe(false);

  expect(await store.removeProvider("local", id ?? "")).toEqual({ removed: true });
  expect(store.getState().providers.local?.read?.providers).toEqual([]);

  script.bridge.removeProvider = async () => {
    throw new Error("Not connected to that location");
  };
  expect(await store.removeProvider("local", "p1")).toEqual({
    problem: "failed",
    message: "Not connected to that location",
  });
});

test("saveLocation, renameSession, and reloadAgents surface failures and refresh agents", async () => {
  const script = fakeBridge({ connected: true });
  script.bridge.saveLocation = async () => {
    throw new Error("Could not write settings");
  };
  script.bridge.renameSession = async () => {
    throw new Error("Session locked");
  };
  let calls = 0;
  script.bridge.agents = async () => {
    calls += 1;
    return [{ id: "claude", name: "Claude", available: calls > 1, configSchema: {} }];
  };
  const store = new AppStore(script.bridge, new DraftStore(undefined));
  await store.start();
  expect(store.getState().agents.local?.[0]?.available).toBe(false);

  expect(
    await store.saveLocation({
      id: "ssh-bad",
      name: "Bad",
      kind: "remote",
      transport: { type: "ssh", host: "bad" },
    }),
  ).toBe("Could not write settings");
  expect(await store.renameSession("s1", "New")).toBe("Session locked");

  await store.reloadAgents("local");
  expect(store.getState().agents.local?.[0]?.available).toBe(true);
});

test("config_option_update only reloads agents when a live update introduces a new model catalog", async () => {
  const script = fakeBridge({ connected: true });
  let agentCalls = 0;
  script.bridge.agents = async () => {
    agentCalls += 1;
    return [
      {
        id: "fake",
        name: "Fake",
        available: true,
        configSchema: {
          type: "object",
          properties: {
            model: {
              type: "string",
              oneOf:
                agentCalls > 1
                  ? [
                      { const: "default", title: "Default model" },
                      { const: "fabel", title: "Fabel" },
                    ]
                  : [
                      { const: "default", title: "Default model" },
                      { const: "sonnet", title: "Sonnet" },
                    ],
            },
          },
        },
      },
    ];
  };
  const { emit } = await opened(script);
  expect(agentCalls).toBe(1);

  // Unchanged model catalog (e.g. permission mode flip) does not reload agents.
  emit({
    type: "update",
    locationId: "local",
    sessionId: "s1",
    version: 1,
    update: {
      sessionUpdate: "config_option_update",
      configOptions: [
        {
          configId: "model",
          name: "Model",
          type: "select",
          currentValue: "default",
          options: [
            { value: "default", name: "Default model" },
            { value: "sonnet", name: "Sonnet" },
          ],
        },
      ],
    },
  });
  await Bun.sleep(5);
  expect(agentCalls).toBe(1);

  // A live update advertising a newly discovered model refreshes agents once.
  emit({
    type: "update",
    locationId: "local",
    sessionId: "s1",
    version: 2,
    update: {
      sessionUpdate: "config_option_update",
      configOptions: [
        {
          configId: "model",
          name: "Model",
          type: "select",
          currentValue: "default",
          options: [
            { value: "default", name: "Default model" },
            { value: "fabel", name: "Fabel" },
          ],
        },
      ],
    },
  });
  await Bun.sleep(5);
  expect(agentCalls).toBe(2);
});

test("the blank folder's trust is read once its location says it keeps trust", async () => {
  const script = fakeBridge({ connected: false });
  script.bridge.readTrust = async (_location, path) => ({ path, trusted: null, from: null });
  const store = new AppStore(script.bridge);
  await store.start();
  store.openBlank({ locationId: "local", cwd: "/work" });
  // Not connected: nothing can be asked yet.
  await Bun.sleep(5);
  expect(store.getState().blank?.trust).toBeUndefined();
  script.emit({
    type: "location-status",
    locationId: "local",
    state: "connected",
    capabilities: { queue: true, files: true, folders: true, trust: true },
  });
  await Bun.sleep(10);
  expect(store.getState().blank?.trust).toBe("undecided");
});

test("a worktree is offered once the folder's branches are read, follows the agent's default, and is sent from the branch shown", async () => {
  const script = fakeBridge({
    connected: true,
    capabilities: { queue: true, files: true, folders: true, worktrees: true },
    branches: { branches: ["main", "topic"], current: "topic", defaultBranch: "main" },
    preferences: { worktreeAgents: ["fake"] },
  });
  const { store, named } = await opened(script);
  store.openBlank({ locationId: "local", cwd: "/work" });
  await Bun.sleep(10);
  const blank = store.getState().blank;
  if (blank === undefined) throw new Error("no blank conversation");
  // On by the agent's default, from the remote's default branch.
  expect(blankWorktreeOf(store.getState(), blank, "fake")).toMatchObject({
    on: true,
    base: "main",
  });
  // A choice of the person beats the default; another branch is the start.
  store.chooseBlankWorktree({ on: true, base: "topic" });
  store.drafts.setText(BLANK_KEY, "hi");
  await store.send();
  expect(named("createSession")[0]?.[2]).toMatchObject({
    cwd: "/work",
    worktree: { base: "topic" },
  });
});

test("a remote location is offered a worktree like this computer, and the page sends it", async () => {
  const script = fakeBridge({
    connected: true,
    capabilities: { queue: true, files: true, folders: true, worktrees: true },
    locations: [
      { id: "ssh-1", name: "Mini", kind: "remote", transport: { type: "ssh", host: "mini" } },
    ],
    branches: { branches: ["main", "topic"], current: "main", defaultBranch: "main" },
    preferences: { worktreeAgents: ["fake"] },
  });
  const { store, named } = await opened(script);
  store.openBlank({ locationId: "ssh-1", cwd: "/srv/app" });
  await Bun.sleep(10);
  expect(named("gitBranches")[0]?.slice(1, 3)).toEqual(["ssh-1", "/srv/app"]);
  const blank = store.getState().blank;
  if (blank === undefined) throw new Error("no blank conversation");
  expect(blankWorktreeOf(store.getState(), blank, "fake")).toMatchObject({
    on: true,
    base: "main",
  });
  store.drafts.setText(BLANK_KEY, "hi");
  await store.send();
  expect(named("createSession")[0]?.[2]).toMatchObject({
    cwd: "/srv/app",
    worktree: { base: "main" },
  });
});

test("no worktree is offered for a folder outside a repository, nor where the daemon cannot, and none is sent", async () => {
  const outside = fakeBridge({
    connected: true,
    capabilities: { queue: true, files: true, folders: true, worktrees: true },
    branches: null,
    preferences: { worktreeAgents: ["fake"] },
  });
  const a = await opened(outside);
  a.store.openBlank({ locationId: "local", cwd: "/work" });
  await Bun.sleep(10);
  const blankA = a.store.getState().blank;
  if (blankA === undefined) throw new Error("no blank conversation");
  expect(blankWorktreeOf(a.store.getState(), blankA, "fake")).toBeUndefined();
  a.store.drafts.setText(BLANK_KEY, "hi");
  await a.store.send();
  expect(a.named("createSession")[0]?.[2]).not.toHaveProperty("worktree");

  // A daemon without `worktrees` is not even asked for branches.
  const old = fakeBridge({ connected: true });
  const b = await opened(old);
  b.store.openBlank({ locationId: "local", cwd: "/work" });
  await Bun.sleep(10);
  expect(b.named("gitBranches")).toEqual([]);
});

test("a worktree is offered on a remote SSH location when its daemon supports it, and omitted when it does not", async () => {
  const remote = {
    id: "far",
    name: "Build box",
    kind: "remote" as const,
    transport: { type: "ssh" as const, host: "me@box" },
  };
  const capable = fakeBridge({
    connected: true,
    locations: [remote],
    capabilities: { queue: true, files: true, folders: true, worktrees: true },
    branches: { branches: ["main", "topic"], current: "topic", defaultBranch: "main" },
    preferences: { worktreeAgents: ["fake"] },
  });
  const a = await opened(capable);
  a.store.openBlank({ locationId: "far", cwd: "/srv/repo" });
  await Bun.sleep(10);
  expect(a.named("gitBranches")).toEqual([["gitBranches", "far", "/srv/repo"]]);
  const blankA = a.store.getState().blank;
  if (blankA === undefined) throw new Error("no blank conversation");
  expect(blankWorktreeOf(a.store.getState(), blankA, "fake")).toMatchObject({
    on: true,
    base: "main",
  });
  a.store.chooseBlankWorktree({ on: true, base: "topic" });
  a.store.drafts.setText(BLANK_KEY, "hi");
  await a.store.send();
  expect(a.named("createSession")[0]?.[1]).toBe("far");
  expect(a.named("createSession")[0]?.[2]).toMatchObject({
    cwd: "/srv/repo",
    worktree: { base: "topic" },
  });

  // A remote daemon without `worktrees` is not asked for branches and offers no worktree.
  const oldRemote = fakeBridge({
    connected: true,
    locations: [remote],
    capabilities: { queue: true, files: true, folders: true },
    branches: { branches: ["main"], current: "main", defaultBranch: "main" },
    preferences: { worktreeAgents: ["fake"] },
  });
  const b = await opened(oldRemote);
  b.store.openBlank({ locationId: "far", cwd: "/srv/repo" });
  await Bun.sleep(10);
  expect(b.named("gitBranches")).toEqual([]);
  const blankB = b.store.getState().blank;
  if (blankB === undefined) throw new Error("no blank conversation");
  expect(blankWorktreeOf(b.store.getState(), blankB, "fake")).toBeUndefined();
  b.store.drafts.setText(BLANK_KEY, "hi");
  await b.store.send();
  expect(b.named("createSession")[0]?.[1]).toBe("far");
  expect(b.named("createSession")[0]?.[2]).not.toHaveProperty("worktree");
});

test("deleting a session whose worktree holds unsaved work gives back what would be lost, and goes on only when told", async () => {
  const script = fakeBridge({ connected: true });
  const calls: boolean[] = [];
  script.bridge.deleteSession = async (_location, _session, discard) => {
    calls.push(discard === true);
    return discard === true ? undefined : { unsaved: { files: ["a.txt"], commits: [] } };
  };
  const { store } = await opened(script);
  expect(await store.deleteSession("s1")).toEqual({ files: ["a.txt"], commits: [] });
  expect(store.getState().sessions.local?.some((s) => s.sessionId === "s1")).toBe(true);
  expect(await store.deleteSession("s1", "local", true)).toBeUndefined();
  expect(calls).toEqual([false, true]);
});

test("vault: keys are read as names, a set key joins the list in order, a removed one leaves, and no value is kept", async () => {
  const script = fakeBridge({ connected: true, vault: { keys: ["WORK_GH", "A_KEY"] } });
  const store = new AppStore(script.bridge, new DraftStore(undefined));
  await store.start();
  await store.loadVault("local");
  expect(store.getState().vault.local).toEqual({ keys: ["A_KEY", "WORK_GH"] });

  expect(await store.setVaultItem("local", "B_KEY", "hunter2-value")).toEqual({ done: true });
  expect(store.getState().vault.local?.keys).toEqual(["A_KEY", "B_KEY", "WORK_GH"]);
  // Replacing a key that is there changes nothing the page holds.
  await store.setVaultItem("local", "A_KEY", "another-value");
  expect(store.getState().vault.local?.keys).toEqual(["A_KEY", "B_KEY", "WORK_GH"]);
  expect(JSON.stringify(store.getState())).not.toContain("hunter2-value");
  expect(JSON.stringify(store.getState())).not.toContain("another-value");

  expect(await store.removeVaultItem("local", "A_KEY")).toEqual({ done: true });
  expect(store.getState().vault.local?.keys).toEqual(["B_KEY", "WORK_GH"]);

  // What main throws is an answer the page shows, and the list stays as it was.
  script.bridge.setVaultItem = async () => {
    throw new Error("The line dropped");
  };
  expect(await store.setVaultItem("local", "C_KEY", "x")).toEqual({
    problem: "failed",
    message: "The line dropped",
  });
  expect(store.getState().vault.local?.keys).toEqual(["B_KEY", "WORK_GH"]);

  // A list that cannot be read keeps the last that was, under the reason.
  script.bridge.listVault = async () => {
    throw new Error("Too old");
  };
  await store.loadVault("local");
  expect(store.getState().vault.local).toEqual({ keys: ["B_KEY", "WORK_GH"], error: "Too old" });
});

test("continuing in a new session opens a blank one in the same folder and agent with the old one mentioned, with no worktree made", async () => {
  const script = fakeBridge({
    connected: true,
    capabilities: {
      queue: true,
      files: true,
      folders: true,
      worktrees: true,
      sessionMentions: true,
    },
    branches: { branches: ["main"], current: "main", defaultBranch: "main" },
    preferences: { worktreeAgents: ["fake"] },
  });
  // The session is in a worktree.
  script.bridge.sessions = async () => [
    { ...summaryOf("s1"), worktree: { root: "/repo", path: "/work", managed: true } },
  ];
  const { store, named } = await opened(script);
  const title = "Fix login bug";
  expect(store.continueInNewSession("local", "gone", title)).toBe(false);
  expect(store.continueInNewSession("local", "s1", title)).toBe(true);
  // Pressed again, the box holds the one mention.
  expect(store.continueInNewSession("local", "s1", title)).toBe(true);
  await Bun.sleep(10);
  const blank = store.getState().blank;
  if (blank === undefined) throw new Error("no blank conversation");
  expect(blank).toMatchObject({ locationId: "local", cwd: "/work", agent: "fake" });
  // The default would have made a worktree inside a folder that may be one already.
  expect(blankWorktreeOf(store.getState(), blank, "fake")?.on ?? false).toBe(false);
  // Nothing was sent: the mention waits in the box.
  expect(named("prompt")).toEqual([]);
  expect(store.drafts.get(BLANK_KEY).text).toBe("@Fix login bug ");
  await store.send();
  expect(named("createSession")[0]?.[2]).not.toHaveProperty("worktree");
  expect(named("prompt")[0]?.[3] ?? []).toEqual([
    { type: "text", text: "@Fix login bug " },
    {
      type: "resource_link",
      name: title,
      uri: "cycle://session/s1",
      _meta: { "cycle/mention": "Fix login bug" },
    },
  ]);
});

test("continuing in a new session is refused by a daemon that cannot expand a mention", async () => {
  const { store } = await opened(fakeBridge({ connected: true }));
  expect(store.continueInNewSession("local", "s1", "x")).toBe(false);
  expect(store.getState().blank).toBeUndefined();
});

test("continuing a session that is not in a worktree leaves the person's worktree default alone", async () => {
  const script = fakeBridge({
    connected: true,
    capabilities: {
      queue: true,
      files: true,
      folders: true,
      worktrees: true,
      sessionMentions: true,
    },
    branches: { branches: ["main"], current: "main", defaultBranch: "main" },
    preferences: { worktreeAgents: ["fake"] },
  });
  const { store } = await opened(script);
  expect(store.continueInNewSession("local", "s1", "x")).toBe(true);
  await Bun.sleep(10);
  const blank = store.getState().blank;
  if (blank === undefined) throw new Error("no blank conversation");
  expect(blankWorktreeOf(store.getState(), blank, "fake")?.on).toBe(true);
});

const said = (t: string, version = 1): SessionSnapshot => ({
  conversation: [text(t)].reduce((c, u) => applyUpdate(c, u), emptyConversation()),
  permissions: [],
  version,
});

const withSessions = (extra: Parameters<typeof fakeBridge>[0] = {}) => {
  const script = fakeBridge({ connected: true, ...extra });
  const store = new AppStore(script.bridge, new DraftStore(undefined), undefined, { maxViews: 2 });
  return { store, ...script };
};

test("views beyond the cap are dropped, the least recently used first", async () => {
  const { store } = withSessions();
  await store.start();
  await store.selectSession("local", "a");
  await store.selectSession("local", "b");
  await store.selectSession("local", "c");
  const views = store.getState().views;
  expect(views[viewKey("local", "a")]).toBeUndefined();
  expect(views[viewKey("local", "b")]).toBeDefined();
  expect(views[viewKey("local", "c")]).toBeDefined();
});

test("the selected session's view is not dropped, even when it is the least recently used", async () => {
  let version = 1;
  const { store, emit } = withSessions({
    snapshot: (_l, id) => said(`of ${id}`, id === "b" ? version : 1),
  });
  await store.start();
  await store.selectSession("local", "a");
  await store.selectSession("local", "b");
  await store.selectSession("local", "a");
  // b is read again by a missed event, so it is now used more recently than the selected a.
  version = 9;
  emit(update(4, text("skipped ahead"), "b"));
  await Bun.sleep(10);
  const views = store.getState().views;
  expect(store.getState().selectedSession).toBe("a");
  expect(views[viewKey("local", "b")]?.version).toBe(9);
  expect(views[viewKey("local", "a")]).toBeDefined();
  expect(Object.keys(views)).toHaveLength(2);
});

test("a dropped session is read again when selected, from the new snapshot", async () => {
  let said_ = "old";
  const { store } = withSessions({ snapshot: () => said(said_) });
  await store.start();
  await store.selectSession("local", "a");
  await store.selectSession("local", "b");
  await store.selectSession("local", "c");
  const key = viewKey("local", "a");
  expect(store.getState().views[key]).toBeUndefined();
  said_ = "new";
  await store.selectSession("local", "a");
  const view = store.getState().views[key];
  expect(view?.loading).toBe(false);
  expect(JSON.stringify(view?.conversation.items)).toContain("new");
  expect(JSON.stringify(view?.conversation.items)).not.toContain("old");
});

test("a read that comes back after a later selection is dropped", async () => {
  const release: Record<string, () => void> = {};
  const { store } = withSessions({
    snapshot: (_l, id) =>
      new Promise<SessionSnapshot>((resolve) => {
        release[id] = () => resolve(said(`content of ${id}`));
      }),
  });
  await store.start();
  const a = store.selectSession("local", "a");
  const b = store.selectSession("local", "b");
  release.b?.();
  await b;
  release.a?.();
  await a;
  const s = store.getState();
  expect(s.selectedSession).toBe("b");
  const viewA = s.views[viewKey("local", "a")];
  expect(viewA?.loading).not.toBe(true);
  expect(JSON.stringify(viewA?.conversation.items ?? [])).not.toContain("content of a");
  expect(JSON.stringify(s.views[viewKey("local", "b")]?.conversation.items)).toContain(
    "content of b",
  );
});

test("loop store forwards console surface and uses dedicated loopDismissBlockedRun method", async () => {
  const { store, named } = withSessions();
  await store.actOnLoopTicket("CYC", "CYC-590", "to_todo", false, undefined, "console");
  await store.actOnLoopTicket("CYC", "CYC-590", "to_todo", false, undefined, "card");
  await store.cancelLoopRun("CYC", "CYC-590");
  expect(await store.dismissBlockedLoopRun("CYC", "CYC-590")).toEqual({
    kind: "ok",
    cancelled: true,
    fromPhase: "blocked",
  });
  expect(named("loopAct")).toEqual([
    ["loopAct", "CYC", "CYC-590", "to_todo", false, undefined, undefined, { surface: "console" }],
    ["loopAct", "CYC", "CYC-590", "to_todo", false, undefined, "card"],
  ]);
  expect(named("loopCancelRun")).toEqual([["loopCancelRun", "CYC", "CYC-590"]]);
  expect(named("loopDismissBlockedRun")).toEqual([["loopDismissBlockedRun", "CYC", "CYC-590"]]);

  // Older app lacking loopDismissBlockedRun rejects with notInThisApp / dispatch error -> unsupported_app.
  const olderApp = withSessions({
    loopDismissBlockedRun: () =>
      Promise.reject(
        new Error(
          "This version of Cycle cannot do loopDismissBlockedRun yet. Update Cycle to use it.",
        ),
      ),
  });
  expect(await olderApp.store.dismissBlockedLoopRun("CYC", "CYC-590")).toEqual({
    kind: "failed",
    reason: "unsupported_app",
  });
  const olderDispatch = withSessions({
    loopDismissBlockedRun: () =>
      Promise.reject(new Error("loopDismissBlockedRun is not answered here")),
  });
  expect(await olderDispatch.store.dismissBlockedLoopRun("CYC", "CYC-590")).toEqual({
    kind: "failed",
    reason: "unsupported_app",
  });
  // Other rejections from loopDismissBlockedRun map to no_server (never itsaplan "offline").
  const brokenSocket = withSessions({
    loopDismissBlockedRun: () => Promise.reject(new Error("socket closed")),
  });
  expect(await brokenSocket.store.dismissBlockedLoopRun("CYC", "CYC-590")).toEqual({
    kind: "failed",
    reason: "no_server",
  });
});

test("loop store dismissLoopNotices calls bridge, reloads notices on ok, and maps app/network failures", async () => {
  const [supervisorNotice, operatorNotice] = [
    {
      id: "CYC:notice:1",
      kind: "supervisor" as const,
      identifier: "CYC-1",
      text: "digest changed",
      session: null,
      at: "2026-12-08T00:00:00.000Z",
    },
    {
      id: "CYC:notice:2",
      kind: "operator" as const,
      identifier: null,
      text: "no anomalies",
      session: null,
      at: "2026-12-08T00:00:00.000Z",
    },
  ] as const;
  const notices = [supervisorNotice, operatorNotice];
  const loopNotices: Record<string, { kind: "ok"; notices: typeof notices }> = {
    CYC: { kind: "ok", notices: [...notices] },
  };
  const { store, named } = withSessions({
    loopNotices,
    loopDismissNotices: (_projectKey, target) => {
      const current = loopNotices.CYC?.notices ?? [];
      if (Array.isArray(target)) {
        const drop = new Set(target);
        loopNotices.CYC = { kind: "ok", notices: current.filter((n) => !drop.has(n.id)) };
        return { kind: "ok", dismissed: target.length };
      }
      const next = current.filter((n) => n.kind !== "operator");
      loopNotices.CYC = { kind: "ok", notices: next };
      return { kind: "ok", dismissed: current.length - next.length };
    },
  });

  await store.loadLoopNotices("CYC");
  expect(store.getState().loop.notices.CYC).toEqual({ kind: "ok", notices });

  expect(await store.dismissLoopNotices("CYC", ["CYC:notice:1"])).toEqual({
    kind: "ok",
    dismissed: 1,
  });
  expect(store.getState().loop.notices.CYC).toEqual({ kind: "ok", notices: [operatorNotice] });

  expect(await store.dismissLoopNotices("CYC", { allOperator: true })).toEqual({
    kind: "ok",
    dismissed: 1,
  });
  expect(store.getState().loop.notices.CYC).toEqual({ kind: "ok", notices: [] });
  expect(named("loopDismissNotices")).toEqual([
    ["loopDismissNotices", "CYC", ["CYC:notice:1"]],
    ["loopDismissNotices", "CYC", { allOperator: true }],
  ]);

  const olderApp = withSessions({
    loopDismissNotices: () =>
      Promise.reject(
        new Error(
          "This version of Cycle cannot do loopDismissNotices yet. Update Cycle to use it.",
        ),
      ),
  });
  expect(await olderApp.store.dismissLoopNotices("CYC", ["CYC:notice:1"])).toEqual({
    kind: "failed",
    reason: "unsupported_app",
  });
  expect(olderApp.named("loopNotices")).toEqual([]);

  const broken = withSessions({
    loopDismissNotices: () => Promise.reject(new Error("socket closed")),
  });
  expect(await broken.store.dismissLoopNotices("CYC", ["CYC:notice:1"])).toEqual({
    kind: "failed",
    reason: "no_server",
  });
});

test("batched updates and rAF coalescing apply 10 concurrent subagent streams in one store update", async () => {
  const { store, emit } = await opened();
  let notifications = 0;
  const unsub = store.subscribe(() => {
    notifications += 1;
  });
  let v = store.getState().views["local:s1"]?.version ?? 0;
  const setupUpdates = [];
  for (let s = 0; s < 10; s++) {
    setupUpdates.push(
      {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: `call-${s}`,
          name: "Agent",
          kind: "other",
          status: "in_progress",
        } as SessionUpdate,
      },
      {
        update: {
          sessionUpdate: "subagent_update",
          sessionId: `sub-${s}`,
          state: { state: "running" },
          _meta: { "cycle/subagent": { toolCallId: `call-${s}` } },
        } as unknown as SessionUpdate,
      },
    );
  }
  emit({
    type: "updates",
    locationId: "local",
    sessionId: "s1",
    updates: setupUpdates,
    fromVersion: v + 1,
    version: v + setupUpdates.length,
  });
  v += setupUpdates.length;
  notifications = 0;

  const streamBatch = [];
  for (let round = 0; round < 5; round++) {
    for (let s = 0; s < 10; s++) {
      streamBatch.push({
        update: {
          sessionUpdate: "_cycle/child_update",
          childId: `sub-${s}`,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: `msg-${s}`,
            content: { type: "text", text: "token " },
          },
        } as unknown as SessionUpdate,
      });
    }
  }
  const t0 = performance.now();
  emit({
    type: "updates",
    locationId: "local",
    sessionId: "s1",
    updates: streamBatch,
    fromVersion: v + 1,
    version: v + streamBatch.length,
  });
  const elapsedMs = performance.now() - t0;
  expect(notifications).toBe(1);
  expect(elapsedMs).toBeLessThan(10);
  const items = store.getState().views["local:s1"]?.conversation.items ?? [];
  expect(items).toHaveLength(10);
  unsub();
});
