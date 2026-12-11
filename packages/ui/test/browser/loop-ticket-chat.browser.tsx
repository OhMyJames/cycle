import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type {
  LoopBoardAnswer,
  LoopProjectInfo,
  LoopTicket,
  LoopTicketDetail,
} from "../../src/api.ts";
import { emptyConversation } from "../../src/model/index.ts";
import { type FakeOptions, history, mountLoop } from "./mount.tsx";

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

const baseBoard = (opts: {
  backlog?: LoopTicket[];
  todo?: LoopTicket[];
  doing?: LoopTicket[];
}): LoopBoardAnswer => ({
  kind: "ok",
  stale: false,
  columns: [
    col(1, "Backlog", "backlog", opts.backlog ?? []),
    col(2, "Todo", "unstarted", opts.todo ?? []),
    col(3, "In Progress", "started", opts.doing ?? []),
    col(4, "Done", "completed", []),
  ],
});

const detailOf = (
  ticket: LoopTicket,
  extra: Partial<LoopTicketDetail> = {},
): { kind: "ok"; ticket: LoopTicketDetail } => {
  const { graph: _graph, ...base } = ticket;
  return {
    kind: "ok",
    ticket: {
      ...base,
      actions: [],
      chat: "new",
      body: "Ticket description.",
      acceptance: [],
      links: [],
      ...extra,
    },
  };
};

const mountBoard = (script: FakeOptions) =>
  mountLoop({ workspaceRepos: { "/work": cycle.repo.displayName }, ...script }, "board");

test("ticket chat opens in the board side panel without leaving the board and can be collapsed", async () => {
  const todoTicket: LoopTicket = {
    identifier: "CYC-700",
    title: "Refine onboarding flow",
    priority: "high",
    column: "Todo",
    chat: "new",
  };
  let promptSeq = 0;
  const mounted = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: baseBoard({ todo: [todoTicket] }) },
    loopTickets: { "CYC-700": detailOf(todoTicket, { chat: "new" }) },
    loopChat: { kind: "started", locationId: "local", sessionId: "tc-700" },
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
        content: [{ type: "text", text: "Let us refine CYC-700 together." }],
      } as unknown as SessionUpdate,
    });
  };
  const { user } = mounted;

  await screen.findByRole("region", { name: "Todo" });
  await user.click(await screen.findByRole("button", { name: "Refine onboarding flow" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-700" });

  await user.click(within(drawer).getByRole("button", { name: "Talk with an agent CYC-700" }));

  const panel = await screen.findByRole("complementary", { name: "Ticket chat · CYC-700" });
  expect(screen.getByRole("region", { name: "Todo" })).toBeTruthy();

  const input = await within(panel).findByRole("textbox");
  await user.click(input);
  await user.type(input, "Add acceptance criteria{Enter}");
  expect(await within(panel).findByText("Let us refine CYC-700 together.")).toBeTruthy();

  await user.click(within(panel).getByRole("button", { name: "Close ticket chat" }));
  await waitFor(() => {
    expect(screen.queryByRole("complementary", { name: "Ticket chat · CYC-700" })).toBeNull();
  });
  expect(screen.getByRole("region", { name: "Todo" })).toBeTruthy();
});

test("project chat and ticket chat share the board side panel and can switch back and forth", async () => {
  const todoTicket: LoopTicket = {
    identifier: "CYC-701",
    title: "Add keyboard navigation",
    priority: "medium",
    column: "Todo",
    chat: "new",
  };
  const mounted = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: baseBoard({ todo: [todoTicket] }) },
    loopTickets: { "CYC-701": detailOf(todoTicket, { chat: "new" }) },
    loopProjectChat: () => ({
      kind: "started",
      locationId: "local",
      sessionId: "pc-cyc",
      created: false,
    }),
    loopChat: { kind: "resumed", locationId: "local", sessionId: "tc-701" },
    snapshot: (_loc, sid) =>
      history({
        sessionUpdate: "user_message",
        messageId: `u-${sid}`,
        content: [
          {
            type: "text",
            text: sid === "pc-cyc" ? "Project discussion" : "Ticket CYC-701 discussion",
          },
        ],
      } as unknown as SessionUpdate),
  });
  const { user } = mounted;

  await screen.findByRole("region", { name: "Todo" });

  // Open project chat first.
  const projectBtn = await screen.findByRole("button", { name: "Project chat" });
  await user.click(projectBtn);
  const projectPanel = await screen.findByRole("complementary", { name: "Project chat" });
  expect(await within(projectPanel).findByText("Project discussion")).toBeTruthy();
  expect(projectBtn.getAttribute("aria-pressed")).toBe("true");

  // Open a ticket drawer and start/resume its ticket chat in the same side panel.
  await user.click(await screen.findByRole("button", { name: "Add keyboard navigation" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-701" });
  await user.click(within(drawer).getByRole("button", { name: "Talk with an agent CYC-701" }));

  const ticketPanel = await screen.findByRole("complementary", { name: "Ticket chat · CYC-701" });
  expect(await within(ticketPanel).findByText("Ticket CYC-701 discussion")).toBeTruthy();
  expect(projectBtn.getAttribute("aria-pressed")).toBe("false");

  // Switch back to Project chat using the switcher inside the panel.
  const switcher = within(ticketPanel).getByRole("radiogroup", { name: "Chat" });
  await user.click(within(switcher).getByRole("radio", { name: "Project chat" }));

  const backToProject = await screen.findByRole("complementary", { name: "Project chat" });
  expect(await within(backToProject).findByText("Project discussion")).toBeTruthy();
  expect(projectBtn.getAttribute("aria-pressed")).toBe("true");

  // Switch back to the ticket chat inside the panel.
  const projectSwitcher = within(backToProject).getByRole("radiogroup", { name: "Chat" });
  await user.click(within(projectSwitcher).getByRole("radio", { name: "CYC-701" }));

  const backToTicket = await screen.findByRole("complementary", { name: "Ticket chat · CYC-701" });
  expect(await within(backToTicket).findByText("Ticket CYC-701 discussion")).toBeTruthy();
  expect(screen.getByRole("region", { name: "Todo" })).toBeTruthy();
});

test("in-Loop ticket hides new chat button, shows open existing chat when mapped, and opens it in the side panel", async () => {
  const doingWithChat: LoopTicket = {
    identifier: "CYC-702",
    title: "Ticket with existing chat",
    priority: "high",
    column: "In Progress",
  };
  const doingWithoutChat: LoopTicket = {
    identifier: "CYC-703",
    title: "Ticket without chat",
    priority: "low",
    column: "In Progress",
  };
  const mounted = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: baseBoard({ doing: [doingWithChat, doingWithoutChat] }) },
    loopTickets: {
      "CYC-702": detailOf(doingWithChat, {
        chat: "watch",
        chatSession: { locationId: "local", sessionId: "tc-702" },
      }),
      "CYC-703": detailOf(doingWithoutChat, {
        chat: "watch",
      }),
    },
    snapshot: () =>
      history({
        sessionUpdate: "user_message",
        messageId: "u-702",
        content: [{ type: "text", text: "Previous chat on CYC-702" }],
      } as unknown as SessionUpdate),
  });
  const { user, calls } = mounted;

  await screen.findByRole("region", { name: "In Progress" });

  // Ticket in Loop with an existing chat: no new-chat button, shows "Open ticket chat", opens in side panel.
  await user.click(await screen.findByRole("button", { name: "Ticket with existing chat" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-702" });
  expect(await within(drawer).findByText(/Loop is working on this ticket/)).toBeTruthy();
  expect(within(drawer).queryByRole("button", { name: /Talk with an agent/ })).toBeNull();

  const openExisting = within(drawer).getByRole("button", { name: "Open ticket chat CYC-702" });
  await user.click(openExisting);

  const panel = await screen.findByRole("complementary", { name: "Ticket chat · CYC-702" });
  expect(await within(panel).findByText("Previous chat on CYC-702")).toBeTruthy();
  expect(calls.filter(([name]) => name === "loopChat")).toEqual([]);
  expect(calls.filter(([name, event]) => name === "track" && event === "loop_ticket_chat")).toEqual(
    [
      [
        "track",
        "loop_ticket_chat",
        { result: "started", mode: "resumed", agent: "other", picked: false, surface: "drawer" },
      ],
    ],
  );
  expect(screen.getByRole("region", { name: "In Progress" })).toBeTruthy();

  // Close the first drawer, then open a ticket in Loop without an existing chat:
  // no new-chat button and no open-existing button.
  await user.click(within(drawer).getByRole("button", { name: "Close ticket" }));
  await waitFor(() => {
    expect(screen.queryByRole("complementary", { name: "CYC-702" })).toBeNull();
  });
  await user.click(await screen.findByRole("button", { name: "Ticket without chat" }));
  const drawer2 = await screen.findByRole("complementary", { name: "CYC-703" });
  expect(await within(drawer2).findByText(/Loop is working on this ticket/)).toBeTruthy();
  expect(within(drawer2).queryByRole("button", { name: /Talk with an agent/ })).toBeNull();
  expect(within(drawer2).queryByRole("button", { name: /Open ticket chat/ })).toBeNull();
});

test("ticket chat input keeps focus on every typed character", async () => {
  const todoTicket: LoopTicket = {
    identifier: "CYC-702",
    title: "Keep typing focus",
    priority: "medium",
    column: "Todo",
    chat: "new",
  };
  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: baseBoard({ todo: [todoTicket] }) },
    loopTickets: { "CYC-702": detailOf(todoTicket, { chat: "new" }) },
    loopChat: { kind: "started", locationId: "local", sessionId: "tc-702" },
    snapshot: () => history(),
  });

  await user.click(await screen.findByRole("button", { name: "Keep typing focus" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-702" });
  await user.click(within(drawer).getByRole("button", { name: "Talk with an agent CYC-702" }));
  const panel = await screen.findByRole("complementary", { name: "Ticket chat · CYC-702" });
  const input = await within(panel).findByRole("textbox", { name: "Message" });
  await user.click(input);
  expect(document.activeElement).toBe(input);

  for (const char of "hello world") {
    await user.keyboard(char);
    expect(document.activeElement, `after typing "${char}"`).toBe(input);
  }
  expect(input.textContent).toBe("hello world");
});
