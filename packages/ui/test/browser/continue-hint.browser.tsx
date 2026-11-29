// Carrying on in a new session (CYC-279): a long or long-idle conversation is offered a fresh session that mentions it.
import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { summary } from "../fake-bridge.ts";
import { boxText } from "./box.ts";
import { openSession } from "./mount.tsx";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const u = (update: object) => update as SessionUpdate;
const CAPS = { queue: true, files: true, folders: true, sessionMentions: true };

const open = async (
  used: number,
  capabilities: typeof CAPS | Omit<typeof CAPS, "sessionMentions"> = CAPS,
  size = 1_000_000,
  compactions = 0,
) => {
  const updates = [
    u({ sessionUpdate: "user_message", messageId: "u1", content: [{ type: "text", text: "fix" }] }),
    u({ sessionUpdate: "agent_message", messageId: "a1", content: [{ type: "text", text: "ok" }] }),
    u({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" }),
    ...Array.from({ length: compactions }, (_, i) => [
      u({ sessionUpdate: "compaction_update", compactionId: `k${i}`, status: "in_progress" }),
      u({ sessionUpdate: "compaction_update", compactionId: `k${i}`, status: "completed" }),
    ]).flat(),
    u({ sessionUpdate: "usage_update", used, size }),
  ];
  const app = await openSession(updates, { box: true, fake: { capabilities } });
  const tracked = () =>
    app.tracked().filter(([event]) => String(event).startsWith("continue_hint"));
  return { ...app, tracked };
};

const hint = () => document.querySelector('[data-kind="continue"]');

test("a long conversation is offered a new session, which opens with the old one mentioned and nothing sent", async () => {
  const { user, tracked, calls } = await open(250_000);
  await waitFor(() => expect(hint()).not.toBeNull());
  expect(hint()?.textContent).toContain("every reply sends all of it again");
  await user.click(screen.getByRole("button", { name: "Continue in new session" }));
  const box = await screen.findByRole("textbox", { name: "Message" });
  await waitFor(() => expect(boxText(box)).toMatch(/^@\S.* $/));
  expect(hint()).toBeNull();
  expect(calls.some(([name]) => name === "prompt" || name === "createSession")).toBe(false);
  expect(tracked()).toEqual([
    ["continue_hint_shown", { reason: "context" }],
    ["continue_hint_used", { reason: "context" }],
  ]);
});

test("a window three quarters full is offered a new session even when it is far below 200K", async () => {
  const { user, tracked, calls } = await open(96_000, CAPS, 128_000);
  await waitFor(() => expect(hint()).not.toBeNull());
  expect(hint()?.textContent).toContain("filled most of the model");
  await user.click(screen.getByRole("button", { name: "Continue in new session" }));
  const box = await screen.findByRole("textbox", { name: "Message" });
  await waitFor(() => expect(boxText(box)).toMatch(/^@\S.* $/));
  expect(calls.some(([name]) => name === "prompt" || name === "createSession")).toBe(false);
  expect(tracked()).toEqual([
    ["continue_hint_shown", { reason: "high_ratio" }],
    ["continue_hint_used", { reason: "high_ratio" }],
  ]);
});

test("it is said under the title bar, in the plain tone, and not over the input box", async () => {
  await open(250_000);
  await waitFor(() => expect(hint()).not.toBeNull());
  expect(hint()?.getAttribute("data-slot")).toBe("notice-line");
  expect(hint()?.getAttribute("data-tone")).toBe("info");
  expect(hint()?.closest('[data-slot="composer"]')).toBeNull();
});

test("it waits while something the session started still runs in the background", async () => {
  const updates = [
    u({ sessionUpdate: "user_message", messageId: "u1", content: [{ type: "text", text: "fix" }] }),
    u({ sessionUpdate: "agent_message", messageId: "a1", content: [{ type: "text", text: "ok" }] }),
    u({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" }),
    u({ sessionUpdate: "usage_update", used: 250_000, size: 1_000_000 }),
  ];
  const app = await openSession(updates, {
    box: true,
    fake: { capabilities: CAPS },
    configure: (script) => {
      script.bridge.sessions = async (locationId: string) => [
        { ...summary("s1", locationId), background: 1 },
      ];
    },
  });
  // The length has been counted (the ring says so), and still nothing is offered.
  await screen.findByText("25%");
  await act(async () => {});
  expect(app.box).toBeTruthy();
  expect(hint()).toBeNull();
});

test("a conversation left idle while big is offered one, a small one is not, and dismissing hides it", async () => {
  const idle = await open(150_000);
  await waitFor(() => expect(hint()).not.toBeNull());
  expect(hint()?.textContent).toContain("has been idle");
  await idle.user.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(hint()).toBeNull();
  expect(idle.tracked()).toEqual([["continue_hint_shown", { reason: "idle" }]]);
  cleanup();
  const small = await open(50_000);
  await act(async () => {});
  expect(small.box).toBeTruthy();
  expect(hint()).toBeNull();
});

test("a daemon that cannot expand a mention is not offered it", async () => {
  await open(250_000, { queue: true, files: true, folders: true });
  await act(async () => {});
  expect(hint()).toBeNull();
});

test("a session compacted three times is advised a new one, ahead of the ordinary hint", async () => {
  const { user, tracked } = await open(250_000, CAPS, 1_000_000, 3);
  await waitFor(() => expect(hint()).not.toBeNull());
  expect(hint()?.textContent).toContain("compacted several times");
  await user.click(screen.getByRole("button", { name: "Continue in new session" }));
  const box = await screen.findByRole("textbox", { name: "Message" });
  await waitFor(() => expect(boxText(box)).toMatch(/^@\S.* $/));
  expect(tracked()).toEqual([
    ["continue_hint_shown", { reason: "repeated_compaction" }],
    ["continue_hint_used", { reason: "repeated_compaction" }],
  ]);
});

test("two compactions and a roomy window are not offered anything", async () => {
  const small = await open(50_000, CAPS, 1_000_000, 2);
  await act(async () => {});
  expect(small.box).toBeTruthy();
  expect(hint()).toBeNull();
});
