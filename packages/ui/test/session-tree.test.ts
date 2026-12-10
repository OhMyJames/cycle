import { expect, test } from "bun:test";
import type { LoopBoardColumn, LoopTicket, LoopTimelineEntry, SessionSummary } from "../src/api.ts";
import { buildSessionTree, type SessionTreeRun, ticketGroupOf } from "../src/session-tree.ts";
import { PER_WORKSPACE, sessionKey } from "../src/sessions.ts";

const PROJECT = "infra.CYC";
const now = new Date(2026, 10, 18, 12, 0, 0);
const at = (day: number, hour = 9) => new Date(2026, 10, day, hour, 0, 0).toISOString();
const listOptions = { showAll: false, now };

const session = (id: string, over: Partial<SessionSummary> = {}): SessionSummary => ({
  locationId: "local",
  sessionId: id,
  cwd: "/work/cycle",
  archived: false,
  agent: "claude",
  state: "idle",
  lastSeq: 1,
  updatedAt: at(18, 9),
  ...over,
});

const ticket = (identifier: string, title: string, column: string): LoopTicket => ({
  identifier,
  title,
  priority: null,
  column,
});

const col = (
  id: number,
  name: string,
  stateType: string,
  tickets: LoopTicket[],
): LoopBoardColumn => ({
  id,
  name,
  stateType,
  tickets,
  more: false,
});

const sampleColumns: LoopBoardColumn[] = [
  col(1, "Backlog", "backlog", [
    ticket("CYC-1", "Idea in backlog", "Backlog"),
    ticket("CYC-2", "Empty backlog ticket", "Backlog"),
  ]),
  col(2, "Todo", "unstarted", [ticket("CYC-3", "Ready for loop", "Todo")]),
  col(3, "In Progress", "started", [
    ticket("CYC-4", "Active implementation", "In Progress"),
    ticket("CYC-5", "No sessions in progress", "In Progress"),
  ]),
  col(4, "Done", "completed", [ticket("CYC-6", "Shipped feature", "Done")]),
  col(5, "Canceled", "canceled", [ticket("CYC-7", "Dropped idea", "Canceled")]),
];

test("ticketGroupOf maps Loop state types to Backlog, Todo, In progress, and Done, and returns undefined for unknown", () => {
  expect(ticketGroupOf("backlog")).toBe("backlog");
  expect(ticketGroupOf("unstarted")).toBe("todo");
  expect(ticketGroupOf("started")).toBe("in-progress");
  expect(ticketGroupOf("completed")).toBe("done");
  expect(ticketGroupOf("canceled")).toBe("done");
  expect(ticketGroupOf(undefined)).toBeUndefined();
});

test("omits tickets with no sessions and omits empty state groups", () => {
  const tree = buildSessionTree({
    projectKey: PROJECT,
    columns: sampleColumns,
    sessions: [
      session("t1", {
        origin: { kind: "ticket_chat", project: PROJECT, ticket: "CYC-1" },
      }),
    ],
    listOptions,
  });

  expect(tree.ticketGroups.map((g) => g.kind)).toEqual(["backlog"]);
  expect(tree.ticketGroups[0]?.tickets.map((t) => t.identifier)).toEqual(["CYC-1"]);
  expect(tree.ticketGroups[0]?.defaultCollapsed).toBe(false);
});

test("groups tickets by Backlog, Todo, In progress, Done with Done collapsed by default (including canceled)", () => {
  const tree = buildSessionTree({
    projectKey: PROJECT,
    columns: sampleColumns,
    sessions: [
      session("s-done", {
        origin: { kind: "ticket_chat", project: PROJECT, ticket: "CYC-6" },
        updatedAt: at(18, 11),
      }),
      session("s-cancel", {
        origin: { kind: "ticket_chat", project: PROJECT, ticket: "CYC-7" },
        updatedAt: at(18, 10),
      }),
      session("s-prog", {
        origin: { kind: "ticket_chat", project: PROJECT, ticket: "CYC-4" },
      }),
      session("s-todo", {
        origin: { kind: "ticket_chat", project: PROJECT, ticket: "CYC-3" },
      }),
      session("s-back", {
        origin: { kind: "ticket_chat", project: PROJECT, ticket: "CYC-1" },
      }),
    ],
    listOptions,
  });

  expect(tree.ticketGroups.map((g) => [g.kind, g.defaultCollapsed])).toEqual([
    ["backlog", false],
    ["todo", false],
    ["in-progress", false],
    ["done", true],
  ]);
  const done = tree.ticketGroups.find((g) => g.kind === "done");
  expect(done?.tickets.map((t) => t.identifier)).toEqual(["CYC-6", "CYC-7"]);
});

test("separates project chats, ticket chats (multiple per ticket), and collapsed execution records", () => {
  const tree = buildSessionTree({
    projectKey: PROJECT,
    columns: sampleColumns,
    sessions: [
      session("proj-old", {
        origin: { kind: "project_chat", project: PROJECT },
        updatedAt: at(17, 9),
      }),
      session("proj-new", {
        origin: { kind: "project_chat", project: PROJECT },
        updatedAt: at(18, 11),
      }),
      session("t4-main", {
        origin: { kind: "ticket_chat", project: PROJECT, ticket: "CYC-4" },
        updatedAt: at(18, 9),
      }),
      session("t4-extra", {
        origin: { kind: "ticket_chat", project: PROJECT, ticket: "CYC-4" },
        updatedAt: at(18, 10),
      }),
      session("loop-dev", {
        origin: { kind: "loop", project: PROJECT, run: "CYC-4", role: "dev" },
        updatedAt: at(18, 8),
      }),
      session("loop-qa", {
        origin: { kind: "loop", project: PROJECT, run: "CYC-4", role: "qa" },
        updatedAt: at(18, 12),
      }),
    ],
    listOptions,
  });

  expect(tree.projectChats.sessions.map((s) => s.sessionId)).toEqual(["proj-new", "proj-old"]);
  const inProgress = tree.ticketGroups.find((g) => g.kind === "in-progress");
  const cyc4 = inProgress?.tickets[0];
  expect(cyc4?.identifier).toBe("CYC-4");
  expect(cyc4?.title).toBe("Active implementation");
  expect(cyc4?.sessions.map((s) => s.sessionId)).toEqual(["t4-extra", "t4-main"]);
  expect(cyc4?.executionRecords.defaultCollapsed).toBe(true);
  expect(cyc4?.executionRecords.sessions.map((s) => s.sessionId)).toEqual(["loop-qa", "loop-dev"]);
  expect(tree.other.list.order).toEqual([]);
});

test("resolves Loop sessions via run -> ticket and timeline/runs without cross-ticket or cross-project leakage", () => {
  const runs: SessionTreeRun[] = [
    { key: "run-for-cyc3", ticket: "CYC-3", sessionIds: ["legacy-loop-3"] },
  ];
  const timeline: LoopTimelineEntry[] = [
    {
      entryKind: "run",
      id: "run:CYC-4",
      key: "CYC-4",
      title: "Active implementation",
      kind: "dev",
      phase: "dev",
      state: "active",
      round: 1,
      startedAt: at(18, 8),
      updatedAt: at(18, 10),
      prUrl: null,
      blockedReason: null,
      graph: null,
      steps: [
        {
          id: "step-1",
          label: "dev",
          role: "dev",
          status: "running",
          sessionId: "timeline-dev-4",
          startedAt: at(18, 8),
          finishedAt: null,
          summary: null,
          error: null,
        },
      ],
    },
    {
      entryKind: "plan",
      id: "plan:p1",
      planId: "p1",
      phase: "shaping",
      state: "active",
      startedAt: at(18, 7),
      updatedAt: at(18, 9),
      endedAt: null,
      candidateCount: 1,
      stoppedReason: null,
      triageSessionId: "triage-sess",
      items: [
        {
          key: "CYC-1",
          state: "shape",
          round: 1,
          resultKind: null,
          splitCount: 0,
          stoppedReason: null,
          shapeSessionId: "shape-sess-1",
          qaSessionId: null,
        },
      ],
    },
  ];

  // Unresolved Loop sessions (operator runs with run=projectKey, triage runs with run=planId,
  // standalone PR reviews, unknown run keys, or runs from another project) are dropped:
  // they must not leak into any ticket's executionRecords or into the "Other" bucket.
  const tree = buildSessionTree({
    projectKey: PROJECT,
    columns: sampleColumns,
    runs,
    timeline,
    knownLoopSessionIds: new Set([
      "legacy-loop-3",
      "timeline-dev-4",
      "shape-sess-1",
      "triage-sess",
    ]),
    sessions: [
      session("loop-by-run-map", {
        origin: { kind: "loop", project: PROJECT, run: "run-for-cyc3", role: "dev" },
      }),
      session("legacy-loop-3"),
      session("timeline-dev-4"),
      session("shape-sess-1"),
      session("triage-sess", {
        origin: { kind: "loop", project: PROJECT, run: "p1", role: "triage" },
      }),
      session("operator-sess", {
        origin: { kind: "loop", project: PROJECT, run: PROJECT, role: "operator" },
      }),
      session("pr-review-sess", {
        origin: { kind: "loop", project: PROJECT, run: "pr#42", role: "review" },
      }),
      session("unknown-run-sess", {
        origin: { kind: "loop", project: PROJECT, run: "CYC-999", role: "dev" },
      }),
      session("other-project-loop", {
        origin: { kind: "loop", project: "other.PROJ", run: "CYC-4", role: "dev" },
      }),
      session("other-project-ticket", {
        origin: { kind: "ticket_chat", project: "other.PROJ", ticket: "CYC-4" },
      }),
      session("other-project-chat", {
        origin: { kind: "project_chat", project: "other.PROJ" },
      }),
    ],
    listOptions,
  });

  const ticketMap = new Map(
    tree.ticketGroups.flatMap((g) => g.tickets.map((t) => [t.identifier, t] as const)),
  );
  expect(
    ticketMap
      .get("CYC-3")
      ?.executionRecords.sessions.map((s) => s.sessionId)
      .sort(),
  ).toEqual(["legacy-loop-3", "loop-by-run-map"]);
  expect(ticketMap.get("CYC-4")?.executionRecords.sessions.map((s) => s.sessionId)).toEqual([
    "timeline-dev-4",
  ]);
  expect(ticketMap.get("CYC-4")?.sessions).toEqual([]);
  expect(ticketMap.get("CYC-1")?.executionRecords.sessions.map((s) => s.sessionId)).toEqual([
    "shape-sess-1",
  ]);
  expect([...ticketMap.keys()].sort()).toEqual(["CYC-1", "CYC-3", "CYC-4"]);
  expect(tree.projectChats.sessions).toEqual([]);
  // User chat sessions from another project must not be dropped: they land in Other.
  expect(tree.other.list.order.map((s) => s.sessionId).sort()).toEqual([
    "other-project-chat",
    "other-project-ticket",
  ]);
});

test("Other bucket holds non-origin non-Loop sessions and reuses existing sessionList grouping and pagination", () => {
  const pinnedOne = session("pin-old", { updatedAt: at(2) });
  const extra = Array.from({ length: PER_WORKSPACE + 2 }, (_, i) =>
    session(`old-${i}`, { updatedAt: at(1, 1 + (i % 20)), lastSeq: i }),
  );
  const tree = buildSessionTree({
    projectKey: PROJECT,
    columns: sampleColumns,
    sessions: [
      pinnedOne,
      session("ask", { state: "requires_action", updatedAt: at(1) }),
      session("run", { state: "running", updatedAt: at(18, 9) }),
      session("bg", { background: 1, updatedAt: at(3) }),
      session("today-1", { updatedAt: at(18, 10) }),
      session("yest-1", { updatedAt: at(17, 10) }),
      ...extra,
      session("proj", { origin: { kind: "project_chat", project: PROJECT } }),
      session("t1", { origin: { kind: "ticket_chat", project: PROJECT, ticket: "CYC-1" } }),
      session("loop1", { origin: { kind: "loop", project: PROJECT, run: "CYC-1", role: "dev" } }),
    ],
    listOptions: {
      ...listOptions,
      pinned: new Set([sessionKey(pinnedOne)]),
    },
  });

  expect(tree.other.list.groups.map((g) => g.kind)).toEqual([
    "pinned",
    "needs-you",
    "running",
    "today",
    "yesterday",
    "earlier",
  ]);
  expect(tree.other.list.hidden).toBe(4);
  expect(tree.other.counts).toEqual({ needsYou: 1, running: 2 });
});

test("reports needsYou and running counts on every group node, ignoring archived and away sessions", () => {
  const tree = buildSessionTree({
    projectKey: PROJECT,
    columns: sampleColumns,
    sessions: [
      session("proj-ask", {
        origin: { kind: "project_chat", project: PROJECT },
        state: "requires_action",
      }),
      session("proj-run", {
        origin: { kind: "project_chat", project: PROJECT },
        state: "running",
      }),
      session("t4-ask", {
        origin: { kind: "ticket_chat", project: PROJECT, ticket: "CYC-4" },
        state: "requires_action",
      }),
      session("t4-loop-run", {
        origin: { kind: "loop", project: PROJECT, run: "CYC-4", role: "dev" },
        state: "running",
      }),
      session("t4-loop-ask", {
        origin: { kind: "loop", project: PROJECT, run: "CYC-4", role: "qa" },
        state: "requires_action",
      }),
      session("t4-archived", {
        origin: { kind: "ticket_chat", project: PROJECT, ticket: "CYC-4" },
        state: "running",
        archived: true,
      }),
      session("t6-away", {
        locationId: "far",
        origin: { kind: "ticket_chat", project: PROJECT, ticket: "CYC-6" },
        state: "requires_action",
      }),
      session("t6-bg", {
        origin: { kind: "loop", project: PROJECT, run: "CYC-6", role: "dev" },
        background: 2,
      }),
      session("other-ask", { state: "requires_action" }),
    ],
    listOptions: {
      ...listOptions,
      away: new Set(["far"]),
    },
  });

  expect(tree.projectChats.counts).toEqual({ needsYou: 1, running: 1 });

  const inProgress = tree.ticketGroups.find((g) => g.kind === "in-progress");
  expect(inProgress?.counts).toEqual({ needsYou: 2, running: 1 });
  const cyc4 = inProgress?.tickets[0];
  expect(cyc4?.counts).toEqual({ needsYou: 2, running: 1 });
  expect(cyc4?.executionRecords.counts).toEqual({ needsYou: 1, running: 1 });

  const done = tree.ticketGroups.find((g) => g.kind === "done");
  expect(done?.counts).toEqual({ needsYou: 0, running: 1 });
  expect(done?.tickets[0]?.executionRecords.counts).toEqual({ needsYou: 0, running: 1 });

  expect(tree.other.counts).toEqual({ needsYou: 1, running: 0 });
});

test("marks tickets without board metadata as unresolved instead of defaulting to Backlog", () => {
  const tree = buildSessionTree({
    projectKey: PROJECT,
    sessions: [
      session("t-unloaded", {
        origin: { kind: "ticket_chat", project: PROJECT, ticket: "CYC-404" },
      }),
    ],
    listOptions,
  });

  expect(tree.boardPending).toBe(true);
  expect(tree.ticketGroups).toEqual([]);
  expect(tree.unresolvedTickets).toHaveLength(1);
  expect(tree.unresolvedTickets[0]?.identifier).toBe("CYC-404");
  expect(tree.unresolvedTickets[0]?.group).toBeUndefined();
  expect(tree.unresolvedTickets[0]?.unresolved).toBe(true);
  expect(tree.unresolvedTickets[0]?.sessions.map((s) => s.sessionId)).toEqual(["t-unloaded"]);

  // Once the board answers, the ticket resolves into its real group without ever defaulting to Backlog.
  const loaded = buildSessionTree({
    projectKey: PROJECT,
    columns: [col(3, "In Progress", "started", [ticket("CYC-404", "Real title", "In Progress")])],
    sessions: [
      session("t-unloaded", {
        origin: { kind: "ticket_chat", project: PROJECT, ticket: "CYC-404" },
      }),
    ],
    listOptions,
  });

  expect(loaded.boardPending).toBe(false);
  expect(loaded.unresolvedTickets).toEqual([]);
  expect(loaded.ticketGroups.map((g) => g.kind)).toEqual(["in-progress"]);
  expect(loaded.ticketGroups[0]?.tickets[0]?.title).toBe("Real title");
  expect(loaded.ticketGroups[0]?.tickets[0]?.unresolved).toBe(false);
});
