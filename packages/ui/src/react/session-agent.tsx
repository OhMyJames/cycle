import { useMemo } from "react";
import type { SessionSummary } from "../api.ts";
import { agentLabel } from "../sessions.ts";
import { AgentLogo } from "./agent-logos.tsx";
import { useAppState } from "./store-context.tsx";

export function SessionAgent({
  session,
  quiet = false,
}: {
  session: SessionSummary;
  quiet?: boolean;
}) {
  const agents = useAppState((s) => s.agents[session.locationId]);
  const label = useMemo(() => agentLabel(agents, session.agent), [agents, session.agent]);
  return label === undefined ? null : (
    <AgentLogo agentId={session.agent} name={label} quiet={quiet} />
  );
}
