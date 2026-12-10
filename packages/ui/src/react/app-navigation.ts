import { useEffect, useMemo, useRef, useState } from "react";
import type { LocationConfig, LocationStatus, SessionSummary } from "../api.ts";
import {
  currentWorkspace,
  elsewhere as elsewhereOf,
  sessionKey,
  sessionList,
  type Workspace,
  workspacesOf,
} from "../sessions.ts";
import { BLANK_KEY, type BlankConversation } from "../store/index.ts";
import { useI18n } from "./i18n.tsx";
import { useDay, useInFront } from "./in-front.ts";
import type { Away } from "./session-list.tsx";
import { LOCATION_STATE } from "./status.tsx";
import { useAppStore } from "./store-context.tsx";

export function useSessionNavigation({
  locations,
  status,
  sessions,
  session,
  blank,
  pinned,
  knownLoopSessionIds,
}: {
  locations: LocationConfig[];
  status: Record<string, LocationStatus>;
  sessions: SessionSummary[];
  session: SessionSummary | undefined;
  blank: BlankConversation | undefined;
  pinned: ReadonlySet<string>;
  knownLoopSessionIds?: ReadonlySet<string>;
}) {
  const { t } = useI18n();
  const [showArchived, setShowArchived] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [chosen, setChosen] = useState<{ workspace: string; on: string | undefined } | undefined>(
    undefined,
  );
  const away = useMemo(() => {
    const map = new Map<string, Away>();
    for (const h of locations) {
      const state = status[h.id]?.state ?? "closed";
      if (state !== "connected")
        map.set(h.id, { name: h.name, word: t(LOCATION_STATE[state].word) });
    }
    return map;
  }, [locations, status, t]);
  const locationLabels = useMemo(
    () => locations.map((h) => ({ id: h.id, name: h.name, local: h.kind === "local" })),
    [locations],
  );
  const awayLocations = useMemo(() => new Set(away.keys()), [away]);
  const workspaces = useMemo(
    () =>
      workspacesOf(sessions, {
        locations: locationLabels,
        away: awayLocations,
        showArchived,
        excludeLoop: true,
        knownLoopSessionIds,
      }),
    [sessions, locationLabels, awayLocations, showArchived, knownLoopSessionIds],
  );
  const openKey =
    session !== undefined ? sessionKey(session) : blank !== undefined ? BLANK_KEY : undefined;
  const blankLocation = blank?.locationId;
  const blankRecent = useMemo(
    () =>
      blankLocation === undefined
        ? []
        : workspacesOf(sessions.filter((s) => s.locationId === blankLocation))
            .filter((w) => w.cwd !== "")
            .slice(0, 8)
            .map((w) => ({ cwd: w.cwd, name: w.name })),
    [sessions, blankLocation],
  );
  const current = currentWorkspace(workspaces, {
    chosen: chosen !== undefined && chosen.on === openKey ? chosen.workspace : undefined,
    open: session ?? blank,
  });
  const [shownWorkspace, setShownWorkspace] = useState(current?.key);
  if (shownWorkspace !== current?.key) {
    setShownWorkspace(current?.key);
    if (showAll) setShowAll(false);
  }
  const startOn =
    current !== undefined && status[current.locationId]?.state === "connected"
      ? current
      : undefined;
  const elsewhere = useMemo(() => elsewhereOf(workspaces, current), [workspaces, current]);
  const day = useDay();
  const listOptions = useMemo(
    () => ({
      showAll,
      selected: openKey,
      away: awayLocations,
      pinned,
      now: new Date(day),
    }),
    [showAll, openKey, awayLocations, pinned, day],
  );
  const list = useMemo(
    () => sessionList(current?.sessions ?? [], listOptions),
    [current, listOptions],
  );

  return {
    away,
    workspaces,
    current,
    elsewhere,
    list,
    listOptions,
    openKey,
    blankRecent,
    startOn,
    showArchived,
    setShowArchived,
    showAllSessions: () => setShowAll(true),
    chooseWorkspace: (workspace: string) => setChosen({ workspace, on: openKey }),
    followOpen: () => setChosen(undefined),
  };
}

export function useWorkspaceTrust(
  current: Workspace | undefined,
  status: Record<string, LocationStatus>,
  dialogOpen: boolean,
) {
  const store = useAppStore();
  const trustLocation =
    current !== undefined &&
    status[current.locationId]?.state === "connected" &&
    status[current.locationId]?.capabilities?.trust === true
      ? current.locationId
      : undefined;
  const trustCwd = trustLocation !== undefined ? current?.cwd : undefined;
  const [trust, setTrust] = useState<{ key: string; trusted: boolean | null } | undefined>();
  const [trustRevision, setTrustRevision] = useState(0);
  const trustKey =
    trustLocation !== undefined && trustCwd !== undefined
      ? `${trustLocation}\u0000${trustCwd}\u0000${trustRevision}\u0000${!dialogOpen}`
      : undefined;
  useEffect(() => {
    if (trustKey === undefined || trustLocation === undefined || trustCwd === undefined) return;
    let live = true;
    store.readTrust(trustLocation, trustCwd).then(
      (read) => {
        if (live) setTrust({ key: trustKey, trusted: read.trusted });
      },
      () => {
        if (live) setTrust(undefined);
      },
    );
    return () => {
      live = false;
    };
  }, [store, trustKey, trustLocation, trustCwd]);
  const shownTrust = trust !== undefined && trust.key === trustKey ? trust.trusted : undefined;
  const folder =
    trustLocation !== undefined && trustCwd !== undefined
      ? { locationId: trustLocation, cwd: trustCwd }
      : undefined;
  const changeTrust = async (trusted: boolean) => {
    if (folder === undefined) return;
    await store.changeTrust(folder.locationId, folder.cwd, trusted);
    setTrustRevision((n) => n + 1);
  };
  return { folder, trusted: shownTrust, changeTrust };
}

export function useMarkRead(
  session: SessionSummary | undefined,
  status: Record<string, LocationStatus>,
  shown = true,
) {
  const store = useAppStore();
  const inFront = useInFront() && shown;
  const told = useRef("");
  useEffect(() => {
    if (session?.unread !== true || !inFront) return;
    if (status[session.locationId]?.state !== "connected") return;
    const what = `${session.locationId}/${session.sessionId}/${session.lastSeq}`;
    if (told.current === what) return;
    told.current = what;
    void store.markRead(session.locationId, session.sessionId);
  }, [session, inFront, status, store]);
  useEffect(() => {
    if (!inFront) told.current = "";
  }, [inFront]);
}
