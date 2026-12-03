import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentSetupSnapshot } from "../api.ts";
import { useAppState, useAppStore } from "./store-context.tsx";

export type SetupRead = { forceRefresh?: boolean; refreshUsage?: boolean; silent?: boolean };

export function useAgentSetup(
  locationId: string,
  agentId: string,
  readable: boolean,
  onApplied?: () => void,
) {
  const store = useAppStore();
  const revision = useAppState((s) => s.agentSetupRevision[`${locationId}:${agentId}`] ?? 0);
  const [snapshot, setSnapshot] = useState<AgentSetupSnapshot | undefined>(undefined);
  const [loading, setLoading] = useState(readable);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const mounted = useRef(true);
  const seenRevision = useRef(revision);
  const asked = useRef(0);
  const applied = useRef(0);
  const pendingLoud = useRef(0);
  const appliedHook = useRef(onApplied);
  appliedHook.current = onApplied;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const read = useCallback(
    async (opts: SetupRead) => {
      if (!readable) return;
      const seq = ++asked.current;
      const loud = opts.silent !== true;
      if (loud) {
        pendingLoud.current += 1;
        if (opts.forceRefresh) setRefreshing(true);
        else setLoading(true);
        setLoadError(undefined);
      }
      try {
        const result = await store.readAgentSetup(locationId, agentId, {
          ...(opts.forceRefresh ? { forceRefresh: true } : {}),
          ...(opts.refreshUsage ? { refreshUsage: true } : {}),
        });
        if (!mounted.current || seq <= applied.current) return;
        applied.current = seq;
        setSnapshot(result);
        setLoadError(undefined);
        appliedHook.current?.();
      } catch (error) {
        if (!mounted.current || seq <= applied.current) return;
        if (loud) setLoadError(error instanceof Error ? error.message : String(error));
      } finally {
        if (loud && mounted.current) {
          pendingLoud.current -= 1;
          if (pendingLoud.current === 0) {
            setLoading(false);
            setRefreshing(false);
          }
        }
      }
    },
    [readable, store, locationId, agentId],
  );

  useEffect(() => {
    if (readable) void read({ refreshUsage: agentId === "codex" });
  }, [read, readable, agentId]);

  useEffect(() => {
    if (revision === seenRevision.current) return;
    seenRevision.current = revision;
    if (readable) void read({ silent: true });
  }, [revision, read, readable]);

  const supersede = useCallback(() => {
    applied.current = asked.current;
  }, []);

  return { snapshot, setSnapshot, loading, refreshing, loadError, read, supersede, mounted };
}
