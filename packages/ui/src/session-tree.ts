import type { LoopBoardColumn, LoopTicket, LoopTimelineEntry, SessionSummary } from "./api.ts";
import {
  isLoopSession,
  markOf,
  newest,
  type SessionList,
  type SessionListOptions,
  sessionList,
} from "./sessions.ts";

export type TicketGroupKind = "backlog" | "todo" | "in-progress" | "done";

export const TICKET_GROUP_ORDER: readonly TicketGroupKind[] = [
  "backlog",
  "todo",
  "in-progress",
  "done",
];

export type TreeGroupCounts = {
  needsYou: number;
  running: number;
};

export type ProjectChatsSection = {
  sessions: SessionSummary[];
  counts: TreeGroupCounts;
};

export type ExecutionRecordsGroup = {
  sessions: SessionSummary[];
  defaultCollapsed: true;
  counts: TreeGroupCounts;
};

export type TicketTreeNode = {
  identifier: string;
  title: string;
  stateType: string | undefined;
  group: TicketGroupKind | undefined;
  unresolved: boolean;
  ticket: LoopTicket | undefined;
  sessions: SessionSummary[];
  executionRecords: ExecutionRecordsGroup;
  counts: TreeGroupCounts;
};

export type TicketGroup = {
  kind: TicketGroupKind;
  defaultCollapsed: boolean;
  tickets: TicketTreeNode[];
  counts: TreeGroupCounts;
};

export type OtherSessionsSection = {
  list: SessionList;
  counts: TreeGroupCounts;
};

export type SessionTree = {
  projectKey: string;
  boardPending: boolean;
  projectChats: ProjectChatsSection;
  ticketGroups: TicketGroup[];
  unresolvedTickets: TicketTreeNode[];
  other: OtherSessionsSection;
};

export type SessionTreeRun = {
  key: string;
  ticket?: string | undefined;
  title?: string | undefined;
  state?: "active" | "blocked" | "done" | undefined;
  sessionIds?: readonly string[] | undefined;
};

export type BuildSessionTreeInput = {
  projectKey: string;
  sessions: readonly SessionSummary[];
  columns?: readonly LoopBoardColumn[] | undefined;
  boardPending?: boolean | undefined;
  runs?: readonly SessionTreeRun[] | undefined;
  timeline?: readonly LoopTimelineEntry[] | undefined;
  knownLoopSessionIds?: ReadonlySet<string> | undefined;
  listOptions: SessionListOptions;
};

export const ticketGroupOf = (stateType: string | undefined): TicketGroupKind | undefined => {
  switch (stateType) {
    case "backlog":
      return "backlog";
    case "unstarted":
      return "todo";
    case "started":
      return "in-progress";
    case "completed":
    case "canceled":
      return "done";
    default:
      return undefined;
  }
};

const countSessions = (
  sessions: readonly SessionSummary[],
  away: ReadonlySet<string> | undefined,
): TreeGroupCounts => {
  let needsYou = 0;
  let running = 0;
  for (const session of sessions) {
    const mark = markOf(session, away);
    if (mark === "needs-you") needsYou += 1;
    else if (mark === "running" || mark === "background") running += 1;
  }
  return { needsYou, running };
};

const sumCounts = (items: readonly { counts: TreeGroupCounts }[]): TreeGroupCounts => {
  let needsYou = 0;
  let running = 0;
  for (const item of items) {
    needsYou += item.counts.needsYou;
    running += item.counts.running;
  }
  return { needsYou, running };
};

const before = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const newestOfTicket = (node: TicketTreeNode): SessionSummary | undefined => {
  const firstChat = node.sessions[0];
  const firstExec = node.executionRecords.sessions[0];
  if (firstChat === undefined) return firstExec;
  if (firstExec === undefined) return firstChat;
  return newest(firstChat, firstExec) <= 0 ? firstChat : firstExec;
};

type TicketMeta = {
  title: string;
  stateType: string | undefined;
  ticket: LoopTicket | undefined;
};

export const buildSessionTree = ({
  projectKey,
  sessions,
  columns,
  boardPending,
  runs = [],
  timeline = [],
  knownLoopSessionIds,
  listOptions,
}: BuildSessionTreeInput): SessionTree => {
  const away = listOptions.away;
  const pending = boardPending ?? columns === undefined;

  const ticketMeta = new Map<string, TicketMeta>();
  for (const column of columns ?? []) {
    for (const ticket of column.tickets) {
      if (!ticketMeta.has(ticket.identifier)) {
        ticketMeta.set(ticket.identifier, {
          title: ticket.title,
          stateType: column.stateType,
          ticket,
        });
      }
    }
  }

  const runKeyToTicket = new Map<string, string>();
  const sessionIdToTicket = new Map<string, string>();

  for (const run of runs) {
    const targetTicket = run.ticket ?? run.key;
    runKeyToTicket.set(run.key, targetTicket);
    if (run.sessionIds !== undefined) {
      for (const sid of run.sessionIds) {
        sessionIdToTicket.set(sid, targetTicket);
      }
    }
    if (!ticketMeta.has(targetTicket)) {
      ticketMeta.set(targetTicket, {
        title: run.title ?? "",
        stateType:
          run.state === "done" ? "completed" : run.state !== undefined ? "started" : undefined,
        ticket: undefined,
      });
    }
  }

  for (const entry of timeline) {
    if (entry.entryKind === "run") {
      runKeyToTicket.set(entry.key, entry.key);
      for (const step of entry.steps) {
        if (step.sessionId !== null) sessionIdToTicket.set(step.sessionId, entry.key);
      }
      if (!ticketMeta.has(entry.key)) {
        ticketMeta.set(entry.key, {
          title: entry.title,
          stateType: entry.state === "done" ? "completed" : "started",
          ticket: undefined,
        });
      }
    } else {
      for (const item of entry.items) {
        if (item.shapeSessionId !== null) sessionIdToTicket.set(item.shapeSessionId, item.key);
        if (item.qaSessionId !== null) sessionIdToTicket.set(item.qaSessionId, item.key);
      }
    }
  }

  const resolveLoopTicket = (session: SessionSummary): string | undefined => {
    if (
      session.origin?.kind === "loop" &&
      session.origin.project !== undefined &&
      session.origin.project !== projectKey
    ) {
      return undefined;
    }
    const bySession = sessionIdToTicket.get(session.sessionId);
    if (bySession !== undefined) return bySession;
    if (session.origin?.kind === "loop" && session.origin.run !== undefined) {
      const byRun = runKeyToTicket.get(session.origin.run);
      if (byRun !== undefined) return byRun;
      if (ticketMeta.has(session.origin.run)) return session.origin.run;
    }
    return undefined;
  };

  const projectChatSessions: SessionSummary[] = [];
  const otherSessions: SessionSummary[] = [];
  const ticketBuckets = new Map<
    string,
    { chats: SessionSummary[]; executionRecords: SessionSummary[] }
  >();

  const bucketFor = (identifier: string) => {
    let bucket = ticketBuckets.get(identifier);
    if (bucket === undefined) {
      bucket = { chats: [], executionRecords: [] };
      ticketBuckets.set(identifier, bucket);
    }
    return bucket;
  };

  for (const session of sessions) {
    const origin = session.origin;
    if (origin?.kind === "project_chat") {
      if (origin.project === projectKey) {
        projectChatSessions.push(session);
        continue;
      }
    } else if (origin?.kind === "ticket_chat") {
      if (origin.project === projectKey) {
        bucketFor(origin.ticket).chats.push(session);
        continue;
      }
    } else if (isLoopSession(session, knownLoopSessionIds)) {
      const targetTicket = resolveLoopTicket(session);
      if (targetTicket !== undefined) bucketFor(targetTicket).executionRecords.push(session);
      continue;
    }
    otherSessions.push(session);
  }

  const sortedProjectChats = projectChatSessions.toSorted(newest);
  const groupedTickets = new Map<TicketGroupKind, TicketTreeNode[]>();
  const unresolvedTickets: TicketTreeNode[] = [];

  for (const [identifier, bucket] of ticketBuckets) {
    if (bucket.chats.length === 0 && bucket.executionRecords.length === 0) continue;
    const meta = ticketMeta.get(identifier);
    const stateType = meta?.stateType;
    const group = ticketGroupOf(stateType);
    const chats = bucket.chats.toSorted(newest);
    const execSessions = bucket.executionRecords.toSorted(newest);
    const executionRecords: ExecutionRecordsGroup = {
      sessions: execSessions,
      defaultCollapsed: true,
      counts: countSessions(execSessions, away),
    };
    const chatCounts = countSessions(chats, away);
    const node: TicketTreeNode = {
      identifier,
      title: meta?.title ?? "",
      stateType,
      group,
      unresolved: group === undefined,
      ticket: meta?.ticket,
      sessions: chats,
      executionRecords,
      counts: {
        needsYou: chatCounts.needsYou + executionRecords.counts.needsYou,
        running: chatCounts.running + executionRecords.counts.running,
      },
    };
    if (group === undefined) {
      unresolvedTickets.push(node);
    } else {
      const list = groupedTickets.get(group);
      if (list === undefined) groupedTickets.set(group, [node]);
      else list.push(node);
    }
  }

  const sortTickets = (nodes: readonly TicketTreeNode[]) =>
    nodes.toSorted((a, b) => {
      const left = newestOfTicket(a);
      const right = newestOfTicket(b);
      if (left !== undefined && right !== undefined) {
        const cmp = newest(left, right);
        if (cmp !== 0) return cmp;
      }
      return before(a.identifier, b.identifier);
    });

  const ticketGroups: TicketGroup[] = [];
  for (const kind of TICKET_GROUP_ORDER) {
    const nodes = groupedTickets.get(kind);
    if (nodes === undefined || nodes.length === 0) continue;
    const sortedNodes = sortTickets(nodes);
    ticketGroups.push({
      kind,
      defaultCollapsed: kind === "done",
      tickets: sortedNodes,
      counts: sumCounts(sortedNodes),
    });
  }

  return {
    projectKey,
    boardPending: pending,
    projectChats: {
      sessions: sortedProjectChats,
      counts: countSessions(sortedProjectChats, away),
    },
    ticketGroups,
    unresolvedTickets: sortTickets(unresolvedTickets),
    other: {
      list: sessionList(otherSessions, listOptions),
      counts: countSessions(otherSessions, away),
    },
  };
};
