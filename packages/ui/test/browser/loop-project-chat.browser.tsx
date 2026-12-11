import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type {
  LoopBoardAnswer,
  LoopProjectInfo,
  LoopTicket,
  LoopTicketDetail,
} from "../../src/api.ts";
import { emptyConversation } from "../../src/model/index.ts";
import { summary } from "../fake-bridge.ts";
import { type FakeOptions, history, mountLoop } from "./mount.tsx";

const TICKET_CHANGED = "_cycle/tickets/changed";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const cycle: LoopProjectInfo = {
  name: "Cycle",
  projectKey: "CYC",
  repo: { displayName: "clawdot/cycle", forge: "github" },
};

const col = (id: number, name: string, stateType: string, tickets: LoopTicket[]) => ({
  id,
  name,
  stateType,
  tickets,
  more: false,
});

const baseBoard = (backlog: LoopTicket[] = []): LoopBoardAnswer => ({
  kind: "ok",
  stale: false,
  columns: [
    col(1, "Backlog", "backlog", backlog),
    col(2, "Todo", "unstarted", [
      { identifier: "CYC-388", title: "Existing todo", priority: "high", column: "Todo" },
    ]),
    col(3, "In Progress", "started", []),
    col(4, "Done", "completed", []),
  ],
});

const mountBoard = (script: FakeOptions) =>
  mountLoop({ workspaceRepos: { "/work": cycle.repo.displayName }, ...script }, "board");

const tracked = (calls: readonly unknown[][]) =>
  calls.filter(([name]) => name === "track").map(([, event, props]) => [event, props]);

test("project chat panel opens and closes beside the board, sends messages and reads replies without leaving the board, and tracks panel_opened", async () => {
  let promptSeq = 0;
  const mounted = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: baseBoard() },
    loopProjectChat: () => ({
      kind: "started",
      locationId: "local",
      sessionId: "pc-cyc",
      created: true,
    }),
    snapshot: () => ({ conversation: emptyConversation(), permissions: [], version: 0 }),
  });
  mounted.bridge.prompt = async (_loc, sid, content) => {
    const id = ++promptSeq;
    mounted.emit({
      type: "update",
      locationId: "local",
      sessionId: sid,
      version: id * 2 - 1,
      update: {
        sessionUpdate: "user_message",
        messageId: `u-${id}`,
        content,
      } as unknown as SessionUpdate,
    });
    mounted.emit({
      type: "update",
      locationId: "local",
      sessionId: sid,
      version: id * 2,
      update: {
        sessionUpdate: "agent_message",
        messageId: `a-${id}`,
        content: [{ type: "text", text: "Got it. Let us clarify the scope first." }],
      } as unknown as SessionUpdate,
    });
  };
  const { user, calls } = mounted;

  await screen.findByRole("region", { name: "Todo" });
  const toggle = await screen.findByRole("button", { name: "Project chat" });
  expect(toggle.getAttribute("aria-pressed")).toBe("false");

  await user.click(toggle);

  const panel = await screen.findByRole("complementary", { name: "Project chat" });
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("region", { name: "Todo" })).toBeTruthy();
  expect(tracked(calls)).toContainEqual(["panel_opened", { panel: "project_chat", via: "click" }]);

  const input = await within(panel).findByRole("textbox");
  await user.click(input);
  await user.type(input, "We need a quick filter for backlog{Enter}");

  expect(await within(panel).findByText("Got it. Let us clarify the scope first.")).toBeTruthy();
  expect(screen.getByRole("region", { name: "Todo" })).toBeTruthy();

  await user.click(within(panel).getByRole("button", { name: "Close project chat" }));
  await waitFor(() => {
    expect(screen.queryByRole("complementary", { name: "Project chat" })).toBeNull();
  });
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
});

test("project chat panel explains why it cannot open for no_agent and needs_model and allows retrying", async () => {
  let attempt = 0;
  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: baseBoard() },
    loopProjectChat: () => {
      attempt += 1;
      if (attempt === 1) return { kind: "failed", reason: "no_agent" };
      if (attempt === 2) return { kind: "failed", reason: "needs_model" };
      return { kind: "started", locationId: "local", sessionId: "pc-cyc", created: true };
    },
    snapshot: () => ({ conversation: emptyConversation(), permissions: [], version: 0 }),
  });

  await screen.findByRole("region", { name: "Todo" });
  await user.click(await screen.findByRole("button", { name: "Project chat" }));

  const panel = await screen.findByRole("complementary", { name: "Project chat" });
  expect(await within(panel).findByText(/No available agent/i)).toBeTruthy();

  await user.click(within(panel).getByRole("button", { name: "Retry" }));
  expect(await within(panel).findByText(/No default model is set/i)).toBeTruthy();

  await user.click(within(panel).getByRole("button", { name: "Retry" }));
  expect(await within(panel).findByRole("textbox")).toBeTruthy();
});

test("project chat panel distinguishes account offline from local agent service unavailable in en-US and allows retrying", async () => {
  let attempt = 0;
  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: baseBoard() },
    loopProjectChat: () => {
      attempt += 1;
      if (attempt === 1) return { kind: "failed", reason: "offline" };
      if (attempt === 2) return { kind: "failed", reason: "agents_unavailable" };
      return { kind: "started", locationId: "local", sessionId: "pc-cyc", created: true };
    },
    snapshot: () => ({ conversation: emptyConversation(), permissions: [], version: 0 }),
  });

  await screen.findByRole("region", { name: "Todo" });
  await user.click(await screen.findByRole("button", { name: "Project chat" }));

  const panel = await screen.findByRole("complementary", { name: "Project chat" });
  const offlineText = await within(panel).findByText(
    /account or network connection is offline.*sign-in and network/i,
  );
  expect(offlineText).toBeTruthy();

  await user.click(within(panel).getByRole("button", { name: "Retry" }));
  const agentsUnavailableText = await within(panel).findByText(
    /local agent service did not answer.*restart the app/i,
  );
  expect(agentsUnavailableText).toBeTruthy();
  expect(agentsUnavailableText.textContent).not.toBe(offlineText.textContent);

  await user.click(within(panel).getByRole("button", { name: "Retry" }));
  expect(await within(panel).findByRole("textbox")).toBeTruthy();
});

test("project chat panel distinguishes account offline from local agent service unavailable in zh-CN and allows retrying", async () => {
  let attempt = 0;
  const { user } = await mountLoop(
    {
      workspaceRepos: { "/work": cycle.repo.displayName },
      preferences: { language: "zh-CN" },
      loopProjects: { kind: "ok", projects: [cycle] },
      loopBoards: { CYC: baseBoard() },
      loopProjectChat: () => {
        attempt += 1;
        if (attempt === 1) return { kind: "failed", reason: "offline" };
        if (attempt === 2) return { kind: "failed", reason: "agents_unavailable" };
        return { kind: "started", locationId: "local", sessionId: "pc-cyc", created: true };
      },
      snapshot: () => ({ conversation: emptyConversation(), permissions: [], version: 0 }),
    },
    "overview",
  );

  await user.click(await screen.findByRole("button", { name: "看板" }));
  await screen.findByRole("region", { name: "Todo" });
  await user.click(await screen.findByRole("button", { name: "项目对话" }));

  const panel = await screen.findByRole("complementary", { name: "项目对话" });
  const offlineText = await within(panel).findByText(
    /账号连接已离线或网络不可用.*检查登录状态和网络连接/,
  );
  expect(offlineText).toBeTruthy();

  await user.click(within(panel).getByRole("button", { name: "重试" }));
  const agentsUnavailableText = await within(panel).findByText(/本机 Agent 服务没有应答.*重启应用/);
  expect(agentsUnavailableText).toBeTruthy();
  expect(agentsUnavailableText.textContent).not.toBe(offlineText.textContent);

  await user.click(within(panel).getByRole("button", { name: "重试" }));
  expect(await within(panel).findByRole("textbox")).toBeTruthy();
});

test("agent ticket create and edit show change cards with before/after title and automatically refresh the board", async () => {
  let backlogTickets: LoopTicket[] = [];
  const ticketDetails: Record<string, { kind: "ok"; ticket: LoopTicketDetail }> = {
    "CYC-801": {
      kind: "ok",
      ticket: {
        identifier: "CYC-801",
        title: "Support backlog quick filter",
        column: "Backlog",
        priority: "high",
        actions: [],
        body: "Filter backlog by keyword.",
        acceptance: [],
        links: [],
        chat: "new",
      },
    },
  };
  const mounted = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: baseBoard(backlogTickets) },
    loopTickets: ticketDetails,
    loopProjectChat: () => ({
      kind: "started",
      locationId: "local",
      sessionId: "pc-cyc",
      created: false,
    }),
    snapshot: () => ({ conversation: emptyConversation(), permissions: [], version: 0 }),
  });
  mounted.bridge.loopBoard = async () => baseBoard(backlogTickets);
  const { user, emit } = mounted;

  const viewGroup = await screen.findByRole("radiogroup", { name: "View" });
  await user.click(within(viewGroup).getByRole("radio", { name: /^Backlog\b/ }));
  await user.click(await screen.findByRole("button", { name: "Project chat" }));
  const panel = await screen.findByRole("complementary", { name: "Project chat" });
  await within(panel).findByRole("textbox");

  backlogTickets = [
    {
      identifier: "CYC-801",
      title: "Add backlog filter",
      priority: "medium",
      column: "Backlog",
    },
  ];
  act(() => {
    emit({
      type: "update",
      locationId: "local",
      sessionId: "pc-cyc",
      version: 1,
      update: {
        sessionUpdate: TICKET_CHANGED,
        kind: "created",
        project: "CYC",
        key: "CYC-801",
        title: "Add backlog filter",
        changedFields: ["title", "body"],
        updatedAt: "2026-12-10T01:20:00.000Z",
      } as unknown as SessionUpdate,
    });
    emit({
      type: "loop-ticket-changed",
      locationId: "local",
      change: {
        sessionId: "pc-cyc",
        kind: "created",
        project: "CYC",
        key: "CYC-801",
        title: "Add backlog filter",
        changedFields: ["title", "body"],
        updatedAt: "2026-12-10T01:20:00.000Z",
      },
    });
  });

  expect(await within(panel).findByText("CYC-801")).toBeTruthy();
  expect(await within(panel).findByText("Add backlog filter")).toBeTruthy();
  expect(await screen.findByRole("button", { name: "Add backlog filter" })).toBeTruthy();

  backlogTickets = [
    {
      identifier: "CYC-801",
      title: "Support backlog quick filter",
      priority: "high",
      column: "Backlog",
    },
  ];
  act(() => {
    emit({
      type: "update",
      locationId: "local",
      sessionId: "pc-cyc",
      version: 2,
      update: {
        sessionUpdate: TICKET_CHANGED,
        kind: "updated",
        project: "CYC",
        key: "CYC-801",
        title: "Support backlog quick filter",
        previousTitle: "Add backlog filter",
        changedFields: ["title", "priority"],
        priority: "high",
        previousPriority: "medium",
        updatedAt: "2026-12-10T01:21:00.000Z",
      } as unknown as SessionUpdate,
    });
    emit({
      type: "loop-ticket-changed",
      locationId: "local",
      change: {
        sessionId: "pc-cyc",
        kind: "updated",
        project: "CYC",
        key: "CYC-801",
        title: "Support backlog quick filter",
        previousTitle: "Add backlog filter",
        changedFields: ["title", "priority"],
        priority: "high",
        previousPriority: "medium",
        updatedAt: "2026-12-10T01:21:00.000Z",
      },
    });
  });

  expect(await within(panel).findByText("Support backlog quick filter")).toBeTruthy();
  expect(within(panel).getAllByText("Add backlog filter").length).toBeGreaterThanOrEqual(2);
  expect(await screen.findByRole("button", { name: "Support backlog quick filter" })).toBeTruthy();

  // Clicking the change card opens the ticket drawer on the board.
  const cards = panel.querySelectorAll<HTMLButtonElement>('[data-slot="ticket-card"]');
  expect(cards.length).toBe(2);
  await user.click(cards[1] as HTMLButtonElement);
  expect(await screen.findByRole("heading", { name: "Support backlog quick filter" })).toBeTruthy();
});

test("project chat input keeps focus on every typed character while history, a suggestion and background updates are present", async () => {
  const mounted = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: baseBoard() },
    loopProjectChat: () => ({
      kind: "started",
      locationId: "local",
      sessionId: "pc-cyc",
      created: false,
    }),
    snapshot: () =>
      history(
        {
          sessionUpdate: "user_message",
          messageId: "u-0",
          content: [{ type: "text", text: "Earlier question" }],
        } as unknown as SessionUpdate,
        {
          sessionUpdate: "agent_message",
          messageId: "a-0",
          content: [{ type: "text", text: "Earlier answer" }],
        } as unknown as SessionUpdate,
        {
          sessionUpdate: "_cycle/prompt_suggestion",
          suggestion: "Break the backlog into tickets",
        } as unknown as SessionUpdate,
      ),
  });
  const { user, emit, calls } = mounted;
  const opened = () =>
    calls.filter(([name, , sid]) => name === "openSession" && sid === "pc-cyc").length;

  await user.click(await screen.findByRole("button", { name: "Project chat" }));
  const panel = await screen.findByRole("complementary", { name: "Project chat" });
  const input = await within(panel).findByRole("textbox", { name: "Message" });
  await within(panel).findByText("Earlier answer");
  const openedBefore = opened();
  await user.click(input);
  expect(document.activeElement).toBe(input);

  let version = 3;
  for (const [index, char] of Array.from("hello world").entries()) {
    await user.keyboard(char);
    expect(document.activeElement, `after typing "${char}"`).toBe(input);
    version += 1;
    emit({
      type: "update",
      locationId: "local",
      sessionId: "pc-cyc",
      version,
      update: {
        sessionUpdate: "_cycle/prompt_suggestion",
        suggestion: `Suggestion ${index}`,
      } as unknown as SessionUpdate,
    });
    if (index === 3)
      emit({
        type: "sessions",
        locationId: "local",
        sessions: [summary("s1"), summary("pc-cyc")],
      });
    expect(document.activeElement, `after update ${index}`).toBe(input);
  }
  expect(opened()).toBe(openedBefore);
  expect(within(panel).getByRole("textbox", { name: "Message" })).toBe(input);
  expect(input.textContent).toBe("hello world");
});
