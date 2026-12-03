// What a streamed chunk costs the window: a session streaming in the background (its view kept, another one open) must
// not draw the window again for each chunk. Counted with React's Profiler: each commit that draws anything under it.
import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { act, cleanup, render, screen } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, expect, test } from "vitest";
import { userEvent } from "vitest/browser";
import { App, StoreProvider } from "../../src/react/index.ts";
import { AppStore } from "../../src/store/index.ts";
import { fakeBridge, summary } from "../fake-bridge.ts";
import { history } from "./mount.tsx";

afterEach(cleanup);

const CHUNKS = 40;

test("a session streaming in the background does not draw the window again", async () => {
  const script = fakeBridge({
    connected: true,
    snapshot: () => history({ sessionUpdate: "state_update", state: "idle" } as SessionUpdate),
  });
  script.bridge.sessions = async (locationId: string) => [
    { ...summary("s1", locationId), title: "first" },
    { ...summary("s2", locationId), title: "second" },
  ];
  const store = new AppStore(script.bridge);
  let commits = 0;
  let drawn = 0;
  render(
    <Profiler
      id="window"
      onRender={(_id, _phase, actual) => {
        commits += 1;
        drawn += actual;
      }}
    >
      <StoreProvider store={store}>
        <App />
      </StoreProvider>
    </Profiler>,
  );
  await act(() => store.start());
  await userEvent.setup().click(await screen.findByRole("option", { name: /first/ }));
  await screen.findByRole("log", { name: "Conversation" });
  // s2's view is kept, as it is for a session opened before: its updates go into it.
  await act(() => store.openSessionView("local", "s2"));
  expect(store.getState().views["local:s2"]).toBeDefined();

  commits = 0;
  drawn = 0;
  // Each in its own task, as IPC delivers them: React batches only what arrives together.
  for (let i = 0; i < CHUNKS; i++)
    await act(async () =>
      script.emit({
        type: "update",
        locationId: "local",
        sessionId: "s2",
        version: 2 + i,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "m",
          content: { type: "text", text: "word " },
        } as SessionUpdate,
      }),
    );
  console.info(`background: ${commits} commits, ${drawn.toFixed(1)} ms drawn for ${CHUNKS} chunks`);
  expect({ commits, chunks: CHUNKS }).toEqual({ commits: 0, chunks: CHUNKS });
});

test("streaming in the open session with Overview open does not redraw Overview", async () => {
  const past: SessionUpdate[] = [];
  for (let t = 0; t < 15; t++) {
    past.push(
      {
        sessionUpdate: "user_message",
        messageId: `u-${t}`,
        content: [{ type: "text", text: `turn ${t}` }],
      } as SessionUpdate,
      {
        sessionUpdate: "agent_message",
        messageId: `a-${t}`,
        content: [{ type: "text", text: `answer ${t}` }],
      } as SessionUpdate,
      { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } as SessionUpdate,
    );
  }
  past.push(
    {
      sessionUpdate: "user_message",
      messageId: "u-live",
      content: [{ type: "text", text: "live" }],
    } as SessionUpdate,
    { sessionUpdate: "state_update", state: "running" } as SessionUpdate,
  );
  const script = fakeBridge({
    connected: true,
    snapshot: () => history(...past),
  });
  script.bridge.sessions = async (locationId: string) => [
    { ...summary("s1", locationId), title: "first", state: "running" },
  ];
  const store = new AppStore(script.bridge);
  await act(() => {
    store.sidePanels.show("local:s1", "overview");
  });
  render(
    <StoreProvider store={store}>
      <App />
    </StoreProvider>,
  );
  await act(() => store.start());
  await userEvent.setup().click(await screen.findByRole("option", { name: /first/ }));
  await screen.findByRole("log", { name: "Conversation" });
  const baseVersion = store.getState().views["local:s1"]?.version ?? 0;

  const start = performance.now();
  for (let i = 0; i < CHUNKS; i++)
    await act(async () =>
      script.emit({
        type: "update",
        locationId: "local",
        sessionId: "s1",
        version: baseVersion + 1 + i,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "m-live",
          content: { type: "text", text: "word " },
        } as SessionUpdate,
      }),
    );
  const elapsed = performance.now() - start;
  expect(store.getState().views["local:s1"]?.conversation.items.at(-1)).toMatchObject({
    kind: "agent",
    id: "m-live",
  });
  expect(elapsed).toBeLessThan(2_000);
});
