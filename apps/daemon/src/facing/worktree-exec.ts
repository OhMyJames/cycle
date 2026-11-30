// Controlled worktree execution RPC handlers (docs/protocol.md §19, CYC-594).
import type { AgentApp } from "@agentclientprotocol/sdk/experimental/v2";
import { worktreeContext, worktreeGit, worktreeVerify } from "@cycle/protocol";
import { runWorktreeContext, runWorktreeGit, runWorktreeVerify } from "../worktree-exec.ts";
import { type Core, cycleOn, type Me } from "./core.ts";

export const registerWorktreeExec = (app: AgentApp, core: Core, me: Me): void => {
  const cycle = cycleOn(app, core.log);
  cycle(worktreeVerify, (params) =>
    runWorktreeVerify(core.dataDir, params, {
      tracker: core.worktreeExec,
      connectionId: me().id,
    }),
  );
  cycle(worktreeGit, (params) =>
    runWorktreeGit(core.dataDir, params, {
      tracker: core.worktreeExec,
      connectionId: me().id,
    }),
  );
  cycle(worktreeContext, (params) => runWorktreeContext(core.dataDir, params));
};
