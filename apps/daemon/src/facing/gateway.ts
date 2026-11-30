// The cloud gateway credential (docs/protocol.md §18): set, clear, and a status that never holds the token.
import type { AgentApp } from "@agentclientprotocol/sdk/experimental/v2";
import { gatewayClear, gatewaySet, gatewayStatus } from "@cycle/protocol";
import { type Core, cycleOn } from "./core.ts";

export const registerGateway = (app: AgentApp, core: Core): void => {
  const cycle = cycleOn(app, core.log);
  const store = core.gateway;
  cycle(gatewayStatus, () => store.readStatus());
  cycle(gatewaySet, async (params) => {
    await store.set(params);
    return {};
  });
  cycle(gatewayClear, async () => {
    await store.clear();
    return {};
  });
};
