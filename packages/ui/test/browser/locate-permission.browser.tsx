import { cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type { PermissionRequest } from "../../src/api.ts";
import { summary } from "../fake-bridge.ts";
import { openSettings } from "./account-menu.ts";
import { history, mountApp } from "./mount.tsx";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const request: PermissionRequest = {
  key: "local:s1:p1",
  locationId: "local",
  sessionId: "s1",
  title: "Allow Bash?",
  subject: { type: "tool_call", toolCall: { name: "Bash", rawInput: { command: "ls" } } },
  options: [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ],
};

const waiting = { snapshot: () => ({ ...history(), permissions: [request] }) };

const located = async () => {
  const card = await screen.findByLabelText("Allow Bash?");
  await waitFor(() => expect(card.hasAttribute("data-located")).toBe(true));
  expect(document.activeElement).toBe(card);
  return card;
};

test("a notification pressed with a locating intent opens the session and brings the waiting permission into view", async () => {
  const { emit, store } = await mountApp(waiting);
  await screen.findByRole("option", { name: /work/ });
  await emit({
    type: "focus-session",
    locationId: "local",
    sessionId: "s1",
    focus: "pending-permission",
  });
  await located();
  expect(store.getState().locatePermission).toBeUndefined();
});

test("without a locating intent the permission is not marked", async () => {
  const { emit } = await mountApp(waiting);
  await screen.findByRole("option", { name: /work/ });
  await emit({ type: "focus-session", locationId: "local", sessionId: "s1" });
  const card = await screen.findByLabelText("Allow Bash?");
  expect(card.hasAttribute("data-located")).toBe(false);
});

test("the locating intent also leaves another page for the session", async () => {
  const { emit, user } = await mountApp(waiting);
  await screen.findByRole("option", { name: /work/ });
  await openSettings(user);
  await screen.findByRole("tablist", { name: "Settings sections" });
  await emit({
    type: "focus-session",
    locationId: "local",
    sessionId: "s1",
    focus: "pending-permission",
  });
  await waitFor(() =>
    expect(screen.queryByRole("tablist", { name: "Settings sections" })).toBeNull(),
  );
  await located();
});

test("a Loop session kept out of the sidebar is opened and its permission located", async () => {
  const { emit } = await mountApp(waiting, {
    configure: (script) => {
      script.bridge.sessions = async () => [{ ...summary("s1"), title: "[CYC-1] Dev" }];
    },
  });
  await screen.findByRole("button", { name: "Loop" });
  await emit({
    type: "focus-session",
    locationId: "local",
    sessionId: "s1",
    focus: "pending-permission",
  });
  await located();
});

test("a notification about a session that is gone says so", async () => {
  const { emit, store } = await mountApp();
  await screen.findByRole("option", { name: /work/ });
  await emit({
    type: "focus-session",
    locationId: "local",
    sessionId: "gone",
    focus: "pending-permission",
  });
  expect(
    await screen.findByText("That session is no longer here, so it cannot be opened."),
  ).toBeDefined();
  expect(store.getState().selectedSession).toBeUndefined();
});
