import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import type {
  LoopBoardAnswer,
  LoopNotice,
  LoopOperatorAction,
  LoopProjectInfo,
  LoopStatsAnswer,
  LoopTicket,
  LoopTicketDetail,
} from "../../src/api.ts";
import { fakeBridge, summary } from "../fake-bridge.ts";
import { openSettings } from "./account-menu.ts";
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
const ticket = (n: number, column: string, extra: Partial<LoopTicket> = {}): LoopTicket => ({
  identifier: `CYC-${n}`,
  title: `Ticket ${n}`,
  priority: "high",
  column,
  ...extra,
});
const col = (id: number, name: string, stateType: string, tickets: LoopTicket[]) => ({
  id,
  name,
  stateType,
  tickets,
  more: false,
});
const boardOf = (
  tickets: {
    backlog?: LoopTicket[];
    doing?: LoopTicket[];
    done?: LoopTicket[];
    canceled?: LoopTicket[];
  } = {},
): LoopBoardAnswer => ({
  kind: "ok",
  stale: false,
  columns: [
    col(1, "Backlog", "backlog", tickets.backlog ?? []),
    col(2, "Todo", "unstarted", []),
    col(3, "In Progress", "started", tickets.doing ?? []),
    col(4, "Done", "completed", tickets.done ?? []),
    ...(tickets.canceled ? [col(5, "Canceled", "canceled", tickets.canceled)] : []),
  ],
});
const notice = (
  kind: LoopNotice["kind"],
  n: number,
  session: LoopNotice["session"] = null,
  text = "",
  at = "2026-11-26T00:00:00.000Z",
): LoopNotice => ({ id: `CYC:${kind}:${n}`, kind, identifier: `CYC-${n}`, text, session, at });
const waiting = (n: number, priority: string, reason: string) =>
  ticket(n, "Backlog", { priority, pending: { reason } });
const detailOf = (base: LoopTicket): { kind: "ok"; ticket: LoopTicketDetail } => {
  const { graph: _graph, ...rest } = base;
  return {
    kind: "ok",
    ticket: { ...rest, actions: [], chat: "none", body: "text", acceptance: ["one"], links: [] },
  };
};
const tracked = (calls: [string, ...unknown[]][]) =>
  calls.filter(([name]) => name === "track").map(([, event, props]) => [event, props]);

type Options = NonNullable<Parameters<typeof fakeBridge>[0]>;
const mountConsole = async (options: Options = {}) => {
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: boardOf() },
    ...options,
  });
  const store = await renderApp(fake.bridge);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Console" }));
  return { ...fake, store, user };
};
const crumbs = () => screen.getByRole("navigation", { name: "Where you are" }).textContent;

test("the sidebar lists Console first, and it opens on the Project's Console with its breadcrumb", async () => {
  await mountConsole();
  const names = Array.from(document.querySelectorAll('[data-slot="project-nav-item"]')).map(
    (b) => b.textContent,
  );
  expect(names).toEqual(["Console", "Kanban", "Timeline", "Documents"]);
  await screen.findByRole("region", { name: "Running now" });
  expect(crumbs()).toBe("Cycle/Console");
  expect(screen.getByRole("button", { name: "Console" }).getAttribute("aria-current")).toBe("page");
});

test("the Overview opens a Project on its Console; switching workspace on Kanban stays on Kanban", async () => {
  const user = userEvent.setup();
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle, docs] },
    loopBoards: { CYC: boardOf(), DOC: boardOf() },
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
    { ...summary("s2"), cwd: "/work/docs", title: "Docs chat", updatedAt: "2020-01-02T00:00:00Z" },
  ];
  await renderApp(fake.bridge);
  await user.click(await screen.findByRole("button", { name: "Loop" }));
  const projects = await screen.findByRole("region", { name: "Projects" });
  await user.click(within(projects).getByRole("button", { name: /\bDocs\b/ }));
  await screen.findByRole("region", { name: "Running now" });
  expect(crumbs()).toBe("Docs/Console");
  await user.click(screen.getByRole("button", { name: "Kanban" }));
  await user.click(screen.getByRole("button", { name: /Switch workspace/ }));
  await user.click(await screen.findByRole("menuitem", { name: /cycle-v1/ }));
  await waitFor(() => expect(crumbs()).toBe("Cycle/Kanban"));
});

test("Needs you lists permission, blocked, stuck, intent_stuck, supervisor, review in order, then the approval queue; operator is only in its own group", async () => {
  await mountConsole({
    loopBoards: { CYC: boardOf({ backlog: [waiting(701, "high", "Reason 701")] }) },
    loopNotices: {
      CYC: {
        kind: "ok",
        notices: [
          notice("operator", 7, null, "Suggest splitting"),
          notice("review", 6),
          notice("supervisor", 5),
          notice("intent_stuck", 4),
          notice("stuck", 3),
          notice("blocked", 2),
          notice("permission", 1),
        ],
      },
    },
  });
  const needs = await screen.findByRole("region", { name: "Needs you" });
  const rows = Array.from(needs.querySelectorAll("li")).map((li) => li.textContent ?? "");
  expect(rows.map((r) => r.match(/CYC-\d+/)?.[0])).toEqual([
    "CYC-1",
    "CYC-2",
    "CYC-3",
    "CYC-4",
    "CYC-5",
    "CYC-6",
    "CYC-701",
  ]);
  expect(within(needs).queryByText("CYC-7")).toBeNull();
  const operator = screen.getByRole("region", { name: "Operator suggestions" });
  expect(within(operator).getByText("CYC-7")).toBeTruthy();
  expect(within(operator).getByText("Suggest splitting")).toBeTruthy();
});

test("sections with nothing in them are not there; Running now says Loop is idle", async () => {
  await mountConsole({ loopNotices: { CYC: { kind: "ok", notices: [] } } });
  await screen.findByRole("region", { name: "Running now" });
  expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Operator suggestions" })).toBeNull();
  expect(screen.getByText("Loop is not working on anything right now.")).toBeTruthy();
});

test("a review notice opens the drawer over the Console, and closing it comes back to the Console", async () => {
  const review = ticket(6, "In Review");
  await mountConsole({
    loopBoards: { CYC: boardOf({ doing: [review] }) },
    loopTickets: { "CYC-6": detailOf(review) },
    loopNotices: { CYC: { kind: "ok", notices: [notice("review", 6)] } },
  });
  const needs = await screen.findByRole("region", { name: "Needs you" });
  const user = userEvent.setup();
  await user.click(within(needs).getByRole("button", { name: /Review/ }));
  await screen.findByRole("complementary", { name: "CYC-6" });
  expect(crumbs()).toBe("Cycle/CYC-6");
  expect(screen.getByRole("region", { name: "Needs you" })).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(crumbs()).toBe("Cycle/Console"));
  expect(screen.getByRole("button", { name: "Console" }).getAttribute("aria-current")).toBe("page");
});

test("a blocked notice whose session is not here falls back to the drawer", async () => {
  const blocked = ticket(2, "Blocked");
  const { user } = await mountConsole({
    loopBoards: { CYC: boardOf({ doing: [blocked] }) },
    loopTickets: { "CYC-2": detailOf(blocked) },
    loopNotices: {
      CYC: { kind: "ok", notices: [notice("blocked", 2, { kind: "dev", id: "s-gone" })] },
    },
  });
  const needs = await screen.findByRole("region", { name: "Needs you" });
  expect(within(needs).getByText("Join session")).toBeTruthy();
  await user.click(within(needs).getByRole("button", { name: /Blocked/ }));
  await screen.findByRole("complementary", { name: "CYC-2" });
});

test("intent_stuck has a Retry write that calls the retry and says how many", async () => {
  const { user, calls } = await mountConsole({
    loopNotices: { CYC: { kind: "ok", notices: [notice("intent_stuck", 4)] } },
    loopRetryIntents: { kind: "ok", retried: 2 },
  });
  await user.click(await screen.findByRole("button", { name: "Retry write for CYC-4" }));
  await waitFor(() => expect(calls.some(([name]) => name === "loopRetryIntents")).toBe(true));
  expect(await screen.findByText("Queued 2 writes to retry.")).toBeTruthy();
});

test("the retry result stays when the retry clears the Notice", async () => {
  let retried = false;
  const loopNotices = {
    get CYC(): { kind: "ok"; notices: LoopNotice[] } {
      return { kind: "ok", notices: retried ? [] : [notice("intent_stuck", 4)] };
    },
  };
  const { user, calls } = await mountConsole({
    loopNotices,
    loopRetryIntents: { kind: "ok", retried: 2 },
  });
  const original = calls.push.bind(calls);
  calls.push = (...items) => {
    if (items.some(([name]) => name === "loopRetryIntents")) retried = true;
    return original(...items);
  };
  await user.click(await screen.findByRole("button", { name: "Retry write for CYC-4" }));
  expect(await screen.findByText("Queued 2 writes to retry.")).toBeTruthy();
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Retry write for CYC-4" })).toBeNull(),
  );
  expect(screen.getByText("Queued 2 writes to retry.")).toBeTruthy();
});

test("the approval queue sorts by priority, confirms before approving and counts the outcome", async () => {
  const { user, calls } = await mountConsole({
    loopBoards: {
      CYC: boardOf({
        backlog: [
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
  const queue = await screen.findByRole("region", { name: "Awaiting approval" });
  const rows = within(queue).getAllByRole("listitem");
  expect(rows).toHaveLength(2);
  expect(rows[0]?.textContent).toContain("CYC-702");
  expect(rows[0]?.textContent).toContain("Reason urgent");
  expect(within(queue).queryByRole("button", { name: "Approve selected" })).toBeNull();
  await user.click(within(queue).getByRole("checkbox", { name: "Select all" }));
  await user.click(within(queue).getByRole("button", { name: "Approve selected" }));
  expect(calls.some(([name]) => name === "loopActMany")).toBe(false);
  // Cancelling writes nothing.
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain("CYC-702 Ticket 702");
  expect(dialog.textContent).toContain("CYC-701 Ticket 701");
  await user.click(within(dialog).getByRole("button", { name: /Cancel/ }));
  expect(calls.some(([name]) => name === "loopActMany")).toBe(false);
  await user.click(within(queue).getByRole("button", { name: "Approve selected" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: "Approve selected",
    }),
  );
  expect(await screen.findByText(/1 succeeded, 1 skipped, 0 failed/)).toBeTruthy();
  expect(calls.filter(([name]) => name === "loopActMany")).toEqual([
    ["loopActMany", "CYC", "approve_many", ["CYC-702", "CYC-701"], true, undefined],
  ]);
});

test("returning from the queue asks nothing and carries the reason; a row opens the drawer; Escape clears", async () => {
  const one = waiting(701, "high", "Reason");
  const { user, calls } = await mountConsole({
    loopBoards: { CYC: boardOf({ backlog: [one, waiting(702, "low", "Other")] }) },
    loopTickets: { "CYC-701": detailOf(one) },
  });
  const queue = await screen.findByRole("region", { name: "Awaiting approval" });
  await user.click(within(queue).getByRole("checkbox", { name: "Select CYC-701" }));
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(within(queue).queryByRole("button", { name: "Return selected" })).toBeNull(),
  );
  await user.click(within(queue).getByRole("checkbox", { name: "Select CYC-701" }));
  await user.type(within(queue).getByRole("textbox"), "not now");
  await user.click(within(queue).getByRole("button", { name: "Return selected" }));
  await waitFor(() =>
    expect(calls.filter(([name]) => name === "loopActMany")).toEqual([
      ["loopActMany", "CYC", "return_many", ["CYC-701"], true, "not now"],
    ]),
  );
  await user.click(within(queue).getByRole("button", { name: /CYC-701/ }));
  await screen.findByRole("complementary", { name: "CYC-701" });
});

test("a failed batch says why and keeps the selection", async () => {
  const { user } = await mountConsole({
    loopBoards: { CYC: boardOf({ backlog: [waiting(701, "high", "Reason")] }) },
    loopActMany: { kind: "failed", reason: "no_server" },
  });
  const queue = await screen.findByRole("region", { name: "Awaiting approval" });
  await user.click(within(queue).getByRole("checkbox", { name: "Select CYC-701" }));
  await user.click(within(queue).getByRole("button", { name: "Return selected" }));
  await screen.findAllByRole("alert");
  expect(
    (within(queue).getByRole("checkbox", { name: "Select CYC-701" }) as HTMLInputElement).checked,
  ).toBe(true);
});

test("Running now lists this Project's running tickets by when the stage began, and follows pushed run state", async () => {
  const a = ticket(11, "In Progress", { phase: { name: "dev", since: "2026-11-28T01:00:00Z" } });
  const b = ticket(12, "In Progress", {
    phase: { name: "qa", since: "2026-11-28T00:00:00Z" },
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
  });
  const idle = ticket(13, "In Progress");
  const { user, emit } = await mountConsole({
    loopBoards: { CYC: boardOf({ doing: [a, b, idle] }) },
    loopTickets: { "CYC-12": detailOf(b) },
    loopRuns: { kind: "ok", running: { CYC: ["CYC-11", "CYC-12"], DOC: ["DOC-1"] } },
  });
  const running = await screen.findByRole("region", { name: "Running now" });
  const ids = () =>
    within(running)
      .getAllByRole("listitem")
      .map((li) => li.textContent?.match(/CYC-\d+/)?.[0]);
  expect(ids()).toEqual(["CYC-12", "CYC-11"]);
  expect(within(running).getByText(/Wire the bridge/)).toBeTruthy();
  expect(within(running).queryByText(/DOC-1/)).toBeNull();
  act(() => emit({ type: "loop-runs", runs: { kind: "ok", running: { CYC: ["CYC-13"] } } }));
  await waitFor(() => expect(ids()).toEqual(["CYC-13"]));
  await user.click(within(running).getByRole("button", { name: /CYC-13/ }));
  await screen.findByRole("complementary", { name: "CYC-13" });
});

test("a notification opens the Console with the ticket's drawer, once", async () => {
  const mine = ticket(21, "In Progress");
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: boardOf({ doing: [mine] }) },
    loopTickets: { "CYC-21": detailOf(mine) },
  });
  await renderApp(fake.bridge);
  const user = userEvent.setup();
  await screen.findByRole("button", { name: "Kanban" });
  await act(() => {
    fake.emit({ type: "open-loop-ticket", projectKey: "CYC", identifier: "CYC-21" });
  });
  await screen.findByRole("complementary", { name: "CYC-21" });
  expect(screen.getByRole("region", { name: "Running now" })).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(crumbs()).toBe("Cycle/Console"));
  await waitFor(() => expect(screen.queryByRole("complementary", { name: "CYC-21" })).toBeNull());
  expect(
    tracked(fake.calls).filter(([event]) => event === "loop_project_view_opened"),
  ).toContainEqual(["loop_project_view_opened", { view: "console", from: "notification" }]);
});

test("a board that cannot be read shows why and a retry, and no empty sections", async () => {
  const { user, calls } = await mountConsole({
    loopBoards: { CYC: { kind: "unreachable" } },
    loopNotices: { CYC: { kind: "ok", notices: [] } },
  });
  await screen.findByText("Could not read the board");
  expect(screen.queryByRole("region", { name: "Running now" })).toBeNull();
  const reads = calls.filter(([name]) => name === "loopBoard").length;
  await user.click(screen.getByRole("button", { name: "Read again" }));
  await waitFor(() =>
    expect(calls.filter(([name]) => name === "loopBoard").length).toBeGreaterThan(reads),
  );
});

test("opening the Console reports the counts once, and a notice press reports where it came from", async () => {
  const { user, calls } = await mountConsole({
    loopBoards: {
      CYC: boardOf({ backlog: [waiting(701, "high", "R")], doing: [ticket(31, "In Progress")] }),
    },
    loopTickets: { "CYC-31": detailOf(ticket(31, "In Progress")) },
    loopRuns: { kind: "ok", running: { CYC: ["CYC-31"] } },
    loopNotices: {
      CYC: { kind: "ok", notices: [notice("stuck", 31), notice("operator", 31, null, "hint")] },
    },
  });
  const needs = await screen.findByRole("region", { name: "Needs you" });
  await waitFor(() =>
    expect(tracked(calls)).toContainEqual([
      "loop_console_shown",
      { needs_you: 1, pending: 1, operator: 1, running: 1 },
    ]),
  );
  await user.click(within(needs).getByRole("button", { name: /No progress/ }));
  expect(tracked(calls)).toContainEqual(["loop_notice_opened", { kind: "stuck", from: "console" }]);
  expect(tracked(calls).filter(([event]) => event === "loop_console_shown")).toHaveLength(1);
});

// The queue's Escape clears its picks only while the Console is shown: over it, Escape is the page's.
test("Escape leaves a page opened over the Console, and the picks stay", async () => {
  const { user } = await mountConsole({
    loopBoards: { CYC: boardOf({ backlog: [waiting(740, "high", "Why")] }) },
  });
  const queue = await screen.findByRole("region", { name: "Awaiting approval" });
  await user.click(within(queue).getByRole("checkbox", { name: "Select CYC-740" }));
  await openSettings(user);
  await screen.findByRole("heading", { name: "General", level: 2 });
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(screen.queryByRole("heading", { name: "General", level: 2 })).toBeNull(),
  );
  expect(
    (
      within(screen.getByRole("region", { name: "Awaiting approval" })).getByRole("checkbox", {
        name: "Select CYC-740",
      }) as HTMLInputElement
    ).checked,
  ).toBe(true);
});

const statsOf = (runs: number): LoopStatsAnswer => ({
  kind: "ok",
  stats: {
    project: "CYC",
    runs,
    delivered: 8,
    autoMerged: 6,
    autonomousCompletionRate: 0.6,
    interventionRate: 0.25,
    reworkRate: 0.1,
    firstPassRate: 0.9,
    durationMs: { median: 90 * 60_000, p90: null },
    reworkByStage: {
      verify: { events: 0, runs: 0 },
      qa: { events: 0, runs: 0 },
      ci: { events: 0, runs: 0 },
      review: { events: 0, runs: 0 },
      other: { events: 0, runs: 0 },
    },
  },
});

test("the Console's top shows the autonomous, intervention and rework rates with delivered runs and median time", async () => {
  await mountConsole({ loopStatsAnswers: { CYC: statsOf(10) } });
  const strip = await screen.findByRole("region", { name: "Run metrics" });
  expect(strip.textContent).toContain("60%");
  expect(strip.textContent).toContain("25%");
  expect(strip.textContent).toContain("10%");
  expect(strip.textContent).toContain("8 of 10 runs delivered");
  expect(strip.textContent).toContain("median 1 h 30 min");
});

test("the metrics strip draws nothing without runs or on an older server", async () => {
  await mountConsole({ loopStatsAnswers: { CYC: statsOf(0) } });
  await screen.findByRole("region", { name: "Running now" });
  expect(screen.queryByRole("region", { name: "Run metrics" })).toBeNull();
  cleanup();
  await mountConsole();
  await screen.findByRole("region", { name: "Running now" });
  expect(screen.queryByRole("region", { name: "Run metrics" })).toBeNull();
});

const fullBoard = (): LoopBoardAnswer => {
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  return {
    kind: "ok",
    stale: false,
    columns: [
      col(1, "Backlog", "backlog", [waiting(801, "high", "Why")]),
      col(2, "Todo", "unstarted", [
        ticket(812, "Todo", { priority: "low" }),
        ticket(811, "Todo", {
          priority: "urgent",
          eligibility: { ok: false, codes: [], summary: "Needs criteria" },
        }),
      ]),
      col(3, "In Progress", "started", [ticket(821, "In Progress")]),
      col(4, "Done", "completed", [
        ticket(831, "Done", { statusSince: at(1) }),
        // Finished two days ago: not today's.
        ticket(832, "Done", { statusSince: at(60 * 48) }),
        // An older server says no time: it cannot be placed in today.
        ticket(833, "Done"),
      ]),
      // A second queue column is not what Loop takes next.
      col(5, "Paused", "unstarted", [ticket(841, "Paused")]),
    ],
  };
};

test("Up next lists the Todo column by priority and Done today only what finished today; both open the ticket", async () => {
  const { user, calls } = await mountConsole({
    loopBoards: { CYC: fullBoard() },
    loopRuns: { kind: "ok", running: { CYC: ["CYC-821"] } },
    loopTickets: { "CYC-811": detailOf(ticket(811, "Todo")) },
  });
  const next = await screen.findByRole("region", { name: "Up next" });
  expect(
    within(next)
      .getAllByRole("listitem")
      .map((li) => li.getAttribute("data-id")),
  ).toEqual(["CYC-811", "CYC-812"]);
  expect(within(next).getByText("Needs criteria")).toBeTruthy();
  const done = screen.getByRole("region", { name: "Done today" });
  expect(
    within(done)
      .getAllByRole("listitem")
      .map((li) => li.getAttribute("data-id")),
  ).toEqual(["CYC-831"]);
  await user.click(within(next).getByRole("button", { name: /Ticket 811/ }));
  expect(await screen.findByRole("complementary", { name: "CYC-811" })).toBeTruthy();
  expect(calls.some(([n, , id]) => n === "loopTicket" && id === "CYC-811")).toBe(true);
  // The row of the ticket that is shown is marked.
  expect(
    next.querySelector('[data-slot="loop-notice"][data-id="CYC-811"]')?.hasAttribute("data-active"),
  ).toBe(true);
});

test("the filter counts each part, shows one part at a time, says so when a part is empty, and reports the choice only", async () => {
  const { user, calls } = await mountConsole({
    loopBoards: { CYC: fullBoard() },
    loopRuns: { kind: "ok", running: { CYC: ["CYC-821"] } },
    loopNotices: { CYC: { kind: "ok", notices: [notice("stuck", 821)] } },
  });
  await screen.findByRole("region", { name: "Up next" });
  const filter = screen.getByRole("radiogroup", { name: "Show" });
  const option = (name: RegExp) => within(filter).getByRole("radio", { name });
  // Needs you counts the Notices and the approval queue together.
  await waitFor(() => expect(option(/Needs you/).textContent).toBe("Needs you2"));
  expect(option(/Running/).textContent).toBe("Running1");
  expect(option(/Up next/).textContent).toBe("Up next2");
  expect(option(/Done today/).textContent).toBe("Done today1");
  await user.click(option(/Up next/));
  expect(screen.getByRole("region", { name: "Up next" })).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Running now" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Done today" })).toBeNull();
  expect(tracked(calls)).toContainEqual(["loop_console_filtered", { filter: "next" }]);
  await user.click(option(/All/));
  expect(screen.getByRole("region", { name: "Needs you" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "Done today" })).toBeTruthy();
  expect(
    tracked(calls)
      .filter(([event]) => event === "loop_console_filtered")
      .map(([, props]) => props),
  ).toEqual([{ filter: "next" }, { filter: "all" }]);
});

test("an empty part is not in the whole list, and says it is empty when it is the one shown", async () => {
  const { user } = await mountConsole();
  await screen.findByRole("region", { name: "Running now" });
  expect(screen.queryByRole("region", { name: "Up next" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Done today" })).toBeNull();
  const filter = screen.getByRole("radiogroup", { name: "Show" });
  await user.click(within(filter).getByRole("radio", { name: /Up next/ }));
  expect(screen.getByText("Nothing is queued in Todo.")).toBeTruthy();
  await user.click(within(filter).getByRole("radio", { name: /Done today/ }));
  expect(screen.getByText("Nothing has been finished today.")).toBeTruthy();
  await user.click(within(filter).getByRole("radio", { name: /Needs you/ }));
  expect(screen.getByText("Nothing needs you right now.")).toBeTruthy();
});

test("in a wide window the picked ticket is docked beside the list with nothing dimmed; in a narrow one it lies over the list", async () => {
  await page.viewport(1440, 900);
  try {
    const { user } = await mountConsole({
      loopBoards: { CYC: fullBoard() },
      loopTickets: { "CYC-811": detailOf(ticket(811, "Todo")) },
    });
    const next = await screen.findByRole("region", { name: "Up next" });
    // Nothing picked: the pane says what it is for.
    expect(screen.getByText("Choose a ticket to see it here.")).toBeTruthy();
    await user.click(within(next).getByRole("button", { name: /Ticket 811/ }));
    const drawer = await screen.findByRole("complementary", { name: "CYC-811" });
    const list = document.querySelector<HTMLElement>(
      '[data-slot="loop-console-list"]',
    ) as HTMLElement;
    const backdrop = document.querySelector<HTMLElement>(
      '[data-slot="loop-drawer-backdrop"]',
    ) as HTMLElement;
    expect(getComputedStyle(backdrop).display).toBe("none");
    await waitFor(() =>
      expect(drawer.getBoundingClientRect().left).toBeGreaterThanOrEqual(
        list.getBoundingClientRect().right - 1,
      ),
    );
    // The list stays usable beside it: another row replaces the ticket shown.
    await user.click(within(next).getByRole("button", { name: /Ticket 812/ }));
    expect(await screen.findByRole("complementary", { name: "CYC-812" })).toBeTruthy();
    await page.viewport(900, 800);
    await waitFor(() =>
      expect(
        getComputedStyle(
          document.querySelector<HTMLElement>('[data-slot="loop-drawer-backdrop"]') as HTMLElement,
        ).display,
      ).not.toBe("none"),
    );
    // The switch plays the drawer's slide-in: it ends over the list.
    await waitFor(() =>
      expect(
        screen.getByRole("complementary", { name: "CYC-812" }).getBoundingClientRect().left,
      ).toBeLessThan(list.getBoundingClientRect().right - 100),
    );
  } finally {
    await page.viewport(1280, 800);
  }
});

const operatorAction = (id: number, n: number, extra: Partial<LoopOperatorAction> = {}) => ({
  id,
  identifier: `CYC-${n}`,
  verb: "restart_run" as const,
  at: new Date().toISOString(),
  summary: `Summary ${id}`,
  reversible: true,
  undoneAt: null,
  ...extra,
});

test("the operator block lists the action record; Undo asks first, cancel sends nothing, confirm undoes it", async () => {
  const first = operatorAction(1, 41);
  const { user, calls, bridge } = await mountConsole({
    loopNotices: { CYC: { kind: "ok", notices: [] } },
    loopOperatorActions: {
      CYC: {
        kind: "ok",
        actions: [first, operatorAction(2, 42, { reversible: false })],
      },
    },
  });
  const region = await screen.findByRole("region", { name: "Operator suggestions" });
  expect(within(region).getByText("CYC-41")).toBeTruthy();
  expect(within(region).getByText("Summary 2")).toBeTruthy();
  expect(within(region).getAllByRole("button", { name: /^Undo/ })).toHaveLength(1);

  await user.click(within(region).getByRole("button", { name: "Undo CYC-41" }));
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: /Cancel/ }));
  expect(calls.some(([name]) => name === "loopUndoOperatorAction")).toBe(false);

  bridge.loopOperatorActions = async () => ({
    kind: "ok",
    actions: [
      { ...first, undoneAt: new Date().toISOString() },
      operatorAction(2, 42, { reversible: false }),
    ],
  });
  await user.click(within(region).getByRole("button", { name: "Undo CYC-41" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Undo" }),
  );
  await waitFor(() =>
    expect(calls.filter(([name]) => name === "loopUndoOperatorAction")).toEqual([
      ["loopUndoOperatorAction", "CYC", 1, "restart_run"],
    ]),
  );
  expect(await screen.findByText("Undone")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Undo CYC-41" })).toBeNull();
  expect(screen.getByText("Undid the operator's action on CYC-41.")).toBeTruthy();
});

test("a failed undo says so in the block; a record row opens the ticket drawer", async () => {
  const t41 = ticket(41, "In Progress");
  const { user } = await mountConsole({
    loopBoards: { CYC: boardOf({ doing: [t41] }) },
    loopNotices: { CYC: { kind: "ok", notices: [] } },
    loopTickets: { "CYC-41": detailOf(t41) },
    loopOperatorActions: { CYC: { kind: "ok", actions: [operatorAction(1, 41)] } },
    loopUndoOperatorAction: { kind: "failed", reason: "conflict" },
  });
  const region = await screen.findByRole("region", { name: "Operator suggestions" });
  await user.click(within(region).getByRole("button", { name: "Undo CYC-41" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Undo" }),
  );
  await waitFor(() =>
    expect(screen.getByRole("alertdialog").textContent).toMatch(/Nothing was changed/),
  );
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: /Cancel/ }));
  await user.click(within(region).getByText("Summary 1"));
  expect(await screen.findByText("text")).toBeTruthy();
});

test("Running rows keep id, title, stage, graph line and arrow apart with long titles (CYC-581)", async () => {
  const long = "A very long ticket title that keeps going well past the width of any row ".repeat(
    3,
  );
  const graph = {
    source: "plan_doc" as const,
    total: 9,
    passed: 3,
    failed: 0,
    blocked: 0,
    running: 1,
    currentNodeId: "n4",
    currentNodeTitle: "Wire the bridge between the daemon and the desktop console view",
  };
  const phase = { name: "dev", since: "2026-11-28T01:00:00Z" };
  const a = ticket(21, "In Progress", { title: long, phase, graph });
  const b = ticket(22, "In Progress", { title: "Short", phase, graph });
  await mountConsole({
    loopBoards: { CYC: boardOf({ doing: [a, b] }) },
    loopRuns: { kind: "ok", running: { CYC: ["CYC-21", "CYC-22"] } },
  });
  const running = await screen.findByRole("region", { name: "Running now" });
  for (const li of within(running).getAllByRole("listitem")) {
    const open = li.querySelector('[data-slot="loop-notice-open"]') as HTMLElement;
    const row = open.getBoundingClientRect();
    const boxes = [...open.children].map((c) => c.getBoundingClientRect());
    // The title keeps most of the row instead of being squeezed out by the stage and graph line.
    expect(boxes[0]?.width ?? 0).toBeGreaterThanOrEqual(row.width * 0.6);
    expect(boxes.length).toBeGreaterThanOrEqual(3);
    for (const [i, box] of boxes.entries()) {
      expect(box.left).toBeGreaterThanOrEqual(row.left - 0.5);
      expect(box.right).toBeLessThanOrEqual(row.right + 0.5);
      const el = open.children[i] as HTMLElement;
      // Content must stay inside its own box, or it draws over the neighbour.
      if (el.dataset.slot !== "loop-notice-body") {
        expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth + 1);
      }
      const next = boxes[i + 1];
      if (next && next.top < box.bottom - 0.5) {
        expect(box.right).toBeLessThanOrEqual(next.left + 0.5);
      }
    }
  }
});

test("blocked row with session lets you view the ticket drawer or put back in Todo (with confirmation); without session omits Join session", async () => {
  const blockedWithSession = ticket(2, "Blocked", { actions: ["to_backlog", "to_todo"] });
  const blockedWithoutSession = ticket(3, "Blocked", { actions: ["to_backlog", "to_todo"] });
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: boardOf({ doing: [blockedWithSession, blockedWithoutSession] }) },
    loopTickets: {
      "CYC-2": detailOf(blockedWithSession),
      "CYC-3": detailOf(blockedWithoutSession),
    },
    loopNotices: {
      CYC: {
        kind: "ok",
        notices: [
          notice("blocked", 2, { kind: "dev", id: "s-dev-2" }, "Worktree missing"),
          notice("blocked", 3, null, "Manual check needed"),
          notice("review", 6),
        ],
      },
    },
  });
  fake.bridge.sessions = async () => [
    { ...summary("s-dev-2"), cwd: "/work", title: "[CYC-2] Dev" },
  ];
  await renderApp(fake.bridge);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Console" }));

  const needs = await screen.findByRole("region", { name: "Needs you" });
  const row2 = needs.querySelector<HTMLElement>('[data-slot="loop-notice"][data-id="CYC-2"]');
  const row3 = needs.querySelector<HTMLElement>('[data-slot="loop-notice"][data-id="CYC-3"]');
  const row6 = needs.querySelector<HTMLElement>('[data-slot="loop-notice"][data-id="CYC-6"]');
  expect(row2).toBeTruthy();
  expect(row3).toBeTruthy();
  expect(row6).toBeTruthy();

  // Join session appears only on the blocked row that has a session.
  expect(within(row2 as HTMLElement).getByText("Join session")).toBeTruthy();
  expect(within(row3 as HTMLElement).queryByText("Join session")).toBeNull();
  // Non-blocked rows do not get the blocked actions menu.
  expect(within(row6 as HTMLElement).queryByRole("button", { name: /Actions for/ })).toBeNull();

  // Even when a live session exists, View ticket opens the drawer instead of joining the session.
  await user.click(within(row2 as HTMLElement).getByRole("button", { name: "Actions for CYC-2" }));
  await user.click(await screen.findByRole("menuitem", { name: "View ticket" }));
  await screen.findByRole("complementary", { name: "CYC-2" });
  expect(fake.named("openSession")).toEqual([]);
  expect(tracked(fake.calls).some(([event]) => event === "loop_session_joined")).toBe(false);

  // Back to Todo confirms first (matching the drawer), then reuses to_todo with console surface.
  await user.click(within(row2 as HTMLElement).getByRole("button", { name: "Actions for CYC-2" }));
  await user.click(await screen.findByRole("menuitem", { name: "Back to Todo" }));
  const confirmTodo = await screen.findByRole("alertdialog");
  expect(confirmTodo.textContent).toContain("CYC-2");
  expect(confirmTodo.textContent).toContain("Ticket 2");
  await user.click(within(confirmTodo).getByRole("button", { name: /Cancel/ }));
  expect(fake.calls.some(([name]) => name === "loopAct")).toBe(false);

  await user.click(within(row2 as HTMLElement).getByRole("button", { name: "Actions for CYC-2" }));
  await user.click(await screen.findByRole("menuitem", { name: "Back to Todo" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Back to Todo" }),
  );
  await waitFor(() =>
    expect(fake.calls.filter(([name]) => name === "loopAct")).toEqual([
      ["loopAct", "CYC", "CYC-2", "to_todo", true, undefined, undefined, { surface: "console" }],
    ]),
  );
  expect(await screen.findByText("Moved CYC-2 back to Todo.")).toBeTruthy();

  // Without a session, clicking the row opens the ticket drawer directly.
  await user.click(within(row3 as HTMLElement).getByRole("button", { name: /Blocked/ }));
  await screen.findByRole("complementary", { name: "CYC-3" });

  // Clicking the row that has a live session still joins that session.
  await user.click(within(row2 as HTMLElement).getByRole("button", { name: /Join session/ }));
  await waitFor(() => expect(fake.named("openSession")[0]?.slice(1)).toEqual(["local", "s-dev-2"]));
  expect(tracked(fake.calls)).toContainEqual(["loop_session_joined", {}]);
});

test("blocked row offers Put back in Todo only when board actions include to_todo (hides for Done, Canceled, In Progress auto, Todo, Backlog, or missing)", async () => {
  const doneTicket = ticket(20, "Done", { actions: [] });
  const canceledTicket = ticket(21, "Canceled", { actions: [] });
  const inProgressAuto = ticket(22, "In Progress", { actions: [] });
  const todoTicket = ticket(23, "Todo", { actions: ["to_backlog"] });
  const backlogTicket = ticket(24, "Backlog", { actions: ["approve"] });
  const { user } = await mountConsole({
    loopBoards: {
      CYC: {
        kind: "ok",
        stale: false,
        columns: [
          col(1, "Backlog", "backlog", [backlogTicket]),
          col(2, "Todo", "unstarted", [todoTicket]),
          col(3, "In Progress", "started", [inProgressAuto]),
          col(4, "Done", "completed", [doneTicket]),
          col(5, "Canceled", "canceled", [canceledTicket]),
        ],
      },
    },
    loopNotices: {
      CYC: {
        kind: "ok",
        notices: [
          notice("blocked", 20, { kind: "dev", id: "s-old" }, "Done externally"),
          notice("blocked", 21, null, "Canceled externally"),
          notice("blocked", 22, null, "In progress with auto"),
          notice("blocked", 23, null, "Already in Todo"),
          notice("blocked", 24, null, "In Backlog"),
          // CYC-25 is absent from the board (e.g. older than the 30-card Done limit).
          notice("blocked", 25, null, "Not on board"),
        ],
      },
    },
  });
  const needs = await screen.findByRole("region", { name: "Needs you" });
  for (const id of ["CYC-20", "CYC-21", "CYC-22", "CYC-23", "CYC-24", "CYC-25"]) {
    const row = needs.querySelector<HTMLElement>(`[data-slot="loop-notice"][data-id="${id}"]`);
    expect(row).toBeTruthy();
    await user.click(within(row as HTMLElement).getByRole("button", { name: `Actions for ${id}` }));
    expect(await screen.findByRole("menuitem", { name: "View ticket" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Dismiss run" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Back to Todo" })).toBeNull();
    await user.keyboard("{Escape}");
  }
});

test("when the board read fails, Console does not offer Back to Todo for blocked notices", async () => {
  await mountConsole({
    loopBoards: { CYC: { kind: "unreachable" } },
    loopNotices: {
      CYC: {
        kind: "ok",
        notices: [notice("blocked", 26, null, "Done while board unreachable")],
      },
    },
  });
  await screen.findByText("Could not read the board");
  expect(screen.queryByRole("button", { name: "Actions for CYC-26" })).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "Back to Todo" })).toBeNull();
});

test("Dismiss run confirms first, uses loopDismissBlockedRun, refreshes notices, and keeps feedback", async () => {
  let dismissed = false;
  const loopNotices = {
    get CYC(): { kind: "ok"; notices: LoopNotice[] } {
      return {
        kind: "ok",
        notices: dismissed
          ? []
          : [notice("blocked", 328, { kind: "dev", id: "s-328" }, "Worktree missing")],
      };
    },
  };
  const { user, calls } = await mountConsole({
    loopBoards: { CYC: boardOf({ done: [ticket(328, "Done", { actions: [] })] }) },
    loopNotices,
    loopDismissBlockedRun: { kind: "ok", cancelled: true, fromPhase: "blocked" },
  });
  const original = calls.push.bind(calls);
  calls.push = (...items) => {
    if (items.some(([name]) => name === "loopDismissBlockedRun")) dismissed = true;
    return original(...items);
  };

  await user.click(await screen.findByRole("button", { name: "Actions for CYC-328" }));
  await user.click(await screen.findByRole("menuitem", { name: "Dismiss run" }));

  // Cancel sends nothing.
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain("CYC-328");
  expect(dialog.textContent).toContain("Worktree missing");
  await user.click(within(dialog).getByRole("button", { name: /Cancel/ }));
  expect(calls.some(([name]) => name === "loopDismissBlockedRun")).toBe(false);

  // Confirm ends the blocked run, removes the notice, and keeps result feedback visible.
  await user.click(screen.getByRole("button", { name: "Actions for CYC-328" }));
  await user.click(await screen.findByRole("menuitem", { name: "Dismiss run" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Dismiss run" }),
  );
  await waitFor(() =>
    expect(calls.filter(([name]) => name === "loopDismissBlockedRun")).toEqual([
      ["loopDismissBlockedRun", "CYC", "CYC-328"],
    ]),
  );
  expect(calls.some(([name]) => name === "loopCancelRun")).toBe(false);
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Actions for CYC-328" })).toBeNull(),
  );
  expect(await screen.findByText("Dismissed the blocked run for CYC-328.")).toBeTruthy();
});

test("Dismiss run and Put back in Todo show failures inline in the dialog without duplicating a background banner", async () => {
  const { user } = await mountConsole({
    loopBoards: {
      CYC: boardOf({ doing: [ticket(44, "Blocked", { actions: ["to_backlog", "to_todo"] })] }),
    },
    loopNotices: {
      CYC: { kind: "ok", notices: [notice("blocked", 44, null, "Stuck on build")] },
    },
    loopAct: { kind: "failed", reason: "not_allowed" },
    loopDismissBlockedRun: { kind: "failed", reason: "no_server" },
  });

  await user.click(await screen.findByRole("button", { name: "Actions for CYC-44" }));
  await user.click(await screen.findByRole("menuitem", { name: "Back to Todo" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Back to Todo" }),
  );
  await waitFor(() =>
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "Nothing was changed: the ticket is no longer where it was. Read the board again.",
    ),
  );
  expect(document.querySelector('[data-slot="loop-board-notice"]')).toBeNull();
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: /Cancel/ }));

  await user.click(screen.getByRole("button", { name: "Actions for CYC-44" }));
  await user.click(await screen.findByRole("menuitem", { name: "Dismiss run" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Dismiss run" }),
  );
  await waitFor(() =>
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "Nothing was changed: the Loop server is not running.",
    ),
  );
  expect(document.querySelector('[data-slot="loop-board-notice"]')).toBeNull();
});

test("Dismiss run distinguishes server not_blocked, busy, unsupported server, unexpected active cancel, older app, and keeps intent_stuck layout scoped", async () => {
  const { user } = await mountConsole({
    loopBoards: {
      CYC: boardOf({
        done: [
          ticket(55, "Done", { actions: [] }),
          ticket(56, "Done", { actions: [] }),
          ticket(57, "Done", { actions: [] }),
          ticket(58, "Done", { actions: [] }),
          ticket(59, "Done", { actions: [] }),
        ],
      }),
    },
    loopNotices: {
      CYC: {
        kind: "ok",
        notices: [
          notice("blocked", 55, null, "Resumed run"),
          notice("blocked", 56, null, "Old server returned unsupported"),
          notice("blocked", 57, null, "Unexpected active cancel"),
          notice("blocked", 58, null, "Old desktop app"),
          notice("blocked", 59, null, "Engine busy"),
          notice("intent_stuck", 60, null, "Write failed"),
        ],
      },
    },
    loopDismissBlockedRun: async (id) => {
      if (id === "CYC-55") return { kind: "ok", cancelled: false, reason: "not_blocked" };
      if (id === "CYC-56") return { kind: "failed", reason: "unsupported" };
      if (id === "CYC-57") return { kind: "ok", cancelled: true };
      if (id === "CYC-59") return { kind: "failed", reason: "busy" };
      throw new Error(
        "This version of Cycle cannot do loopDismissBlockedRun yet. Update Cycle to use it.",
      );
    },
  });

  // Blocked action wrapper carries its own data-kind; intent_stuck wrapper stays unstyled by the blocked rule.
  const needs = await screen.findByRole("region", { name: "Needs you" });
  const blockedAction = needs.querySelector<HTMLElement>(
    '[data-slot="loop-notice"][data-id="CYC-55"] [data-slot="loop-notice-action"]',
  );
  const intentAction = needs.querySelector<HTMLElement>(
    '[data-slot="loop-notice"][data-id="CYC-60"] [data-slot="loop-notice-action"]',
  );
  expect(blockedAction?.dataset.kind).toBe("loop-blocked-action");
  expect(intentAction?.dataset.kind).toBeUndefined();
  expect(getComputedStyle(intentAction as HTMLElement).display).not.toBe("flex");

  // CYC-55: server explicitly returned reason: "not_blocked" (without relying on cached notices).
  await user.click(await screen.findByRole("button", { name: "Actions for CYC-55" }));
  await user.click(await screen.findByRole("menuitem", { name: "Dismiss run" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Dismiss run" }),
  );
  expect(await screen.findByText("The run for CYC-55 is no longer blocked.")).toBeTruthy();

  // CYC-56: older Loop server returned -32601 -> unsupported inline in dialog.
  await user.click(screen.getByRole("button", { name: "Actions for CYC-56" }));
  await user.click(await screen.findByRole("menuitem", { name: "Dismiss run" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Dismiss run" }),
  );
  await waitFor(() =>
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "This Loop server does not support dismissing blocked runs.",
    ),
  );
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: /Cancel/ }));

  // CYC-59: engine busy lock returns busy -> distinct message (not "ticket was changed meanwhile").
  await user.click(screen.getByRole("button", { name: "Actions for CYC-59" }));
  await user.click(await screen.findByRole("menuitem", { name: "Dismiss run" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Dismiss run" }),
  );
  await waitFor(() =>
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "Loop is busy right now. Try again in a moment.",
    ),
  );
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: /Cancel/ }));

  // CYC-57: defensive branch if an older bridge returned cancelled: true without fromPhase: "blocked".
  await user.click(screen.getByRole("button", { name: "Actions for CYC-57" }));
  await user.click(await screen.findByRole("menuitem", { name: "Dismiss run" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Dismiss run" }),
  );
  expect(
    await screen.findByText(
      "This Loop server does not support dismissing blocked runs; an active turn may have been cancelled.",
    ),
  ).toBeTruthy();
  expect(screen.queryByText("Dismissed the blocked run for CYC-57.")).toBeNull();

  // CYC-58: older desktop app rejects the new bridge method -> dialog tells user to update Cycle.
  await user.click(screen.getByRole("button", { name: "Actions for CYC-58" }));
  await user.click(await screen.findByRole("menuitem", { name: "Dismiss run" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Dismiss run" }),
  );
  await waitFor(() =>
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "Update Cycle to dismiss blocked runs.",
    ),
  );
});

test("Notice rows show relative time with full datetime tooltip and hide unparseable times (CYC-587)", async () => {
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60_000 - 10_000).toISOString();
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60_000 - 10_000).toISOString();
  await mountConsole({
    loopNotices: {
      CYC: {
        kind: "ok",
        notices: [
          notice("review", 586, null, "Ready for review", fiveMinutesAgo),
          notice("operator", 587, null, "Check stagnant run", fiveMinutesAgo),
          {
            id: "CYC:operator:project",
            kind: "operator",
            identifier: null,
            text: "Todo is nearly empty",
            session: null,
            at: threeHoursAgo,
          },
          notice("stuck", 588, null, "No heartbeat", "not-a-date"),
        ],
      },
    },
  });
  const needs = await screen.findByRole("region", { name: "Needs you" });
  const openableRow = needs.querySelector<HTMLElement>(
    '[data-slot="loop-notice"][data-id="CYC-586"]',
  );
  expect(openableRow).not.toBeNull();
  const openableAge = openableRow?.querySelector<HTMLTimeElement>(
    'time[data-slot="loop-column-age"]',
  );
  expect(openableAge?.textContent).toBe("5m");
  expect(openableAge?.dateTime).toBe(fiveMinutesAgo);
  expect(openableAge?.title.trim().length).toBeGreaterThan(0);
  // Placed after the action text ("View") and before the chevron icon.
  const openableChildren = Array.from(
    openableRow?.querySelector('[data-slot="loop-notice-open"]')?.children ?? [],
  );
  const goIndex = openableChildren.findIndex(
    (el) => el.getAttribute("data-slot") === "loop-notice-go",
  );
  const ageIndex = openableChildren.findIndex(
    (el) => el.getAttribute("data-slot") === "loop-column-age",
  );
  const chevronIndex = openableChildren.findIndex((el) => el.tagName.toLowerCase() === "svg");
  expect(goIndex).toBeGreaterThan(-1);
  expect(ageIndex).toBe(goIndex + 1);
  expect(chevronIndex).toBe(ageIndex + 1);

  const operator = await screen.findByRole("region", { name: "Operator suggestions" });
  const projectRow = Array.from(
    operator.querySelectorAll<HTMLElement>('[data-slot="loop-notice"]'),
  ).find((el) => !el.hasAttribute("data-id"));
  expect(projectRow).not.toBeUndefined();
  const projectAge = projectRow?.querySelector<HTMLTimeElement>(
    'time[data-slot="loop-column-age"]',
  );
  expect(projectAge?.textContent).toBe("3h");
  expect(projectAge?.dateTime).toBe(threeHoursAgo);
  expect(projectAge?.title.trim().length).toBeGreaterThan(0);
  const projectChildren = Array.from(
    projectRow?.querySelector('[data-slot="loop-notice-open"]')?.children ?? [],
  );
  expect(
    projectChildren.map((el) => el.getAttribute("data-slot") ?? el.tagName.toLowerCase()),
  ).toEqual(["loop-notice-icon", "loop-notice-body", "loop-column-age", "svg"]);

  // Unparseable timestamp renders no time element.
  const badRow = needs.querySelector<HTMLElement>('[data-slot="loop-notice"][data-id="CYC-588"]');
  expect(badRow).not.toBeNull();
  expect(badRow?.querySelector('time[data-slot="loop-column-age"]')).toBeNull();
});

test("Supervisor and Operator notes expand to show full untruncated text and jump to their ticket when linked (CYC-638)", async () => {
  const longSupervisor = `${"Push to branch auto/cyc-611 touched protected path rules and will be escalated by the merge gate for manual review. ".repeat(
    4,
  )}END_SUPERVISOR_MARKER`;
  const longOperator = `${"No new anomalies detected and no actions proposed across the last several rounds of observation. ".repeat(
    4,
  )}END_OPERATOR_MARKER`;
  const t611 = ticket(611, "In Progress");
  const t612 = ticket(612, "In Progress");
  const { user, calls } = await mountConsole({
    loopBoards: { CYC: boardOf({ doing: [t611, t612] }) },
    loopTickets: {
      "CYC-611": detailOf(t611),
      "CYC-612": detailOf(t612),
    },
    loopNotices: {
      CYC: {
        kind: "ok",
        notices: [
          notice("supervisor", 611, null, longSupervisor),
          {
            id: "CYC:supervisor:repo-config",
            kind: "supervisor",
            identifier: null,
            text: "Repository config changed since startup (digest changed since startup)",
            session: null,
            at: "2026-11-26T00:00:00.000Z",
          },
          notice("operator", 612, null, longOperator),
          {
            id: "CYC:operator:project-idle",
            kind: "operator",
            identifier: null,
            text: "No anomalies or proposed actions for this project.",
            session: null,
            at: "2026-11-26T00:00:00.000Z",
          },
        ],
      },
    },
  });

  const needs = await screen.findByRole("region", { name: "Needs you" });
  const supTicketRow = needs.querySelector<HTMLElement>(
    '[data-slot="loop-notice"][data-id="CYC-611"]',
  ) as HTMLElement;
  const supToggle = supTicketRow.querySelector<HTMLButtonElement>(
    'button[data-slot="loop-notice-open"]',
  ) as HTMLButtonElement;
  expect(supToggle.getAttribute("aria-expanded")).toBe("false");
  expect(supTicketRow.querySelector('[data-slot="loop-notice-full"]')).toBeNull();

  await user.click(supToggle);
  expect(supToggle.getAttribute("aria-expanded")).toBe("true");
  expect(screen.queryByRole("complementary", { name: "CYC-611" })).toBeNull();
  const supFull = supTicketRow.querySelector<HTMLElement>(
    '[data-slot="loop-notice-full"]',
  ) as HTMLElement;
  expect(supFull.textContent).toBe(longSupervisor);
  expect(getComputedStyle(supFull).whiteSpace).toBe("pre-wrap");

  await user.click(within(supTicketRow).getByRole("button", { name: "View ticket" }));
  await screen.findByRole("complementary", { name: "CYC-611" });
  expect(calls.some(([name, , id]) => name === "loopTicket" && id === "CYC-611")).toBe(true);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("complementary", { name: "CYC-611" })).toBeNull());

  await user.click(supToggle);
  expect(supToggle.getAttribute("aria-expanded")).toBe("false");
  expect(supTicketRow.querySelector('[data-slot="loop-notice-full"]')).toBeNull();

  const supProjectRow = Array.from(
    needs.querySelectorAll<HTMLElement>('[data-slot="loop-notice"][data-notice="supervisor"]'),
  ).find((el) => !el.hasAttribute("data-id")) as HTMLElement;
  await user.click(
    supProjectRow.querySelector<HTMLButtonElement>(
      'button[data-slot="loop-notice-open"]',
    ) as HTMLButtonElement,
  );
  expect(supProjectRow.querySelector('[data-slot="loop-notice-full"]')?.textContent).toContain(
    "digest changed since startup",
  );
  expect(within(supProjectRow).queryByRole("button", { name: "View ticket" })).toBeNull();

  const operator = screen.getByRole("region", { name: "Operator suggestions" });
  const opTicketRow = operator.querySelector<HTMLElement>(
    '[data-slot="loop-notice"][data-id="CYC-612"]',
  ) as HTMLElement;
  await user.click(
    opTicketRow.querySelector<HTMLButtonElement>(
      'button[data-slot="loop-notice-open"]',
    ) as HTMLButtonElement,
  );
  expect(opTicketRow.querySelector('[data-slot="loop-notice-full"]')?.textContent).toBe(
    longOperator,
  );
  await user.click(within(opTicketRow).getByRole("button", { name: "View ticket" }));
  await screen.findByRole("complementary", { name: "CYC-612" });

  const opProjectRow = Array.from(
    operator.querySelectorAll<HTMLElement>('[data-slot="loop-notice"][data-notice="operator"]'),
  ).find((el) => !el.hasAttribute("data-id")) as HTMLElement;
  await user.click(
    opProjectRow.querySelector<HTMLButtonElement>(
      'button[data-slot="loop-notice-open"]',
    ) as HTMLButtonElement,
  );
  expect(opProjectRow.querySelector('[data-slot="loop-notice-full"]')?.textContent).toContain(
    "No anomalies or proposed actions",
  );
  expect(within(opProjectRow).queryByRole("button", { name: "View ticket" })).toBeNull();
  expect(within(opProjectRow).queryByRole("button", { name: "Join session" })).toBeNull();
});

test("Expanded Supervisor and Operator notes with a joinable session offer Join session (CYC-638)", async () => {
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: boardOf({}) },
    loopNotices: {
      CYC: {
        kind: "ok",
        notices: [
          {
            id: "CYC:operator:with-session",
            kind: "operator",
            identifier: null,
            text: "Operator diagnosed stalled queue.",
            session: { kind: "dev", id: "s-op-1" },
            at: "2026-12-08T01:00:00.000Z",
          },
          {
            id: "CYC:supervisor:with-session",
            kind: "supervisor",
            identifier: null,
            text: "Supervisor inspected repo state.",
            session: { kind: "dev", id: "s-sup-1" },
            at: "2026-12-08T01:00:00.000Z",
          },
        ],
      },
    },
  });
  fake.bridge.sessions = async () => [
    { ...summary("s-op-1"), cwd: "/work", title: "[CYC] Operator" },
    { ...summary("s-sup-1"), cwd: "/work", title: "[CYC] Supervisor" },
  ];
  await renderApp(fake.bridge);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Console" }));

  const operator = await screen.findByRole("region", { name: "Operator suggestions" });
  const opRow = operator.querySelector<HTMLElement>(
    '[data-slot="loop-notice"][data-notice="operator"]',
  ) as HTMLElement;
  await user.click(
    opRow.querySelector<HTMLButtonElement>(
      'button[data-slot="loop-notice-open"]',
    ) as HTMLButtonElement,
  );
  await user.click(within(opRow).getByRole("button", { name: "Join session" }));
  await waitFor(() => expect(fake.named("openSession")[0]?.slice(1)).toEqual(["local", "s-op-1"]));
  expect(tracked(fake.calls)).toContainEqual([
    "loop_notice_opened",
    { kind: "operator", from: "console" },
  ]);
  expect(tracked(fake.calls)).toContainEqual(["loop_session_joined", {}]);
});

test("Ignore confirms and removes only that Supervisor or Operator row without touching ticket/board/run; other notice kinds have no Ignore button (CYC-638)", async () => {
  let activeNotices: LoopNotice[] = [
    notice("review", 601, null, "Review needed"),
    notice("supervisor", 602, null, "Branch touched protected paths"),
    notice("supervisor", 603, null, "Second supervisor note"),
    notice("operator", 604, null, "First operator note"),
    notice("operator", 605, null, "Second operator note"),
  ];
  const loopNotices = {
    get CYC(): { kind: "ok"; notices: LoopNotice[] } {
      return { kind: "ok", notices: activeNotices };
    },
  };
  const { user, calls } = await mountConsole({
    loopNotices,
    loopDismissNotices: (_projectKey, target) => {
      if (Array.isArray(target)) {
        const drop = new Set(target);
        const before = activeNotices.length;
        activeNotices = activeNotices.filter((n) => !drop.has(n.id));
        return { kind: "ok", dismissed: before - activeNotices.length };
      }
      const before = activeNotices.length;
      activeNotices = activeNotices.filter((n) => n.kind !== "operator");
      return { kind: "ok", dismissed: before - activeNotices.length };
    },
  });

  const needs = await screen.findByRole("region", { name: "Needs you" });
  const reviewRow = needs.querySelector<HTMLElement>(
    '[data-slot="loop-notice"][data-id="CYC-601"]',
  ) as HTMLElement;
  expect(within(reviewRow).queryByRole("button", { name: /Ignore/ })).toBeNull();

  await user.click(within(needs).getByRole("button", { name: "Ignore CYC-602" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain("Branch touched protected paths");
  expect(dialog.textContent).toContain("This also applies to other team members.");
  await user.click(within(dialog).getByRole("button", { name: /Cancel/ }));
  expect(calls.some(([name]) => name === "loopDismissNotices")).toBe(false);

  await user.click(within(needs).getByRole("button", { name: "Ignore CYC-602" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Ignore" }),
  );
  await waitFor(() =>
    expect(calls.filter(([name]) => name === "loopDismissNotices")).toEqual([
      ["loopDismissNotices", "CYC", ["CYC:supervisor:602"]],
    ]),
  );
  await waitFor(() =>
    expect(needs.querySelector('[data-slot="loop-notice"][data-id="CYC-602"]')).toBeNull(),
  );
  expect(needs.querySelector('[data-slot="loop-notice"][data-id="CYC-601"]')).not.toBeNull();
  expect(needs.querySelector('[data-slot="loop-notice"][data-id="CYC-603"]')).not.toBeNull();
  expect(calls.some(([name]) => name === "loopAct" || name === "loopCancelRun")).toBe(false);

  const operator = screen.getByRole("region", { name: "Operator suggestions" });
  await user.click(within(operator).getByRole("button", { name: "Ignore CYC-604" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Ignore" }),
  );
  await waitFor(() =>
    expect(operator.querySelector('[data-slot="loop-notice"][data-id="CYC-604"]')).toBeNull(),
  );
  expect(operator.querySelector('[data-slot="loop-notice"][data-id="CYC-605"]')).not.toBeNull();
});

test("Ignore all in Operator suggestions sends displayed ids, leaves late-arriving notes and Needs you untouched (CYC-638)", async () => {
  let activeNotices: LoopNotice[] = [
    notice("supervisor", 620, null, "Keep supervisor note"),
    notice("operator", 621, null, "Operator note 1"),
    {
      id: "CYC:operator:project-2",
      kind: "operator",
      identifier: null,
      text: "Operator note 2",
      session: null,
      at: "2026-11-26T00:00:00.000Z",
    },
  ];
  const loopNotices = {
    get CYC(): { kind: "ok"; notices: LoopNotice[] } {
      return { kind: "ok", notices: activeNotices };
    },
  };
  const { user, calls } = await mountConsole({
    loopNotices,
    loopDismissNotices: (_projectKey, target) => {
      if (Array.isArray(target)) {
        const drop = new Set(target);
        const before = activeNotices.length;
        activeNotices = activeNotices.filter((n) => !drop.has(n.id));
        return { kind: "ok", dismissed: before - activeNotices.length };
      }
      const before = activeNotices.length;
      activeNotices = activeNotices.filter((n) => n.kind !== "operator");
      return { kind: "ok", dismissed: before - activeNotices.length };
    },
  });

  const operator = await screen.findByRole("region", { name: "Operator suggestions" });
  await user.click(within(operator).getByRole("button", { name: "Ignore all" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain("2 operator notes");
  expect(dialog.textContent).toContain("This also applies to other team members.");
  await user.click(within(dialog).getByRole("button", { name: /Cancel/ }));
  expect(calls.some(([name]) => name === "loopDismissNotices")).toBe(false);

  await user.click(within(operator).getByRole("button", { name: "Ignore all" }));
  activeNotices = [
    ...activeNotices,
    {
      id: "CYC:operator:late-3",
      kind: "operator",
      identifier: null,
      text: "Arrived while confirming",
      session: null,
      at: "2026-12-08T09:00:00.000Z",
    },
  ];
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Ignore all" }),
  );
  await waitFor(() =>
    expect(calls.filter(([name]) => name === "loopDismissNotices")).toEqual([
      ["loopDismissNotices", "CYC", ["CYC:operator:621", "CYC:operator:project-2"]],
    ]),
  );
  await waitFor(() =>
    expect(operator.querySelectorAll('[data-slot="loop-notice"]')).toHaveLength(1),
  );
  expect(within(operator).getByText("Arrived while confirming")).toBeTruthy();
  expect(await screen.findByText("Ignored 2 operator notes.")).toBeTruthy();
  const needs = screen.getByRole("region", { name: "Needs you" });
  expect(needs.querySelector('[data-slot="loop-notice"][data-id="CYC-620"]')).not.toBeNull();
});

test("Ignore shows notice-specific failure messages inline in the confirmation dialog (CYC-638)", async () => {
  const { user } = await mountConsole({
    loopNotices: {
      CYC: {
        kind: "ok",
        notices: [
          notice("supervisor", 630, null, "Unsupported server"),
          notice("operator", 631, null, "Unsupported app"),
          notice("supervisor", 632, null, "Forbidden error"),
          notice("supervisor", 633, null, "Offline error"),
          notice("supervisor", 634, null, "Refused error"),
        ],
      },
    },
    loopDismissNotices: async (_projectKey, target) => {
      if (Array.isArray(target) && target[0] === "CYC:supervisor:630")
        return { kind: "failed", reason: "unsupported" };
      if (Array.isArray(target) && target[0] === "CYC:supervisor:632")
        return { kind: "failed", reason: "forbidden" };
      if (Array.isArray(target) && target[0] === "CYC:supervisor:633")
        return { kind: "failed", reason: "offline" };
      if (Array.isArray(target) && target[0] === "CYC:supervisor:634")
        return { kind: "failed", reason: "refused" };
      throw new Error(
        "This version of Cycle cannot do loopDismissNotices yet. Update Cycle to use it.",
      );
    },
  });

  const needs = await screen.findByRole("region", { name: "Needs you" });
  await user.click(within(needs).getByRole("button", { name: "Ignore CYC-630" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Ignore" }),
  );
  await waitFor(() =>
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "This Loop server does not support ignoring notes.",
    ),
  );
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: /Cancel/ }));

  await user.click(within(needs).getByRole("button", { name: "Ignore CYC-632" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Ignore" }),
  );
  await waitFor(() => {
    const text = screen.getByRole("alertdialog").textContent ?? "";
    expect(text).toContain("Could not ignore: you do not have permission for this project.");
    expect(text).not.toContain("itsaplan");
  });
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: /Cancel/ }));

  await user.click(within(needs).getByRole("button", { name: "Ignore CYC-633" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Ignore" }),
  );
  await waitFor(() => {
    const text = screen.getByRole("alertdialog").textContent ?? "";
    expect(text).toContain("Could not ignore: the Loop server could not be reached.");
    expect(text).not.toContain("itsaplan");
  });
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: /Cancel/ }));

  await user.click(within(needs).getByRole("button", { name: "Ignore CYC-634" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Ignore" }),
  );
  await waitFor(() => {
    const text = screen.getByRole("alertdialog").textContent ?? "";
    expect(text).toContain("Could not ignore the note. Try again.");
    expect(text).not.toContain("itsaplan");
  });
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: /Cancel/ }));

  const operator = screen.getByRole("region", { name: "Operator suggestions" });
  await user.click(within(operator).getByRole("button", { name: "Ignore CYC-631" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Ignore" }),
  );
  await waitFor(() =>
    expect(screen.getByRole("alertdialog").textContent).toContain("Update Cycle to ignore notes."),
  );
});

test("Ignore and Ignore all confirmation dialogs explain team-wide effect in zh-CN (CYC-641)", async () => {
  const fake = fakeBridge({
    connected: true,
    preferences: { language: "zh-CN" },
    loopProjects: { kind: "ok", projects: [cycle] },
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopBoards: { CYC: boardOf() },
    loopNotices: {
      CYC: {
        kind: "ok",
        notices: [
          notice("supervisor", 641, null, "保护路径变更"),
          notice("operator", 642, null, "运营建议 1"),
        ],
      },
    },
  });
  await renderApp(fake.bridge);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "控制台" }));

  const needs = await screen.findByRole("region", { name: "需要你处理" });
  await user.click(within(needs).getByRole("button", { name: "忽略 CYC-641" }));
  const singleDialog = await screen.findByRole("alertdialog");
  expect(singleDialog.textContent).toContain("这会对团队里的其他成员同样生效。");
  await user.click(within(singleDialog).getByRole("button", { name: /取消/ }));

  const operator = await screen.findByRole("region", { name: "运营 agent 的建议" });
  await user.click(within(operator).getByRole("button", { name: "全部忽略" }));
  const allDialog = await screen.findByRole("alertdialog");
  expect(allDialog.textContent).toContain("这会对团队里的其他成员同样生效。");
});
