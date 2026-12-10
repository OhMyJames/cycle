import type { AgentInfo, SessionSummary } from "./api.ts";
import { viewKey } from "./store/state.ts";

export const PER_WORKSPACE = 20;

export type Mark = "needs-you" | "running" | "background" | "unread";
export const URGENCY: readonly Mark[] = ["needs-you", "running", "background", "unread"];

export type Counts = Record<Mark, number>;

export const urgent = (counts: Counts): { mark: Mark; count: number } | undefined => {
  const mark = URGENCY.find((m) => counts[m] > 0);
  return mark === undefined ? undefined : { mark, count: counts[mark] };
};

export type SessionGroup = {
  key: string;
  kind: "pinned" | "needs-you" | "running" | "today" | "yesterday" | "earlier";
  sessions: SessionSummary[];
};

export type SessionList = {
  groups: SessionGroup[];
  order: SessionSummary[];
  hidden: number;
};

export type LocationLabel = { id: string; name: string; local: boolean };

export const sessionKey = (session: SessionSummary): string =>
  viewKey(session.locationId, session.sessionId);

export type Place = Pick<SessionSummary, "locationId" | "cwd"> & {
  worktree?: Pick<NonNullable<SessionSummary["worktree"]>, "root"> | undefined;
};

export const workspaceKey = (session: Place): string =>
  `${session.locationId}|${folderOf(session)}`;

export const folderOf = (session: Place): string => {
  const folder = session.worktree?.root ?? session.cwd;
  const trimmed = folder.replace(/\/+$/, "");
  return trimmed === "" ? (folder.startsWith("/") ? "/" : "") : trimmed;
};

const before = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const timeOf = (session: SessionSummary): number =>
  session.updatedAt === undefined ? Number.NaN : Date.parse(session.updatedAt);

const younger = (a: SessionSummary, b: SessionSummary): number => {
  const left = timeOf(a);
  const right = timeOf(b);
  if (!Number.isNaN(left) && !Number.isNaN(right) && left !== right) return right - left;
  if (Number.isNaN(left) !== Number.isNaN(right)) return Number.isNaN(left) ? 1 : -1;
  return before(a.locationId, b.locationId) || b.lastSeq - a.lastSeq;
};

export const newest = (a: SessionSummary, b: SessionSummary): number =>
  younger(a, b) || before(a.locationId, b.locationId) || before(a.sessionId, b.sessionId);

export const markOf = (session: SessionSummary, away?: ReadonlySet<string>): Mark | undefined => {
  if (session.archived || away?.has(session.locationId) === true) return undefined;
  if (session.state === "requires_action") return "needs-you";
  if (session.state === "running") return "running";
  if ((session.background ?? 0) > 0) return "background";
  if (session.unread === true) return "unread";
  return undefined;
};

const noCounts = (): Counts => ({ "needs-you": 0, running: 0, background: 0, unread: 0 });

export type Workspace = {
  key: string;
  locationId: string;
  cwd: string;
  name: string;
  sessions: SessionSummary[];
  loopSessions: SessionSummary[];
  counts: Counts;
};

export const isLoopSession = (
  session: Pick<SessionSummary, "sessionId" | "origin">,
  knownLoopSessionIds?: ReadonlySet<string>,
): boolean =>
  session.origin?.kind === "loop" || knownLoopSessionIds?.has(session.sessionId) === true;

export const workspacesOf = (
  sessions: readonly SessionSummary[],
  {
    locations = [],
    away,
    showArchived = false,
    excludeLoop = false,
    knownLoopSessionIds,
  }: {
    locations?: readonly LocationLabel[] | undefined;
    away?: ReadonlySet<string> | undefined;
    showArchived?: boolean | undefined;
    excludeLoop?: boolean | undefined;
    knownLoopSessionIds?: ReadonlySet<string> | undefined;
  } = {},
): Workspace[] => {
  const byKey = new Map<
    string,
    {
      locationId: string;
      cwd: string;
      sessions: SessionSummary[];
      loopSessions: SessionSummary[];
      latest: SessionSummary;
    }
  >();
  for (const session of sessions.toSorted(newest)) {
    if (session.archived && !showArchived) continue;
    const key = workspaceKey(session);
    const loop = excludeLoop && isLoopSession(session, knownLoopSessionIds);
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, {
        locationId: session.locationId,
        cwd: folderOf(session),
        sessions: loop ? [] : [session],
        loopSessions: loop ? [session] : [],
        latest: session,
      });
    } else if (loop) {
      existing.loopSessions.push(session);
    } else {
      existing.sessions.push(session);
    }
  }
  const known = [...byKey].map(([key, item]) => ({
    key,
    locationId: item.locationId,
    cwd: item.cwd,
    sessions: item.sessions,
    loopSessions: item.loopSessions,
    latest: item.latest,
  }));
  const names = namesOf(known, locations);
  const rank = (locationId: string): number => {
    const at = locations.findIndex((h) => h.id === locationId);
    const local = locations[at]?.local === true;
    return local ? -1 : at === -1 ? locations.length : at;
  };
  return known
    .map((w) => {
      const counts = noCounts();
      for (const session of w.sessions) {
        const mark = markOf(session, away);
        if (mark !== undefined) counts[mark] += 1;
      }
      return {
        key: w.key,
        locationId: w.locationId,
        cwd: w.cwd,
        sessions: w.sessions,
        loopSessions: w.loopSessions,
        name: names.get(w.key) ?? "",
        counts,
        latest: w.latest,
      };
    })
    .toSorted((a, b) => {
      const left = a.sessions[0] ?? a.latest;
      const right = b.sessions[0] ?? b.latest;
      return (
        rank(a.locationId) - rank(b.locationId) || younger(left, right) || before(a.key, b.key)
      );
    })
    .map(({ latest: _latest, ...workspace }): Workspace => workspace);
};

const parts = (folder: string): string[] => folder.split("/").filter(Boolean);

const namesOf = (
  workspaces: readonly { key: string; locationId: string; cwd: string }[],
  locations: readonly LocationLabel[],
): Map<string, string> => {
  const segments = new Map(workspaces.map((w) => [w.key, parts(w.cwd)]));
  const depth = new Map(workspaces.map((w) => [w.key, 1]));
  const label = (w: { key: string; cwd: string }): string => {
    const all = segments.get(w.key) ?? [];
    const take = depth.get(w.key) ?? 1;
    return all.length === 0 ? w.cwd : all.slice(-take).join("/");
  };
  for (let round = 0; round < 64; round += 1) {
    const byLabel = new Map<string, typeof workspaces>();
    for (const w of workspaces) {
      const same = `${w.locationId}|${label(w)}`;
      byLabel.set(same, [...(byLabel.get(same) ?? []), w]);
    }
    let grew = false;
    for (const same of byLabel.values()) {
      if (same.length < 2) continue;
      for (const w of same) {
        if ((depth.get(w.key) ?? 1) < (segments.get(w.key)?.length ?? 0)) {
          depth.set(w.key, (depth.get(w.key) ?? 1) + 1);
          grew = true;
        }
      }
    }
    if (!grew) break;
  }
  return new Map(
    workspaces.map((w) => {
      const name = label(w);
      const location = locations.find((h) => h.id === w.locationId);
      return [w.key, name === "" ? (location?.name ?? "") : name];
    }),
  );
};

export const currentWorkspace = (
  workspaces: readonly Workspace[],
  { chosen, open }: { chosen?: string | undefined; open?: Place | undefined },
): Workspace | undefined => {
  const named = (key: string | undefined) =>
    key === undefined ? undefined : workspaces.find((w) => w.key === key);
  const recent = workspaces
    .map((w) => w.sessions[0])
    .filter((s): s is SessionSummary => s !== undefined)
    .toSorted(newest)[0];
  return (
    named(chosen) ??
    (open && named(workspaceKey(open))) ??
    named(recent && workspaceKey(recent)) ??
    workspaces[0]
  );
};

export type Elsewhere = {
  mark: Mark | undefined;
  count: number;
  counts: Counts;
};

export const elsewhere = (
  workspaces: readonly Workspace[],
  current: Workspace | undefined,
): Elsewhere => {
  const counts = noCounts();
  for (const w of workspaces) {
    if (w.key === current?.key) continue;
    for (const mark of URGENCY) counts[mark] += w.counts[mark];
  }
  const top = urgent(counts);
  return { mark: top?.mark, count: top?.count ?? 0, counts };
};

const daysAgo = (time: number, now: Date): number => {
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const then = new Date(time);
  const a = new Date(day(now));
  const b = new Date(day(then));
  return Math.round((a.getTime() - b.getTime()) / 86_400_000);
};

export type SessionListOptions = {
  showAll: boolean;
  selected?: string | undefined;
  away?: ReadonlySet<string> | undefined;
  pinned?: ReadonlySet<string> | undefined;
  now: Date;
};

export const sessionList = (
  sessions: readonly SessionSummary[],
  { showAll, selected, away, pinned, now }: SessionListOptions,
): SessionList => {
  const groups: SessionGroup[] = [];
  const top: SessionSummary[] = [];
  const sorted: SessionSummary[] = [];
  for (const s of sessions.toSorted(newest))
    (pinned?.has(sessionKey(s)) === true ? top : sorted).push(s);
  if (top.length > 0) groups.push({ key: "pinned", kind: "pinned", sessions: top });
  const needs = sorted.filter((s) => markOf(s, away) === "needs-you");
  const busy = sorted.filter((s) => {
    const mark = markOf(s, away);
    return mark === "running" || mark === "background";
  });
  const apart = new Set([...needs, ...busy]);
  if (needs.length > 0) groups.push({ key: "needs-you", kind: "needs-you", sessions: needs });
  if (busy.length > 0) groups.push({ key: "running", kind: "running", sessions: busy });
  const rest = sorted.filter((s) => !apart.has(s));
  let shown = 0;
  let hidden = 0;
  for (const kind of ["today", "yesterday", "earlier"] as const) {
    const day = rest.filter((s) => {
      const time = timeOf(s);
      const ago = Number.isNaN(time) ? 2 : Math.min(2, Math.max(0, daysAgo(time, now)));
      return (ago === 0 ? "today" : ago === 1 ? "yesterday" : "earlier") === kind;
    });
    const list = day.filter((s) => {
      if (markOf(s, away) !== undefined || sessionKey(s) === selected) return true;
      const keep = showAll || shown < PER_WORKSPACE;
      if (keep) shown += 1;
      else hidden += 1;
      return keep;
    });
    if (list.length > 0) groups.push({ key: kind, kind, sessions: list });
  }
  return { groups, order: groups.flatMap((g) => g.sessions), hidden };
};

export const agentLabel = (
  agents: readonly AgentInfo[] | undefined,
  agentId: string,
): string | undefined => {
  if (agents === undefined) return undefined;
  const available = agents.filter((a) => a.available);
  const choice = available.length > 0 ? available : agents;
  if (choice.length === 0 || (choice.length === 1 && choice[0]?.id === agentId)) return undefined;
  return agents.find((a) => a.id === agentId)?.name ?? agentId;
};
