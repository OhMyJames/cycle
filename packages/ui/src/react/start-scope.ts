import { useSessionScope } from "./session-scope.tsx";

export const useStartScope = (): string => {
  const { locationId, sessionId } = useSessionScope();
  return `${locationId ?? ""}:${sessionId ?? ""}`;
};
