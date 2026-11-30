import { join } from "node:path";
import { agent as acpAgent, methods } from "@agentclientprotocol/sdk/experimental/v2";
import { listenUnix } from "@cycle/daemon";
import {
  CYCLE_PROTOCOL_VERSION,
  META,
  NOTIFICATIONS,
  type TeamCredentials,
  type TeamStatus,
  teamClear,
  teamRefresh,
  teamSet,
  teamStatus,
} from "@cycle/protocol";

/** A daemon that only keeps team credentials: it records what reached it, and answers without the token. */
export const teamDaemon = async (dir: string) => {
  let creds: TeamCredentials | null = null;
  const received: unknown[] = [];
  const refreshes: unknown[] = [];
  const clients: { notify: (method: string, params: unknown) => Promise<void> }[] = [];
  const status = (): TeamStatus => ({
    state: creds === null ? "disconnected" : "connected",
    sub: creds?.sub ?? null,
    tokenId: creds?.tokenId ?? null,
    label: creds?.label ?? null,
    reason: null,
    syncedAt: creds === null ? null : "2026-11-29T00:00:00.000Z",
    models:
      creds === null
        ? []
        : [
            {
              id: "magpie/gpt-6.1-sol",
              ref: "team/magpie/gpt-6.1-sol",
              name: "GPT-6.1 Sol",
              vendor: "openai",
              vendorName: "OpenAI",
              contextWindow: 272000,
              efforts: ["low", "high"],
            },
          ],
  });
  const changed = () => {
    for (const client of clients) {
      void client.notify(NOTIFICATIONS.teamChanged, {}).catch(() => {});
    }
  };

  const app = acpAgent({ name: "fake-team" });
  app.onRequest(methods.agent.initialize, async () => ({
    protocolVersion: 2,
    info: { name: "cycle", version: "dev" },
    capabilities: { session: {} },
    _meta: { [META.protocolVersion]: CYCLE_PROTOCOL_VERSION, [META.capabilities]: {} },
  }));
  app.onRequest(methods.agent.session.list, async () => ({ sessions: [] }) as never);
  app.onRequest(teamStatus.name as `_${string}`, teamStatus.params, async () => status());
  app.onRequest(teamSet.name as `_${string}`, teamSet.params, async (request) => {
    received.push(request.params);
    creds = request.params as TeamCredentials;
    changed();
    return status();
  });
  app.onRequest(teamClear.name as `_${string}`, teamClear.params, async (request) => {
    received.push(request.params);
    creds = null;
    changed();
    return status();
  });
  app.onRequest(teamRefresh.name as `_${string}`, teamRefresh.params, async (request) => {
    refreshes.push(request.params);
    changed();
    return status();
  });

  const notifyAuthNeeded = (params: unknown) => {
    for (const client of clients) {
      void client.notify(NOTIFICATIONS.gatewayAuthNeeded, params).catch(() => {});
    }
  };

  const socket = join(dir, "team.sock");
  const server = await listenUnix({
    path: socket,
    onConnection: ({ stream }) => {
      const connection = app.connect(stream);
      clients.push({
        notify: (method, params) => connection.client.notify(method as never, params as never),
      });
    },
  });
  return { socket, received, refreshes, notifyAuthNeeded, close: () => server.close() };
};
