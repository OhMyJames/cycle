import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import type {
  LoopBoardAnswer,
  LoopGraph,
  LoopGraphNode,
  LoopProjectInfo,
  LoopProjectsAnswer,
  LoopTicket,
  LoopTicketAgentFailure,
  LoopTicketDetail,
} from "../../src/api.ts";
import { fakeBridge, summary } from "../fake-bridge.ts";
import { openSettings } from "./account-menu.ts";
import { type FakeOptions, mountLoop } from "./mount.tsx";
import { renderApp } from "./render-app.tsx";

afterEach(cleanup);

const cycle: LoopProjectInfo = {
  name: "Cycle",
  projectKey: "CYC",
  repo: { displayName: "clawdot/cycle", forge: "github" },
};
const docs: LoopProjectInfo = {
  name: "Docs",
  projectKey: "DOC",
  repo: { displayName: "team/docs", forge: "gitlab" },
};
const ticket = (n: number, column: string): LoopTicket => ({
  identifier: `CYC-${n}`,
  title: `Ticket ${n}`,
  priority: "high",
  column,
});
const col = (id: number, name: string, stateType: string, tickets: LoopTicket[]) => ({
  id,
  name,
  stateType,
  tickets,
  more: false,
});
const board: LoopBoardAnswer = {
  kind: "ok",
  stale: false,
  columns: [
    col(1, "Backlog", "backlog", []),
    col(2, "Todo", "unstarted", [ticket(388, "Todo")]),
    col(3, "In Progress", "started", [ticket(386, "In Progress")]),
    col(4, "Done", "completed", [ticket(300, "Done")]),
    col(5, "In Review", "started", [ticket(387, "In Review")]),
    col(6, "Blocked", "started", []),
  ],
};
/** The board with the tickets of the named columns replaced. */
const withTickets = (tickets: Record<string, LoopTicket[]>): LoopBoardAnswer => ({
  kind: "ok",
  stale: false,
  columns: (board.kind === "ok" ? board.columns : []).map((c) => ({
    ...c,
    tickets: tickets[c.name] ?? c.tickets,
  })),
});

const mount = (script: FakeOptions) =>
  mountLoop({ workspaceRepos: { "/work": cycle.repo.displayName }, ...script });

const openOverviewProject = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  const overview = await screen.findByRole("region", { name: "Projects" });
  await user.click(within(overview).getByRole("button", { name: new RegExp(`\\b${name}\\b`) }));
};

const mountBoard = (script: FakeOptions) =>
  mountLoop({ workspaceRepos: { "/work": cycle.repo.displayName }, ...script }, "board");

const switchKanbanView = async (
  user: ReturnType<typeof userEvent.setup>,
  view: "Board" | "Backlog" | "Epics",
) => {
  const group = await screen.findByRole("radiogroup", { name: "View" });
  await user.click(within(group).getByRole("radio", { name: new RegExp(`^${view}\\b`) }));
};

test("the Loop page shows a full-width execution board with active columns, hides empty secondary columns, and keeps Done open at the end", async () => {
  const { user, calls } = await mount({
    loopProjects: { kind: "ok", projects: [cycle, docs] },
    loopBoards: { CYC: board },
  });
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  const text = (name: string) =>
    within(screen.getByRole("region", { name }))
      .getAllByRole("listitem")
      .map((li) => li.textContent);
  await screen.findByRole("region", { name: "In Progress" });
  expect(text("In Progress")).toEqual(["CYC-386Ticket 386"]);
  expect(text("In Review")).toEqual(["CYC-387Ticket 387"]);
  expect(
    within(screen.getByRole("region", { name: "In Progress" })).getByRole("img", { name: "High" }),
  ).toBeTruthy();
  expect(
    within(screen.getByRole("region", { name: "Todo" })).getAllByRole("listitem"),
  ).toHaveLength(1);
  // Backlog lives in its own view and empty Blocked is hidden so active columns get the full width.
  expect(screen.queryByRole("region", { name: "Backlog" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Blocked" })).toBeNull();
  // Board uses full content width rather than the 48rem centered column.
  const main = document.querySelector<HTMLElement>('[data-slot="page-body"]');
  const boardEl = document.querySelector<HTMLElement>('[data-kind="loop-board"]');
  expect(main && boardEl && boardEl.getBoundingClientRect().width >= main.clientWidth - 2).toBe(
    true,
  );
  // Done stays open alongside Todo, In Progress, and In Review without manual column fold controls.
  expect(screen.getByText("Ticket 300")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Hide Done" })).toBeNull();
  expect(calls.some(([name, key]) => name === "loopBoard" && key === "CYC")).toBe(true);
});

test("with the Loop server away, the project Kanban and Timeline entries are greyed out and the page says so", async () => {
  const options: Parameters<typeof fakeBridge>[0] = {
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: board },
  };
  const fake = fakeBridge(options);
  const store = await renderApp(fake.bridge);
  const user = userEvent.setup();
  const kanban = await screen.findByRole("button", { name: "Kanban" });
  expect(kanban.hasAttribute("disabled") || kanban.getAttribute("aria-disabled") === "true").toBe(
    false,
  );
  await user.click(await screen.findByRole("button", { name: "Loop" }));
  // The server goes away: the next read says so, and the project entries stay listed, greyed, with the reason.
  options.loopProjects = { kind: "disconnected" };
  await act(() => store.loadLoopProjects());
  const grey = await screen.findByRole("button", { name: /Kanban/ });
  expect(grey.hasAttribute("disabled") || grey.getAttribute("aria-disabled") === "true").toBe(true);
  expect(within(grey).getByText("Offline")).toBeTruthy();
  expect(await screen.findByText("The Loop server is not running")).toBeTruthy();
});

test("with no server ever seen, the page says it is not running and offers to refresh", async () => {
  await mount({});
  expect(await screen.findByText("The Loop server is not running")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Read again" })).toBeTruthy();
});

test("with no server for the board, the page says the Loop server is not running", async () => {
  await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: { kind: "no_server" } },
  });
  expect(await screen.findByText("The Loop server is not running")).toBeTruthy();
});

test("a stale board says its data may be out of date, and a fresh one does not", async () => {
  const { user } = await mount({
    loopProjects: { kind: "ok", projects: [cycle, docs] },
    loopBoards: { CYC: { ...board, stale: true } as LoopBoardAnswer, DOC: board },
  });
  await openOverviewProject(user, "Cycle");
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  expect(await screen.findByText("Data may be out of date")).toBeTruthy();
  await user.click(await screen.findByRole("button", { name: "Loop" }));
  await openOverviewProject(user, "Docs");
  await waitFor(() =>
    expect(screen.getByRole("navigation", { name: "Where you are" }).textContent).toBe(
      "Docs/Console",
    ),
  );
  await screen.findByRole("region", { name: "Running now" });
  expect(screen.queryByText("Data may be out of date")).toBeNull();
});

test("unmatched workspaces hide Kanban and Timeline, and switching projects updates them", async () => {
  const fake = fakeBridge({
    connected: true,
    workspaceRepos: {
      "/work": cycle.repo.displayName,
      "/other": "org/unmatched",
    },
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: board },
  });
  fake.bridge.sessions = async () => [
    { ...summary("s1"), cwd: "/work", title: "Cycle session", updatedAt: "2026-11-26T02:00:00Z" },
    { ...summary("s2"), cwd: "/other", title: "Other session", updatedAt: "2026-11-26T01:00:00Z" },
  ];
  await renderApp(fake.bridge);
  const user = userEvent.setup();
  // Initially in /work (matched): Kanban and Timeline appear above the session list.
  await screen.findByRole("button", { name: "Kanban" });
  await screen.findByRole("button", { name: "Timeline" });
  // Open Kanban, then switch workspace to /other (unmatched): Kanban/Timeline disappear and view leaves Loop.
  await user.click(screen.getByRole("button", { name: "Kanban" }));
  await screen.findByRole("region", { name: "In Progress" });
  await user.click(screen.getByRole("button", { name: /Switch workspace/ }));
  await user.click(await screen.findByRole("menuitem", { name: /other/ }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Kanban" })).toBeNull());
  expect(screen.queryByRole("button", { name: "Timeline" })).toBeNull();
  expect(document.querySelector('[data-kind="loop-board"]')).toBeNull();
});

test("the Backlog opens on 20 tickets and shows more when asked", async () => {
  const many = Array.from({ length: 45 }, (_, i) => ticket(500 + i, "Backlog"));
  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ Backlog: many }) },
  });
  await switchKanbanView(user, "Backlog");
  const backlog = await screen.findByRole("region", { name: "Backlog" });
  expect(within(backlog).getAllByRole("listitem")).toHaveLength(20);
  await user.click(within(backlog).getByRole("button", { name: "Show 25 more" }));
  expect(within(backlog).getAllByRole("listitem")).toHaveLength(40);
  await user.click(within(backlog).getByRole("button", { name: "Show 5 more" }));
  expect(within(backlog).getAllByRole("listitem")).toHaveLength(45);
  expect(within(backlog).queryByRole("button", { name: /more/ })).toBeNull();
});

test("Approve asks first; only the confirmation writes, and a failure is said, not hidden", async () => {
  const backlog = ticket(600, "Backlog");
  const doing = ticket(601, "In Progress");
  const { user, calls } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ "In Progress": [doing], Backlog: [backlog] }) },
    loopTickets: { "CYC-600": detailOf(backlog, { actions: ["approve", "to_todo"], chat: "new" }) },
    loopAct: { kind: "failed", reason: "forbidden" },
  });
  await screen.findByRole("region", { name: "In Progress" });
  expect(
    within(screen.getByRole("region", { name: "In Progress" })).queryByRole("button", {
      name: /Confirm and schedule|Back to/,
    }),
  ).toBeNull();
  await switchKanbanView(user, "Backlog");
  const column = await screen.findByRole("region", { name: "Backlog" });
  expect(within(column).queryByRole("button", { name: /Confirm and schedule|Back to/ })).toBeNull();
  await user.click(within(column).getByRole("button", { name: "Ticket 600" }));
  await user.click(await screen.findByRole("button", { name: "Confirm and schedule CYC-600" }));
  expect(calls.some(([name]) => name === "loopAct")).toBe(false);
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: "Confirm and schedule" }));
  expect(await within(dialog).findByText(/did not accept this from Loop/)).toBeTruthy();
  expect(calls.filter(([name]) => name === "loopAct")).toEqual([
    ["loopAct", "CYC", "CYC-600", "approve", true, undefined, "drawer"],
  ]);
});

test("a failed Back to Backlog in the ticket drawer is said there, and gone after closing", async () => {
  const mine = ticket(602, "In Review");
  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ "In Progress": [mine] }) },
    loopTickets: {
      "CYC-602": detailOf(mine, {
        actions: ["to_backlog", "to_todo"],
        body: "## Details\n\nSome markdown body.",
      }),
    },
    loopAct: { kind: "failed", reason: "offline" },
  });
  await user.click(await screen.findByRole("button", { name: "Ticket 602" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-602" });
  // Board remains mounted under the right-side drawer.
  expect(document.querySelector('[data-kind="loop-board"]')).not.toBeNull();
  // Markdown body is rendered as structured HTML, not raw <pre>.
  await within(drawer).findByText("Some markdown body.");
  expect(drawer.querySelector('[data-slot="loop-detail-markdown"] h2')?.textContent).toBe(
    "Details",
  );
  await user.click(within(drawer).getByRole("button", { name: "Back to Backlog CYC-602" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Back to Backlog" }),
  );
  const confirm = await screen.findByRole("alertdialog");
  await within(confirm).findByText(/could not be reached/);
  await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  await user.click(within(drawer).getByRole("button", { name: /Close ticket/ }));
  await waitFor(() => expect(screen.queryByRole("complementary", { name: "CYC-602" })).toBeNull());
  expect(screen.queryByText(/could not be reached/)).toBeNull();
});

const openTicketDrawer = async (
  chat: "new" | "watch",
  script: Parameters<typeof fakeBridge>[0] = {},
) => {
  const mine = ticket(700, chat === "new" ? "Backlog" : "In Progress");
  const fake = await mountLoop(
    {
      loopProjects: { kind: "ok", projects: [cycle] },
      workspaceRepos: { "/work": cycle.repo.displayName },
      loopBoards: {
        CYC: withTickets({
          Backlog: chat === "new" ? [mine] : [],
          "In Progress": chat === "new" ? [] : [mine],
        }),
      },
      loopTickets: { "CYC-700": detailOf(mine, { chat, acceptance: [] }) },
      ...script,
    },
    "none",
  );
  const { user } = fake;
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  if (chat === "new") await switchKanbanView(user, "Backlog");
  await user.click(await screen.findByRole("button", { name: "Ticket 700" }));
  return { user, fake };
};

test("a Backlog ticket drawer has the chat button: it asks main and opens the session", async () => {
  const { user, fake } = await openTicketDrawer("new");
  await user.click(await screen.findByRole("button", { name: "Talk with an agent CYC-700" }));
  await waitFor(() => expect(fake.named("loopChat")).toEqual([["loopChat", "CYC", "CYC-700"]]));
  await waitFor(() => expect(fake.named("openSession").length).toBeGreaterThan(0));
  expect(fake.named("openSession")[0]?.slice(1)).toEqual(["local", "chat-1"]);
});

test("with no default model the drawer says to set one in Settings", async () => {
  const { user } = await openTicketDrawer("new", {
    loopChat: { kind: "failed", reason: "needs_model" },
  });
  await user.click(await screen.findByRole("button", { name: "Talk with an agent CYC-700" }));
  expect(await screen.findByText(/Set one in Settings/)).toBeTruthy();
});

test("a session made whose first message did not go can still be opened", async () => {
  const { user, fake } = await openTicketDrawer("new", {
    loopChat: { kind: "failed", reason: "offline", locationId: "local", sessionId: "orphan-1" },
  });
  await user.click(await screen.findByRole("button", { name: "Talk with an agent CYC-700" }));
  await user.click(await screen.findByRole("button", { name: "Open the conversation" }));
  await waitFor(() =>
    expect(fake.named("openSession")[0]?.slice(1)).toEqual(["local", "orphan-1"]),
  );
});

test("an In Progress ticket is only watched: a note, and no chat button", async () => {
  const { fake } = await openTicketDrawer("watch");
  expect(await screen.findByText(/Loop is working on this ticket/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Talk with an agent/ })).toBeNull();
  expect(fake.named("loopChat")).toEqual([]);
});

test("closing the ticket drawer plays the slide-out first, then removes it", async () => {
  const { user } = await openTicketDrawer("new");
  await screen.findByRole("complementary", { name: "CYC-700" });
  const layer = document.querySelector('[data-slot="loop-drawer-layer"]');
  expect(layer?.getAttribute("data-state")).toBe("open");
  await user.keyboard("{Escape}");
  expect(layer?.getAttribute("data-state")).toBe("closing");
  expect(layer?.isConnected).toBe(true);
  await waitFor(() => expect(document.querySelector('[data-slot="loop-drawer-layer"]')).toBeNull());
});

test("a card clicked while the drawer closes opens that ticket", async () => {
  const { user } = await openTicketDrawer("new");
  await screen.findByRole("complementary", { name: "CYC-700" });
  await user.keyboard("{Escape}");
  await user.click(await screen.findByRole("button", { name: "Ticket 700" }));
  const layer = await waitFor(() => {
    const el = document.querySelector('[data-slot="loop-drawer-layer"]');
    expect(el?.getAttribute("data-state")).toBe("open");
    return el;
  });
  await new Promise((r) => setTimeout(r, 500));
  expect(layer?.isConnected).toBe(true);
  expect(screen.getByRole("complementary", { name: "CYC-700" })).toBeTruthy();
});

test("Escape closes the ticket drawer to its board and leaves the board open; clicking a session returns to sessions", async () => {
  const { user } = await openTicketDrawer("new");
  await screen.findByRole("complementary", { name: "CYC-700" });
  // Ticket drawer → board by Escape; the board stays, out of Loop by clicking a session, and back to Kanban from the sidebar.
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("complementary", { name: "CYC-700" })).toBeNull());
  expect(document.querySelector('[data-kind="loop-board"]')).not.toBeNull();
  await user.keyboard("{Escape}");
  expect(document.querySelector('[data-kind="loop-board"]')).not.toBeNull();
  await user.click(screen.getByRole("option"));
  await waitFor(() => expect(document.querySelector('[data-kind="loop-board"]')).toBeNull());
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await waitFor(() => expect(document.querySelector('[data-kind="loop-board"]')).not.toBeNull());
});

const overviewScript = (extra: Parameters<typeof fakeBridge>[0] = {}) => ({
  loopProjects: { kind: "ok" as const, projects: [cycle, docs] },
  loopBoards: {
    CYC: board,
    DOC: { kind: "unreachable" as const },
  },
  ...extra,
});

test("with two Projects the Loop lands on the overview, with each Project's counts", async () => {
  const { user } = await mount(overviewScript());
  const projects = await screen.findByRole("region", { name: "Projects" });
  const cycleRow = await waitFor(() => {
    const row = projects.querySelector<HTMLElement>('[data-project="CYC"]');
    if (row === null || !row.textContent?.includes("Doing 2")) throw new Error("not yet");
    return row;
  });
  // Counts follow the board's columns; a column with none is not named.
  expect(cycleRow.textContent).toContain("Todo 1");
  expect(cycleRow.textContent).toContain("Done 1");
  expect(cycleRow.textContent).not.toContain("Backlog");
  expect(document.querySelector('[data-kind="loop-board"]')).toBeNull();
  // The row that cannot be read says so and refreshes.
  const docsRow = projects.querySelector<HTMLElement>('[data-project="DOC"]') as HTMLElement;
  await within(docsRow).findByText("Could not read the board");
  await user.click(within(docsRow).getByRole("button", { name: "Read again Docs" }));
  // A row opens the Project's Console.
  await user.click(within(cycleRow).getByRole("button", { name: /Cycle/ }));
  await screen.findByRole("region", { name: "Running now" });
});

test("even with one Project, clicking top Loop opens Overview instead of redirecting", async () => {
  const { user } = await mount({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: board },
  });
  await screen.findByRole("region", { name: "Projects" });
  expect(document.querySelector('[data-kind="loop-board"]')).toBeNull();
  await user.keyboard("{Escape}");
  expect(document.querySelector('[data-kind="loop-overview"]')).not.toBeNull();
  await openOverviewProject(user, "CYC");
  await screen.findByRole("region", { name: "Running now" });
});

test("Needs you is on the project's Console, not on the overview or the board", async () => {
  const blocked = {
    id: "CYC:blocked:CYC-9",
    kind: "blocked" as const,
    identifier: "CYC-9",
    text: "stuck",
    session: null,
    at: "2026-11-26T00:00:00.000Z",
  };
  const { user } = await mount(
    overviewScript({
      loopNotices: { CYC: { kind: "ok", notices: [blocked] } },
    }),
  );
  await screen.findByRole("region", { name: "Projects" });
  expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
  const row = document.querySelector(
    '[data-slot="loop-project-row"][data-project="CYC"]',
  ) as HTMLElement;
  await waitFor(() => expect(within(row).getByText("1 needs you")).toBeTruthy());
  const other = document.querySelector(
    '[data-slot="loop-project-row"][data-project="DOC"]',
  ) as HTMLElement;
  expect(within(other).queryByText(/need you/)).toBeNull();
  await openOverviewProject(user, "CYC");
  const notices = await screen.findByRole("region", { name: "Needs you" });
  expect(within(notices).getByText("CYC-9")).toBeTruthy();
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await screen.findByRole("region", { name: "In Progress" });
  expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
});

test("with nothing that needs a person, the section is not there", async () => {
  await mount(overviewScript({ loopNotices: { CYC: { kind: "ok", notices: [] } } }));
  await screen.findByRole("region", { name: "Projects" });
  expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
});

test("a Project opens on its board with clean breadcrumbs leading back to Overview", async () => {
  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: board },
  });
  await screen.findByRole("region", { name: "In Progress" });
  // No placeholder "Coming later" tab clutter.
  expect(screen.queryByText("Coming later")).toBeNull();
  const heading = screen.getByRole("navigation", { name: "Where you are" });
  expect(heading.textContent).toBe("Cycle/Kanban");
  // The Project name leads back to the Loop overview.
  await user.click(within(heading).getByRole("button", { name: "Cycle" }));
  await screen.findByRole("region", { name: "Projects" });
});

test("opening a ticket drawer updates breadcrumbs to Project / ticket and clicking Project closes it", async () => {
  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: board },
  });
  await user.click(await screen.findByRole("button", { name: /Ticket 388/ }));
  await screen.findByRole("complementary", { name: "CYC-388" });
  const heading = screen.getByRole("navigation", { name: "Where you are" });
  expect(heading.textContent).toBe("Cycle/CYC-388");
  await user.click(within(heading).getByRole("button", { name: "Cycle" }));
  await waitFor(() => expect(screen.queryByRole("complementary", { name: "CYC-388" })).toBeNull());
  expect(screen.getByRole("region", { name: "In Progress" })).toBeTruthy();
});

test("the board is a row of active columns by state with Done last and folded, and can be opened and folded again: cards are not draggable, there is no move menu, and the tops line up", async () => {
  const { calls: fake_calls } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: board },
  });
  const fake = { calls: fake_calls };
  await screen.findByRole("region", { name: "In Review" });
  const names = [...document.querySelectorAll('[data-slot="loop-column"]')].map((e) =>
    e.getAttribute("aria-label"),
  );
  // Active flow left to right (Backlog is in its own view; empty Blocked is omitted).
  expect(names).toEqual(["Todo", "In Progress", "In Review", "Done"]);
  expect(document.querySelector('[data-slot="loop-lane"]')).toBeNull();
  expect(screen.queryByRole("button", { name: "Expand all" })).toBeNull();
  expect(document.querySelectorAll("[draggable='true']")).toHaveLength(0);
  expect(screen.queryByText(/Move to/i)).toBeNull();
  expect(screen.queryByRole("menu")).toBeNull();
  const tops = [...document.querySelectorAll('[data-slot="loop-column"]')].map(
    (e) => e.getBoundingClientRect().top,
  );
  expect(new Set(tops).size).toBe(1);
  const done = screen.getByRole("region", { name: "Done" });
  expect(within(done).getAllByRole("listitem")).toHaveLength(1);
  // Manual column collapse is absent on Board; opening a drawer keeps scrollLeft locked at 0.
  expect(within(done).queryByRole("button", { name: /Hide|Show/ })).toBeNull();
  expect(document.querySelector('[data-slot="loop-column-hide"]')).toBeNull();
  expect(document.querySelector('[data-slot="loop-column-fold"]')).toBeNull();
  const boardEl = document.querySelector<HTMLElement>('[data-kind="loop-board"]') as HTMLElement;
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Ticket 386" }));
  expect(boardEl.scrollLeft).toBe(0);
  await screen.findByRole("complementary", { name: "CYC-386" });
  expect(boardEl.scrollLeft).toBe(0);
  expect(expandedEvents(fake.calls)).toEqual([]);
});

test("a card opens its drawer, a button on it does not, and cancelling Approve writes nothing", async () => {
  const backlog = waiting(600, "high", "Ready");
  const { user, calls } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ Backlog: [backlog] }) },
  });
  await switchKanbanView(user, "Backlog");
  const column = await screen.findByRole("region", { name: "Backlog" });
  await user.click(within(column).getByRole("button", { name: "Confirm and schedule CYC-600" }));
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(calls.some(([name]) => name === "loopAct")).toBe(false);
  expect(document.querySelector('[data-kind="loop-ticket-drawer"]')).toBeNull();
  await user.click(within(column).getByRole("button", { name: "Ticket 600" }));
  await waitFor(() => expect(calls.some(([name]) => name === "loopTicket")).toBe(true));
});

test("at 720px the page has no sideways scrollbar and the board scrolls by itself", async () => {
  await page.viewport(720, 800);
  try {
    await checkNarrow();
  } finally {
    await page.viewport(1280, 800);
  }
});

const checkNarrow = async () => {
  await mountBoard({ loopProjects: { kind: "ok", projects: [cycle] }, loopBoards: { CYC: board } });
  await screen.findByRole("region", { name: "In Review" });
  const strip = document.querySelector<HTMLElement>('[data-slot="loop-columns"]');
  if (strip === null) throw new Error("no columns");
  const root = document.documentElement;
  const body = document.querySelector<HTMLElement>('[data-slot="page-body"]');
  expect(root.scrollWidth).toBeLessThanOrEqual(root.clientWidth);
  expect(body === null || body.scrollWidth <= body.clientWidth).toBe(true);
  expect(strip.scrollWidth).toBeGreaterThan(strip.clientWidth);
  strip.scrollLeft = 40;
  expect(strip.scrollLeft).toBeGreaterThan(0);
  const columns = [...document.querySelectorAll<HTMLElement>('[data-slot="loop-column"]')];
  for (const c of columns) {
    const w = c.getBoundingClientRect().width;
    expect(c.hasAttribute("data-collapsed")).toBe(false);
    expect(w).toBeGreaterThanOrEqual(224);
  }
  expect(document.querySelector("[data-folded]")).toBeNull();
  // The board is the one thing that scrolls, both ways; a column's name stays in view as it does.
  const cs = getComputedStyle(strip);
  expect(cs.overflowY).toBe("auto");
  expect(cs.overscrollBehaviorX).toBe("contain");
  const head = document.querySelector<HTMLElement>('[data-slot="loop-column-head"]');
  expect(head && getComputedStyle(head).position).toBe("sticky");
};

test("a column header lays its dot, title and count on one row", async () => {
  await mountBoard({ loopProjects: { kind: "ok", projects: [cycle] }, loopBoards: { CYC: board } });
  const todo = await screen.findByRole("region", { name: "Todo" });
  const head = todo.querySelector<HTMLElement>('[data-slot="loop-column-head"]') as HTMLElement;
  expect(getComputedStyle(head).flexDirection).toBe("row");
  const tops = ["dot", "title", "count"].map((n) =>
    Math.round(
      (head.querySelector(`[data-slot="loop-column-${n}"]`) as HTMLElement).getBoundingClientRect()
        .top,
    ),
  );
  expect(Math.abs((tops[0] ?? 0) - (tops[1] ?? 99))).toBeLessThan(8);
  expect(Math.abs((tops[2] ?? 0) - (tops[1] ?? 99))).toBeLessThan(8);
});

test("a column's cards sit symmetrically, and a long board scrolls with its column heads in view", async () => {
  const many = Array.from({ length: 18 }, (_, i) => ticket(700 + i, "Todo"));
  await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ Todo: many }) },
  });
  const todo = await screen.findByRole("region", { name: "Todo" });
  const inProgress = screen.getByRole("region", { name: "In Progress" });
  const strip = document.querySelector<HTMLElement>('[data-slot="loop-columns"]');
  if (strip === null) throw new Error("no columns");
  strip.style.flex = "none";
  strip.style.height = "400px";
  expect(strip.scrollHeight).toBeGreaterThan(strip.clientHeight);
  const gap = (c: HTMLElement) => {
    const b = c.getBoundingClientRect();
    const k = (c.querySelector("li") as HTMLElement).getBoundingClientRect();
    return [k.left - b.left, b.right - k.right] as [number, number];
  };
  const [tl, tr] = gap(todo);
  expect(Math.abs(tl - tr)).toBeLessThanOrEqual(0.5);
  const [pl, pr] = gap(inProgress);
  expect(Math.abs(pl - pr)).toBeLessThanOrEqual(0.5);
  expect(tl).toBeCloseTo(pl, 0);
  // Scrolled down, the column's name is still at the top of the board.
  strip.scrollTop = 200;
  const head = todo.querySelector<HTMLElement>('[data-slot="loop-column-head"]') as HTMLElement;
  await waitFor(() =>
    expect(
      Math.abs(head.getBoundingClientRect().top - strip.getBoundingClientRect().top),
    ).toBeLessThanOrEqual(1),
  );
});

test("while the board is read each column shows skeleton cards", async () => {
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: board },
  });
  const never = new Promise<LoopBoardAnswer>(() => {});
  fake.bridge.loopBoard = () => never;
  await renderApp(fake.bridge);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await waitFor(() =>
    expect(document.querySelectorAll('[data-slot="loop-column"][data-skeleton]').length).toBe(3),
  );
  expect(document.querySelectorAll('[data-slot="loop-ticket"][data-skeleton]').length).toBe(9);
});

test("a short title is not clipped or masked", async () => {
  await mountBoard({ loopProjects: { kind: "ok", projects: [cycle] }, loopBoards: { CYC: board } });
  const text = (await screen.findByText("Ticket 386")) as HTMLElement;
  expect(text.scrollHeight).toBeLessThanOrEqual(text.clientHeight);
  expect(getComputedStyle(text).maskImage).toBe("none");
});

test("an In Progress card shows Loop's stage and how long, with a nudge past 30 minutes", async () => {
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const staged = (n: number, stage: "qa" | "dev", min: number): LoopTicket => ({
    ...ticket(n, "In Progress"),
    phase: { name: stage, since: ago(min) },
  });
  await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: {
      CYC: withTickets({
        "In Progress": [staged(1, "qa", 3), staged(2, "dev", 72), ticket(3, "In Progress")],
        "In Review": [ticket(4, "In Review")],
      }),
    },
  });
  const quick = await screen.findByRole("img", { name: "QA · 3 min" });
  expect(quick.getAttribute("data-slow")).toBeNull();
  expect(quick.textContent).toBe("3m");
  const slow = screen.getByRole("img", { name: "Developing · 1 h 12 min" });
  expect(slow.getAttribute("data-slow")).toBe("true");
  expect(slow.textContent).toBe("1h 12m");
  expect(document.querySelectorAll('[data-slot="loop-ticket-stage"]')).toHaveLength(2);
});

const waiting = (n: number, priority: string, reason: string): LoopTicket => ({
  ...ticket(n, "Backlog"),
  priority,
  pending: { reason },
});

test("awaiting-approval cards sit at the top of Backlog with a badge and a quick approve, and no batch selection", async () => {
  const { user, calls } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: {
      CYC: withTickets({
        Backlog: [
          waiting(701, "low", "Reason low"),
          waiting(702, "urgent", "Reason urgent"),
          ticket(703, "Backlog"),
        ],
      }),
    },
    loopActMany: {
      kind: "done",
      results: [
        { identifier: "CYC-702", outcome: "ok" },
        { identifier: "CYC-701", outcome: "skipped" },
      ],
    },
  });
  await switchKanbanView(user, "Backlog");
  const backlog = await screen.findByRole("region", { name: "Backlog" });
  const items = within(backlog).getAllByRole("listitem");
  expect(items.map((li) => li.textContent)).toEqual([
    expect.stringContaining("CYC-702"),
    expect.stringContaining("CYC-701"),
    expect.stringContaining("CYC-703"),
  ]);
  expect(items[0]?.textContent).toContain("Awaiting approval");
  expect(items[0]?.textContent).toContain("Reason urgent");
  expect(items[2]?.textContent).not.toContain("Awaiting approval");
  expect(within(backlog).queryByRole("checkbox")).toBeNull();
  expect(
    within(items[0] as HTMLElement).getByRole("button", { name: /^Confirm and schedule/ }),
  ).toBeTruthy();
  expect(calls.some(([name]) => name === "loopActMany")).toBe(false);
});

const withPriority = (n: number, column: string, priority: string | null): LoopTicket => ({
  ...ticket(n, column),
  priority,
});

test("open columns sort by priority (stable), Backlog keeps pending first, Done keeps server order", async () => {
  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: {
      CYC: withTickets({
        Backlog: [
          withPriority(801, "Backlog", "medium"),
          { ...withPriority(802, "Backlog", "low"), pending: { reason: "r" } },
          withPriority(803, "Backlog", "urgent"),
          { ...withPriority(804, "Backlog", "high"), pending: { reason: "r" } },
        ],
        Todo: [
          withPriority(811, "Todo", null),
          withPriority(812, "Todo", "low"),
          withPriority(813, "Todo", "medium"),
          withPriority(814, "Todo", "urgent"),
          withPriority(815, "Todo", "medium"),
          withPriority(816, "Todo", "high"),
        ],
        Done: [
          withPriority(821, "Done", "low"),
          withPriority(822, "Done", "urgent"),
          withPriority(823, "Done", "medium"),
        ],
      }),
    },
  });
  const idsOf = async (name: string) =>
    within(await screen.findByRole("region", { name }))
      .getAllByRole("listitem")
      .map((li) => /CYC-\d+/.exec(li.textContent ?? "")?.[0]);
  expect(await idsOf("Todo")).toEqual([
    "CYC-814",
    "CYC-816",
    "CYC-813",
    "CYC-815",
    "CYC-812",
    "CYC-811",
  ]);
  expect(await idsOf("Done")).toEqual(["CYC-821", "CYC-822", "CYC-823"]);
  await switchKanbanView(user, "Backlog");
  expect(await idsOf("Backlog")).toEqual(["CYC-804", "CYC-802", "CYC-803", "CYC-801"]);
});

test("with nothing waiting for approval there is no awaiting-approval badge or filter chip", async () => {
  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ Backlog: [ticket(710, "Backlog")] }) },
  });
  await switchKanbanView(user, "Backlog");
  await screen.findByRole("region", { name: "Backlog" });
  expect(screen.queryByText("Awaiting approval")).toBeNull();
});

test("search narrows visible cards across Board and Backlog, offers cross-view jump, and can be cleared", async () => {
  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: {
      CYC: withTickets({
        Backlog: [waiting(701, "urgent", "Ready"), ticket(702, "Backlog")],
        Todo: [ticket(703, "Todo")],
      }),
    },
  });
  await screen.findByRole("region", { name: "Todo" });
  await user.type(screen.getByRole("searchbox", { name: "Search tickets" }), "701");
  // Ticket 701 is in Backlog: Board offers a direct jump button to view the match in Backlog.
  await user.click(await screen.findByRole("button", { name: "Show in Backlog (1)" }));
  expect(screen.getByText("Ticket 701")).toBeTruthy();
  expect(screen.queryByText("Ticket 702")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(screen.getByText("Ticket 702")).toBeTruthy();

  await switchKanbanView(user, "Board");
  await user.type(screen.getByRole("searchbox", { name: "Search tickets" }), "703");
  expect(screen.getByText("Ticket 703")).toBeTruthy();
});

test("a Backlog of only waiting tickets does not say it is empty", async () => {
  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ Backlog: [waiting(730, "high", "Why")] }) },
  });
  await switchKanbanView(user, "Backlog");
  const column = await screen.findByRole("region", { name: "Backlog" });
  expect(within(column).queryByText("No tickets in Backlog")).toBeNull();
});

test("Notices show research and QA sessions too, and pressing one joins its session", async () => {
  const notice = (kind: "permission" | "blocked", key: string, session: string, sk: string) => ({
    id: `CYC:${kind}:${key}`,
    kind,
    identifier: key,
    text: "",
    session: { kind: sk, id: session },
    at: "2026-11-26T00:00:00.000Z",
  });
  const user = userEvent.setup();
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle, docs] },
    loopBoards: { CYC: board, DOC: board },
    loopNotices: {
      CYC: {
        kind: "ok",
        notices: [
          notice("permission", "CYC-21", "s-research", "research"),
          notice("permission", "CYC-22", "s-qa", "qa"),
          notice("blocked", "CYC-23", "s-gone", "dev"),
        ],
      },
    },
  });
  const store = await renderApp(fake.bridge);
  void store;
  await user.click(await screen.findByRole("button", { name: "Loop" }));
  await openOverviewProject(user, "Cycle");
  const notices = await screen.findByRole("region", { name: "Needs you" });
  expect(within(notices).getByText("CYC-21")).toBeTruthy();
  expect(within(notices).getByText("CYC-22")).toBeTruthy();
  // A session that is not in any location falls back to the ticket's page.
  await user.click(within(notices).getByRole("button", { name: /Blocked/ }));
  await screen.findByRole("complementary", { name: "CYC-23" });
  expect(screen.getByRole("navigation", { name: "Where you are" }).textContent).toBe(
    "Cycle/CYC-23",
  );
});

test("the Settings page has a name field for itsaplan and no key field", async () => {
  const user = userEvent.setup();
  const fake = fakeBridge({ connected: true });
  await renderApp(fake.bridge);
  await openSettings(user);
  const field = await screen.findByLabelText("Your name in itsaplan");
  await user.type(field, "Ada");
  await user.tab();
  await waitFor(() =>
    expect(fake.named("setPreferences").some((c) => JSON.stringify(c).includes("Ada"))).toBe(true),
  );
  expect(screen.queryByText(/itsaplan key/i)).toBeNull();
});

/** What `loop/ticket/get` gives for a ticket: the text, the buttons it allows, whether a conversation may start. */
const withoutGraph = ({ graph: _summary, ...rest }: LoopTicket): Omit<LoopTicket, "graph"> => rest;

const detailOf = (
  base: LoopTicket,
  extra: Partial<LoopTicketDetail> = {},
): { kind: "ok"; ticket: LoopTicketDetail } => ({
  kind: "ok",
  ticket: {
    ...withoutGraph(base),
    actions: [],
    chat: "none",
    body: "text",
    acceptance: ["one"],
    links: [],
    ...extra,
  },
});

test("cancelling Approve writes nothing; a ticket with no buttons shows none", async () => {
  const backlog = ticket(600, "Backlog");
  const doing = ticket(601, "In Progress");
  const { user, calls } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ Backlog: [backlog], "In Progress": [doing] }) },
    loopTickets: {
      "CYC-600": detailOf(backlog, { actions: ["approve"] }),
      "CYC-601": detailOf(doing),
    },
  });
  await switchKanbanView(user, "Backlog");
  await user.click(await screen.findByRole("button", { name: "Ticket 600" }));
  await user.click(await screen.findByRole("button", { name: "Confirm and schedule CYC-600" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }),
  );
  expect(calls.some(([name]) => name === "loopAct")).toBe(false);
  await user.click(screen.getByRole("button", { name: /Close ticket/ }));
  await switchKanbanView(user, "Board");
  await user.click(await screen.findByRole("button", { name: "Ticket 601" }));
  await screen.findByText("text");
  expect(
    screen.queryByRole("button", { name: /Confirm and schedule|Back to Backlog|Back to Todo/ }),
  ).toBeNull();
});

test("a state button that works reads the board again", async () => {
  const mine = ticket(603, "Todo");
  const { user, named } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ Todo: [mine] }) },
    loopTickets: { "CYC-603": detailOf(mine, { actions: ["to_backlog"] }) },
  });
  await user.click(await screen.findByRole("button", { name: "Ticket 603" }));
  const reads = () => named("loopBoard").length;
  const before = reads();
  await user.click(await screen.findByRole("button", { name: "Back to Backlog CYC-603" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Back to Backlog" }),
  );
  await waitFor(() => expect(reads()).toBeGreaterThan(before));
  expect(named("loopAct")).toEqual([
    ["loopAct", "CYC", "CYC-603", "to_backlog", true, undefined, "drawer"],
  ]);
});

test("a ticket drawer shows the text, the criteria, why it needs a person, and joins its session", async () => {
  const mine = ticket(710, "Blocked");
  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ Blocked: [mine] }) },
    loopTickets: {
      "CYC-710": detailOf(mine, {
        body: "The body",
        acceptance: ["first", "first"],
        links: ["https://example.com/pr/1"],
        attention: { kind: "blocked", text: "Needs a decision", session: null },
      }),
    },
  });
  await user.click(await screen.findByRole("button", { name: "Ticket 710" }));
  expect(await screen.findByText("The body")).toBeTruthy();
  expect(screen.getAllByText("first")).toHaveLength(2);
  expect(screen.getByText("Needs a decision")).toBeTruthy();
  expect(screen.getByText("https://example.com/pr/1")).toBeTruthy();
  // The Dev session is not here: it says so.
  await user.click(screen.getByRole("button", { name: "Join the Dev session" }));
  expect(
    await screen.findByText("The Dev session is not in the list of any connected location."),
  ).toBeTruthy();
});

const runState = (projects: HTMLElement, key: string) =>
  projects.querySelector<HTMLElement>(`[data-project="${key}"] [data-kind="loop-run"]`)
    ?.textContent ?? null;

test("a Project with a running record says Running, and one without says Not running", async () => {
  await mount(overviewScript({ loopRuns: { kind: "ok", running: { CYC: ["CYC-386"], DOC: [] } } }));
  const projects = await screen.findByRole("region", { name: "Projects" });
  await waitFor(() => expect(runState(projects, "CYC")).toBe("Running"));
  expect(runState(projects, "DOC")).toBe("Not running");
});

test("a Loop server that does not answer is never shown as running, even with In Progress tickets", async () => {
  await mount(overviewScript({ loopRuns: { kind: "disconnected" } }));
  const projects = await screen.findByRole("region", { name: "Projects" });
  await waitFor(() => expect(runState(projects, "CYC")).toBe("Not running"));
});

test("a pushed run state updates the page without reading again", async () => {
  const { named, emit } = await mount(
    overviewScript({ loopRuns: { kind: "ok", running: { CYC: [], DOC: [] } } }),
  );
  const projects = await screen.findByRole("region", { name: "Projects" });
  await waitFor(() => expect(runState(projects, "CYC")).toBe("Not running"));
  const reads = named("loopRuns").length;
  act(() => emit({ type: "loop-runs", runs: { kind: "ok", running: { CYC: ["CYC-386"] } } }));
  await waitFor(() => expect(runState(projects, "CYC")).toBe("Running"));
  act(() => emit({ type: "loop-runs", runs: { kind: "disconnected" } }));
  await waitFor(() => expect(runState(projects, "CYC")).toBe("Not running"));
  expect(named("loopRuns").length).toBe(reads);
});

test("reopening the Loop page reads the run state again, and applies what changed meanwhile", async () => {
  const script = overviewScript({ loopRuns: { kind: "ok", running: { CYC: [], DOC: [] } } });
  const { user, options } = await mount(script);
  const projects = await screen.findByRole("region", { name: "Projects" });
  await waitFor(() => expect(runState(projects, "CYC")).toBe("Not running"));
  await user.click(screen.getByRole("option"));
  await waitFor(() => expect(document.querySelector('[data-kind="loop-overview"]')).toBeNull());
  // Loop started while the page was closed, and nothing was pushed to it.
  options.loopRuns = { kind: "ok", running: { CYC: ["CYC-386"], DOC: [] } };
  await user.click(await screen.findByRole("button", { name: "Loop" }));
  const again = await screen.findByRole("region", { name: "Projects" });
  await waitFor(() => expect(runState(again, "CYC")).toBe("Running"));
});

test("a pushed run state that changes who Loop is running reads the board again", async () => {
  const { named, emit, user } = await mount(
    overviewScript({ loopRuns: { kind: "ok", running: { CYC: [], DOC: [] } } }),
  );
  await openOverviewProject(user, "CYC");
  await screen.findByRole("region", { name: "Running now" });
  const reads = named("loopBoard").length;
  act(() => emit({ type: "loop-runs", runs: { kind: "ok", running: { CYC: ["CYC-386"] } } }));
  await waitFor(() => expect(named("loopBoard").length).toBeGreaterThan(reads));
  // The same state pushed again changes nothing: no read.
  const after = named("loopBoard").length;
  act(() => emit({ type: "loop-runs", runs: { kind: "ok", running: { CYC: ["CYC-386"] } } }));
  expect(named("loopBoard").length).toBe(after);
});

test("an older board read that lands last does not replace a newer one", async () => {
  const { bridge, emit } = await mount(
    overviewScript({ loopRuns: { kind: "ok", running: { CYC: [], DOC: [] } } }),
  );
  const projects = await screen.findByRole("region", { name: "Projects" });
  await waitFor(() =>
    expect(projects.querySelector('[data-project="CYC"]')?.textContent).toContain("Todo 1"),
  );
  // Two reads in flight at once, answered in the opposite order.
  const waiting: ((answer: LoopBoardAnswer) => void)[] = [];
  bridge.loopBoard = () => new Promise<LoopBoardAnswer>((resolve) => waiting.push(resolve));
  act(() => emit({ type: "loop-runs", runs: { kind: "ok", running: { CYC: ["CYC-386"] } } }));
  act(() =>
    emit({ type: "loop-runs", runs: { kind: "ok", running: { CYC: ["CYC-386", "CYC-388"] } } }),
  );
  await waitFor(() => expect(waiting.length).toBe(2));
  act(() => waiting[1]?.(withTickets({ Todo: [ticket(388, "Todo"), ticket(389, "Todo")] })));
  await waitFor(() =>
    expect(projects.querySelector('[data-project="CYC"]')?.textContent).toContain("Todo 2"),
  );
  act(() => waiting[0]?.(board));
  await new Promise((r) => setTimeout(r, 50));
  expect(projects.querySelector('[data-project="CYC"]')?.textContent).toContain("Todo 2");
});

test("sidebar keeps New/Search/Connectors/Loop at top, shows Kanban and Timeline under matched workspace, and hides them on unmatched workspaces", async () => {
  const fake = await mountLoop(
    {
      loopProjects: { kind: "ok", projects: [cycle, docs] },
      loopBoards: { CYC: board, DOC: board },
      loopTimelines: {
        CYC: {
          kind: "ok",
          project: "CYC",
          entries: [],
          hasMore: false,
          nextBefore: null,
          knownSessionIds: [],
        },
        DOC: {
          kind: "ok",
          project: "DOC",
          entries: [],
          hasMore: false,
          nextBefore: null,
          knownSessionIds: [],
        },
      },
      workspaceRepos: {
        "/work/cycle-v1": "CLAWDOT/CYCLE",
        "/work/plain": null,
      },
    },
    "none",
    {
      configure: (script) => {
        script.bridge.sessions = async () => [
          {
            ...summary("s1"),
            cwd: "/work/cycle-v1",
            title: "Cycle chat",
            updatedAt: "2020-01-03T00:00:00Z",
          },
          {
            ...summary("s2"),
            cwd: "/work/plain",
            title: "Plain chat",
            updatedAt: "2020-01-02T00:00:00Z",
          },
        ];
      },
    },
  );
  const { user } = fake;

  // Top global actions: New, Search, Connectors, Loop; no Sessions/Loop mode switch.
  expect(document.querySelector('[data-slot="mode-switch"]')).toBeNull();
  expect(screen.getByRole("button", { name: "New session" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Search sessions" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Connectors" })).toBeTruthy();
  const loopBtn = screen.getByRole("button", { name: "Loop" });
  expect(document.querySelector('[data-kind="sidebar-toggle"]')).not.toBeNull();
  expect(document.querySelector('[data-kind="account-menu"]')).not.toBeNull();

  // Matched workspace shows Kanban and Timeline above the session list.
  const kanbanBtn = await screen.findByRole("button", { name: "Kanban" });
  const timelineBtn = screen.getByRole("button", { name: "Timeline" });
  expect(screen.getByRole("button", { name: "Show archived" })).toBeTruthy();

  // Clicking Kanban opens the board and marks Kanban current.
  await user.click(kanbanBtn);
  await screen.findByRole("region", { name: "In Progress" });
  expect(kanbanBtn.getAttribute("aria-current")).toBe("page");
  expect(timelineBtn.getAttribute("aria-current")).toBeNull();

  // Clicking Timeline opens the Timeline view with breadcrumbs and a button to Kanban when empty.
  await user.click(timelineBtn);
  expect(await screen.findByText("No Loop activity yet")).toBeTruthy();
  expect(screen.getByRole("navigation", { name: "Where you are" }).textContent).toBe(
    "Cycle/Timeline",
  );
  expect(timelineBtn.getAttribute("aria-current")).toBe("page");
  await user.click(screen.getByRole("button", { name: "Open Kanban" }));
  await screen.findByRole("region", { name: "In Progress" });

  // Clicking top Loop opens Overview and marks Loop current.
  await user.click(loopBtn);
  await screen.findByRole("region", { name: "Projects" });
  expect(loopBtn.getAttribute("aria-current")).toBe("page");

  // Switching to an unmatched workspace hides Kanban & Timeline; switching from Kanban to unmatched leaves Loop.
  await user.click(kanbanBtn);
  await screen.findByRole("region", { name: "In Progress" });
  await user.click(screen.getByRole("button", { name: /Switch workspace/ }));
  await user.click(await screen.findByRole("menuitem", { name: /plain/ }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Kanban" })).toBeNull());
  expect(screen.queryByRole("button", { name: "Timeline" })).toBeNull();
  expect(document.querySelector('[data-kind="loop-board"]')).toBeNull();
});

test("switching between two matched workspaces updates Kanban and Timeline, and Overview syncs workspace", async () => {
  const user = userEvent.setup();
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle, docs] },
    loopBoards: {
      CYC: withTickets({ "In Progress": [ticket(386, "In Progress")] }),
      DOC: withTickets({ "In Progress": [ticket(901, "In Progress")] }),
    },
    workspaceRepos: {
      "/work/cycle-v1": cycle.repo.displayName,
      "/work/docs": docs.repo.displayName,
    },
  });
  fake.bridge.sessions = async () => [
    {
      ...summary("s1"),
      cwd: "/work/cycle-v1",
      title: "Cycle chat",
      updatedAt: "2020-01-03T00:00:00Z",
    },
    {
      ...summary("s2"),
      cwd: "/work/docs",
      title: "Docs chat",
      updatedAt: "2020-01-02T00:00:00Z",
    },
  ];
  await renderApp(fake.bridge);

  // Open Cycle's Timeline, then switch workspace to Docs -> main switches to Docs Timeline.
  await user.click(await screen.findByRole("button", { name: "Timeline" }));
  expect(screen.getByRole("navigation", { name: "Where you are" }).textContent).toBe(
    "Cycle/Timeline",
  );
  await user.click(screen.getByRole("button", { name: /Switch workspace/ }));
  await user.click(await screen.findByRole("menuitem", { name: /docs/ }));
  await waitFor(() =>
    expect(screen.getByRole("navigation", { name: "Where you are" }).textContent).toBe(
      "Docs/Timeline",
    ),
  );

  // Open Overview and click Cycle -> syncs sidebar workspace back to cycle-v1 and highlights Kanban.
  await user.click(screen.getByRole("button", { name: "Loop" }));
  await openOverviewProject(user, "Cycle");
  await screen.findByRole("region", { name: "Running now" });
  expect(screen.getByRole("button", { name: /Switch workspace/ }).textContent).toContain(
    "cycle-v1",
  );
  expect(screen.getByRole("button", { name: "Console" }).getAttribute("aria-current")).toBe("page");
});

test("a loop-open notification syncs the matched workspace and tracks from notification", async () => {
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle, docs] },
    loopBoards: {
      CYC: board,
      DOC: withTickets({ "In Progress": [ticket(902, "In Progress")] }),
    },
    loopTickets: { "DOC-902": detailOf(ticket(902, "In Progress")) },
    workspaceRepos: {
      "/work/cycle-v1": cycle.repo.displayName,
      "/work/docs": docs.repo.displayName,
    },
  });
  fake.bridge.sessions = async () => [
    {
      ...summary("s1"),
      cwd: "/work/cycle-v1",
      title: "Cycle chat",
      updatedAt: "2020-01-03T00:00:00Z",
    },
    {
      ...summary("s2"),
      cwd: "/work/docs",
      title: "Docs chat",
      updatedAt: "2020-01-02T00:00:00Z",
    },
  ];
  await renderApp(fake.bridge);
  await screen.findByRole("button", { name: "Kanban" });

  await act(() => {
    fake.emit({ type: "open-loop-ticket", projectKey: "DOC", identifier: "DOC-902" });
  });
  await screen.findByRole("complementary", { name: "DOC-902" });
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /Switch workspace/ }).textContent).toContain("docs"),
  );
  expect(tracked(fake.calls)).toContainEqual([
    "loop_project_view_opened",
    { view: "console", from: "notification" },
  ]);
});

test("a remote workspace with the same cwd as a local repo never shows Kanban or Timeline", async () => {
  const remote = {
    id: "ssh-1",
    name: "Box",
    kind: "remote" as const,
    transport: { type: "ssh" as const, host: "box.example" },
  };
  const fake = fakeBridge({
    connected: true,
    locations: [remote],
    states: { "ssh-1": "connected" },
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work/cycle-v1": cycle.repo.displayName },
  });
  fake.bridge.sessions = async (locationId) =>
    locationId === "ssh-1"
      ? [
          {
            ...summary("s1", "ssh-1"),
            cwd: "/work/cycle-v1",
            title: "Remote work",
            updatedAt: "2020-01-04T00:00:00Z",
          },
        ]
      : [];
  await renderApp(fake.bridge);
  await screen.findByRole("option", { name: /Remote work/ });
  expect(screen.queryByRole("button", { name: "Kanban" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Timeline" })).toBeNull();
});

test("the right panel stays mounted but hidden in the Loop view and returns intact", async () => {
  const user = userEvent.setup();
  const fake = fakeBridge({
    connected: true,
    ...overviewScript(),
  });
  fake.bridge.sessions = async () => [{ ...summary("s1"), title: "Work" }];
  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("option", { name: /Work/ }));
  await user.click(await screen.findByRole("button", { name: "Show panel" }));
  const sidePanel = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="side-panel"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(sidePanel.hidden).toBe(false);
  await user.click(await screen.findByRole("button", { name: "Loop" }));
  await screen.findByRole("region", { name: "Projects" });
  expect(document.querySelector('[data-slot="side-panel"]')).toBe(sidePanel);
  expect(sidePanel.hidden).toBe(true);
  expect(sidePanel.inert).toBe(true);
  await user.click(screen.getByRole("option", { name: /Work/ }));
  await waitFor(() => expect(sidePanel.hidden).toBe(false));
  expect(document.querySelector('[data-slot="side-panel"]')).toBe(sidePanel);
  expect(sidePanel.inert).toBe(false);
});

test("a focus-session request while Settings is open over the Loop leaves both Settings and the Loop", async () => {
  const user = userEvent.setup();
  const fake = fakeBridge({
    connected: true,
    ...overviewScript(),
  });
  fake.bridge.sessions = async () => [{ ...summary("s1"), title: "Work" }];
  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Loop" }));
  await screen.findByRole("region", { name: "Projects" });
  await openSettings(user);
  await screen.findByRole("tab", { name: "General" });
  act(() => fake.emit({ type: "focus-session", locationId: "local", sessionId: "s1" }));
  await waitFor(() => {
    expect(screen.queryByRole("tab", { name: "General" })).toBeNull();
    expect(document.querySelector('[data-kind="loop-overview"]')).toBeNull();
  });
  expect(screen.getByRole("button", { name: "Loop" }).getAttribute("aria-current")).toBeNull();
});

test("New session leaves the Loop view", async () => {
  const { user } = await mount(overviewScript());
  await screen.findByRole("region", { name: "Projects" });
  await user.click(screen.getByRole("button", { name: "New session" }));
  await waitFor(() => expect(document.querySelector('[data-kind="loop-overview"]')).toBeNull());
  expect(screen.getByRole("button", { name: "Loop" }).getAttribute("aria-current")).toBeNull();
});

test("the sidebar folds in the Loop and the title bar then has the button to show it, without sideways overflow", async () => {
  const { user } = await mount(overviewScript());
  await screen.findByRole("region", { name: "Projects" });
  await user.click(screen.getByRole("button", { name: "Hide sidebar" }));
  const header = document.querySelector<HTMLElement>('[data-slot="main-header"]');
  expect(header?.querySelector('[data-kind="sidebar-toggle"]')).not.toBeNull();
  const root = document.documentElement;
  expect(root.scrollWidth).toBeLessThanOrEqual(root.clientWidth);
  await user.click(within(header as HTMLElement).getByRole("button", { name: "Show sidebar" }));
  expect(screen.getByRole("button", { name: "Loop" })).toBeTruthy();
});

test("Settings opened from the Loop returns to the Loop", async () => {
  const { user } = await mount(overviewScript());
  await screen.findByRole("region", { name: "Projects" });
  await openSettings(user);
  await user.keyboard("{Escape}");
  await screen.findByRole("region", { name: "Projects" });
  expect(screen.getByRole("button", { name: "Loop" }).getAttribute("aria-current")).toBe("page");
});

test("Settings opened while Loop projects are loading stays open when the Projects arrive", async () => {
  const fake = fakeBridge({ connected: true, loopBoards: { CYC: board } });
  let answer: (value: LoopProjectsAnswer) => void = () => {};
  fake.bridge.loopProjects = () =>
    new Promise<LoopProjectsAnswer>((resolve) => {
      answer = resolve;
    });
  await renderApp(fake.bridge);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Loop" }));
  await openSettings(user);
  await screen.findByRole("heading", { name: "General", level: 2 });
  await act(async () => {
    answer({ kind: "ok", projects: [cycle] });
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(screen.getByRole("heading", { name: "General", level: 2 })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: /Back to Loop/ }));
  await screen.findByRole("region", { name: "Projects" });
});

const childOf = (n: number, column: string, parent = "CYC-381"): LoopTicket => ({
  ...ticket(n, column),
  parent: { identifier: parent, title: "The Epic" },
});

const laneHead = (key: string) =>
  document.querySelector<HTMLElement>(`[data-slot="loop-lane"][data-key="${key}"]`) as HTMLElement;

test("a parent is not a card in Board columns, its child card names the parent, and Epics view shows overall progress", async () => {
  const { user, calls } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: {
      CYC: withTickets({
        Todo: [ticket(381, "Todo"), childOf(390, "Todo")],
        Done: [childOf(391, "Done")],
      }),
    },
  });
  const todo = await screen.findByRole("region", { name: "Todo" });
  expect(screen.queryByText(/Subtasks/)).toBeNull();
  expect(screen.getAllByText("Ticket 390")).toHaveLength(1);
  expect(within(todo).getByText("Ticket 390")).toBeTruthy();
  expect(within(todo).getByText("The Epic")).toBeTruthy();
  // Parent ID stays in the tooltip rather than stacking two CYC- IDs on the card.
  expect(within(todo).queryByText("CYC-381")).toBeNull();
  expect(todo.querySelector('[data-slot="loop-ticket-parent"]')?.getAttribute("title")).toBe(
    "CYC-381 · The Epic",
  );
  // The parent container itself is not counted or rendered as a leaf card in Todo.
  expect(within(todo).queryByText("Ticket 381")).toBeNull();

  await switchKanbanView(user, "Epics");
  expect(tracked(calls)).toContainEqual(["loop_board_view_changed", { view: "epics" }]);
  expect(laneHead("CYC-381").textContent).toContain("Ticket 381");
  expect(laneHead("CYC-381").textContent).toContain("1/2 done");
});

test("Backlog groups Epic children cleanly without unshaped-eligibility noise, and Epics view expands/collapses finished Epics", async () => {
  const { user, calls } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: {
      CYC: withTickets({
        Backlog: [
          { ...ticket(381, "Backlog"), type: "Epic" },
          {
            ...childOf(390, "Backlog"),
            eligibility: {
              ok: false,
              codes: ["missing_criteria"],
              summary: "缺少验收标准或编号问题列表",
            },
          },
          {
            ...childOf(392, "Backlog"),
            eligibility: { ok: true, codes: [], summary: null },
          },
          ticket(400, "Backlog"),
          childOf(410, "Backlog", "CYC-77"),
        ],
        Todo: [],
        "In Progress": [],
        "In Review": [],
        Done: [childOf(391, "Done"), childOf(500, "Done", "CYC-90")],
      }),
    },
  });
  await switchKanbanView(user, "Backlog");
  expect(tracked(calls)).toContainEqual(["loop_board_view_changed", { view: "backlog" }]);
  const backlog = await screen.findByRole("region", { name: "Backlog" });
  const toggle = screen.getByRole("button", { name: "Show tickets under CYC-381" });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  const head = laneHead("CYC-381");
  expect(head.textContent).toContain("1/3 done");
  expect(within(backlog).getAllByText("Ticket 390")).toHaveLength(1);
  expect(within(backlog).getAllByText("Ticket 392")).toHaveLength(1);
  // Backlog rows omit noisy unshaped warnings while keeping the positive Ready dot signal.
  expect(within(backlog).queryByText(/缺少验收标准|Missing acceptance criteria/)).toBeNull();
  expect(within(backlog).getByRole("img", { name: "Ready for Loop" }).textContent).toBe("");
  expect(laneHead("CYC-77").textContent).toContain("The Epic");
  expect(laneHead("").textContent).toContain("Other tickets");
  expect(within(backlog).getByText("Ticket 400")).toBeTruthy();

  // Clicking the Epic ID on its header opens its drawer without toggling group collapse.
  const epicId = laneHead("CYC-381").querySelector<HTMLElement>(
    '[data-slot="loop-ticket-id"]',
  ) as HTMLElement;
  await user.click(epicId);
  await waitFor(() =>
    expect(calls.some(([n, , id]) => n === "loopTicket" && id === "CYC-381")).toBe(true),
  );
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("complementary", { name: "CYC-381" })).toBeNull());
  expect(document.activeElement?.getAttribute("data-slot")).toBe("loop-group-title");

  // Folding an Epic group in Backlog hides its rows and tracks loop_board_expanded without leaking IDs.
  await user.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(expandedEvents(calls)).toEqual([
    ["loop_board_expanded", { target: "group", expanded: false }],
  ]);
  expect(JSON.stringify(tracked(calls))).not.toContain("CYC-381");
  expect(within(backlog).queryByText("Ticket 390")).toBeNull();
  await user.click(toggle);
  expect(within(backlog).getByText("Ticket 390")).toBeTruthy();

  // Switching to Epics view: finished CYC-90 starts folded, Expand all / Collapse all toggles all Epics, title opens drawer.
  await switchKanbanView(user, "Epics");
  expect(
    screen.getByRole("button", { name: "Show tickets under CYC-90" }).getAttribute("aria-expanded"),
  ).toBe("false");
  expect(laneHead("CYC-90").textContent).toContain("Done 1");
  await user.click(screen.getByRole("button", { name: "Expand all" }));
  expect(
    screen.getByRole("button", { name: "Show tickets under CYC-90" }).getAttribute("aria-expanded"),
  ).toBe("true");
  await user.click(screen.getByRole("button", { name: "Collapse all" }));
  expect(
    within(screen.getByRole("region", { name: "Epics" })).queryAllByRole("listitem"),
  ).toHaveLength(0);
  await user.click(screen.getByRole("button", { name: "Ticket 381" }));
  await waitFor(() =>
    expect(calls.some(([n, , id]) => n === "loopTicket" && id === "CYC-381")).toBe(true),
  );
});

test("in Epics view a filter opens matching Epics and clearing it brings the folds back", async () => {
  const { user, calls } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: {
      CYC: withTickets({
        Backlog: [],
        Todo: [],
        "In Progress": [],
        "In Review": [],
        Done: [ticket(381, "Done"), childOf(390, "Done"), childOf(392, "Done")],
      }),
    },
  });
  await switchKanbanView(user, "Epics");
  const epics = await screen.findByRole("region", { name: "Epics" });
  expect(within(epics).queryByText("Ticket 390")).toBeNull();
  await user.type(screen.getByRole("searchbox"), "390");
  expect(within(epics).getByText("Ticket 390")).toBeTruthy();
  expect(within(epics).queryByText("Ticket 392")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(within(epics).queryByText("Ticket 390")).toBeNull();
  expect(expandedEvents(calls).some(([, p]) => (p as { target: string }).target === "group")).toBe(
    false,
  );
});

test("under a filter Backlog group arrows still fold, and Board column counts show matching/total", async () => {
  const { user, calls } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: {
      CYC: withTickets({
        Backlog: [ticket(381, "Backlog"), childOf(390, "Backlog"), childOf(392, "Backlog")],
        Todo: [ticket(501, "Todo"), ticket(502, "Todo")],
      }),
    },
  });
  const todo = await screen.findByRole("region", { name: "Todo" });
  await user.type(screen.getByRole("searchbox"), "501");
  expect(todo.textContent).toContain("1/2");

  await user.clear(screen.getByRole("searchbox"));
  await switchKanbanView(user, "Backlog");
  const backlog = await screen.findByRole("region", { name: "Backlog" });
  await user.type(screen.getByRole("searchbox"), "390");
  expect(within(backlog).queryByText("Ticket 392")).toBeNull();
  const toggle = screen.getByRole("button", { name: "Show tickets under CYC-381" });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  await user.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(within(backlog).queryByText("Ticket 390")).toBeNull();
  expect(expandedEvents(calls)).toEqual([
    ["loop_board_expanded", { target: "group", expanded: false }],
  ]);
  await user.clear(screen.getByRole("searchbox"));
  await user.type(screen.getByRole("searchbox"), "no such ticket");
  expect(screen.getByText("No matching tickets")).toBeTruthy();
});

test("cards show the ticket type when there is one", async () => {
  await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: {
      CYC: withTickets({
        Todo: [
          { ...ticket(1, "Todo"), type: "Feature" },
          { ...ticket(2, "Todo"), type: null },
        ],
      }),
    },
  });
  const todo = await screen.findByRole("region", { name: "Todo" });
  const types = [...todo.querySelectorAll('[data-slot="loop-ticket-type"]')];
  expect(types.map((e) => e.getAttribute("aria-label"))).toEqual(["Feature"]);
  expect(types.map((e) => e.textContent)).toEqual([""]);
});

test("a ticket that changes column on the Board travels to its new place", async () => {
  const { store, options } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: {
      CYC: withTickets({
        Todo: [ticket(390, "Todo")],
        "In Progress": [ticket(386, "In Progress")],
      }),
    },
  });
  const todo = await screen.findByRole("region", { name: "Todo" });
  expect(within(todo).getByText("Ticket 390")).toBeTruthy();
  options.loopBoards = {
    CYC: withTickets({
      Todo: [],
      "In Progress": [ticket(386, "In Progress"), ticket(390, "In Progress")],
    }),
  };
  await act(() => store.loadLoopBoard("CYC"));
  const inProgress = screen.getByRole("region", { name: "In Progress" });
  const moved = inProgress.querySelector<HTMLElement>(
    '[data-slot="loop-ticket"][data-id="CYC-390"]',
  );
  expect(moved).not.toBeNull();
  const moves = moved?.getAnimations() ?? [];
  expect(moves).toHaveLength(1);
  const effect = moves[0]?.effect;
  const frames = effect instanceof KeyframeEffect ? effect.getKeyframes() : [];
  expect(
    Object.keys(frames[0] ?? {}).filter((k) => k === "transform" || k === "opacity"),
  ).toHaveLength(2);
  const stayed = inProgress.querySelector<HTMLElement>(
    '[data-slot="loop-ticket"][data-id="CYC-386"]',
  );
  expect(stayed?.getAnimations() ?? []).toHaveLength(0);
});

test("the Loop title and crumbs fade at the end, and the overview fades at the top", async () => {
  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: board },
  });
  await screen.findByRole("region", { name: "In Progress" });
  const crumbs = document.querySelector<HTMLElement>('[data-slot="loop-crumbs"]') as HTMLElement;
  const crumbsStyle = getComputedStyle(crumbs);
  expect(crumbsStyle.textOverflow).not.toBe("ellipsis");
  expect(crumbsStyle.animationName).toBe("cycle-fade");
  await user.click(screen.getByRole("button", { name: "Loop" }));
  await screen.findByRole("region", { name: "Projects" });
  const heading = document.querySelector<HTMLElement>('[data-slot="loop-heading"]') as HTMLElement;
  expect(getComputedStyle(heading).textOverflow).not.toBe("ellipsis");
  const body = document.querySelector<HTMLElement>('[data-kind="loop-body"]') as HTMLElement;
  expect(getComputedStyle(body).maskImage).toContain("linear-gradient");
});

const node = (n: number, extra: Partial<LoopGraphNode> = {}): LoopGraphNode => ({
  id: `n${n}`,
  position: n,
  origin: "planned",
  title: `Node ${n}`,
  goal: `Goal ${n}`,
  dependsOn: [],
  filesHint: [],
  verify: [`bun test ${n}`],
  status: "pending",
  sessionId: null,
  commitSha: null,
  rounds: 0,
  lastError: null,
  summary: null,
  startedAt: null,
  finishedAt: null,
  ...extra,
});
const graphOf = (nodes: LoopGraphNode[]): LoopGraph => ({
  runKey: "CYC-610",
  source: "plan_doc",
  revision: 1,
  currentNodeId: "n2",
  nodes,
  createdAt: "2026-11-26T00:00:00Z",
  updatedAt: "2026-11-26T00:00:00Z",
});

test("a card shows passed/total and the current node when it has a graph, and nothing when it has none", async () => {
  const withGraph: LoopTicket = {
    ...ticket(610, "In Progress"),
    graph: {
      source: "plan_doc",
      total: 4,
      passed: 1,
      failed: 0,
      blocked: 0,
      running: 1,
      currentNodeId: "n2",
      currentNodeTitle: "Wire the bridge",
    },
  };
  const plain = ticket(611, "In Progress");
  await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ "In Progress": [withGraph, plain] }) },
  });
  const region = await screen.findByRole("region", { name: "In Progress" });
  const cards = within(region).getAllByRole("listitem");
  const graphCard = cards.find((c) => c.getAttribute("data-id") === "CYC-610");
  const plainCard = cards.find((c) => c.getAttribute("data-id") === "CYC-611");
  expect(within(graphCard as HTMLElement).getByText("1/4")).toBeTruthy();
  expect(
    within(graphCard as HTMLElement).getByRole("img", { name: /Now: Wire the bridge/ }),
  ).toBeTruthy();
  expect(within(graphCard as HTMLElement).queryByText("Now: Wire the bridge")).toBeNull();
  expect(plainCard?.querySelector('[data-slot="loop-graph-progress"]')).toBeNull();
});

const graphTicket = () => {
  const mine = ticket(610, "In Progress");
  const nodes = [
    node(1, { status: "passed", sessionId: "sess-1", summary: "Did the first part" }),
    node(0, { status: "passed" }),
    node(2, {
      status: "blocked",
      sessionId: "sess-2",
      lastError: "tests red",
      origin: "fix",
      rounds: 2,
      commitSha: "abcdef1234567890",
      dependsOn: ["n1"],
      filesHint: ["src/a.ts"],
      startedAt: "2026-11-26T00:00:00Z",
      finishedAt: "2026-11-26T00:05:00Z",
    }),
    node(3, { status: "failed", startedAt: "2026-11-26T00:00:00Z", finishedAt: null }),
    node(4, { status: "running" }),
    node(5, { status: "pending" }),
  ];
  return {
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: withTickets({ "In Progress": [mine] }) },
    loopTickets: { "CYC-610": detailOf(mine, { graph: graphOf(nodes) }) },
  } satisfies NonNullable<Parameters<typeof fakeBridge>[0]>;
};
const expandedEvents = (calls: [string, ...unknown[]][]) =>
  tracked(calls).filter(([e]) => e === "loop_board_expanded");
const tracked = (calls: [string, ...unknown[]][]) =>
  calls.filter(([name]) => name === "track").map(([, event, props]) => [event, props]);

const openGraphDrawer = async (
  extra: Partial<NonNullable<Parameters<typeof fakeBridge>[0]>> = {},
) => {
  const user = userEvent.setup();
  const fake = fakeBridge({ ...graphTicket(), ...extra });
  fake.bridge.sessions = async () => [{ ...summary("sess-2"), title: "[CYC-610] Node 2" }];
  const store = await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await user.click(await screen.findByRole("button", { name: "Ticket 610" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-610" });
  await within(drawer).findByRole("heading", { name: "Execution Graph" });
  return { user, fake, store, drawer };
};

test("the drawer lists the graph in order, auto-expands active/stuck nodes, shows metadata, and verifies session jumps", async () => {
  const { user, fake, drawer } = await openGraphDrawer();
  const titles = Array.from(drawer.querySelectorAll('[data-slot="loop-graph-node-title"]')).map(
    (e) => e.textContent,
  );
  expect(titles).toEqual(["Node 0", "Node 1", "Node 2", "Node 3", "Node 4", "Node 5"]);
  // Running, blocked and failed nodes are expanded by default; passed and pending nodes start collapsed.
  expect(within(drawer).getByText("tests red")).toBeTruthy();
  expect(within(drawer).getByText("Goal 2")).toBeTruthy();
  expect(within(drawer).getByText("bun test 2")).toBeTruthy();
  expect(within(drawer).getByText("Fix")).toBeTruthy();
  expect(within(drawer).getByText("Round 2")).toBeTruthy();
  expect(within(drawer).getByText("5 min")).toBeTruthy();
  expect(within(drawer).getByText("abcdef1")).toBeTruthy();
  expect(within(drawer).getByText("src/a.ts")).toBeTruthy();
  const dependsField = drawer.querySelector<HTMLElement>('[data-field="dependsOn"]');
  expect(dependsField?.textContent).toContain("Node 1");
  // Non-running node with null finishedAt must not display a live-ticking duration.
  const failedNode = drawer.querySelector<HTMLElement>(
    '[data-slot="loop-graph-node"][data-id="n3"]',
  );
  expect(failedNode?.querySelector('[data-slot="loop-graph-meta"]')).toBeNull();
  expect(within(drawer).queryByText("Did the first part")).toBeNull();
  expect(within(drawer).queryByText("Goal 5")).toBeNull();

  await user.click(within(drawer).getByRole("button", { name: "Expand node Node 1" }));
  expect(within(drawer).getByText("Did the first part")).toBeTruthy();
  // Only nodes with a session have the entry.
  expect(within(drawer).getAllByRole("button", { name: /^Open the session of node/ })).toHaveLength(
    2,
  );

  // Session not on a connected location opens the gateway Loop session panel.
  await user.click(within(drawer).getByRole("button", { name: "Open the session of node Node 1" }));
  await waitFor(() =>
    expect(fake.named("loopSession").some(([, k, sid]) => k === "CYC" && sid === "sess-1")).toBe(
      true,
    ),
  );
  const gatewayPanel = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="loop-session-panel"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(await within(gatewayPanel).findByText("Could not load this Loop session")).toBeTruthy();

  // Existing session opens through joinLoopSession.
  await user.click(within(drawer).getByRole("button", { name: "Open the session of node Node 2" }));
  await waitFor(() => expect(fake.named("openSession")[0]?.slice(1)).toEqual(["local", "sess-2"]));
  expect(tracked(fake.calls)).toContainEqual([
    "loop_graph_node_opened",
    { status: "blocked", origin: "fix", role: "dev" },
  ]);
  expect(tracked(fake.calls)).toContainEqual([
    "loop_graph_viewed",
    { node_count: 6, source: "plan_doc" },
  ]);
  // No event carries what a node says.
  const sent = JSON.stringify(tracked(fake.calls));
  for (const text of ["Node 2", "Goal 2", "tests red", "Did the first part", "bun test"])
    expect(sent.includes(text)).toBe(false);
});

test("a QA node shows as a QA session with its verdict, and Dev nodes stay as they were", async () => {
  const mine = ticket(610, "In Progress");
  const nodes = [
    node(0, { status: "passed" }),
    node(1, {
      id: "qa-1",
      role: "qa",
      status: "passed",
      verdict: "fail",
      report: "Missing test for X",
      sessionId: "sess-qa",
      commitSha: "1234567890abcdef",
      dependsOn: ["n0"],
    }),
    node(2, { id: "qa-2", role: "qa", status: "passed", verdict: "pass", dependsOn: ["n0"] }),
  ];
  const { drawer } = await openGraphDrawer({
    loopTickets: { "CYC-610": detailOf(mine, { graph: graphOf(nodes) }) },
  });
  const qa1 = drawer.querySelector('[data-slot="loop-graph-node"][data-id="qa-1"]') as HTMLElement;
  expect(within(qa1).getByText("QA session")).toBeTruthy();
  expect(within(qa1).getByText("Rejected")).toBeTruthy();
  const qa2 = drawer.querySelector('[data-slot="loop-graph-node"][data-id="qa-2"]') as HTMLElement;
  expect(within(qa2).getByText("Approved")).toBeTruthy();
  const dev = drawer.querySelector('[data-slot="loop-graph-node"][data-id="n0"]') as HTMLElement;
  expect(dev.querySelector('[data-slot="loop-graph-verdict"]')).toBeNull();
  expect(within(dev).queryByText("QA session")).toBeNull();
});

test("research and design nodes show as their own sessions with the report and no empty verify", async () => {
  const mine = ticket(610, "In Progress");
  const nodes = [
    node(0, {
      id: "r1",
      role: "research",
      status: "passed",
      verify: [],
      summary: "Found it",
      report: "Full research report",
    }),
    node(1, {
      id: "d1",
      role: "design",
      status: "passed",
      verify: [],
      report: "Option A vs B",
      dependsOn: ["r1"],
    }),
  ];
  const { user, drawer } = await openGraphDrawer({
    loopTickets: { "CYC-610": detailOf(mine, { graph: graphOf(nodes) }) },
  });
  const r1 = drawer.querySelector('[data-slot="loop-graph-node"][data-id="r1"]') as HTMLElement;
  expect(within(r1).getByText("Research session")).toBeTruthy();
  const d1 = drawer.querySelector('[data-slot="loop-graph-node"][data-id="d1"]') as HTMLElement;
  expect(within(d1).getByText("Design session")).toBeTruthy();
  await user.click(within(r1).getByRole("button", { name: /^Expand node/ }));
  expect(within(r1).getByText("Full research report")).toBeTruthy();
  expect(r1.querySelector('[data-field="verify"]')).toBeNull();
});

test("only blocked and failed nodes have retry and skip (with confirm), and editable nodes can be edited in place", async () => {
  const { user, fake, drawer } = await openGraphDrawer();
  expect(within(drawer).getAllByRole("button", { name: /^Retry node/ })).toHaveLength(2);
  expect(within(drawer).getAllByRole("button", { name: /^Skip node/ })).toHaveLength(2);
  expect(within(drawer).getAllByRole("button", { name: /^Edit node/ })).toHaveLength(3);
  expect(within(drawer).queryByRole("button", { name: "Retry node Node 1" })).toBeNull();
  expect(within(drawer).queryByRole("button", { name: "Skip node Node 4" })).toBeNull();
  expect(within(drawer).queryByRole("button", { name: "Edit node Node 4" })).toBeNull();
  expect(within(drawer).getByRole("button", { name: "Edit node Node 5" })).toBeTruthy();

  await user.click(within(drawer).getByRole("button", { name: "Retry node Node 2" }));

  // Skip requires destructive confirmation; cancelling sends nothing.
  await user.click(within(drawer).getByRole("button", { name: "Skip node Node 3" }));
  const cancelDialog = await screen.findByRole("alertdialog");
  await user.click(within(cancelDialog).getByRole("button", { name: "Cancel" }));
  expect(fake.calls.filter(([name]) => name === "loopGraphAct")).toHaveLength(1);

  await user.click(within(drawer).getByRole("button", { name: "Skip node Node 3" }));
  const confirmDialog = await screen.findByRole("alertdialog");
  await user.click(within(confirmDialog).getByRole("button", { name: "Skip node" }));

  // Edit opens a FormDialog disabled until a change is made, and submits only changed fields.
  await user.click(within(drawer).getByRole("button", { name: "Edit node Node 2" }));
  const editDialog = await screen.findByRole("dialog", { name: "Edit node" });
  const saveButton = within(editDialog).getByRole("button", { name: "Save node" });
  expect(saveButton.hasAttribute("disabled")).toBe(true);
  const titleInput = within(editDialog).getByLabelText("Title");
  const goalInput = within(editDialog).getByLabelText("Goal");
  const verifyInput = within(editDialog).getByLabelText("Verify");
  await user.clear(titleInput);
  expect(saveButton.hasAttribute("disabled")).toBe(true);
  await user.type(titleInput, "Node 2 revised");
  await user.clear(goalInput);
  await user.type(goalInput, "Fix flaky spec");
  await user.clear(verifyInput);
  await user.type(verifyInput, "bun run check\nbun test");
  await user.click(saveButton);

  await waitFor(() =>
    expect(fake.calls.filter(([name]) => name === "loopGraphAct")).toEqual([
      ["loopGraphAct", "CYC", "CYC-610", "n2", "retry_node"],
      ["loopGraphAct", "CYC", "CYC-610", "n3", "skip_node"],
      [
        "loopGraphAct",
        "CYC",
        "CYC-610",
        "n2",
        "edit_node",
        { title: "Node 2 revised", goal: "Fix flaky spec", verify: ["bun run check", "bun test"] },
      ],
    ]),
  );
});

test("an edit_node refused with invalid_verify stays open and shows the allowlist hint", async () => {
  const { user, drawer } = await openGraphDrawer({
    loopGraphAct: { kind: "failed", reason: "invalid_verify" },
  });
  await user.click(within(drawer).getByRole("button", { name: "Edit node Node 2" }));
  const editDialog = await screen.findByRole("dialog", { name: "Edit node" });
  const verifyInput = within(editDialog).getByLabelText("Verify");
  await user.clear(verifyInput);
  await user.type(verifyInput, "rm -rf /");
  await user.click(within(editDialog).getByRole("button", { name: "Save node" }));
  expect(
    await within(editDialog).findByText(
      "Nothing was changed: one of the verify commands is not on Loop's allowlist.",
    ),
  ).toBeTruthy();
});

test("a pending Backlog ticket can be returned from the drawer with an optional reason, and errors stay inline", async () => {
  const mine: LoopTicket = {
    ...ticket(705, "Backlog"),
    pending: { reason: "Needs approval" },
  };
  const { user, options, ...fake } = await mountLoop(
    {
      loopProjects: { kind: "ok", projects: [cycle] },
      workspaceRepos: { "/work": cycle.repo.displayName },
      loopBoards: { CYC: withTickets({ Backlog: [mine] }) },
      loopTickets: {
        "CYC-705": detailOf(mine, { actions: ["approve", "return"] }),
      },
      loopAct: { kind: "failed", reason: "offline" },
    },
    "none",
  );
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await switchKanbanView(user, "Backlog");
  await user.click(await screen.findByRole("button", { name: "Ticket 705" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-705" });
  await user.click(await within(drawer).findByRole("button", { name: "Return CYC-705" }));
  const dialog = await screen.findByRole("dialog", { name: "Return CYC-705?" });
  await user.type(within(dialog).getByLabelText("Reason (optional)"), "Split into two tickets");
  await user.click(within(dialog).getByRole("button", { name: "Return" }));
  expect(await within(dialog).findByRole("alert")).toBeTruthy();
  // Retrying after recovery closes the dialog and submits the same reason.
  options.loopAct = { kind: "ok" };
  await user.click(within(dialog).getByRole("button", { name: "Return" }));
  await waitFor(() =>
    expect(fake.calls.filter(([name]) => name === "loopAct")).toEqual([
      ["loopAct", "CYC", "CYC-705", "return", false, "Split into two tickets", "drawer"],
      ["loopAct", "CYC", "CYC-705", "return", false, "Split into two tickets", "drawer"],
    ]),
  );
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Return CYC-705?" })).toBeNull());
});

test("ticket chat shows an agent picker when multiple local agents are available, hides it with one, and forwards the choice", async () => {
  const mine = ticket(388, "Todo");
  const user = userEvent.setup();
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: withTickets({ Todo: [mine] }) },
    loopTickets: { "CYC-388": detailOf(mine, { chat: "new" }) },
    loopChat: { kind: "failed", reason: "offline" },
  });
  fake.bridge.agents = async () => [
    { id: "claude", name: "Claude", available: true, configSchema: {} },
    { id: "codex", name: "Codex", available: true, configSchema: {} },
    { id: "pi", name: "Pi", available: false, configSchema: {} },
  ];
  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await user.click(await screen.findByRole("button", { name: "Ticket 388" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-388" });

  // Default uses automatic agent selection (omitted agent arg) and accessible name includes the selection.
  const picker = await within(drawer).findByRole("button", { name: "Agent: Auto (default)" });
  expect(picker.textContent).toContain("Auto (default)");
  await user.click(within(drawer).getByRole("button", { name: "Talk with an agent CYC-388" }));
  await waitFor(() =>
    expect(fake.calls.filter(([name]) => name === "loopChat")).toEqual([
      ["loopChat", "CYC", "CYC-388"],
    ]),
  );

  // Choosing a specific agent forwards its id, updates the accessible name, and omits unavailable agents.
  await user.click(picker);
  expect(screen.queryByRole("menuitemradio", { name: "Pi" })).toBeNull();
  await user.click(await screen.findByRole("menuitemradio", { name: "Claude" }));
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(within(drawer).getByRole("button", { name: "Agent: Claude" })).toBeTruthy();
  await user.click(within(drawer).getByRole("button", { name: "Talk with an agent CYC-388" }));
  await waitFor(() =>
    expect(fake.calls.filter(([name]) => name === "loopChat")[1]).toEqual([
      "loopChat",
      "CYC",
      "CYC-388",
      "claude",
    ]),
  );

  // When fewer than 2 local agents are available, the agent picker is hidden.
  cleanup();
  const single = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: withTickets({ Todo: [mine] }) },
    loopTickets: { "CYC-388": detailOf(mine, { chat: "new" }) },
  });
  await renderApp(single.bridge);
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await user.click(await screen.findByRole("button", { name: "Ticket 388" }));
  const singleDrawer = await screen.findByRole("complementary", { name: "CYC-388" });
  await within(singleDrawer).findByRole("button", { name: "Talk with an agent CYC-388" });
  expect(within(singleDrawer).queryByRole("button", { name: /^Agent:/ })).toBeNull();
});

test("a refused retry says why", async () => {
  const user = userEvent.setup();
  const fake = fakeBridge({
    ...graphTicket(),
    loopGraphAct: { kind: "failed", reason: "not_allowed" },
  });
  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await user.click(await screen.findByRole("button", { name: "Ticket 610" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-610" });
  await user.click(await within(drawer).findByRole("button", { name: "Retry node Node 2" }));
  expect(await within(drawer).findByRole("alert")).toBeTruthy();
});

test("an In Progress ticket drawer shows run progress, translated stage, heartbeat, sessions, events and cancel", async () => {
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const mine: LoopTicket = {
    ...ticket(900, "In Progress"),
    phase: { name: "graph_plan", since: ago(4) },
  };
  const user = userEvent.setup();
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: withTickets({ "In Progress": [mine] }) },
    loopTickets: { "CYC-900": detailOf(mine, { chat: "watch" }) },
    loopRunDetails: {
      "CYC-900": {
        kind: "ok",
        run: {
          key: "CYC-900",
          title: "Ticket 900",
          kind: "dev",
          phase: "ci",
          state: "active",
          round: 2,
          startedAt: ago(25),
          updatedAt: ago(5),
          blockedReason: null,
          sessions: [
            { kind: "dev", id: "sess-dev" },
            { kind: "qa", id: "sess-qa" },
          ],
          prUrl: "https://example.com/pull/90",
          events: [
            { ts: ago(20), kind: "claimed" },
            { ts: ago(5), kind: "ci_wait" },
          ],
          heartbeat: { at: ago(20), detail: "Waiting for CI checks" },
        },
      },
    },
  });
  fake.bridge.sessions = async () => [{ ...summary("sess-qa"), title: "[CYC-900] QA" }];
  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await user.click(await screen.findByRole("button", { name: "Ticket 900" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-900" });

  // Stage uses translated label for `ci` and displays round, stale heartbeat and workflow steps.
  await within(drawer).findByText(/Waiting on CI · 5 min/);
  expect(within(drawer).getByText("Round 2")).toBeTruthy();
  expect(within(drawer).getByText(/No heartbeat for 20 min/)).toBeTruthy();
  expect(within(drawer).getByText("Waiting for CI checks")).toBeTruthy();
  expect(
    drawer.querySelector('[data-slot="loop-run-step"][data-state="active"]')?.textContent,
  ).toContain("Waiting on CI");

  // Recent events toggle expands to show event kinds.
  await user.click(within(drawer).getByRole("button", { name: "Recent events (2)" }));
  expect(within(drawer).getByText("ci_wait")).toBeTruthy();

  // Cancel turn asks for destructive confirmation before calling loopCancelRun.
  await user.click(within(drawer).getByRole("button", { name: "Cancel turn" }));
  expect(fake.named("loopCancelRun")).toEqual([]);
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: "Cancel turn" }));
  await waitFor(() =>
    expect(fake.named("loopCancelRun")).toEqual([["loopCancelRun", "CYC", "CYC-900"]]),
  );
  expect(await within(drawer).findByText("Cancelled the current turn.")).toBeTruthy();

  // Clicking an unconnected session opens the gateway Loop session panel; clicking a connected session opens it directly.
  await user.click(within(drawer).getByRole("button", { name: "Dev session" }));
  await waitFor(() =>
    expect(fake.named("loopSession").some(([, k, sid]) => k === "CYC" && sid === "sess-dev")).toBe(
      true,
    ),
  );
  await user.click(within(drawer).getByRole("button", { name: "QA session" }));
  await waitFor(() => expect(fake.named("openSession")[0]?.slice(1)).toEqual(["local", "sess-qa"]));

  // Behaviour-only analytics: `loop_run_viewed` carries no ticket title or heartbeat text.
  expect(tracked(fake.calls)).toContainEqual([
    "loop_run_viewed",
    { kind: "dev", state: "active", sessions: 2 },
  ]);
  const sent = JSON.stringify(tracked(fake.calls));
  expect(sent.includes("Waiting for CI checks")).toBe(false);
  expect(sent.includes("Ticket 900")).toBe(false);
});

test("structured heartbeat JSON renders readable status without raw JSON, and person/idle waits over 15 min are not stale (CYC-600)", async () => {
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const qaTicket: LoopTicket = {
    ...ticket(901, "In Progress"),
    phase: { name: "qa", since: ago(17) },
  };
  const personTicket: LoopTicket = {
    ...ticket(902, "In Progress"),
    phase: { name: "dev", since: ago(22) },
  };
  const legacyTicket: LoopTicket = {
    ...ticket(903, "In Progress"),
    phase: { name: "ci", since: ago(20) },
  };
  const malformedJsonTicket: LoopTicket = {
    ...ticket(904, "In Progress"),
    phase: { name: "dev", since: ago(2) },
  };
  const user = userEvent.setup();
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: {
      CYC: withTickets({
        "In Progress": [qaTicket, personTicket, legacyTicket, malformedJsonTicket],
      }),
    },
    loopTickets: {
      "CYC-901": detailOf(qaTicket, { chat: "watch" }),
      "CYC-902": detailOf(personTicket, { chat: "watch" }),
      "CYC-903": detailOf(legacyTicket, { chat: "watch" }),
      "CYC-904": detailOf(malformedJsonTicket, { chat: "watch" }),
    },
    loopRunDetails: {
      "CYC-901": {
        kind: "ok",
        run: {
          key: "CYC-901",
          title: "Ticket 901",
          kind: "dev",
          phase: "qa",
          state: "active",
          round: 1,
          startedAt: ago(17),
          updatedAt: ago(1),
          blockedReason: null,
          sessions: [{ kind: "qa", id: "sess-901" }],
          prUrl: null,
          events: [],
          heartbeat: {
            at: ago(1),
            detail: JSON.stringify({
              phase: "qa",
              waitingOn: "session",
              deadline: "2026-11-30T12:00:00.000Z",
              pid: 42,
            }),
          },
        },
      },
      "CYC-902": {
        kind: "ok",
        run: {
          key: "CYC-902",
          title: "Ticket 902",
          kind: "dev",
          phase: "dev",
          state: "active",
          round: 1,
          startedAt: ago(22),
          updatedAt: ago(22),
          blockedReason: null,
          sessions: [{ kind: "dev", id: "sess-902" }],
          prUrl: null,
          events: [],
          heartbeat: {
            at: ago(20),
            detail: JSON.stringify({
              phase: "dev",
              waitingOn: "person",
              deadline: null,
              pid: 42,
            }),
          },
        },
      },
      "CYC-903": {
        kind: "ok",
        run: {
          key: "CYC-903",
          title: "Ticket 903",
          kind: "dev",
          phase: "ci",
          state: "active",
          round: 1,
          startedAt: ago(20),
          updatedAt: ago(20),
          blockedReason: null,
          sessions: [],
          prUrl: null,
          events: [],
          heartbeat: {
            at: ago(20),
            detail: "Waiting for CI checks",
          },
        },
      },
      "CYC-904": {
        kind: "ok",
        run: {
          key: "CYC-904",
          title: "Ticket 904",
          kind: "dev",
          phase: "dev",
          state: "active",
          round: 1,
          startedAt: ago(2),
          updatedAt: ago(1),
          blockedReason: null,
          sessions: [],
          prUrl: null,
          events: [],
          heartbeat: {
            at: ago(1),
            detail: '{"unexpected":true}',
          },
        },
      },
    },
  });
  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Kanban" }));

  // 1. Structured JSON heartbeat renders human-readable text and never leaks raw JSON.
  await user.click(await screen.findByRole("button", { name: "Ticket 901" }));
  const drawer901 = await screen.findByRole("complementary", { name: "CYC-901" });
  expect(await within(drawer901).findByText("Waiting on session")).toBeTruthy();
  expect(drawer901.textContent).not.toContain('{"phase"');
  expect(drawer901.textContent).not.toContain('"waitingOn"');
  const detailEl901 = drawer901.querySelector('[data-slot="loop-run-heartbeat-detail"]');
  expect(detailEl901?.getAttribute("title")).toBe("Waiting on session");
  expect(
    drawer901.querySelector('[data-slot="loop-run-heartbeat"]')?.getAttribute("data-stale"),
  ).toBeNull();

  // 2. waitingOn: "person" over 15 min is NOT marked data-stale="true" and shows readable status.
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("complementary", { name: "CYC-901" })).toBeNull());
  await user.click(await screen.findByRole("button", { name: "Ticket 902" }));
  const drawer902 = await screen.findByRole("complementary", { name: "CYC-902" });
  expect(await within(drawer902).findByText("Waiting for your answer")).toBeTruthy();
  expect(drawer902.textContent).not.toContain('{"phase"');
  expect(drawer902.textContent).not.toContain('"waitingOn"');
  expect(drawer902.textContent).not.toContain("No heartbeat for");
  expect(
    drawer902.querySelector('[data-slot="loop-run-heartbeat"]')?.getAttribute("data-stale"),
  ).toBeNull();

  // 3. Legacy plain-text heartbeat detail still falls back and marks stale after 15 min.
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("complementary", { name: "CYC-902" })).toBeNull());
  await user.click(await screen.findByRole("button", { name: "Ticket 903" }));
  const drawer903 = await screen.findByRole("complementary", { name: "CYC-903" });
  expect(await within(drawer903).findByText("Waiting for CI checks")).toBeTruthy();
  expect(
    drawer903.querySelector('[data-slot="loop-run-heartbeat"]')?.getAttribute("data-stale"),
  ).toBe("true");

  // 4. Unknown-shape JSON detail is omitted instead of leaking raw JSON.
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("complementary", { name: "CYC-903" })).toBeNull());
  await user.click(await screen.findByRole("button", { name: "Ticket 904" }));
  const drawer904 = await screen.findByRole("complementary", { name: "CYC-904" });
  expect(await within(drawer904).findByText("Heartbeat 1 min ago")).toBeTruthy();
  expect(drawer904.textContent).not.toContain("unexpected");
  expect(drawer904.querySelector('[data-slot="loop-run-heartbeat-detail"]')).toBeNull();
});

test("a Project-level Notice shows no ticket number and opens no ticket", async () => {
  const user = userEvent.setup();
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: board },
    loopNotices: {
      CYC: {
        kind: "ok",
        notices: [
          {
            id: "CYC:notice:1",
            kind: "supervisor",
            identifier: null,
            text: "A new supervisor version is out",
            session: null,
            at: "2026-11-26T00:00:00.000Z",
          },
        ],
      },
    },
  });
  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Kanban" }));

  await screen.findByText("1 item needs you");
  // The kind says what it is; there is no bare project key standing in for a ticket, and nothing to click.
  const alerts = document.querySelector('[data-slot="loop-board-alerts"]');
  expect(alerts?.querySelector('[data-slot="loop-ticket-id"]')).toBeNull();
  expect(
    within(alerts as HTMLElement).queryByRole("button", { name: /Supervisor note/ }),
  ).toBeNull();
  expect(within(alerts as HTMLElement).getByText("Supervisor note")).toBeTruthy();
  expect(fake.named("loopTicket")).toEqual([]);
});

test("escalated In Review ticket shows review conclusion and marks In review as awaiting review, not Done", async () => {
  const user = userEvent.setup();
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const escalated: LoopTicket = {
    ...ticket(517, "In Review"),
    title: "Codex MCP readable title",
  };
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: withTickets({ "In Review": [escalated] }) },
    loopTickets: {
      "CYC-517": detailOf(escalated, {
        body: "Escalated ticket body",
        attention: {
          kind: "review",
          text: "Needs human sign-off on scope",
          prUrl: "https://github.com/OhMyJames/cycle/pull/401",
        },
        links: ["https://github.com/OhMyJames/cycle/pull/401"],
      }),
    },
    loopRunDetails: {
      "CYC-517": {
        kind: "ok",
        run: {
          key: "CYC-517",
          title: "Codex MCP readable title",
          kind: "dev",
          phase: "done",
          state: "done",
          round: 0,
          startedAt: ago(30),
          updatedAt: ago(5),
          blockedReason: null,
          sessions: [
            { kind: "dev", id: "sess-dev" },
            { kind: "qa", id: "sess-qa" },
            { kind: "review", id: "sess-rev" },
          ],
          prUrl: "https://github.com/OhMyJames/cycle/pull/401",
          events: [
            { ts: ago(30), kind: "claimed" },
            { ts: ago(5), kind: "delivered" },
          ],
          heartbeat: null,
        },
      },
    },
  });
  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await user.click(await screen.findByRole("button", { name: "Codex MCP readable title" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-517" });

  // Review conclusion card and PR link appear above workflow progress.
  await within(drawer).findByText("Review conclusion");
  expect(within(drawer).getByText("Needs human sign-off on scope")).toBeTruthy();
  expect(
    within(drawer).getAllByRole("link", { name: "https://github.com/OhMyJames/cycle/pull/401" })
      .length,
  ).toBeGreaterThanOrEqual(1);

  // In review is highlighted as `attention` (Awaiting review) with aria-current="step", and Done stays `pending`.
  const steps = [...drawer.querySelectorAll('[data-slot="loop-run-step"]')];
  const byLabel = Object.fromEntries(
    steps.map((el) => [
      el.querySelector('[data-slot="loop-run-step-label"]')?.textContent ?? "",
      el.getAttribute("data-state"),
    ]),
  );
  expect(byLabel).toEqual({
    Developing: "done",
    Verifying: "done",
    QA: "done",
    "Opening PR": "done",
    "Waiting on CI": "done",
    "In review": "attention",
    Done: "pending",
  });
  const reviewStep = steps.find(
    (el) => el.querySelector('[data-slot="loop-run-step-label"]')?.textContent === "In review",
  );
  const doneStep = steps.find(
    (el) => el.querySelector('[data-slot="loop-run-step-label"]')?.textContent === "Done",
  );
  expect(reviewStep?.getAttribute("aria-current")).toBe("step");
  expect(doneStep?.getAttribute("aria-current")).toBeNull();
});

test("board alert strip, sidebar notice badge, intent retry, and loop-activity live refresh work together", async () => {
  const user = userEvent.setup();
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: board },
    loopNotices: {
      CYC: {
        kind: "ok",
        notices: [
          {
            id: "CYC:intent_stuck:1",
            kind: "intent_stuck",
            identifier: "CYC-386",
            text: "write stuck",
            session: null,
            at: "2026-11-26T00:00:00.000Z",
          },
          {
            id: "CYC:stuck:CYC-387",
            kind: "stuck",
            identifier: "CYC-387",
            text: "no heartbeat",
            session: null,
            at: "2026-11-26T00:00:00.000Z",
          },
        ],
      },
    },
    loopRetryIntents: { kind: "ok", retried: 2 },
  });
  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Kanban" }));

  // Board shows the compact alert strip and top Loop action shows the notice badge without breaking its exact button name.
  await screen.findByText("2 items need you");
  const loopBtn = screen.getByRole("button", { name: "Loop" });
  expect(loopBtn.querySelector('[data-slot="loop-nav-badge"]')?.textContent).toBe("2");

  // Retry write calls loopRetryIntents and displays dismissible status.
  await user.click(screen.getByRole("button", { name: "Retry write for CYC-386" }));
  await waitFor(() =>
    expect(fake.named("loopRetryIntents")).toEqual([["loopRetryIntents", "CYC", "CYC-386"]]),
  );
  expect(await screen.findByText("Queued 2 writes to retry.")).toBeTruthy();

  // Clicking a notice chip opens the ticket drawer and tracks `loop_notice_opened`.
  await user.click(screen.getByRole("button", { name: /CYC-387/ }));
  await screen.findByRole("complementary", { name: "CYC-387" });
  expect(tracked(fake.calls)).toContainEqual([
    "loop_notice_opened",
    { kind: "stuck", from: "board" },
  ]);

  // A `loop-activity` event refreshes board and run without re-fetching loopTicket (no `loop_ticket_opened` inflation).
  const boardsBefore = fake.named("loopBoard").length;
  const runsBefore = fake.named("loopRun").length;
  const ticketsBefore = fake.named("loopTicket").length;
  act(() => fake.emit({ type: "loop-activity", projectKeys: ["CYC"] }));
  await waitFor(() => {
    expect(fake.named("loopBoard").length).toBeGreaterThan(boardsBefore);
    expect(fake.named("loopRun").length).toBeGreaterThan(runsBefore);
  });
  expect(fake.named("loopTicket").length).toBe(ticketsBefore);
});

test("CYC-534: Loop sessions stay out of the sidebar session list and appear on the project Timeline with filters, pagination, and one-click return", async () => {
  const nowIso = new Date().toISOString();
  const earlierIso = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const user = userEvent.setup();
  const timelineAnswer = (opts?: { limit?: number; before?: string }) =>
    opts?.before !== undefined
      ? {
          kind: "ok" as const,
          project: "CYC",
          entries: [
            {
              entryKind: "run" as const,
              id: "run:CYC-501",
              key: "CYC-501",
              title: "Older research ticket",
              kind: "research" as const,
              phase: "done",
              state: "done" as const,
              round: 1,
              startedAt: earlierIso,
              updatedAt: earlierIso,
              prUrl: null,
              blockedReason: null,
              graph: null,
              steps: [
                {
                  id: "session:research:sess-res-501",
                  label: "research",
                  role: "research" as const,
                  status: "passed" as const,
                  sessionId: "sess-res-501",
                  startedAt: null,
                  finishedAt: null,
                  summary: null,
                  error: null,
                },
              ],
            },
          ],
          hasMore: false,
          nextBefore: null,
          knownSessionIds: ["sess-legacy-loop", "sess-dev-517", "sess-shape-517", "sess-res-501"],
        }
      : {
          kind: "ok" as const,
          project: "CYC",
          entries: [
            {
              entryKind: "run" as const,
              id: "run:CYC-517",
              key: "CYC-517",
              title: "Implement timeline page",
              kind: "dev" as const,
              phase: "qa",
              state: "active" as const,
              round: 2,
              startedAt: nowIso,
              updatedAt: nowIso,
              prUrl: "https://github.com/clawdot/cycle/pull/390",
              blockedReason: null,
              graph: {
                source: "plan_doc" as const,
                total: 2,
                passed: 1,
                failed: 0,
                blocked: 0,
                running: 1,
                currentNodeId: "n2",
                currentNodeTitle: "Wire UI",
              },
              steps: [
                {
                  id: "node:n1",
                  label: "Protocol schema",
                  role: "dev" as const,
                  status: "passed" as const,
                  sessionId: "sess-dev-517",
                  startedAt: nowIso,
                  finishedAt: nowIso,
                  summary: "Added origin and timeline RPC",
                  error: null,
                },
              ],
            },
            {
              entryKind: "plan" as const,
              id: "plan:2026-11-28T00-00-00-000Z",
              planId: "2026-11-28T00-00-00-000Z",
              phase: "finished" as const,
              state: "done" as const,
              startedAt: nowIso,
              updatedAt: nowIso,
              endedAt: nowIso,
              candidateCount: 3,
              stoppedReason: null,
              triageSessionId: "sess-legacy-loop",
              items: [
                {
                  key: "CYC-517",
                  state: "stopped" as const,
                  round: 1,
                  resultKind: null,
                  splitCount: 0,
                  stoppedReason: "QA found missing test",
                  shapeSessionId: "sess-shape-517",
                  qaSessionId: null,
                },
              ],
            },
          ],
          hasMore: true,
          nextBefore: `${nowIso}|plan:2026-11-28T00-00-00-000Z`,
          knownSessionIds: ["sess-legacy-loop", "sess-dev-517", "sess-shape-517", "sess-res-501"],
        };
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: withTickets({ "In Progress": [ticket(517, "In Progress")] }) },
    loopTickets: { "CYC-517": detailOf(ticket(517, "In Progress")) },
    loopTimelines: { CYC: timelineAnswer },
  });
  fake.bridge.sessions = async () => [
    { ...summary("human-1"), title: "My own chat", updatedAt: nowIso },
    {
      ...summary("sess-dev-517"),
      title: "[CYC-517] Dev",
      unread: true,
      state: "running",
      updatedAt: nowIso,
      origin: { kind: "loop", project: "CYC", run: "CYC-517", role: "dev" },
    },
    {
      ...summary("sess-legacy-loop"),
      title: "[plan-2026] Triage",
      unread: true,
      updatedAt: nowIso,
    },
  ];

  await renderApp(fake.bridge);
  // Sidebar lists only human-initiated sessions; both origin-stamped and known legacy Loop sessions are hidden.
  await screen.findByRole("option", { name: /My own chat/ });
  await waitFor(() => {
    expect(screen.queryByRole("option", { name: /\[CYC-517\] Dev/ })).toBeNull();
    expect(screen.queryByRole("option", { name: /\[plan-2026\] Triage/ })).toBeNull();
  });

  // Open project Timeline from sidebar.
  await user.click(await screen.findByRole("button", { name: "Timeline" }));
  await screen.findByText("Implement timeline page");
  expect(screen.getByText("Protocol schema")).toBeTruthy();
  expect(screen.getByText("Plan round · 3 checked, 0 shaped")).toBeTruthy();

  // Filter by Needs attention -> shows the plan round with a stopped item, hides active dev run.
  await user.click(screen.getByRole("button", { name: "Needs attention" }));
  expect(screen.queryByText("Implement timeline page")).toBeNull();
  expect(screen.getByText("Plan round · 3 checked, 0 shaped")).toBeTruthy();
  expect(tracked(fake.calls)).toContainEqual([
    "loop_timeline_filtered",
    { status: "attention", kind: "all" },
  ]);

  // Reset filter to All, then load more via pagination.
  await user.click(screen.getByRole("button", { name: "All" }));
  await user.click(screen.getByRole("button", { name: "Show more" }));
  await screen.findByText("Older research ticket");

  // Search narrows to CYC-517.
  const search = screen.getByRole("searchbox", { name: "Filter by ticket or step…" });
  await user.type(search, "CYC-517");
  expect(screen.queryByText("Older research ticket")).toBeNull();
  expect(screen.getByText("Implement timeline page")).toBeTruthy();

  // Clicking a step's session button opens that session in the right panel beside Timeline, without leaving Timeline.
  const openDevBtn = screen.getByRole("button", { name: "Open Protocol schema" });
  await user.click(openDevBtn);
  await waitFor(() =>
    expect(fake.named("openSession").some(([, , sid]) => sid === "sess-dev-517")).toBe(true),
  );
  expect(tracked(fake.calls)).toContainEqual([
    "loop_timeline_session_opened",
    { entry_kind: "run", role: "dev" },
  ]);
  const sessionPanel = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="loop-session-panel"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(within(sessionPanel).getByRole("heading", { name: "[CYC-517] Dev" })).toBeTruthy();
  expect(screen.getByText("Implement timeline page")).toBeTruthy();
  expect(openDevBtn.hasAttribute("data-active")).toBe(true);

  // Sending a message from the right panel's composer targets the opened Loop session, not the background human session.
  const panelInput = sessionPanel.querySelector<HTMLElement>('[data-slot="composer-input"]');
  expect(panelInput).not.toBeNull();
  await user.click(panelInput as HTMLElement);
  await user.keyboard("Check edge cases{Enter}");
  await waitFor(() =>
    expect(fake.named("prompt").some(([, , sid]) => sid === "sess-dev-517")).toBe(true),
  );
  expect(fake.named("prompt").some(([, , sid]) => sid === "human-1")).toBe(false);

  // Escape closes the right-side session panel while staying on Timeline.
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(document.querySelector('[data-slot="loop-session-panel"]')).toBeNull(),
  );
  expect(screen.getByText("Implement timeline page")).toBeTruthy();

  // Re-opening and clicking Open full session jumps to the full session view with one-click Back to Timeline.
  await user.click(screen.getByRole("button", { name: "Open Protocol schema" }));
  const reopenedPanel = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="loop-session-panel"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  await user.click(within(reopenedPanel).getByRole("button", { name: "Open full session" }));
  await user.click(await screen.findByRole("button", { name: "Back to Timeline" }));
  await screen.findByText("Implement timeline page");

  // Clicking a ticket key opens the ticket drawer.
  await user.click(screen.getAllByRole("button", { name: "CYC-517" })[0] as HTMLElement);
  await screen.findByRole("complementary", { name: "CYC-517" });
});

test("Timeline right panel switches between sessions and preserves the background session's SidePanel", async () => {
  const nowIso = new Date().toISOString();
  const user = userEvent.setup();
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopTimelines: {
      CYC: {
        kind: "ok",
        project: "CYC",
        entries: [
          {
            entryKind: "run",
            id: "run:CYC-540",
            key: "CYC-540",
            title: "Side-by-side timeline sessions",
            kind: "dev",
            phase: "qa",
            state: "active",
            round: 1,
            startedAt: nowIso,
            updatedAt: nowIso,
            prUrl: null,
            blockedReason: null,
            graph: null,
            steps: [
              {
                id: "session:dev:sess-dev-540",
                label: "dev",
                role: "dev",
                status: "passed",
                sessionId: "sess-dev-540",
                startedAt: nowIso,
                finishedAt: nowIso,
                summary: "Implemented panel",
                error: null,
              },
              {
                id: "session:qa:sess-qa-540",
                label: "qa",
                role: "qa",
                status: "running",
                sessionId: "sess-qa-540",
                startedAt: nowIso,
                finishedAt: null,
                summary: null,
                error: null,
              },
            ],
          },
        ],
        hasMore: false,
        nextBefore: null,
        knownSessionIds: ["sess-dev-540", "sess-qa-540"],
      },
    },
  });
  fake.bridge.sessions = async () => [
    { ...summary("human-1"), title: "My own chat", updatedAt: nowIso },
    {
      ...summary("sess-dev-540"),
      title: "[CYC-540] Dev",
      updatedAt: nowIso,
      origin: { kind: "loop", project: "CYC", run: "CYC-540", role: "dev" },
    },
    {
      ...summary("sess-qa-540"),
      title: "[CYC-540] QA",
      state: "running",
      updatedAt: nowIso,
      origin: { kind: "loop", project: "CYC", run: "CYC-540", role: "qa" },
    },
  ];

  await renderApp(fake.bridge);
  // Open the human session and its right-side SidePanel first.
  await user.click(await screen.findByRole("option", { name: /My own chat/ }));
  await user.click(await screen.findByRole("button", { name: "Show panel" }));
  const humanSidePanel = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="side-panel"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });

  // Switch to Timeline and open Dev session in the right panel.
  await user.click(await screen.findByRole("button", { name: "Timeline" }));
  await within(screen.getByRole("main")).findByText("Side-by-side timeline sessions");
  await user.click(screen.getByRole("button", { name: "Open Dev session" }));
  const panel = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="loop-session-panel"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(within(panel).getByRole("heading", { name: "[CYC-540] Dev" })).toBeTruthy();
  expect(humanSidePanel.hidden).toBe(true);
  expect(humanSidePanel.inert).toBe(true);

  // Switch directly to QA session without closing the panel.
  await user.click(screen.getByRole("button", { name: "Open QA session" }));
  await waitFor(() =>
    expect(within(panel).getByRole("heading", { name: "[CYC-540] QA" })).toBeTruthy(),
  );
  expect(screen.getByRole("button", { name: "Open QA session" }).hasAttribute("data-active")).toBe(
    true,
  );
  expect(screen.getByRole("button", { name: "Open Dev session" }).hasAttribute("data-active")).toBe(
    false,
  );

  // Returning to My own chat brings back the exact same SidePanel DOM node intact.
  await user.click(screen.getByRole("option", { name: /My own chat/ }));
  await waitFor(() => expect(humanSidePanel.hidden).toBe(false));
  expect(document.querySelector('[data-slot="side-panel"]')).toBe(humanSidePanel);
  expect(humanSidePanel.inert).toBe(false);
  expect(document.querySelector('[data-slot="loop-session-panel"]')).toBeNull();
});

test("Timeline right panel shows an error state with Reload instead of looping when openSession fails", async () => {
  const nowIso = new Date().toISOString();
  const user = userEvent.setup();
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopTimelines: {
      CYC: {
        kind: "ok",
        project: "CYC",
        entries: [
          {
            entryKind: "run",
            id: "run:CYC-541",
            key: "CYC-541",
            title: "Retry panel load",
            kind: "dev",
            phase: "dev",
            state: "active",
            round: 1,
            startedAt: nowIso,
            updatedAt: nowIso,
            prUrl: null,
            blockedReason: null,
            graph: null,
            steps: [
              {
                id: "session:dev:sess-fail-541",
                label: "dev",
                role: "dev",
                status: "running",
                sessionId: "sess-fail-541",
                startedAt: nowIso,
                finishedAt: null,
                summary: null,
                error: null,
              },
            ],
          },
        ],
        hasMore: false,
        nextBefore: null,
        knownSessionIds: ["sess-fail-541"],
      },
    },
  });
  fake.bridge.sessions = async () => [
    { ...summary("human-1"), title: "My own chat", updatedAt: nowIso },
    {
      ...summary("sess-fail-541"),
      title: "[CYC-541] Dev",
      updatedAt: nowIso,
      origin: { kind: "loop", project: "CYC", run: "CYC-541", role: "dev" },
    },
  ];
  const baseOpen = fake.bridge.openSession;
  let attempts = 0;
  fake.bridge.openSession = async (locationId, sessionId) => {
    if (sessionId === "sess-fail-541" && attempts++ === 0) {
      throw new Error("daemon busy");
    }
    return baseOpen(locationId, sessionId);
  };

  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Timeline" }));
  await within(screen.getByRole("main")).findByText("Retry panel load");
  await user.click(screen.getByRole("button", { name: "Open Dev session" }));

  const panel = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="loop-session-panel"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  await within(panel).findByText("Could not load the session");
  expect(attempts).toBe(1);

  await user.click(within(panel).getByRole("button", { name: "Read again" }));
  await waitFor(() => expect(within(panel).queryByText("Could not load the session")).toBeNull());
  expect(attempts).toBe(2);
});

test("CYC-534: Timeline shows inline alert when a session is unavailable and renders error state", async () => {
  const nowIso = new Date().toISOString();
  const user = userEvent.setup();
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle, docs] },
    workspaceRepos: {
      "/work/cycle": cycle.repo.displayName,
      "/work/docs": docs.repo.displayName,
    },
    loopTimelines: {
      CYC: {
        kind: "ok",
        project: "CYC",
        entries: [
          {
            entryKind: "run",
            id: "run:CYC-520",
            key: "CYC-520",
            title: "Gone session run",
            kind: "dev",
            phase: "dev",
            state: "active",
            round: 1,
            startedAt: nowIso,
            updatedAt: nowIso,
            prUrl: null,
            blockedReason: null,
            graph: null,
            steps: [
              {
                id: "session:dev:missing-session",
                label: "dev",
                role: "dev",
                status: "running",
                sessionId: "missing-session",
                startedAt: null,
                finishedAt: null,
                summary: null,
                error: null,
              },
            ],
          },
        ],
        hasMore: false,
        nextBefore: null,
        knownSessionIds: [],
      },
      DOC: { kind: "unreachable" },
    },
  });
  fake.bridge.sessions = async () => [
    { ...summary("h1"), cwd: "/work/cycle", title: "Cycle chat", updatedAt: nowIso },
    { ...summary("h2"), cwd: "/work/docs", title: "Docs chat", updatedAt: nowIso },
  ];
  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Timeline" }));
  await screen.findByText("Gone session run");

  // Opening a session not on a connected location opens the gateway Loop session panel and shows the gateway error.
  await user.click(screen.getByRole("button", { name: "Open Dev session" }));
  await waitFor(() =>
    expect(
      fake.named("loopSession").some(([, k, sid]) => k === "CYC" && sid === "missing-session"),
    ).toBe(true),
  );
  const panel = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="loop-session-panel"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(await within(panel).findByText("Could not load this Loop session")).toBeTruthy();
  expect(tracked(fake.calls).some(([e]) => e === "loop_timeline_session_opened")).toBe(true);

  // Switching to Docs workspace shows the unreachable error state with retry.
  await user.click(screen.getByRole("button", { name: /Switch workspace/ }));
  await user.click(await screen.findByRole("menuitem", { name: /docs/ }));
  expect(await screen.findByText("Could not load the timeline")).toBeTruthy();
});

test("Timeline: a Task Graph is drawn as a graph, the page scrolls, and the search box keeps its icon inside", async () => {
  const nowIso = new Date().toISOString();
  const user = userEvent.setup();
  const node = (id: string, label: string, dependsOn: string[]) => ({
    id: `node:${id}`,
    label,
    role: "dev" as const,
    status: "passed" as const,
    sessionId: null,
    startedAt: nowIso,
    finishedAt: nowIso,
    summary: `${label} done`,
    error: null,
    dependsOn: dependsOn.map((d) => `node:${d}`),
  });
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopTimelines: {
      CYC: {
        kind: "ok",
        project: "CYC",
        entries: [
          {
            entryKind: "run",
            id: "run:CYC-527",
            key: "CYC-527",
            title: "Graph run",
            kind: "dev",
            phase: "dev",
            state: "active",
            round: 1,
            startedAt: nowIso,
            updatedAt: nowIso,
            prUrl: null,
            blockedReason: null,
            graph: null,
            steps: [
              node("n1", "Schema", []),
              node("n2", "Store", ["n1"]),
              node("n3", "Tests", ["n1"]),
              node("n4", "Docs", ["n2", "n3"]),
            ],
          },
        ],
        hasMore: false,
        nextBefore: null,
        knownSessionIds: [],
      },
    },
  });
  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Timeline" }));
  await screen.findByText("Graph run");

  // Four nodes in three columns, one arrow per dependency.
  const graph = await screen.findByRole("list", { name: "Task graph" });
  expect(within(graph).getAllByRole("listitem")).toHaveLength(4);
  expect(graph.parentElement?.querySelectorAll('[data-slot="loop-dag-edge"]')).toHaveLength(4);
  // The state is in words as well as in the colour of the dot.
  expect(within(graph).getAllByText(/\(Passed\)/)).toHaveLength(4);
  expect(within(graph).getAllByText(/Waits for: Store, Tests\./)).toHaveLength(1);
  const left = (name: string) =>
    Number.parseFloat(within(graph).getByText(name).closest("li")?.style.left ?? "NaN");
  expect(left("Schema")).toBeLessThan(left("Store"));
  expect(left("Store")).toBe(left("Tests"));
  expect(left("Tests")).toBeLessThan(left("Docs"));

  // The search icon is inside the field, on the same line as the input.
  const field = document.querySelector('[data-slot="search-field"]') as HTMLElement;
  const icon = field.querySelector("svg") as SVGElement;
  const input = field.querySelector("input") as HTMLInputElement;
  expect(icon.getBoundingClientRect().top).toBeLessThan(input.getBoundingClientRect().bottom);
  expect(icon.getBoundingClientRect().bottom).toBeGreaterThan(input.getBoundingClientRect().top);
  expect(icon.getBoundingClientRect().right).toBeLessThanOrEqual(
    input.getBoundingClientRect().left + 1,
  );

  // The page body scrolls as a whole instead of clipping what does not fit.
  const body = document.querySelector('[data-slot="page-body"]') as HTMLElement;
  expect(body.hasAttribute("data-full")).toBe(false);
  expect(getComputedStyle(body).overflowY).toBe("auto");
});

// ---- Kanban card: server roles, column age, eligibility, all card actions (CYC-558) ----

const withCards = (
  tickets: Record<string, LoopTicket[]>,
  roles: Record<string, string | null> = {},
) => {
  const base = withTickets(tickets);
  if (base.kind !== "ok") return base;
  return {
    ...base,
    columns: base.columns.map((c) => (c.name in roles ? { ...c, role: roles[c.name] } : c)),
  } as LoopBoardAnswer;
};
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
const cardOf = async (id: number) => {
  const button = await screen.findByRole("button", { name: `Ticket ${id}` });
  const item = button.closest("li");
  if (!item) throw new Error("no card");
  return within(item);
};

test("column data-role follows the server's role, not the order of the started columns", async () => {
  await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: {
      CYC: withCards(
        { Blocked: [ticket(389, "Blocked")] },
        { "In Review": "progress", "In Progress": "blocked", Blocked: "review", Todo: null },
      ),
    },
  });
  const roleOf = async (name: string) =>
    (await screen.findByRole("region", { name })).getAttribute("data-role");
  expect(await roleOf("In Review")).toBe("progress");
  expect(await roleOf("In Progress")).toBe("blocked");
  expect(await roleOf("Blocked")).toBe("review");
  expect(await roleOf("Todo")).toBeNull();
});

test("a card shows how long it has been in its column, but not next to a phase timer", async () => {
  const aged = { ...ticket(810, "Todo"), statusSince: minutesAgo(180) };
  const running = {
    ...ticket(811, "In Progress"),
    statusSince: minutesAgo(180),
    phase: { name: "qa", since: minutesAgo(5) },
  };
  const noSince = { ...ticket(812, "Todo"), statusSince: null };
  await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withCards({ Todo: [aged, noSince], "In Progress": [running] }) },
  });
  const a = await cardOf(810);
  expect(a.getByText("3h")).toBeTruthy();
  expect(a.getByText("3h").tagName).toBe("TIME");
  const r = await cardOf(811);
  expect(r.queryByText("3h")).toBeNull();
  expect(r.getByRole("img", { name: "QA · 5 min" }).textContent).toBe("5m");
  const n = await cardOf(812);
  expect(n.queryByText(/^\d+[mhd]$|<1m/)).toBeNull();
});

test("eligibility is exception-first on Board cards (localized warning signal only when not ready) and a quiet emerald dot in Backlog", async () => {
  const ready = { ...ticket(820, "Todo"), eligibility: { ok: true, codes: [], summary: null } };
  const readyBacklog = {
    ...ticket(824, "Backlog"),
    eligibility: { ok: true, codes: [], summary: null },
  };
  const blocked: LoopTicket = {
    ...ticket(821, "Todo"),
    eligibility: {
      ok: false,
      codes: ["blocked_by_issue"],
      summary: "被未完成的工单阻塞",
    },
  };
  const custom = {
    ...ticket(823, "Todo"),
    eligibility: {
      ok: false,
      codes: [],
      summary: "Cannot hand to Loop · missing acceptance criteria",
    },
  };
  const old = ticket(822, "Todo");
  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: {
      CYC: withCards({ Backlog: [readyBacklog], Todo: [ready, blocked, custom, old] }),
    },
  });
  const r = await cardOf(820);
  // Ready Todo cards stay quiet (no Ready badge/text).
  expect(r.queryByRole("img", { name: "Ready for Loop" })).toBeNull();
  const b = await cardOf(821);
  // Localized from `codes` in en-US as an icon signal rather than printing inline Chinese prose.
  const bSig = b.getByRole("img", { name: "Blocked by an open ticket" });
  expect(bSig.textContent).toBe("");
  expect(b.queryByText("被未完成的工单阻塞")).toBeNull();
  const c = await cardOf(823);
  expect(
    c.getByRole("img", { name: "Cannot hand to Loop · missing acceptance criteria" }),
  ).toBeTruthy();
  const o = await cardOf(822);
  expect(o.queryByRole("img", { name: "Ready for Loop" })).toBeNull();
  expect(document.querySelectorAll('[data-slot="loop-eligibility"]').length).toBe(2);

  await switchKanbanView(user, "Backlog");
  const rb = await cardOf(824);
  expect(rb.getByRole("img", { name: "Ready for Loop" })).toBeTruthy();
});

test("a card carries every action the server allows, each confirmed first, none opens the drawer", async () => {
  const mine = {
    ...ticket(830, "Backlog"),
    actions: ["approve", "return", "to_todo", "to_backlog"],
  };
  const { user, named } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withCards({ Backlog: [mine as LoopTicket] }) },
  } as FakeOptions);
  await switchKanbanView(user, "Backlog");
  const card = await cardOf(830);
  // In a Backlog row the buttons are there for the keyboard and show under the pointer.
  const controls = document.querySelector<HTMLElement>(
    '[data-id="CYC-830"] [data-slot="loop-ticket-controls"]',
  ) as HTMLElement;
  const anAction = controls.querySelector<HTMLElement>("button") as HTMLElement;
  expect(getComputedStyle(anAction).opacity).toBe("0");
  await user.hover(await screen.findByRole("button", { name: "Ticket 830" }));
  await waitFor(() => expect(getComputedStyle(anAction).opacity).toBe("1"));
  // The pointer leaves the row for each dialog, so it comes back to the row before each press.
  const press = async (name: string) => {
    await user.hover(screen.getByRole("button", { name: "Ticket 830" }));
    await user.click(card.getByRole("button", { name }));
  };
  // Cancel writes nothing and opens no drawer.
  await press("Back to Todo CYC-830");
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }),
  );
  expect(named("loopAct")).toEqual([]);
  expect(screen.queryByRole("complementary", { name: "CYC-830" })).toBeNull();
  // Confirm writes, tagged as coming from the card.
  await press("Back to Todo CYC-830");
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Back to Todo" }),
  );
  await waitFor(() =>
    expect(named("loopAct")).toEqual([
      ["loopAct", "CYC", "CYC-830", "to_todo", true, undefined, "card"],
    ]),
  );
  await press("Back to Backlog CYC-830");
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Back to Backlog" }),
  );
  await waitFor(() =>
    expect(named("loopAct")[1]).toEqual([
      "loopAct",
      "CYC",
      "CYC-830",
      "to_backlog",
      true,
      undefined,
      "card",
    ]),
  );
  await press("Confirm and schedule CYC-830");
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: "Confirm and schedule",
    }),
  );
  await waitFor(() =>
    expect(named("loopAct")[2]).toEqual([
      "loopAct",
      "CYC",
      "CYC-830",
      "approve",
      true,
      undefined,
      "card",
    ]),
  );
  await press("Return CYC-830");
  const dialog = await screen.findByRole("dialog", { name: "Return CYC-830?" });
  await user.type(within(dialog).getByLabelText("Reason (optional)"), "why");
  await user.click(within(dialog).getByRole("button", { name: "Return" }));
  await waitFor(() =>
    expect(named("loopAct")[3]).toEqual([
      "loopAct",
      "CYC",
      "CYC-830",
      "return",
      false,
      "why",
      "card",
    ]),
  );
  expect(screen.queryByRole("complementary", { name: "CYC-830" })).toBeNull();
});

test("an older server's pending card still offers Approve; a card chat button starts a conversation or says why not", async () => {
  const pending = { ...ticket(840, "Backlog"), pending: { reason: "plan" } } as LoopTicket;
  const chatty = { ...ticket(841, "Todo"), chat: "new" } as LoopTicket;
  const { user, named, options } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withCards({ Backlog: [pending], Todo: [chatty] }) },
    loopChat: { kind: "failed", reason: "needs_model" },
  });
  await switchKanbanView(user, "Backlog");
  const p = await cardOf(840);
  expect(p.getByRole("button", { name: "Confirm and schedule CYC-840" })).toBeTruthy();
  await switchKanbanView(user, "Board");
  const c = await cardOf(841);
  await user.hover(screen.getByRole("button", { name: "Ticket 841" }));
  await user.click(c.getByRole("button", { name: "Chat CYC-841" }));
  expect(await screen.findByText(/Set one in Settings/)).toBeTruthy();
  expect(screen.queryByRole("complementary", { name: "CYC-841" })).toBeNull();
  options.loopChat = { kind: "started", locationId: "local", sessionId: "chat-9" };
  await user.hover(screen.getByRole("button", { name: "Ticket 841" }));
  await user.click(c.getByRole("button", { name: "Chat CYC-841" }));
  await waitFor(() =>
    expect(named("loopChat")[1]).toEqual(["loopChat", "CYC", "CYC-841", undefined, "card"]),
  );
  await waitFor(() => expect(named("openSession").length).toBeGreaterThan(0));
});

test("a double press on a card's Chat starts one conversation only", async () => {
  const chatty = { ...ticket(842, "Todo"), chat: "new" } as LoopTicket;
  const { user, named } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withCards({ Todo: [chatty] }) },
    loopChat: { kind: "started", locationId: "local", sessionId: "chat-10" },
  });
  const c = await cardOf(842);
  await user.hover(screen.getByRole("button", { name: "Ticket 842" }));
  await user.dblClick(c.getByRole("button", { name: "Chat CYC-842" }));
  await waitFor(() => expect(named("openSession").length).toBeGreaterThan(0));
  expect(named("loopChat")).toHaveLength(1);
});

test("the drawer graph shows every role, the verdict with its version, inputs and artifacts", async () => {
  const mine = ticket(610, "In Progress");
  const sha = "a1b2c3d4e5f60718";
  const nodes = [
    node(0, {
      id: "d0",
      status: "passed",
      role: "dev",
      commitSha: sha,
      artifacts: [{ kind: "commit", label: "a1b2c3d", ref: sha }],
    }),
    node(1, {
      id: "r1",
      role: "research",
      status: "passed",
      verify: [],
      artifacts: [
        { kind: "report", label: "Research report" },
        { kind: "document", label: "Findings", ref: "https://plan.example.com/docs/1" },
      ],
    }),
    node(2, { id: "g1", role: "design", status: "passed", verify: [], dependsOn: ["r1"] }),
    node(3, {
      id: "q1",
      role: "qa",
      status: "passed",
      verdict: "pass",
      verdictRef: sha,
      dependsOn: ["d0"],
      inputs: [{ fromNodeId: "d0", kind: "commit", label: "a1b2c3d" }],
      artifacts: [{ kind: "report", label: "QA report" }],
    }),
    node(4, {
      id: "q2",
      role: "qa",
      status: "passed",
      verdict: "fail",
      commitSha: "ffffffff00000000",
    }),
  ];
  const { user, drawer } = await openGraphDrawer({
    loopTickets: { "CYC-610": detailOf(mine, { graph: graphOf(nodes) }) },
  });
  const slot = (id: string) =>
    drawer.querySelector(`[data-slot="loop-graph-node"][data-id="${id}"]`) as HTMLElement;
  const roleOf = (id: string) => slot(id).querySelector('[data-slot="loop-graph-role"]');
  expect(roleOf("d0")?.textContent).toBe("Dev");
  expect(roleOf("r1")?.getAttribute("data-role")).toBe("research");
  expect(roleOf("g1")?.textContent).toBe("Design");
  expect(roleOf("q1")?.textContent).toBe("QA");

  const q1 = slot("q1");
  expect(within(q1).getByText("Approved")).toBeTruthy();
  expect(q1.querySelector('[data-slot="loop-graph-verdict-ref"]')?.textContent).toBe("@a1b2c3d");
  // An older server's QA node binds the verdict to its own commit.
  expect(slot("q2").querySelector('[data-slot="loop-graph-verdict-ref"]')?.textContent).toBe(
    "@fffffff",
  );

  await user.click(within(q1).getByRole("button", { name: /^Expand node/ }));
  expect(q1.querySelector('[data-field="inputs"]')?.textContent).toContain("Node 0");
  expect(q1.querySelector('[data-field="artifacts"]')?.textContent).toContain("QA report");

  await user.click(within(slot("r1")).getByRole("button", { name: /^Expand node/ }));
  expect(within(slot("r1")).getByRole("link", { name: "Findings" }).getAttribute("href")).toBe(
    "https://plan.example.com/docs/1",
  );
  await user.click(within(slot("d0")).getByRole("button", { name: /^Expand node/ }));
  expect(slot("d0").querySelector('[data-field="artifacts"] code')?.textContent).toBe("a1b2c3d");
});

test("the run workflow hides the linear steps when the ticket has a graph and keeps them otherwise", async () => {
  const runDetail = {
    kind: "ok" as const,
    run: {
      key: "CYC-610",
      title: "Ticket 610",
      kind: "dev" as const,
      phase: "ci",
      state: "active" as const,
      round: 1,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      blockedReason: null,
      sessions: [],
      prUrl: null,
      events: [],
      heartbeat: null,
    },
  };
  const withGraph = await openGraphDrawer({ loopRunDetails: { "CYC-610": runDetail } });
  await within(withGraph.drawer).findByText("Round 1");
  expect(withGraph.drawer.querySelector('[data-slot="loop-run-steps"]')).toBeNull();
  expect(within(withGraph.drawer).getByText(/No heartbeat|Waiting on CI/)).toBeTruthy();
});

test("Timeline: graph nodes show role (design too), verdict with version, artifacts, and old data still renders", async () => {
  const nowIso = new Date().toISOString();
  const user = userEvent.setup();
  const step = (id: string, label: string, extra: Record<string, unknown> = {}) => ({
    id: `node:${id}`,
    label,
    role: "dev" as const,
    status: "passed" as const,
    sessionId: null,
    startedAt: nowIso,
    finishedAt: nowIso,
    summary: `${label} done`,
    error: null,
    dependsOn: [] as string[],
    ...extra,
  });
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopTimelines: {
      CYC: {
        kind: "ok",
        project: "CYC",
        entries: [
          {
            entryKind: "run",
            id: "run:CYC-552",
            key: "CYC-552",
            title: "Roles run",
            kind: "dev",
            phase: "dev",
            state: "active",
            round: 1,
            startedAt: nowIso,
            updatedAt: nowIso,
            prUrl: null,
            blockedReason: null,
            graph: null,
            steps: [
              step("old", "Legacy node"),
              step("des", "Design it", { nodeRole: "design" }),
              step("qa", "Check it", {
                role: "qa",
                nodeRole: "qa",
                dependsOn: ["node:old", "node:des"],
                verdict: "fail",
                verdictRef: "0123456789abcdef",
                artifacts: [
                  { kind: "report", label: "QA report" },
                  { kind: "commit", label: "0123456", ref: "0123456789abcdef" },
                  { kind: "document", label: "Doc", ref: "https://x.example/d" },
                ],
              }),
            ],
          },
        ],
        hasMore: false,
        nextBefore: null,
        knownSessionIds: [],
      },
    },
  });
  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Timeline" }));
  const graph = await screen.findByRole("list", { name: "Task graph" });
  const card = (label: string) => within(graph).getByText(label).closest("li") as HTMLElement;
  const role = (label: string) =>
    card(label).querySelector('[data-slot="loop-graph-role"]')?.textContent;
  expect(role("Legacy node")).toBe("Dev");
  expect(role("Design it")).toBe("Design");
  expect(role("Check it")).toBe("QA");
  const legacy = card("Legacy node");
  expect(legacy.querySelector('[data-slot="loop-graph-verdict"]')).toBeNull();
  expect(legacy.querySelector('[data-slot="loop-dag-node-facts"]')).toBeNull();
  const qa = card("Check it");
  expect(within(qa).getByText("Rejected")).toBeTruthy();
  expect(qa.querySelector('[data-slot="loop-graph-verdict-ref"]')?.textContent).toBe("@0123456");
  expect(qa.querySelectorAll('[data-slot="loop-graph-chip"]')).toHaveLength(3);
  expect(within(qa).getByText("+1")).toBeTruthy();
  // Cards do not overlap.
  const rects = Array.from(graph.querySelectorAll("li")).map((el) => el.getBoundingClientRect());
  for (const [i, a] of rects.entries())
    for (const b of rects.slice(i + 1))
      expect(
        a.right <= b.left + 1 ||
          b.right <= a.left + 1 ||
          a.bottom <= b.top + 1 ||
          b.bottom <= a.top + 1,
      ).toBe(true);
});

test("In Review stays open as part of the core pipeline while Blocked stays hidden until a ticket enters it", async () => {
  const withBlocked = (tickets: LoopTicket[]) =>
    withCards({ "In Review": [], Blocked: tickets }, { "In Review": "review", Blocked: "blocked" });
  const { store, options } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withBlocked([]) },
  } as FakeOptions);
  const review = await screen.findByRole("region", { name: "In Review" });
  expect(within(review).getByText("Nothing here")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Blocked" })).toBeNull();
  options.loopBoards = { CYC: withBlocked([ticket(950, "Blocked")]) };
  await act(() => store.loadLoopBoard("CYC"));
  const blockedCol = await screen.findByRole("region", { name: "Blocked" });
  expect(within(blockedCol).getByText("Ticket 950")).toBeTruthy();
});

test("board alerts strip excludes routine operator suggestions and styles project notes as plain text", async () => {
  const user = userEvent.setup();
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: board },
    loopNotices: {
      CYC: {
        kind: "ok",
        notices: [
          {
            id: "CYC:operator:1",
            kind: "operator",
            identifier: null,
            text: "Queue more tickets soon",
            session: null,
          },
          {
            id: "CYC:supervisor:1",
            kind: "supervisor",
            identifier: null,
            text: "Supervisor restarted",
            session: null,
          },
        ],
      },
    },
  });
  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await screen.findByText("1 item needs you");
  expect(screen.queryByText("Operator note")).toBeNull();
  const chip = document.querySelector<HTMLElement>('span[data-slot="loop-board-alert-chip"]');
  expect(chip).not.toBeNull();
  expect(getComputedStyle(chip as HTMLElement).borderTopWidth).toBe("0px");
  await user.click(screen.getByRole("button", { name: "Open Console" }));
  await screen.findByRole("region", { name: "Running now" });
  expect(fake.named("track")).toContainEqual([
    "track",
    "loop_project_view_opened",
    { view: "console", from: "board" },
  ]);
});

test("CYC-599: Timeline shows runs escalated to In Review with attention state, reason, and Needs attention filter (en-US and zh-CN)", async () => {
  const nowIso = new Date().toISOString();
  const makeEntries = () => [
    {
      entryKind: "run" as const,
      id: "run:CYC-598",
      key: "CYC-598",
      title: "Escalated after 3 review rejects",
      kind: "dev" as const,
      phase: "done",
      state: "done" as const,
      round: 3,
      startedAt: nowIso,
      updatedAt: nowIso,
      prUrl: "https://github.com/clawdot/cycle/pull/485",
      blockedReason: null,
      awaitingReview: true,
      reviewReason: "独立评审拒绝，且已达修复轮数上限（3 轮）：需要人工处理",
      graph: null,
      steps: [],
    },
    {
      entryKind: "run" as const,
      id: "run:CYC-596",
      key: "CYC-596",
      title: "Escalated without detailed reason",
      kind: "dev" as const,
      phase: "done",
      state: "done" as const,
      round: 1,
      startedAt: nowIso,
      updatedAt: nowIso,
      prUrl: "https://github.com/clawdot/cycle/pull/483",
      blockedReason: null,
      awaitingReview: true,
      reviewReason: null,
      graph: null,
      steps: [],
    },
    {
      entryKind: "run" as const,
      id: "run:CYC-597",
      key: "CYC-597",
      title: "Auto-merged ticket",
      kind: "dev" as const,
      phase: "done",
      state: "done" as const,
      round: 1,
      startedAt: nowIso,
      updatedAt: nowIso,
      prUrl: "https://github.com/clawdot/cycle/pull/484",
      blockedReason: null,
      awaitingReview: false,
      reviewReason: null,
      graph: null,
      steps: [],
    },
  ];

  // English (en-US)
  const user = userEvent.setup();
  const fakeEn = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: board },
    loopTimelines: {
      CYC: {
        kind: "ok",
        project: "CYC",
        entries: makeEntries(),
        hasMore: false,
        nextBefore: null,
        knownSessionIds: [],
      },
    },
  });
  await renderApp(fakeEn.bridge);
  await user.click(await screen.findByRole("button", { name: "Timeline" }));
  await screen.findByText("Escalated after 3 review rejects");

  const itemsEn = Array.from(
    document.querySelectorAll<HTMLElement>('[data-slot="loop-timeline-item"]'),
  );
  const escalatedEn = itemsEn.find((el) => el.textContent?.includes("CYC-598"));
  const fallbackEn = itemsEn.find((el) => el.textContent?.includes("CYC-596"));
  const mergedEn = itemsEn.find((el) => el.textContent?.includes("CYC-597"));
  expect(escalatedEn?.getAttribute("data-state")).toBe("attention");
  expect(
    escalatedEn?.querySelector('[data-slot="loop-timeline-dot"]')?.getAttribute("data-state"),
  ).toBe("attention");
  const escalatedPhaseEn = escalatedEn?.querySelector('[data-slot="loop-timeline-phase"]');
  expect(escalatedPhaseEn?.getAttribute("data-state")).toBe("attention");
  expect(escalatedPhaseEn?.textContent).toBe("Awaiting review");
  expect(escalatedEn?.textContent).toContain(
    "独立评审拒绝，且已达修复轮数上限（3 轮）：需要人工处理",
  );
  expect(fallbackEn?.textContent).toContain("Moved to In Review for human review.");

  expect(mergedEn?.getAttribute("data-state")).toBe("done");
  expect(mergedEn?.querySelector('[data-slot="loop-timeline-phase"]')?.textContent).toBe("Done");

  await user.click(screen.getByRole("button", { name: "Needs attention" }));
  expect(screen.getByText("Escalated after 3 review rejects")).toBeTruthy();
  expect(screen.getByText("Escalated without detailed reason")).toBeTruthy();
  expect(screen.queryByText("Auto-merged ticket")).toBeNull();

  // Chinese (zh-CN)
  cleanup();
  const fakeZh = fakeBridge({
    connected: true,
    preferences: { language: "zh-CN" },
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: board },
    loopTimelines: {
      CYC: {
        kind: "ok",
        project: "CYC",
        entries: makeEntries(),
        hasMore: false,
        nextBefore: null,
        knownSessionIds: [],
      },
    },
  });
  await renderApp(fakeZh.bridge);
  await user.click(await screen.findByRole("button", { name: "时间轴" }));
  await screen.findByText("Escalated after 3 review rejects");

  const itemsZh = Array.from(
    document.querySelectorAll<HTMLElement>('[data-slot="loop-timeline-item"]'),
  );
  const escalatedZh = itemsZh.find((el) => el.textContent?.includes("CYC-598"));
  const fallbackZh = itemsZh.find((el) => el.textContent?.includes("CYC-596"));
  const mergedZh = itemsZh.find((el) => el.textContent?.includes("CYC-597"));
  const escalatedPhaseZh = escalatedZh?.querySelector('[data-slot="loop-timeline-phase"]');
  expect(escalatedPhaseZh?.getAttribute("data-state")).toBe("attention");
  expect(escalatedPhaseZh?.textContent).toBe("待评审");
  expect(fallbackZh?.textContent).toContain("已移入 In Review，等待人工评审。");
  expect(mergedZh?.querySelector('[data-slot="loop-timeline-phase"]')?.textContent).toBe("已完成");

  await user.click(screen.getByRole("button", { name: "需关注" }));
  expect(screen.getByText("Escalated after 3 review rejects")).toBeTruthy();
  expect(screen.getByText("Escalated without detailed reason")).toBeTruthy();
  expect(screen.queryByText("Auto-merged ticket")).toBeNull();
});

test("CYC-648 new ticket entry appears only in Backlog, offers Feature/Bug/Design/Research (no Epic), and preserves input on failure", async () => {
  const epic: LoopTicket = { ...ticket(900, "Backlog"), type: "Epic" };
  const child: LoopTicket = {
    ...ticket(901, "Todo"),
    parent: { identifier: epic.identifier, title: epic.title },
  };
  let failCreate = true;
  const created: unknown[] = [];
  const { user, calls } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ Backlog: [epic], Todo: [child] }) },
    loopCreateTicket: (projectKey, input) => {
      created.push([projectKey, input]);
      if (failCreate) return { kind: "failed", reason: "offline" };
      return { kind: "ok", identifier: "CYC-950" };
    },
  });

  await screen.findByRole("region", { name: "Todo" });
  expect(screen.queryByRole("button", { name: "New ticket" })).toBeNull();

  await switchKanbanView(user, "Epics");
  await screen.findByRole("region", { name: "Epics" });
  expect(screen.queryByRole("button", { name: "New ticket" })).toBeNull();

  await switchKanbanView(user, "Backlog");
  const backlog = await screen.findByRole("region", { name: "Backlog" });
  await user.click(within(backlog).getByRole("button", { name: "New ticket" }));

  const dialog = await screen.findByRole("dialog", { name: "New ticket" });
  const submit = within(dialog).getByRole("button", { name: "Create ticket" });
  expect(submit.hasAttribute("disabled")).toBe(true);

  const typeTrigger = within(dialog).getByRole("combobox", { name: "Type" });
  expect(typeTrigger.textContent).toContain("Feature");
  await user.click(typeTrigger);
  const typeListbox = document.querySelector<HTMLElement>('[data-slot="select-content"]');
  expect(typeListbox).not.toBeNull();
  const options = within(typeListbox as HTMLElement)
    .getAllByRole("option")
    .map((el) => el.textContent);
  expect(options).toEqual(["Feature", "Bug", "Design", "Research"]);
  expect(options).not.toContain("Epic");
  await user.click(within(typeListbox as HTMLElement).getByRole("option", { name: "Bug" }));

  const priorityTrigger = within(dialog).getByRole("combobox", { name: "Priority" });
  await user.click(priorityTrigger);
  await user.click(screen.getByRole("option", { name: "High" }));

  const titleInput = within(dialog).getByRole("textbox", { name: "Title" }) as HTMLInputElement;
  const bodyInput = within(dialog).getByRole("textbox", {
    name: "Description",
  }) as HTMLTextAreaElement;
  await user.type(titleInput, "Fix board crash");
  await user.type(bodyInput, "## Steps\n1. Open board");
  expect(submit.hasAttribute("disabled")).toBe(false);

  await user.click(submit);
  expect(await within(dialog).findByRole("alert")).toBeTruthy();
  expect(within(dialog).getByRole("alert").textContent).toMatch(/could not be reached/);
  expect(titleInput.value).toBe("Fix board crash");
  expect(bodyInput.value).toBe("## Steps\n1. Open board");

  failCreate = false;
  const boardsBefore = calls.filter(([name]) => name === "loopBoard").length;
  await user.click(submit);
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "New ticket" })).toBeNull());
  expect(created).toHaveLength(2);
  const firstInput = (created[0] as [string, Record<string, unknown>])[1];
  const secondInput = (created[1] as [string, Record<string, unknown>])[1];
  expect(typeof firstInput.idempotencyKey).toBe("string");
  expect(firstInput.idempotencyKey).toBe(secondInput.idempotencyKey);
  expect(created).toEqual([
    [
      "CYC",
      {
        title: "Fix board crash",
        body: "## Steps\n1. Open board",
        type: "Bug",
        priority: "high",
        idempotencyKey: firstInput.idempotencyKey,
      },
    ],
    [
      "CYC",
      {
        title: "Fix board crash",
        body: "## Steps\n1. Open board",
        type: "Bug",
        priority: "high",
        idempotencyKey: firstInput.idempotencyKey,
      },
    ],
  ]);
  await waitFor(() =>
    expect(calls.filter(([name]) => name === "loopBoard").length).toBeGreaterThan(boardsBefore),
  );
});

test("CYC-648 edit mode appears only in Backlog drawer, sends expectedUpdatedAt, and updates on save", async () => {
  const backlogItem = ticket(910, "Backlog");
  const todoItem = ticket(911, "Todo");
  const inProgressItem = ticket(912, "In Progress");
  let currentDetail: LoopTicketDetail = detailOf(backlogItem, {
    body: "Original body",
    priority: "medium",
    updatedAt: "2026-12-09T00:00:00.000Z",
  }).ticket;
  const updates: unknown[] = [];

  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: {
      CYC: withTickets({
        Backlog: [backlogItem],
        Todo: [todoItem],
        "In Progress": [inProgressItem],
      }),
    },
    loopTickets: {
      "CYC-911": detailOf(todoItem, { updatedAt: "2026-12-09T00:00:00.000Z" }),
      "CYC-912": detailOf(inProgressItem, { updatedAt: "2026-12-09T00:00:00.000Z" }),
    },
    loopUpdateTicket: (projectKey, identifier, input) => {
      updates.push([projectKey, identifier, input]);
      currentDetail = {
        ...currentDetail,
        title: input.title ?? currentDetail.title,
        body: input.body ?? currentDetail.body,
        priority: input.priority !== undefined ? input.priority : currentDetail.priority,
        updatedAt: "2026-12-09T01:00:00.000Z",
      };
      return { kind: "ok", identifier, updatedAt: "2026-12-09T01:00:00.000Z" };
    },
  });

  await user.click(await screen.findByRole("button", { name: "Ticket 911" }));
  const todoDrawer = await screen.findByRole("complementary", { name: "CYC-911" });
  await within(todoDrawer).findByText("Ticket 911");
  expect(within(todoDrawer).queryByRole("button", { name: /Edit ticket/ })).toBeNull();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("complementary", { name: "CYC-911" })).toBeNull());

  await user.click(await screen.findByRole("button", { name: "Ticket 912" }));
  const doingDrawer = await screen.findByRole("complementary", { name: "CYC-912" });
  await within(doingDrawer).findByText("Ticket 912");
  expect(within(doingDrawer).queryByRole("button", { name: /Edit ticket/ })).toBeNull();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("complementary", { name: "CYC-912" })).toBeNull());

  cleanup();
  const fake = fakeBridge({
    connected: true,
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ Backlog: [backlogItem] }) },
    loopUpdateTicket: (projectKey, identifier, input) => {
      updates.push([projectKey, identifier, input]);
      currentDetail = {
        ...currentDetail,
        title: input.title ?? currentDetail.title,
        body: input.body ?? currentDetail.body,
        priority: input.priority !== undefined ? input.priority : currentDetail.priority,
        updatedAt: "2026-12-09T01:00:00.000Z",
      };
      return { kind: "ok", identifier, updatedAt: "2026-12-09T01:00:00.000Z" };
    },
  });
  fake.bridge.loopTicket = async () => ({ kind: "ok", ticket: currentDetail });
  await renderApp(fake.bridge);
  const u2 = userEvent.setup();
  await u2.click(await screen.findByRole("button", { name: "Kanban" }));
  await switchKanbanView(u2, "Backlog");
  await u2.click(await screen.findByRole("button", { name: "Ticket 910" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-910" });
  await u2.click(await within(drawer).findByRole("button", { name: "Edit ticket CYC-910" }));

  const titleInput = within(drawer).getByRole("textbox", { name: "Title" }) as HTMLInputElement;
  const bodyInput = within(drawer).getByRole("textbox", {
    name: "Description",
  }) as HTMLTextAreaElement;
  const saveButton = within(drawer).getByRole("button", { name: "Save changes" });
  expect(saveButton.hasAttribute("disabled")).toBe(true);
  expect(titleInput.value).toBe("Ticket 910");
  expect(bodyInput.value).toBe("Original body");

  await u2.clear(titleInput);
  await u2.type(titleInput, "Only title changed");
  expect(saveButton.hasAttribute("disabled")).toBe(false);
  await u2.click(saveButton);

  await within(drawer).findByText("Only title changed");
  expect(updates).toEqual([
    [
      "CYC",
      "CYC-910",
      {
        title: "Only title changed",
        expectedUpdatedAt: "2026-12-09T00:00:00.000Z",
      },
    ],
  ]);

  await u2.click(await within(drawer).findByRole("button", { name: "Edit ticket CYC-910" }));
  const titleInput2 = within(drawer).getByRole("textbox", { name: "Title" }) as HTMLInputElement;
  const bodyInput2 = within(drawer).getByRole("textbox", {
    name: "Description",
  }) as HTMLTextAreaElement;
  await u2.clear(titleInput2);
  await u2.type(titleInput2, "Updated Backlog title");
  await u2.clear(bodyInput2);
  await u2.type(bodyInput2, "Updated body with criteria");
  await u2.click(within(drawer).getByRole("combobox", { name: "Priority" }));
  await u2.click(screen.getByRole("option", { name: "Urgent" }));
  await u2.click(within(drawer).getByRole("button", { name: "Save changes" }));

  await within(drawer).findByText("Updated Backlog title");
  await within(drawer).findByText("Updated body with criteria");
  expect(updates[1]).toEqual([
    "CYC",
    "CYC-910",
    {
      title: "Updated Backlog title",
      body: "Updated body with criteria",
      priority: "urgent",
      expectedUpdatedAt: "2026-12-09T01:00:00.000Z",
    },
  ]);
});

test("CYC-661 edit conflict shows remote title and body, preserves draft, blocks plain save, and requires explicit overwrite or discard", async () => {
  const backlogItem = ticket(920, "Backlog");
  let remoteDetail: LoopTicketDetail = detailOf(backlogItem, {
    body: "Before edit",
    priority: "low",
    updatedAt: "2026-12-09T00:00:00.000Z",
  }).ticket;
  const updates: unknown[] = [];
  const fake = fakeBridge({
    connected: true,
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ Backlog: [backlogItem] }) },
    loopUpdateTicket: (projectKey, identifier, input) => {
      updates.push([projectKey, identifier, input]);
      if (input.expectedUpdatedAt !== remoteDetail.updatedAt) {
        return { kind: "failed", reason: "conflict" };
      }
      remoteDetail = {
        ...remoteDetail,
        title: input.title ?? remoteDetail.title,
        body: input.body ?? remoteDetail.body,
        priority: input.priority !== undefined ? input.priority : remoteDetail.priority,
        updatedAt: "2026-12-09T02:00:00.000Z",
      };
      return { kind: "ok", identifier, updatedAt: "2026-12-09T02:00:00.000Z" };
    },
  });
  fake.bridge.loopTicket = async () => ({ kind: "ok", ticket: remoteDetail });
  await renderApp(fake.bridge);
  const user = userEvent.setup();

  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await switchKanbanView(user, "Backlog");
  await user.click(await screen.findByRole("button", { name: "Ticket 920" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-920" });
  await user.click(await within(drawer).findByRole("button", { name: "Edit ticket CYC-920" }));

  const titleInput = within(drawer).getByRole("textbox", { name: "Title" }) as HTMLInputElement;
  const bodyInput = within(drawer).getByRole("textbox", {
    name: "Description",
  }) as HTMLTextAreaElement;
  await user.clear(titleInput);
  await user.type(titleInput, "My unsaved title");
  await user.clear(bodyInput);
  await user.type(bodyInput, "My unsaved acceptance criteria");

  remoteDetail = {
    ...remoteDetail,
    title: "Remote concurrent title",
    body: "Remote concurrent body",
    updatedAt: "2026-12-09T01:00:00.000Z",
  };

  await user.click(within(drawer).getByRole("button", { name: "Save changes" }));

  const conflictAlert = await within(drawer).findByRole("alert");
  expect(conflictAlert.textContent).toMatch(/changed elsewhere/i);
  await within(drawer).findByText("Remote concurrent title");
  await within(drawer).findByText("Remote concurrent body");
  expect(titleInput.value).toBe("My unsaved title");
  expect(bodyInput.value).toBe("My unsaved acceptance criteria");

  expect(within(drawer).queryByRole("button", { name: "Save changes" })).toBeNull();
  await user.click(titleInput);
  await user.keyboard("{Enter}");
  expect(updates).toHaveLength(1);

  const discardBtn = within(drawer).getByRole("button", { name: "Discard my changes" });
  const overwriteBtn = within(drawer).getByRole("button", { name: "Overwrite with mine" });
  expect(discardBtn.hasAttribute("disabled")).toBe(false);
  expect(overwriteBtn.hasAttribute("disabled")).toBe(false);

  await user.click(overwriteBtn);
  await within(drawer).findByText("My unsaved title");
  await within(drawer).findByText("My unsaved acceptance criteria");
  expect(updates).toEqual([
    [
      "CYC",
      "CYC-920",
      {
        title: "My unsaved title",
        body: "My unsaved acceptance criteria",
        expectedUpdatedAt: "2026-12-09T00:00:00.000Z",
      },
    ],
    [
      "CYC",
      "CYC-920",
      {
        title: "My unsaved title",
        body: "My unsaved acceptance criteria",
        expectedUpdatedAt: "2026-12-09T01:00:00.000Z",
      },
    ],
  ]);
});

test("CYC-661 edit conflict discard drops draft and shows remote version without writing", async () => {
  const backlogItem = ticket(922, "Backlog");
  let remoteDetail: LoopTicketDetail = detailOf(backlogItem, {
    body: "Initial body",
    priority: "medium",
    updatedAt: "2026-12-09T00:00:00.000Z",
  }).ticket;
  let failRemoteFetch = true;
  const updates: unknown[] = [];
  const fake = fakeBridge({
    connected: true,
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ Backlog: [backlogItem] }) },
    loopUpdateTicket: (projectKey, identifier, input) => {
      updates.push([projectKey, identifier, input]);
      if (input.expectedUpdatedAt !== remoteDetail.updatedAt) {
        return { kind: "failed", reason: "conflict" };
      }
      return { kind: "ok", identifier, updatedAt: "2026-12-09T02:00:00.000Z" };
    },
  });
  let loadCount = 0;
  fake.bridge.loopTicket = async () => {
    loadCount += 1;
    if (loadCount === 2 && failRemoteFetch) {
      return { kind: "unreachable" };
    }
    return { kind: "ok", ticket: remoteDetail };
  };
  await renderApp(fake.bridge);
  const user = userEvent.setup();

  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await switchKanbanView(user, "Backlog");
  await user.click(await screen.findByRole("button", { name: "Ticket 922" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-922" });
  await user.click(await within(drawer).findByRole("button", { name: "Edit ticket CYC-922" }));

  const titleInput = within(drawer).getByRole("textbox", { name: "Title" }) as HTMLInputElement;
  await user.clear(titleInput);
  await user.type(titleInput, "Draft to discard");

  remoteDetail = {
    ...remoteDetail,
    title: "Remote winning title",
    body: "Remote winning body",
    updatedAt: "2026-12-09T01:00:00.000Z",
  };

  await user.click(within(drawer).getByRole("button", { name: "Save changes" }));
  await within(drawer).findByText(/Could not load the latest version/i);
  const overwriteWhileFailed = within(drawer).getByRole("button", { name: "Overwrite with mine" });
  expect(overwriteWhileFailed.hasAttribute("disabled")).toBe(true);

  failRemoteFetch = false;
  await user.click(within(drawer).getByRole("button", { name: "Read again" }));
  await within(drawer).findByText("Remote winning title");
  await within(drawer).findByText("Remote winning body");
  expect(titleInput.value).toBe("Draft to discard");

  await user.click(within(drawer).getByRole("button", { name: "Discard my changes" }));
  await within(drawer).findByRole("heading", { name: "Remote winning title" });
  await within(drawer).findByText("Remote winning body");
  expect(updates).toHaveLength(1);
});

test("CYC-648 bridge throwing unsupported method maps to unsupported message on create and update", async () => {
  const backlogItem = ticket(921, "Backlog");
  const fake = fakeBridge({
    connected: true,
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ Backlog: [backlogItem] }) },
    loopTickets: {
      "CYC-921": detailOf(backlogItem, { updatedAt: "2026-12-09T00:00:00.000Z" }),
    },
  });
  fake.bridge.loopCreateTicket = async () => {
    throw new Error("No handler registered for 'loopCreateTicket'");
  };
  fake.bridge.loopUpdateTicket = async () => {
    throw new Error("No handler registered for 'loopUpdateTicket'");
  };
  await renderApp(fake.bridge);
  const user = userEvent.setup();

  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await switchKanbanView(user, "Backlog");
  const backlog = await screen.findByRole("region", { name: "Backlog" });
  await user.click(within(backlog).getByRole("button", { name: "New ticket" }));
  const dialog = await screen.findByRole("dialog", { name: "New ticket" });
  await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "Unsupported create");
  await user.click(within(dialog).getByRole("button", { name: "Create ticket" }));
  expect((await within(dialog).findByRole("alert")).textContent).toMatch(/does not support/);
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

  await user.click(await screen.findByRole("button", { name: "Ticket 921" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-921" });
  await user.click(await within(drawer).findByRole("button", { name: "Edit ticket CYC-921" }));
  const titleInput = within(drawer).getByRole("textbox", { name: "Title" });
  await user.clear(titleInput);
  await user.type(titleInput, "Unsupported edit");
  await user.click(within(drawer).getByRole("button", { name: "Save changes" }));
  expect((await within(drawer).findByRole("alert")).textContent).toMatch(/does not support/);
});

test("CYC-655 ticket drawer Agent select lists runnable agents with Follow project settings default and is editable in Backlog and Todo", async () => {
  const backlogItem = ticket(930, "Backlog");
  const todoItem = ticket(931, "Todo");
  const availableAgents = [
    { id: "claude", name: "Claude Code" },
    { id: "codex", name: "Codex" },
  ];
  const calls: unknown[] = [];

  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: {
      CYC: withTickets({
        Backlog: [backlogItem],
        Todo: [todoItem],
      }),
    },
    loopTickets: {
      "CYC-930": detailOf(backlogItem, { agent: null, availableAgents }),
      "CYC-931": detailOf(todoItem, { agent: "claude", availableAgents }),
    },
    loopSetTicketAgent: (projectKey, identifier, agent) => {
      calls.push([projectKey, identifier, agent]);
      return { kind: "ok", identifier, agent };
    },
  });

  await user.click(await screen.findByRole("button", { name: "Ticket 931" }));
  const todoDrawer = await screen.findByRole("complementary", { name: "CYC-931" });
  const todoSelect = await within(todoDrawer).findByRole("combobox", { name: "Agent" });
  expect(todoSelect.textContent).toContain("Claude Code");

  await user.click(todoSelect);
  expect(screen.getByRole("option", { name: "Follow project settings" })).toBeTruthy();
  expect(screen.getByRole("option", { name: "Claude Code" })).toBeTruthy();
  expect(screen.getByRole("option", { name: "Codex" })).toBeTruthy();
  await user.click(screen.getByRole("option", { name: "Follow project settings" }));

  await waitFor(() => expect(todoSelect.textContent).toContain("Follow project settings"));
  expect(calls).toEqual([["CYC", "CYC-931", null]]);

  await user.click(within(todoDrawer).getByRole("button", { name: "Close ticket" }));
  await waitFor(() => expect(screen.queryByRole("complementary", { name: "CYC-931" })).toBeNull());

  await switchKanbanView(user, "Backlog");
  await user.click(await screen.findByRole("button", { name: "Ticket 930" }));
  const backlogDrawer = await screen.findByRole("complementary", { name: "CYC-930" });
  const backlogSelect = await within(backlogDrawer).findByRole("combobox", { name: "Agent" });
  expect(backlogSelect.textContent).toContain("Follow project settings");

  await user.click(backlogSelect);
  await user.click(screen.getByRole("option", { name: "Codex" }));
  await waitFor(() => expect(backlogSelect.textContent).toContain("Codex"));
  expect(calls[1]).toEqual(["CYC", "CYC-930", "codex"]);
});

test("CYC-655 ticket drawer shows Agent read-only outside Backlog and Todo", async () => {
  const inProgressItem = ticket(932, "In Progress");
  const doneItem = ticket(933, "Done");
  const availableAgents = [
    { id: "claude", name: "Claude Code" },
    { id: "codex", name: "Codex" },
  ];

  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: {
      CYC: withTickets({
        "In Progress": [inProgressItem],
        Done: [doneItem],
      }),
    },
    loopTickets: {
      "CYC-932": detailOf(inProgressItem, { agent: "claude", availableAgents }),
      "CYC-933": detailOf(doneItem, { agent: null, availableAgents }),
    },
  });

  await user.click(await screen.findByRole("button", { name: "Ticket 932" }));
  const doingDrawer = await screen.findByRole("complementary", { name: "CYC-932" });
  await within(doingDrawer).findByText("Ticket 932");
  expect(within(doingDrawer).queryByRole("combobox", { name: "Agent" })).toBeNull();
  expect(within(doingDrawer).getByText("Claude Code")).toBeTruthy();

  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("complementary", { name: "CYC-932" })).toBeNull());

  await user.click(await screen.findByRole("button", { name: "Ticket 933" }));
  const doneDrawer = await screen.findByRole("complementary", { name: "CYC-933" });
  await within(doneDrawer).findByText("Ticket 933");
  expect(within(doneDrawer).queryByRole("combobox", { name: "Agent" })).toBeNull();
  expect(within(doneDrawer).getByText("Follow project settings")).toBeTruthy();
});

test("CYC-655 ticket drawer shows localized failure for known reasons, falls back to server text for unknown reasons, and keeps previous Agent selection", async () => {
  const todoItem = ticket(934, "Todo");
  const availableAgents = [
    { id: "claude", name: "Claude Code" },
    { id: "codex", name: "Codex" },
    { id: "agy", name: "Antigravity" },
  ];
  const replies: Array<{
    kind: "failed";
    reason: LoopTicketAgentFailure;
    message?: string;
  }> = [
    {
      kind: "failed",
      reason: "agent_unavailable",
      message: "当前 Loop 无法运行 Agent「Codex」",
    },
    {
      kind: "failed",
      reason: "not_allowed",
      message: "只有在 Backlog 或 Todo 中的工单可以更改 Agent",
    },
    {
      kind: "failed",
      reason: "future_reason" as LoopTicketAgentFailure,
      message: "Custom server reason",
    },
  ];
  let attempt = 0;

  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ Todo: [todoItem] }) },
    loopTickets: {
      "CYC-934": detailOf(todoItem, { agent: "claude", availableAgents }),
    },
    loopSetTicketAgent: () =>
      replies[attempt++] ?? {
        kind: "failed",
        reason: "agent_unavailable",
      },
  });

  await user.click(await screen.findByRole("button", { name: "Ticket 934" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-934" });
  const select = await within(drawer).findByRole("combobox", { name: "Agent" });
  expect(select.textContent).toContain("Claude Code");

  await user.click(select);
  await user.click(screen.getByRole("option", { name: "Codex" }));
  const alert1 = await within(drawer).findByRole("alert");
  expect(alert1.textContent).toContain(
    "This Loop cannot run the selected agent. The previous selection was kept.",
  );
  expect(alert1.textContent).not.toContain("当前 Loop");
  expect(select.textContent).toContain("Claude Code");

  await user.click(select);
  await user.click(screen.getByRole("option", { name: "Antigravity" }));
  await waitFor(() => {
    const alert = within(drawer).getByRole("alert");
    expect(alert.textContent).toContain(
      "Agent can only be changed in Backlog or Todo. Move the ticket back to Backlog first.",
    );
    expect(alert.textContent).not.toContain("只有在 Backlog");
  });
  expect(select.textContent).toContain("Claude Code");

  await user.click(select);
  await user.click(screen.getByRole("option", { name: "Codex" }));
  await waitFor(() => {
    const alert = within(drawer).getByRole("alert");
    expect(alert.textContent).toContain("Custom server reason");
  });
  expect(select.textContent).toContain("Claude Code");
});

test("CYC-654 confirm-and-schedule dialog shows docs, priority, and criteria count from both card and drawer", async () => {
  const doc = {
    id: "doc-1",
    projectKey: "CYC",
    path: "tickets/CYC-940/spec.md",
    createdBy: "alice",
    createdAt: "2026-12-10T00:00:00Z",
    latestVersion: 3,
    linkedBy: "alice",
    linkedAt: "2026-12-10T00:00:00Z",
  };
  const backlogCard: LoopTicket = {
    ...ticket(940, "Backlog"),
    pending: { reason: "Ready to schedule" },
    actions: ["approve"],
    criteriaCount: 2,
    readiness: { ok: true, missing: [] },
    documents: [doc],
  };
  const noDocsCard: LoopTicket = {
    ...ticket(941, "Backlog"),
    pending: { reason: "Small fix" },
    actions: ["approve"],
    criteriaCount: 1,
    readiness: { ok: true, missing: [] },
    documents: [],
  };
  const { user, calls } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ Backlog: [backlogCard, noDocsCard] }) },
    loopTickets: {
      "CYC-940": detailOf(backlogCard, {
        actions: ["approve"],
        acceptance: ["Criterion 1", "Criterion 2"],
        documents: [doc],
        readiness: { ok: true, missing: [] },
      }),
      "CYC-941": detailOf(noDocsCard, {
        actions: ["approve"],
        acceptance: ["Single criterion"],
        documents: [],
        readiness: { ok: true, missing: [] },
      }),
    },
    loopTicketDocuments: (_project, id) =>
      id === "CYC-940" ? { kind: "ok", documents: [doc] } : { kind: "ok", documents: [] },
  });

  await switchKanbanView(user, "Backlog");
  const backlogRegion = await screen.findByRole("region", { name: "Backlog" });

  await user.click(
    within(backlogRegion).getByRole("button", { name: "Confirm and schedule CYC-940" }),
  );
  const cardDialog = await screen.findByRole("alertdialog");
  expect(cardDialog.textContent).toContain("spec.md");
  expect(cardDialog.textContent).toContain("v3");
  expect(cardDialog.textContent).toContain("High");
  expect(cardDialog.textContent).toContain("2 items");
  const cardConfirm = within(cardDialog).getByRole("button", { name: "Confirm and schedule" });
  expect((cardConfirm as HTMLButtonElement).disabled).toBe(false);
  await user.click(cardConfirm);
  await waitFor(() =>
    expect(calls.filter(([name]) => name === "loopAct")).toEqual([
      ["loopAct", "CYC", "CYC-940", "approve", true, undefined, "card"],
    ]),
  );

  await user.click(within(backlogRegion).getByRole("button", { name: "Ticket 941" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-941" });
  await user.click(
    await within(drawer).findByRole("button", { name: "Confirm and schedule CYC-941" }),
  );
  const drawerDialog = await screen.findByRole("alertdialog");
  expect(drawerDialog.textContent).toContain("None (can schedule without documents)");
  expect(drawerDialog.textContent).toContain("1 item");
  const drawerConfirm = within(drawerDialog).getByRole("button", {
    name: "Confirm and schedule",
  });
  expect((drawerConfirm as HTMLButtonElement).disabled).toBe(false);
  await user.click(drawerConfirm);
  await waitFor(() => expect(calls.filter(([name]) => name === "loopAct")).toHaveLength(2));
});

test("CYC-654 confirm-and-schedule dialog disables confirm and explains missing priority or criteria", async () => {
  const missingBoth: LoopTicket = {
    identifier: "CYC-942",
    title: "Ticket 942",
    priority: null,
    column: "Backlog",
    pending: { reason: "Needs work" },
    actions: ["approve"],
    criteriaCount: 0,
    readiness: { ok: false, missing: ["missing_priority", "missing_criteria"] },
    documents: [],
  };
  const missingCriteria: LoopTicket = {
    identifier: "CYC-943",
    title: "Ticket 943",
    priority: "medium",
    column: "Backlog",
    pending: { reason: "Needs criteria" },
    actions: ["approve"],
    criteriaCount: 0,
    readiness: { ok: false, missing: ["missing_criteria"] },
    documents: [],
  };
  const { user, calls } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ Backlog: [missingBoth, missingCriteria] }) },
    loopTickets: {
      "CYC-942": detailOf(missingBoth, {
        actions: ["approve"],
        acceptance: [],
        readiness: { ok: false, missing: ["missing_priority", "missing_criteria"] },
      }),
      "CYC-943": detailOf(missingCriteria, {
        actions: ["approve"],
        acceptance: [],
        readiness: { ok: false, missing: ["missing_criteria"] },
      }),
    },
  });

  await switchKanbanView(user, "Backlog");
  const backlogRegion = await screen.findByRole("region", { name: "Backlog" });

  await user.click(
    within(backlogRegion).getByRole("button", { name: "Confirm and schedule CYC-942" }),
  );
  const dialog1 = await screen.findByRole("alertdialog");
  expect(dialog1.textContent).toContain("Not set");
  expect(dialog1.textContent).toContain(
    "Cannot schedule yet: set a priority and add at least one acceptance criterion first.",
  );
  const confirm1 = within(dialog1).getByRole("button", {
    name: "Confirm and schedule",
  }) as HTMLButtonElement;
  expect(confirm1.disabled).toBe(true);
  await user.click(within(dialog1).getByRole("button", { name: "Cancel" }));

  await user.click(within(backlogRegion).getByRole("button", { name: "Ticket 943" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-943" });
  await user.click(
    await within(drawer).findByRole("button", { name: "Confirm and schedule CYC-943" }),
  );
  const dialog2 = await screen.findByRole("alertdialog");
  expect(dialog2.textContent).toContain(
    "Cannot schedule yet: add at least one acceptance criterion first.",
  );
  const confirm2 = within(dialog2).getByRole("button", {
    name: "Confirm and schedule",
  }) as HTMLButtonElement;
  expect(confirm2.disabled).toBe(true);
  expect(calls.some(([name]) => name === "loopAct")).toBe(false);
});

test("CYC-654 shows documents-updated-after-scheduling hint on board card and drawer and surfaces pin_failed reason", async () => {
  const updatedDoc = {
    id: "doc-2",
    projectKey: "CYC",
    path: "tickets/CYC-944/design.md",
    createdBy: "alice",
    createdAt: "2026-12-10T00:00:00Z",
    latestVersion: 2,
    linkedBy: "alice",
    linkedAt: "2026-12-10T00:00:00Z",
    pinnedVersion: 1,
    updatedAfterPin: true,
  };
  const pin = {
    projectKey: "CYC",
    ticketKey: "CYC-944",
    documentId: "doc-2",
    path: "tickets/CYC-944/design.md",
    pinnedVersion: 1,
    latestVersion: 2,
    updatedAfterPin: true,
    pinnedBy: "alice",
    pinnedAt: "2026-12-10T01:00:00Z",
  };
  const todoCard: LoopTicket = {
    ...ticket(944, "Todo"),
    docUpdatedAfterPin: true,
    documents: [updatedDoc],
  };
  const failingCard: LoopTicket = {
    ...ticket(945, "Backlog"),
    pending: { reason: "Ready" },
    actions: ["approve"],
    criteriaCount: 1,
    readiness: { ok: true, missing: [] },
    documents: [updatedDoc],
  };
  const { user } = await mountBoard({
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({ Todo: [todoCard], Backlog: [failingCard] }) },
    loopTickets: {
      "CYC-944": detailOf(todoCard, {
        documents: [updatedDoc],
        documentPins: [pin],
        docUpdatedAfterPin: true,
      }),
    },
    loopTicketDocuments: (_project, id) =>
      id === "CYC-944" ? { kind: "ok", documents: [updatedDoc] } : { kind: "ok", documents: [] },
    loopAct: { kind: "failed", reason: "pin_failed", message: "gateway unavailable" },
  });

  const todoRegion = await screen.findByRole("region", { name: "Todo" });
  expect(within(todoRegion).getByText("Documents updated after scheduling")).toBeTruthy();

  await user.click(within(todoRegion).getByRole("button", { name: "Ticket 944" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-944" });
  expect(
    await within(drawer).findByText(
      "One or more linked documents have a newer version than the one pinned when scheduled.",
    ),
  ).toBeTruthy();
  expect(await within(drawer).findByText("Pinned v1")).toBeTruthy();

  await user.keyboard("{Escape}");
  await switchKanbanView(user, "Backlog");
  const backlogRegion = await screen.findByRole("region", { name: "Backlog" });
  await user.click(
    within(backlogRegion).getByRole("button", { name: "Confirm and schedule CYC-945" }),
  );
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: "Confirm and schedule" }));
  expect(
    await within(dialog).findByText(/failed to pin document versions.*gateway unavailable/i),
  ).toBeTruthy();
});

test("CYC-654 fresh ticket detail docUpdatedAfterPin=false overrides stale board summary, and zh-CN copy matches", async () => {
  const staleTodoCard: LoopTicket = {
    ...ticket(946, "Todo"),
    docUpdatedAfterPin: true,
  };
  const missingPriorityCard: LoopTicket = {
    identifier: "CYC-947",
    title: "Ticket 947",
    priority: null,
    column: "Backlog",
    pending: { reason: "Needs priority" },
    actions: ["approve"],
    criteriaCount: 2,
    readiness: { ok: false, missing: ["missing_priority"] },
    documents: [],
  };
  const user = userEvent.setup();
  const fake = fakeBridge({
    connected: true,
    preferences: { language: "zh-CN" },
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: withTickets({ Todo: [staleTodoCard], Backlog: [missingPriorityCard] }) },
    loopTickets: {
      "CYC-946": detailOf(staleTodoCard, {
        documents: [],
        documentPins: [],
        docUpdatedAfterPin: false,
      }),
    },
  });
  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "看板" }));

  const todoRegion = await screen.findByRole("region", { name: "Todo" });
  expect(within(todoRegion).getByText("文档排产后有更新")).toBeTruthy();

  await user.click(within(todoRegion).getByRole("button", { name: "Ticket 946" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-946" });
  await within(drawer).findByText("Ticket 946");
  expect(drawer.querySelector('[data-slot="loop-doc-updated-callout"]')).toBeNull();

  await user.keyboard("{Escape}");
  await user.click(await screen.findByRole("radio", { name: /^需求池/ }));
  const backlogRegion = await screen.findByRole("region", { name: "需求池" });
  await user.click(within(backlogRegion).getByRole("button", { name: "确认并排产 CYC-947" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain("暂不能排产：请先设置优先级。");
  expect(
    (within(dialog).getByRole("button", { name: "确认并排产" }) as HTMLButtonElement).disabled,
  ).toBe(true);
});

test("CYC-669: LoopSessionPanel opens without executor connection and answers pending permissions", async () => {
  const nowIso = new Date().toISOString();
  const user = userEvent.setup();
  let answerCall = 0;
  const fake = fakeBridge({
    connected: false,
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({}) },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopTimelines: {
      CYC: {
        kind: "ok",
        project: "CYC",
        entries: [
          {
            entryKind: "run",
            key: "run-669",
            id: "CYC-669",
            title: "View Loop sessions over gateway",
            kind: "dev",
            state: "active",
            phase: "dev",
            round: 1,
            startedAt: nowIso,
            updatedAt: nowIso,
            prUrl: null,
            blockedReason: null,
            graph: null,
            steps: [
              {
                id: "session:dev:sess-remote-669",
                label: "dev",
                role: "dev",
                status: "running",
                sessionId: "sess-remote-669",
                startedAt: null,
                finishedAt: null,
                summary: null,
                error: null,
              },
            ],
          },
        ],
        hasMore: false,
        nextBefore: null,
        knownSessionIds: [],
      },
    },
    loopSession: {
      kind: "ok",
      sessionId: "sess-remote-669",
      state: "waiting",
      entries: [
        { seq: 1, kind: "user", text: "Run the gateway verification suite." },
        { seq: 2, kind: "assistant", text: "Waiting to execute tests on the executor." },
      ],
      truncated: false,
      pendingPermissions: [
        {
          requestId: "perm-1",
          title: "Run shell command",
          tool: "bash",
          command: "bun test ./cloud/gateway/test/loop-sessions.test.ts",
          role: "dev",
        },
        {
          requestId: "perm-2",
          title: "Write release notes",
          tool: "edit",
        },
      ],
    },
    loopAnswerPermission: (_projectKey, sessionId, requestId, decision) => {
      answerCall += 1;
      if (answerCall === 1) {
        return { kind: "ok", sessionId, requestId, decision };
      }
      return {
        kind: "failed",
        reason: "already_answered",
        message: "Answered by another member",
      };
    },
  });

  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Loop" }));
  await openOverviewProject(user, "Cycle");
  await user.click(await screen.findByRole("button", { name: "Timeline" }));
  await screen.findByText("View Loop sessions over gateway");

  await user.click(screen.getByRole("button", { name: "Open Dev session" }));
  const panel = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="loop-session-panel"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });

  expect(await within(panel).findByText("Run the gateway verification suite.")).toBeTruthy();
  expect(within(panel).getByText("Waiting to execute tests on the executor.")).toBeTruthy();
  expect(within(panel).getByText("Run shell command")).toBeTruthy();
  expect(
    within(panel).getByText("bun test ./cloud/gateway/test/loop-sessions.test.ts"),
  ).toBeTruthy();

  const firstCard = within(panel).getByRole("region", { name: "Run shell command" });
  await user.click(within(firstCard).getByRole("button", { name: "Approve" }));
  await waitFor(() =>
    expect(fake.named("loopAnswerPermission")).toContainEqual([
      "loopAnswerPermission",
      "CYC",
      "sess-remote-669",
      "perm-1",
      "approve",
    ]),
  );
  expect(await within(firstCard).findByText("Approved. The session will continue.")).toBeTruthy();
  expect(within(firstCard).queryByRole("button", { name: "Approve" })).toBeNull();
  expect(within(firstCard).queryByRole("button", { name: "Deny" })).toBeNull();
  await waitFor(() => expect(fake.named("loopSession").length).toBeGreaterThanOrEqual(2));

  const secondCard = within(panel).getByRole("region", { name: "Write release notes" });
  await user.click(within(secondCard).getByRole("button", { name: "Deny" }));
  expect(
    await within(secondCard).findByText("This permission was already answered by someone else."),
  ).toBeTruthy();
  expect(within(secondCard).queryByText("Approved. The session will continue.")).toBeNull();
  expect(within(secondCard).queryByRole("button", { name: "Approve" })).toBeNull();
  await waitFor(() => expect(fake.named("loopSession").length).toBeGreaterThanOrEqual(3));
});

test("CYC-669: gateway LoopSessionPanel polls active sessions and keeps transcript on failed refresh", async () => {
  const nowIso = new Date().toISOString();
  const user = userEvent.setup();
  let readCall = 0;
  const fake = fakeBridge({
    connected: false,
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({}) },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopTimelines: {
      CYC: {
        kind: "ok",
        project: "CYC",
        entries: [
          {
            entryKind: "run",
            key: "run-669-poll",
            id: "CYC-669",
            title: "Poll active Loop session",
            kind: "dev",
            state: "active",
            phase: "dev",
            round: 1,
            startedAt: nowIso,
            updatedAt: nowIso,
            prUrl: null,
            blockedReason: null,
            graph: null,
            steps: [
              {
                id: "session:dev:sess-poll-669",
                label: "dev",
                role: "dev",
                status: "running",
                sessionId: "sess-poll-669",
                startedAt: null,
                finishedAt: null,
                summary: null,
                error: null,
              },
            ],
          },
        ],
        hasMore: false,
        nextBefore: null,
        knownSessionIds: [],
      },
    },
    loopSession: () => {
      readCall += 1;
      if (readCall === 1) {
        return {
          kind: "ok",
          sessionId: "sess-poll-669",
          state: "active",
          entries: [{ seq: 1, kind: "assistant", text: "Initial active output." }],
          truncated: false,
          pendingPermissions: [],
        };
      }
      if (readCall === 2) {
        return {
          kind: "failed",
          reason: "executor_offline",
          message: "executor reconnecting",
        };
      }
      return {
        kind: "ok",
        sessionId: "sess-poll-669",
        state: "ended",
        entries: [
          { seq: 1, kind: "assistant", text: "Initial active output." },
          { seq: 2, kind: "assistant", text: "Completed after reconnect." },
        ],
        truncated: false,
        pendingPermissions: [],
      };
    },
  });

  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Loop" }));
  await openOverviewProject(user, "Cycle");
  await user.click(await screen.findByRole("button", { name: "Timeline" }));
  await screen.findByText("Poll active Loop session");

  await user.click(screen.getByRole("button", { name: "Open Dev session" }));
  const panel = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="loop-session-panel"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });

  expect(await within(panel).findByText("Initial active output.")).toBeTruthy();

  await waitFor(
    () => {
      expect(within(panel).getByRole("alert").textContent).toContain("executor reconnecting");
    },
    { timeout: 6_000 },
  );
  expect(within(panel).getByText("Initial active output.")).toBeTruthy();

  await user.click(
    within(within(panel).getByRole("alert")).getByRole("button", { name: "Reload session" }),
  );
  expect(await within(panel).findByText("Completed after reconnect.")).toBeTruthy();
  expect(within(panel).queryByRole("alert")).toBeNull();
  const readCalls = fake.named("loopSession");
  expect(readCalls[0]?.[3]).toBeUndefined();
  expect(readCalls[1]?.[3]).toEqual({ background: true });
  expect(readCalls[2]?.[3]).toBeUndefined();
});

test("CYC-669: fast double click on Approve sends only one permission answer request", async () => {
  const nowIso = new Date().toISOString();
  const user = userEvent.setup();
  let answerCall = 0;
  let releaseFirst: (() => void) | undefined;
  const fake = fakeBridge({
    connected: false,
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: withTickets({}) },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopTimelines: {
      CYC: {
        kind: "ok",
        project: "CYC",
        entries: [
          {
            entryKind: "run",
            key: "run-669-dblclick",
            id: "CYC-669",
            title: "Double click guard test",
            kind: "dev",
            state: "active",
            phase: "dev",
            round: 1,
            startedAt: nowIso,
            updatedAt: nowIso,
            prUrl: null,
            blockedReason: null,
            graph: null,
            steps: [
              {
                id: "session:dev:sess-dbl-669",
                label: "dev",
                role: "dev",
                status: "running",
                sessionId: "sess-dbl-669",
                startedAt: null,
                finishedAt: null,
                summary: null,
                error: null,
              },
            ],
          },
        ],
        hasMore: false,
        nextBefore: null,
        knownSessionIds: [],
      },
    },
    loopSession: {
      kind: "ok",
      sessionId: "sess-dbl-669",
      state: "waiting",
      entries: [{ seq: 1, kind: "assistant", text: "Need approval." }],
      truncated: false,
      pendingPermissions: [
        {
          requestId: "perm-dbl",
          title: "Run guarded command",
          tool: "bash",
          command: "bun test",
          role: "dev",
        },
      ],
    },
    loopAnswerPermission: async (_projectKey, sessionId, requestId, decision) => {
      answerCall += 1;
      const callNum = answerCall;
      if (callNum === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        return { kind: "ok", sessionId, requestId, decision };
      }
      return {
        kind: "failed",
        reason: "already_answered",
        message: "Duplicate request",
      };
    },
  });

  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Loop" }));
  await openOverviewProject(user, "Cycle");
  await user.click(await screen.findByRole("button", { name: "Timeline" }));
  await screen.findByText("Double click guard test");

  await user.click(screen.getByRole("button", { name: "Open Dev session" }));
  const panel = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="loop-session-panel"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });

  const card = await within(panel).findByRole("region", { name: "Run guarded command" });
  const approveBtn = within(card).getByRole("button", { name: "Approve" });
  // Dispatch two synchronous clicks before React re-renders the disabled state.
  approveBtn.click();
  approveBtn.click();

  await waitFor(() => expect(releaseFirst).toBeDefined());
  releaseFirst?.();

  expect(await within(card).findByText("Approved. The session will continue.")).toBeTruthy();
  expect(
    within(card).queryByText("This permission was already answered by someone else."),
  ).toBeNull();
  expect(fake.named("loopAnswerPermission")).toHaveLength(1);
});
