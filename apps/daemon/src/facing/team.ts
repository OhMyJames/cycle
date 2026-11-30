// The team models (docs/protocol.md §10): status and catalog refresh backed by `gateway.json`. No answer holds the token.
import type { AgentApp } from "@agentclientprotocol/sdk/experimental/v2";
import { teamRefresh, teamStatus } from "@cycle/protocol";
import { INVALID_PARAMS, RpcError } from "../errors.ts";
import { type Core, cycleOn } from "./core.ts";

export const registerTeam = (app: AgentApp, core: Core): void => {
  const cycle = cycleOn(app, core.log);
  const team = () => {
    const held = core.providers.team;
    if (held === undefined) throw new RpcError(INVALID_PARAMS, "Team models are not available.");
    return held;
  };
  cycle(teamStatus, () => team().status());
  cycle(teamRefresh, (params) =>
    team().refresh(params.force === undefined ? {} : { force: params.force }),
  );
};
