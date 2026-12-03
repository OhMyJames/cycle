import { createContext, useContext } from "react";
import type { AppState } from "../store/index.ts";
import { useAppState } from "./store-context.tsx";

export type SessionScope = {
  locationId: string;
  sessionId: string;
  hasSidePanel: boolean;
};

const SessionScopeContext = createContext<SessionScope | undefined>(undefined);

export const SessionScopeProvider = SessionScopeContext.Provider;

export function useSessionScope(): {
  locationId: string | undefined;
  sessionId: string | undefined;
  hasSidePanel: boolean;
} {
  const scoped = useContext(SessionScopeContext);
  const selectedLocation = useAppState((s) => s.selectedLocation);
  const selectedSession = useAppState((s) => s.selectedSession);
  if (scoped !== undefined) return scoped;
  return {
    locationId: selectedLocation,
    sessionId: selectedSession,
    hasSidePanel: true,
  };
}

export function useScopedFilesRoot(): string | undefined {
  const { locationId, sessionId, hasSidePanel } = useSessionScope();
  return useAppState((state: AppState) => {
    if (!hasSidePanel || locationId === undefined || sessionId === undefined) return undefined;
    if (state.status[locationId]?.capabilities?.fs !== true) return undefined;
    return state.sessions[locationId]?.find((s) => s.sessionId === sessionId)?.cwd;
  });
}

export function useScopedArtifactDir(): string | undefined {
  const { locationId, sessionId, hasSidePanel } = useSessionScope();
  return useAppState((state: AppState) => {
    if (!hasSidePanel || locationId === undefined || sessionId === undefined) return undefined;
    if (state.status[locationId]?.capabilities?.fs !== true) return undefined;
    return state.sessions[locationId]?.find((s) => s.sessionId === sessionId)?.artifactDir;
  });
}
