import { join } from "node:path";
import { agent as acpAgent, methods } from "@agentclientprotocol/sdk/experimental/v2";
import { listenUnix } from "@cycle/daemon";
import {
  CYCLE_PROTOCOL_VERSION,
  type GatewaySetParams,
  gatewayClear,
  gatewaySet,
  META,
  NOTIFICATIONS,
  type TeamStatus,
  teamRefresh,
  teamStatus,
} from "@cycle/protocol";

/** A daemon that keeps a gateway credential and serves team status/refresh without leaking the token. */
export const teamDaemon = async (dir: string) => {
  let creds: GatewaySetParams | null = null;
  const received: unknown[] = [];
  const refreshes: unknown[] = [];
  const clients: { notify: (method: string, params: unknown) => Promise<void> }[] = [];
  const status = (): TeamStatus => ({
    state: creds === null ? "disconnected" : "connected",
    sub: creds?.userId ?? null,
    tokenId: null,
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
  app.onRequest(gatewaySet.name as `_${string}`, gatewaySet.params, async (request) => {
    received.push(request.params);
    creds = request.params as GatewaySetParams;
    changed();
    return {};
  });
  app.onRequest(gatewayClear.name as `_${string}`, gatewayClear.params, async (request) => {
    received.push(request.params);
    creds = null;
    changed();
    return {};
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
