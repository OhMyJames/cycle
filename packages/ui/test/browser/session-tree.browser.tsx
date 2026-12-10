import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type {
  LoopBoardAnswer,
  LoopProjectInfo,
  LoopTicket,
  LoopTimelineAnswer,
  SessionSummary,
} from "../../src/api.ts";
import { summary } from "../fake-bridge.ts";
import { mountApp } from "./mount.tsx";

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

const ticket = (identifier: string, title: string, column: string): LoopTicket => ({
  identifier,
  title,
  priority: "medium",
  column,
});

const board: LoopBoardAnswer = {
  kind: "ok",
  stale: false,
  columns: [
    col(1, "Backlog", "backlog", [
      ticket("CYC-101", "Idea in backlog", "Backlog"),
      ticket("CYC-999", "Empty ticket without sessions", "Backlog"),
    ]),
    col(2, "Todo", "unstarted", [ticket("CYC-201", "Queued work", "Todo")]),
    col(3, "In Progress", "started", [ticket("CYC-301", "Active feature", "In Progress")]),
    col(4, "Done", "completed", [ticket("CYC-401", "Shipped fix", "Done")]),
  ],
};

const timeline: LoopTimelineAnswer = {
  kind: "ok",
  project: "CYC",
  entries: [
    {
      entryKind: "run",
      id: "run:CYC-301",
      key: "CYC-301",
      title: "Active feature",
      kind: "dev",
      phase: "dev",
      state: "active",
      round: 1,
      startedAt: "2026-12-10T01:00:00Z",
      updatedAt: "2026-12-10T02:00:00Z",
      prUrl: null,
      blockedReason: null,
      graph: null,
      steps: [
        {
          id: "step-dev",
          label: "Dev",
          role: "dev",
          status: "running",
          sessionId: "loop-301",
          startedAt: "2026-12-10T01:00:00Z",
          finishedAt: null,
          summary: null,
          error: null,
        },
      ],
    },
  ],
  hasMore: false,
  nextBefore: null,
  knownSessionIds: ["loop-301"],
};

const row = (id: string, over: Partial<SessionSummary> = {}): SessionSummary => ({
  ...summary(id),
  title: id,
  cwd: "/work/cycle",
  ...over,
});

const sidebarOf = () => document.querySelector('[data-slot="sidebar"]') as HTMLElement;

test("matched workspace renders session directory with only tickets that have sessions, while unmatched workspace keeps flat list", async () => {
  const sessions: SessionSummary[] = [
    row("pc-1", {
      title: "Project planning",
      origin: { kind: "project_chat", project: "CYC" },
      lastSeq: 10,
    }),
    row("t-backlog", {
      title: "Backlog chat",
      origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-101" },
      lastSeq: 9,
    }),
    row("t-todo", {
      title: "Todo chat",
      origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-201" },
      lastSeq: 8,
    }),
    row("t-prog", {
      title: "Active chat",
      origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-301" },
      lastSeq: 7,
    }),
    row("loop-301", {
      title: "[CYC-301] Dev",
      state: "running",
      origin: { kind: "loop", project: "CYC", run: "CYC-301", role: "dev" },
      lastSeq: 6,
    }),
    row("t-done", {
      title: "Done chat",
      origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-401" },
      lastSeq: 5,
    }),
    row("other-1", { title: "Quick scratch", lastSeq: 4 }),
    row("unmatched-1", { title: "Unmatched chat", cwd: "/work/other", lastSeq: 1 }),
  ];

  const { user } = await mountApp(
    {
      loopProjects: { kind: "ok", projects: [cycle] },
      workspaceRepos: { "/work/cycle": cycle.repo.displayName, "/work/other": null },
      loopBoards: { CYC: board },
      loopTimelines: { CYC: timeline },
    },
    {
      configure: (script) => {
        script.bridge.sessions = async () => sessions;
      },
    },
  );

  const sidebar = sidebarOf();
  await within(sidebar).findByText("Project chat");
  await within(sidebar).findByText("CYC-101");

  expect(within(sidebar).getByRole("option", { name: /Project planning/ })).toBeTruthy();
  expect(within(sidebar).getByRole("button", { name: /^Backlog/ })).toBeTruthy();
  expect(within(sidebar).getByRole("button", { name: /^Todo/ })).toBeTruthy();
  expect(within(sidebar).getByRole("button", { name: /^In progress/ })).toBeTruthy();
  expect(within(sidebar).getByRole("button", { name: /^Done/ })).toBeTruthy();
  expect(within(sidebar).getByRole("button", { name: /^Other/ })).toBeTruthy();

  // Only tickets with sessions or execution records appear.
  expect(within(sidebar).queryByText("CYC-999")).toBeNull();
  expect(within(sidebar).queryByText("Empty ticket without sessions")).toBeNull();

  // Switch to the unmatched workspace: renders the original flat list without directory sections.
  await user.click(within(sidebar).getByRole("button", { name: /Switch workspace/i }));
  await user.click(await screen.findByRole("menuitem", { name: /other/i }));

  await within(sidebar).findByRole("option", { name: /Unmatched chat/ });
  expect(within(sidebar).queryByText("Project chat")).toBeNull();
  expect(within(sidebar).queryByRole("button", { name: /^Other/ })).toBeNull();
});

test("Done group and Execution records default to collapsed, expand on click, and show needs-you and running badges when collapsed", async () => {
  const sessions: SessionSummary[] = [
    row("t-prog", {
      title: "Active chat",
      origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-301" },
      lastSeq: 8,
    }),
    row("loop-301", {
      title: "[CYC-301] Dev",
      state: "running",
      origin: { kind: "loop", project: "CYC", run: "CYC-301", role: "dev" },
      lastSeq: 7,
    }),
    row("t-done-ask", {
      title: "Done needs you",
      state: "requires_action",
      origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-401" },
      lastSeq: 6,
    }),
    row("t-done-run", {
      title: "Done running",
      state: "running",
      origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-401" },
      lastSeq: 5,
    }),
    row("other-ask", { title: "Other ask", state: "requires_action", lastSeq: 4 }),
    row("other-run", { title: "Other run", state: "running", lastSeq: 3 }),
  ];

  const { user, named } = await mountApp(
    {
      loopProjects: { kind: "ok", projects: [cycle] },
      workspaceRepos: { "/work/cycle": cycle.repo.displayName },
      loopBoards: { CYC: board },
      loopTimelines: { CYC: timeline },
    },
    {
      configure: (script) => {
        script.bridge.sessions = async () => sessions;
      },
    },
  );

  const sidebar = sidebarOf();
  const doneBtn = await within(sidebar).findByRole("button", { name: /^Done/ });
  expect(doneBtn.getAttribute("aria-expanded")).toBe("false");
  expect(within(sidebar).queryByRole("option", { name: /Done needs you/ })).toBeNull();
  // Collapsed Done group shows both needs-you and running badges.
  expect(within(doneBtn).getByText("1 needs you")).toBeTruthy();
  expect(within(doneBtn).getByText("1 running")).toBeTruthy();

  // Expanding Done reveals CYC-401 and its sessions, and hides the collapsed badges on Done.
  await user.click(doneBtn);
  expect(doneBtn.getAttribute("aria-expanded")).toBe("true");
  expect(within(doneBtn).queryByText("1 needs you")).toBeNull();
  expect(within(sidebar).getByRole("option", { name: /Done needs you/ })).toBeTruthy();
  expect(within(sidebar).getByRole("option", { name: /Done running/ })).toBeTruthy();

  // Execution records under CYC-301 is collapsed by default and shows its running badge.
  const execBtn = within(sidebar).getByRole("button", { name: /^Execution records/ });
  expect(execBtn.getAttribute("aria-expanded")).toBe("false");
  expect(within(sidebar).queryByRole("option", { name: /\[CYC-301\] Dev/ })).toBeNull();
  expect(within(execBtn).getByText("1 running")).toBeTruthy();

  // Expanding Execution records reveals the Loop session, and clicking it selects it.
  await user.click(execBtn);
  expect(execBtn.getAttribute("aria-expanded")).toBe("true");
  const loopRow = within(sidebar).getByRole("option", { name: /\[CYC-301\] Dev/ });
  await user.click(loopRow);
  await waitFor(() => expect(named("openSession").at(-1)?.[2]).toBe("loop-301"));

  // Collapsing Other shows its needs-you and running badges.
  const otherBtn = within(sidebar).getByRole("button", { name: /^Other/ });
  expect(otherBtn.getAttribute("aria-expanded")).toBe("true");
  await user.click(otherBtn);
  expect(otherBtn.getAttribute("aria-expanded")).toBe("false");
  expect(within(sidebar).queryByRole("option", { name: /Other ask/ })).toBeNull();
  expect(within(otherBtn).getByText("1 needs you")).toBeTruthy();
  expect(within(otherBtn).getByText("1 running")).toBeTruthy();
});

test("Other section preserves original groups and all session actions (pin, rename, delete confirm)", async () => {
  const sessions: SessionSummary[] = [
    row("other-ask", { title: "Ask me", state: "requires_action", lastSeq: 5 }),
    row("other-run", { title: "Running job", state: "running", lastSeq: 4 }),
    row("other-old", { title: "Old chat", lastSeq: 2 }),
  ];

  const { user } = await mountApp(
    {
      loopProjects: { kind: "ok", projects: [cycle] },
      workspaceRepos: { "/work/cycle": cycle.repo.displayName },
      loopBoards: { CYC: board },
      loopTimelines: { CYC: timeline },
    },
    {
      configure: (script) => {
        script.bridge.sessions = async () => sessions;
      },
    },
  );

  const sidebar = sidebarOf();
  await within(sidebar).findByRole("button", { name: /^Other/ });

  const needsGroup = within(sidebar).getByRole("group", { name: "Needs you" });
  const runningGroup = within(sidebar).getByRole("group", { name: "Running" });
  const earlierGroup = within(sidebar).getByRole("group", { name: "Earlier" });
  expect(within(needsGroup).getByRole("option", { name: /Ask me/ })).toBeTruthy();
  expect(within(runningGroup).getByRole("option", { name: /Running job/ })).toBeTruthy();
  expect(within(earlierGroup).getByRole("option", { name: /Old chat/ })).toBeTruthy();

  // Pin Old chat -> moves into Pinned group.
  const oldRow = within(earlierGroup).getByRole("option", { name: /Old chat/ });
  await user.hover(oldRow);
  await user.click(within(oldRow).getByRole("button", { name: "Pin session" }));
  const pinnedGroup = await within(sidebar).findByRole("group", { name: "Pinned" });
  expect(within(pinnedGroup).getByRole("option", { name: /Old chat/ })).toBeTruthy();

  // Open row menu and trigger Delete -> opens confirmation dialog.
  const pinnedRow = within(pinnedGroup).getByRole("option", { name: /Old chat/ });
  await user.hover(pinnedRow);
  await user.click(within(pinnedRow).getByRole("button", { name: "More actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
  expect(await screen.findByRole("alertdialog")).toBeTruthy();
});

test("creating a session at each directory level passes the matching origin", async () => {
  const sessions: SessionSummary[] = [
    row("pc-1", {
      title: "Project planning",
      origin: { kind: "project_chat", project: "CYC" },
      lastSeq: 10,
    }),
    row("t-backlog", {
      title: "Backlog chat",
      origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-101" },
      lastSeq: 9,
    }),
    row("other-1", { title: "Quick scratch", lastSeq: 4 }),
  ];

  const { user, named } = await mountApp(
    {
      loopProjects: { kind: "ok", projects: [cycle] },
      workspaceRepos: { "/work/cycle": cycle.repo.displayName },
      loopBoards: { CYC: board },
      loopTimelines: { CYC: timeline },
    },
    {
      configure: (script) => {
        script.bridge.sessions = async () => sessions;
      },
    },
  );

  const sidebar = sidebarOf();
  await within(sidebar).findByText("Project chat");
  await within(sidebar).findByText("CYC-101");

  const sendBlank = async (text: string) => {
    const input = await screen.findByRole("textbox", { name: /Message/i });
    await user.click(input);
    await user.type(input, text);
    await user.click(screen.getByRole("button", { name: "Send" }));
  };

  // 1. Project chat level -> origin: { kind: "project_chat", project: "CYC" }
  await user.click(within(sidebar).getByRole("button", { name: "New project chat" }));
  await sendBlank("Hello project");
  await waitFor(() => expect(named("createSession")).toHaveLength(1));
  expect(named("createSession")[0]?.[2]).toMatchObject({
    cwd: "/work/cycle",
    origin: { kind: "project_chat", project: "CYC" },
  });

  // 2. Ticket level -> origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-101" }
  await user.click(within(sidebar).getByRole("button", { name: "New session for CYC-101" }));
  await sendBlank("Hello ticket");
  await waitFor(() => expect(named("createSession")).toHaveLength(2));
  expect(named("createSession")[1]?.[2]).toMatchObject({
    cwd: "/work/cycle",
    origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-101" },
  });

  // 3. Other level -> plain session with no origin
  await user.click(within(sidebar).getByRole("button", { name: "New session in Other" }));
  await sendBlank("Hello other");
  await waitFor(() => expect(named("createSession")).toHaveLength(3));
  expect(named("createSession")[2]?.[2]).toMatchObject({ cwd: "/work/cycle" });
  expect(
    (named("createSession")[2]?.[2] as { origin?: unknown } | undefined)?.origin,
  ).toBeUndefined();
});

test("clicking sessions in each directory section tracks session_tree_clicked with fixed target enum only", async () => {
  const sessions: SessionSummary[] = [
    row("pc-1", {
      title: "Project planning",
      origin: { kind: "project_chat", project: "CYC" },
      lastSeq: 10,
    }),
    row("t-prog", {
      title: "Active chat",
      origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-301" },
      lastSeq: 8,
    }),
    row("loop-301", {
      title: "[CYC-301] Dev",
      state: "running",
      origin: { kind: "loop", project: "CYC", run: "CYC-301", role: "dev" },
      lastSeq: 7,
    }),
    row("other-1", { title: "Quick scratch", lastSeq: 4 }),
  ];

  const { user, named } = await mountApp(
    {
      loopProjects: { kind: "ok", projects: [cycle] },
      workspaceRepos: { "/work/cycle": cycle.repo.displayName },
      loopBoards: { CYC: board },
      loopTimelines: { CYC: timeline },
    },
    {
      configure: (script) => {
        script.bridge.sessions = async () => sessions;
      },
    },
  );

  const sidebar = sidebarOf();
  await within(sidebar).findByText("Project chat");

  await user.click(within(sidebar).getByRole("option", { name: /Project planning/ }));
  await user.click(within(sidebar).getByRole("option", { name: /Active chat/ }));
  await user.click(within(sidebar).getByRole("button", { name: /^Execution records/ }));
  await user.click(within(sidebar).getByRole("option", { name: /\[CYC-301\] Dev/ }));
  await user.click(within(sidebar).getByRole("option", { name: /Quick scratch/ }));

  const treeClicks = named("track")
    .filter(([, event]) => event === "session_tree_clicked")
    .map(([, , props]) => props);
  expect(treeClicks).toEqual([
    { target: "project_chat" },
    { target: "ticket_chat" },
    { target: "run_records" },
    { target: "other" },
  ]);
});

test("holds tickets without board metadata until the board answers instead of flashing in Backlog", async () => {
  const sessions: SessionSummary[] = [
    row("t-prog", {
      title: "Active chat",
      origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-301" },
      lastSeq: 8,
    }),
  ];
  let resolveBoard!: (answer: LoopBoardAnswer) => void;
  const pendingBoard = new Promise<LoopBoardAnswer>((resolve) => {
    resolveBoard = resolve;
  });

  await mountApp(
    {
      loopProjects: { kind: "ok", projects: [cycle] },
      workspaceRepos: { "/work/cycle": cycle.repo.displayName },
      loopTimelines: { CYC: { ...timeline, entries: [], knownSessionIds: [] } },
    },
    {
      configure: (script) => {
        script.bridge.sessions = async () => sessions;
        script.bridge.loopBoard = () => pendingBoard;
      },
    },
  );

  const sidebar = sidebarOf();
  await within(sidebar).findByText("Project chat");
  expect(within(sidebar).queryByRole("button", { name: /^Backlog/ })).toBeNull();
  expect(within(sidebar).queryByText("CYC-301")).toBeNull();

  resolveBoard(board);
  await within(sidebar).findByRole("button", { name: /^In progress/ });
  expect(within(sidebar).getByText("CYC-301")).toBeTruthy();
  expect(within(sidebar).getByText("Active feature")).toBeTruthy();
  expect(within(sidebar).queryByRole("button", { name: /^Backlog/ })).toBeNull();
});

test("auto-expands collapsed Done and Execution records when the selected session is inside them", async () => {
  const sessions: SessionSummary[] = [
    row("t-prog", {
      title: "Active chat",
      origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-301" },
      lastSeq: 8,
    }),
    row("loop-301", {
      title: "[CYC-301] Dev",
      state: "running",
      origin: { kind: "loop", project: "CYC", run: "CYC-301", role: "dev" },
      lastSeq: 7,
    }),
    row("t-done", {
      title: "Done chat",
      origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-401" },
      lastSeq: 5,
    }),
  ];

  const { user, store } = await mountApp(
    {
      loopProjects: { kind: "ok", projects: [cycle] },
      workspaceRepos: { "/work/cycle": cycle.repo.displayName },
      loopBoards: { CYC: board },
      loopTimelines: { CYC: timeline },
    },
    {
      configure: (script) => {
        script.bridge.sessions = async () => sessions;
      },
    },
  );

  const sidebar = sidebarOf();
  const doneBtn = await within(sidebar).findByRole("button", { name: /^Done/ });
  expect(doneBtn.getAttribute("aria-expanded")).toBe("false");

  // Selecting a session inside collapsed Done reveals it and marks it selected.
  await store.selectSession("local", "t-done");
  await waitFor(() => expect(doneBtn.getAttribute("aria-expanded")).toBe("true"));
  expect(
    within(sidebar)
      .getByRole("option", { name: /Done chat/ })
      .getAttribute("aria-selected"),
  ).toBe("true");

  // User can still manually collapse Done afterward.
  await user.click(doneBtn);
  expect(doneBtn.getAttribute("aria-expanded")).toBe("false");

  // Selecting a session inside collapsed Execution records reveals it too.
  const execBtn = within(sidebar).getByRole("button", { name: /^Execution records/ });
  expect(execBtn.getAttribute("aria-expanded")).toBe("false");
  await store.selectSession("local", "loop-301");
  await waitFor(() => expect(execBtn.getAttribute("aria-expanded")).toBe("true"));
  expect(
    within(sidebar)
      .getByRole("option", { name: /\[CYC-301\] Dev/ })
      .getAttribute("aria-selected"),
  ).toBe("true");
});

test("reuses the open blank when clicking '+' again with the same origin, and keeps toggles and '+' buttons outside Listbox", async () => {
  const sessions: SessionSummary[] = [
    row("pc-1", {
      title: "Project planning",
      origin: { kind: "project_chat", project: "CYC" },
      lastSeq: 10,
    }),
    row("t-backlog", {
      title: "Backlog chat",
      origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-101" },
      lastSeq: 9,
    }),
    row("other-1", { title: "Quick scratch", lastSeq: 4 }),
  ];

  const { user, store } = await mountApp(
    {
      loopProjects: { kind: "ok", projects: [cycle] },
      workspaceRepos: { "/work/cycle": cycle.repo.displayName },
      loopBoards: { CYC: board },
      loopTimelines: { CYC: timeline },
    },
    {
      configure: (script) => {
        script.bridge.sessions = async () => sessions;
      },
    },
  );

  const sidebar = sidebarOf();
  await within(sidebar).findByText("CYC-101");

  // Toggle and '+' buttons must never live inside a role="listbox".
  const treeControls = sidebar.querySelectorAll(
    '[data-slot="tree-toggle"], [data-kind="tree-action"]',
  );
  expect(treeControls.length).toBeGreaterThan(0);
  for (const control of treeControls) {
    expect(control.closest('[role="listbox"]')).toBeNull();
  }

  // Open blank for CYC-101, edit its folder, then click '+' for CYC-101 again -> preserves edits.
  await user.click(within(sidebar).getByRole("button", { name: "New session for CYC-101" }));
  await waitFor(() =>
    expect(store.getState().blank?.origin).toEqual({
      kind: "ticket_chat",
      project: "CYC",
      ticket: "CYC-101",
    }),
  );
  store.changeBlank({ cwd: "/work/custom-folder" });
  expect(store.getState().blank?.cwd).toBe("/work/custom-folder");

  await user.click(within(sidebar).getByRole("button", { name: "New session for CYC-101" }));
  expect(store.getState().blank?.cwd).toBe("/work/custom-folder");
  expect(store.getState().blank?.origin).toEqual({
    kind: "ticket_chat",
    project: "CYC",
    ticket: "CYC-101",
  });
});
