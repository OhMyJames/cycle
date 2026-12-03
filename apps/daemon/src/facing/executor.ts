import {
  type AgentApp,
  agent as acpAgent,
  methods,
} from "@agentclientprotocol/sdk/experimental/v2";
import * as P from "@cycle/protocol";
import { INVALID_PARAMS, RpcError, sessionNotFound } from "../errors.ts";
import type { ExecutorRepoResolver } from "../executor-repos.ts";
import type { ClientConn } from "../session.ts";
import * as idx from "./index.ts";
import { registerSessions } from "./sessions.ts";

const ALLOWED_KEYS = new Set(["model", "effort", "mode", "advisor"]);
const bad = (msg: string, reason?: string) =>
  new RpcError(INVALID_PARAMS, msg, reason ? { reason } : undefined);

export const executorFacing = (
  core: idx.Core,
  holder: { value?: ClientConn },
  repos: ExecutorRepoResolver,
  options: {
    onInitialized?: () => void;
    verifyPrograms?: readonly string[] | undefined;
    env?: Readonly<Record<string, string>> | undefined;
  } = {},
): AgentApp => {
  const me: idx.Me = () => {
    if (!holder.value) throw new Error("connection not ready");
    return holder.value;
  };
  const app = acpAgent({ name: "cycle" });

  app.onRequest(methods.agent.initialize, async ({ params }) => {
    idx.bindConnectionInit(me, params as never);
    options.onInitialized?.();
    const sp = core.plugins.hasSessionPlugins() ? { sessionPlugins: true } : {};
    const caps = {
      replay: ["start", "_cycle.seq"],
      agents: [...core.agents.keys()],
      sessionOps: ["delete", "rename"],
      worktrees: true,
      worktreeExec: true,
      worktreeExecPrograms: true,
      ...sp,
      selfUpdate: true,
      selfUpdateDrain: true,
    };
    const _meta = {
      [P.META.protocolVersion]: P.CYCLE_PROTOCOL_VERSION,
      [P.META.capabilities]: caps,
    };
    return {
      protocolVersion: 2,
      info: { name: "cycle", version: core.version },
      capabilities: { session: {} },
      _meta,
    };
  });

  const requireLoop = (id: string) => {
    if (core.index.get(id)?.origin?.kind !== "loop") throw sessionNotFound(id);
  };
  const checkKey = (k: string) => {
    if (!ALLOWED_KEYS.has(k))
      throw bad(`Executor channel does not allow config override: ${k}`, "config_not_allowed");
  };

  registerSessions(app, core, {
    executorOnly: true,
    checkSession: requireLoop,
    checkConfigKey: checkKey,
    allowListed: (e) => e.origin?.kind === "loop",
    checkNew: async (inp) => {
      if (core.draining())
        throw new RpcError(
          P.CycleErrorCode.DaemonStopped,
          "Daemon is draining for update and not accepting new executor sessions",
        );
      if (inp.origin?.kind !== "loop")
        throw bad("Executor channel only accepts loop sessions", "origin_not_allowed");
      if (inp.hasEnvironment) throw bad("Executor channel does not allow session environments");
      if (inp.mcpServers?.length)
        throw bad("Executor channel does not allow MCP servers", "mcp_not_allowed");
      if (inp.plugins != null) {
        const asked = P.SessionPluginsSchema.safeParse(inp.plugins);
        if (!asked.success)
          throw bad(
            "Executor channel only allows session plugins shipped with the daemon, by name",
            "plugins_not_allowed",
          );
        core.plugins.sessionPlugins(asked.data);
      }
      if (inp.systemPrompt != null)
        throw bad(
          "Executor channel does not allow custom system prompts",
          "system_prompt_not_allowed",
        );
      for (const k of Object.keys(inp.configOverrides)) checkKey(k);
      const cwd = await repos.resolveSessionCwd(inp.cwd);
      const dirs = inp.additionalDirectories
        ? await Promise.all(
            inp.additionalDirectories.map((d) => repos.assertAllowedAdditionalDir(d)),
          )
        : undefined;
      return { cwd, ...(dirs !== undefined ? { additionalDirectories: dirs } : {}) };
    },
  });

  idx.registerAttach(app, core, me, { checkSession: requireLoop });
  idx.registerPrompts(app, core, me, { checkSession: requireLoop });
  idx.registerAgents(app, core, { readOnly: true });
  idx.registerWorktreeExec(app, core, me, {
    programs: options.verifyPrograms,
    programEnv: options.env,
    resolveRepoRoot: (r) => repos.resolveRepoRoot(r),
    checkWorktreeCwd: (r) => repos.assertManagedWorktreeCwd(r),
  });
  return app;
};
