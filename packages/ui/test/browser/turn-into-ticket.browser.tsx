import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type { SessionSummary } from "../../src/api.ts";
import { applyUpdates, emptyConversation } from "../../src/model/index.ts";
import { findAlert } from "./alert.ts";
import { mountApp } from "./mount.tsx";

const TICKET_CHANGED = "_cycle/tickets/changed";

afterEach(() => {
  cleanup();
});

const row = (id: string, title: string, extra?: Partial<SessionSummary>): SessionSummary => ({
  locationId: "local",
  sessionId: id,
  cwd: "/repo",
  title,
  archived: false,
  agent: "fake",
  state: "idle",
  lastSeq: 1,
  updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  ...extra,
});

const option = (name: string) => screen.getByRole("option", { name: new RegExp(name) });
const actionsOf = (name: string) =>
  option(name).querySelector('[data-slot="session-actions"]') as HTMLElement;

type MountOptions = Parameters<typeof mountApp>[0];
type ConfigureBridge = NonNullable<Parameters<typeof mountApp>[1]>["configure"];

const mountWithLoop = async (configure?: ConfigureBridge, options?: MountOptions) => {
  const app = await mountApp(
    {
      loopProjects: {
        kind: "ok" as const,
        projects: [
          {
            projectKey: "CYC",
            name: "Cycle",
            repo: { displayName: "OhMyJames/cycle", forge: "github" },
          },
        ],
      },
      ...options,
    },
    {
      configure: (script) => {
        script.bridge.sessions = async () => [row("a", "Auth flow"), row("b", "Search tuning")];
        script.bridge.openSession = async () => ({
          conversation: applyUpdates(emptyConversation(), [
            {
              update: {
                sessionUpdate: "user_message_chunk",
                content: { type: "text", text: "We should add SSO login." },
              } as unknown as SessionUpdate,
            },
            {
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Let us design the OIDC flow first." },
              } as unknown as SessionUpdate,
            },
          ]),
          permissions: [],
          version: 1,
        });
        configure?.(script);
      },
    },
  );
  await screen.findAllByRole("option");
  return app;
};

test("header menu has Turn into ticket and sends the fixed draft-then-confirm prompt in the current session", async () => {
  const { user, script } = await mountWithLoop();
  await user.click(option("Auth flow"));
  await screen.findByText("We should add SSO login.");

  await user.click(await screen.findByRole("button", { name: "Session actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Turn into ticket" }));

  await waitFor(() => expect(script.named("prompt").length).toBe(1));
  expect(script.named("newSession")).toEqual([]);
  const [, loc, sid, blocks] = script.named("prompt")[0] as [
    string,
    string,
    string,
    { type: string; text?: string }[],
  ];
  expect(loc).toBe("local");
  expect(sid).toBe("a");
  const sent = blocks.map((b) => b.text ?? "").join("\n");
  expect(sent).toMatch(/draft/i);
  expect(sent).toMatch(/title/i);
  expect(sent).toMatch(/acceptance criteria/i);
  expect(sent).toMatch(/confirm/i);
  expect(sent).toMatch(/create_ticket/);
  expect(sent).toMatch(/Backlog/);
  expect(sent).toMatch(/no Epic/i);
  expect(sent).toMatch(/no `auto`/i);
  expect(sent).toMatch(/move columns/i);

  // When the agent creates the ticket after confirmation, the change card appears in the conversation.
  act(() => {
    script.emit({
      type: "update",
      locationId: "local",
      sessionId: "a",
      version: 2,
      update: {
        sessionUpdate: TICKET_CHANGED,
        kind: "created",
        project: "CYC",
        key: "CYC-901",
        title: "Add SSO login",
        changedFields: ["title", "body"],
        updatedAt: "2026-12-10T06:00:00.000Z",
      } as unknown as SessionUpdate,
    });
  });

  expect(await screen.findByText("CYC-901")).toBeTruthy();
  expect(await screen.findByText("Add SSO login")).toBeTruthy();
  expect(document.querySelector('[data-slot="ticket-card"]')).not.toBeNull();
  expect(script.named("track")).toContainEqual([
    "track",
    "session_turned_into_ticket",
    { source: "header", result: "success" },
  ]);
});

test("sidebar row menu has Turn into ticket (zh-CN label 变成工单) and sends in that session without opening a new session", async () => {
  const { user, script } = await mountWithLoop(undefined, {
    preferences: { language: "zh-CN" },
  });

  await user.hover(option("Search tuning"));
  await user.click(within(actionsOf("Search tuning")).getByRole("button", { name: "更多操作" }));
  await user.click(await screen.findByRole("menuitem", { name: "变成工单" }));

  await waitFor(() => expect(script.named("prompt").length).toBe(1));
  expect(script.named("newSession")).toEqual([]);
  const [, loc, sid] = script.named("prompt")[0] as [string, string, string];
  expect(loc).toBe("local");
  expect(sid).toBe("b");
  expect(script.named("track")).toContainEqual([
    "track",
    "session_turned_into_ticket",
    { source: "sidebar", result: "success" },
  ]);
});

test("explains with a visible alert when no usable agent is available and keeps conversation intact", async () => {
  const { user, script } = await mountWithLoop((s) => {
    s.bridge.agents = async () => [
      { id: "fake", name: "Fake", available: false, configSchema: {} },
    ];
  });
  await user.click(option("Auth flow"));
  await screen.findByText("We should add SSO login.");

  await user.click(await screen.findByRole("button", { name: "Session actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Turn into ticket" }));

  const alert = await findAlert();
  expect(alert.textContent).toMatch(/agent is unavailable/i);
  expect(script.named("prompt")).toEqual([]);
  expect(screen.getByText("We should add SSO login.")).toBeTruthy();
  expect(screen.getByText("Let us design the OIDC flow first.")).toBeTruthy();
  expect(script.named("track")).toContainEqual([
    "track",
    "session_turned_into_ticket",
    { source: "header", result: "failure" },
  ]);
});

test("explains with a visible alert when the ticket tool is unavailable and keeps conversation intact", async () => {
  const { user, script } = await mountWithLoop(undefined, {
    loopProjects: { kind: "disconnected" },
  });
  await user.click(option("Auth flow"));
  await screen.findByText("We should add SSO login.");

  await user.click(await screen.findByRole("button", { name: "Session actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Turn into ticket" }));

  const alert = await findAlert();
  expect(alert.textContent).toMatch(/ticket tool is unavailable/i);
  expect(script.named("prompt")).toEqual([]);
  expect(screen.getByText("We should add SSO login.")).toBeTruthy();
});

test("explains with a visible alert when sending fails and keeps conversation intact", async () => {
  const { user, script } = await mountWithLoop((s) => {
    s.bridge.prompt = async () => {
      throw new Error("daemon rejected prompt");
    };
  });
  await user.click(option("Auth flow"));
  await screen.findByText("We should add SSO login.");

  await user.click(await screen.findByRole("button", { name: "Session actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Turn into ticket" }));

  const alert = await findAlert();
  expect(alert.textContent).toContain("daemon rejected prompt");
  expect(screen.getByText("We should add SSO login.")).toBeTruthy();
  expect(screen.getByText("Let us design the OIDC flow first.")).toBeTruthy();
  expect(script.named("track")).toContainEqual([
    "track",
    "session_turned_into_ticket",
    { source: "header", result: "failure" },
  ]);
});

test("explains with a visible alert for loop execution sessions", async () => {
  const { user, script, store } = await mountWithLoop((s) => {
    s.bridge.sessions = async () => [
      row("a", "Auth flow"),
      row("loop-1", "Loop dev run", { origin: { kind: "loop", project: "CYC", role: "dev" } }),
    ];
  });
  await act(async () => {
    await store.selectSession("local", "loop-1");
  });
  await screen.findByText("We should add SSO login.");

  await user.click(await screen.findByRole("button", { name: "Session actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Turn into ticket" }));

  const alert = await findAlert();
  expect(alert.textContent).toMatch(/Loop execution sessions do not have the ticket tool/i);
  expect(script.named("prompt")).toEqual([]);
  expect(screen.getByText("We should add SSO login.")).toBeTruthy();
});

test("explains with a visible alert when account is offline", async () => {
  const { user, script } = await mountWithLoop(undefined, {
    account: { state: "offline", open: true, signingIn: false },
  });
  await user.click(option("Auth flow"));
  await screen.findByText("We should add SSO login.");

  await user.click(await screen.findByRole("button", { name: "Session actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Turn into ticket" }));

  const alert = await findAlert();
  expect(alert.textContent).toMatch(/offline/i);
  expect(script.named("prompt")).toEqual([]);
  expect(screen.getByText("We should add SSO login.")).toBeTruthy();
});
