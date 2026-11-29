// The team models (docs/protocol.md §10): the main process hands a key in, and reads the state. No answer holds the key.
import type { AgentApp } from "@agentclientprotocol/sdk/experimental/v2";
import { teamClear, teamRefresh, teamSet, teamStatus } from "@cycle/protocol";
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
  cycle(teamSet, (params) => team().set(params));
  cycle(teamClear, (params) => team().clear(params.revoke === true));
  cycle(teamRefresh, () => team().refresh());
};
