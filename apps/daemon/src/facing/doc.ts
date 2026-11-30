// Comments on a session's documents (docs/protocol.md §8 "文档批注"): reading a document with its comments, and, in the
// part that follows, giving a comment to the session's agent.

import type { AgentApp } from "@agentclientprotocol/sdk/experimental/v2";
import { docRead } from "@cycle/protocol";
import { type Core, cycleOn } from "./core.ts";

export const registerDoc = (app: AgentApp, core: Core): void => {
  const cycle = cycleOn(app, core.log);
  cycle(docRead, (params) => core.docs.read(core.cwdOf(params.sessionId), params.path));
};
