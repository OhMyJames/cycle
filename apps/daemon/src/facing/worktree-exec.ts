// Controlled worktree execution RPC handlers (docs/protocol.md §19, CYC-594).
import type { AgentApp } from "@agentclientprotocol/sdk/experimental/v2";
import { worktreeContext, worktreeGit, worktreeVerify } from "@cycle/protocol";
import { runWorktreeContext, runWorktreeGit, runWorktreeVerify } from "../worktree-exec.ts";
import { type Core, cycleOn, type Me } from "./core.ts";

export type WorktreeExecGuard = {
  /** Resolves/validates `repoRoot` (e.g. `@repo/<owner>/<repo>` or managed repo confinement). */
  resolveRepoRoot?: (raw: string) => Promise<string>;
  /** Validates a worktree `cwd` stays inside the executor's managed repositories. */
  checkWorktreeCwd?: (raw: string) => Promise<string>;
  /** The executor owner's programs besides `bun` (`executor.verifyPrograms`); none on any other connection. */
  programs?: readonly string[] | undefined;
};

export const registerWorktreeExec = (
  app: AgentApp,
  core: Core,
  me: Me,
  guard: WorktreeExecGuard = {},
): void => {
  const cycle = cycleOn(app, core.log);
  cycle(worktreeVerify, async (params) => {
    const cwd =
      guard.checkWorktreeCwd !== undefined ? await guard.checkWorktreeCwd(params.cwd) : params.cwd;
    return runWorktreeVerify(
      core.dataDir,
      { ...params, cwd },
      {
        tracker: core.worktreeExec,
        connectionId: me().id,
        programs: guard.programs,
      },
    );
  });
  cycle(worktreeGit, async (params) => {
    let resolved = params;
    if ("repoRoot" in params && guard.resolveRepoRoot !== undefined) {
      resolved = { ...params, repoRoot: await guard.resolveRepoRoot(params.repoRoot) };
    } else if ("cwd" in params && guard.checkWorktreeCwd !== undefined) {
      resolved = { ...params, cwd: await guard.checkWorktreeCwd(params.cwd) };
    }
    return runWorktreeGit(core.dataDir, resolved, {
      tracker: core.worktreeExec,
      connectionId: me().id,
      programs: guard.programs,
    });
  });
  cycle(worktreeContext, async (params) => {
    if (
      (params.op === "read_text" || params.op === "check_paths") &&
      guard.checkWorktreeCwd !== undefined
    ) {
      return runWorktreeContext(core.dataDir, {
        ...params,
        cwd: await guard.checkWorktreeCwd(params.cwd),
      });
    }
    return runWorktreeContext(core.dataDir, params);
  });
};
