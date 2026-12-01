// Narrow L1 surface for the outbound cloud Loop executor connection (docs/protocol.md §20, CYC-595).
// Physically registers only Loop-required methods, enforces `origin.kind === "loop"` and managed-repository
// boundaries, and refuses all private sessions, terminals, folders, connectors, plugins, and credentials.
import {
  type AgentApp,
  agent as acpAgent,
  methods,
} from "@agentclientprotocol/sdk/experimental/v2";
import {
  CYCLE_PROTOCOL_VERSION,
  CycleErrorCode,
  META,
  SessionPluginsSchema,
} from "@cycle/protocol";
import { INVALID_PARAMS, RpcError, sessionNotFound, UNSUPPORTED_VERSION } from "../errors.ts";
import type { ExecutorRepoResolver } from "../executor-repos.ts";
import type { ClientConn } from "../session.ts";
import { registerAgents } from "./agents.ts";
import { registerAttach } from "./attach.ts";
import type { Core, Me } from "./core.ts";
import { registerPrompts } from "./prompts.ts";
import { registerSessions } from "./sessions.ts";
import { registerWorktreeExec } from "./worktree-exec.ts";

/** Config keys that the cloud Loop control plane may set on executor sessions. */
const EXECUTOR_ALLOWED_CONFIG_KEYS = new Set(["model", "effort", "mode", "advisor"]);

/** Narrow `AgentApp` for outbound executor connections: never exposes desktop-only or private methods. */
export const executorFacing = (
  core: Core,
  holder: { value?: ClientConn },
  repos: ExecutorRepoResolver,
  options: { onInitialized?: () => void; verifyPrograms?: readonly string[] | undefined } = {},
): AgentApp => {
  const me: Me = () => {
    if (holder.value === undefined) throw new Error("connection not ready");
    return holder.value;
  };
  const app = acpAgent({ name: "cycle" });

  app.onRequest(methods.agent.initialize, async ({ params }) => {
    const requested = (params._meta as Record<string, unknown> | null | undefined)?.[
      META.protocolVersion
    ];
    me().ackReturns = params._meta?.[META.ackReturns] === true;
    me().updateNotify = params._meta?.[META.updateNotify] === true;
    me().elicitation = params.capabilities?.elicitation?.form != null;
    if (
      typeof requested === "string" &&
      requested.split(".")[0] !== CYCLE_PROTOCOL_VERSION.split(".")[0]
    ) {
      throw new RpcError(UNSUPPORTED_VERSION, "Unsupported Cycle protocol version", {
        supported: [CYCLE_PROTOCOL_VERSION],
        requested,
      });
    }
    options.onInitialized?.();
    return {
      protocolVersion: 2,
      info: { name: "cycle", version: core.version },
      capabilities: { session: {} },
      _meta: {
        [META.protocolVersion]: CYCLE_PROTOCOL_VERSION,
        [META.capabilities]: {
          replay: ["start", "_cycle.seq"],
          agents: [...core.agents.keys()],
          sessionOps: ["delete", "rename"],
          worktrees: true,
          worktreeExec: true,
          // `install` takes an argv, and verify allows the owner's `executor.verifyPrograms` (§19).
          worktreeExecPrograms: true,
          // The Loop's gateway asks for a role's session plugins only of a daemon that says it has them.
          ...(core.plugins.hasSessionPlugins() ? { sessionPlugins: true } : {}),
          selfUpdate: true,
          selfUpdateDrain: true,
        },
      },
    };
  });

  const requireLoopSession = (sessionId: string): void => {
    const entry = core.index.get(sessionId);
    if (entry === undefined || entry.origin?.kind !== "loop") {
      throw sessionNotFound(sessionId);
    }
  };

  const checkConfigKey = (configId: string): void => {
    if (!EXECUTOR_ALLOWED_CONFIG_KEYS.has(configId)) {
      throw new RpcError(
        INVALID_PARAMS,
        `Executor channel does not allow config override: ${configId}`,
        { reason: "config_not_allowed" },
      );
    }
  };

  registerSessions(app, core, {
    executorOnly: true,
    checkSession: requireLoopSession,
    checkConfigKey,
    allowListed: (entry) => entry.origin?.kind === "loop",
    checkNew: async ({
      cwd,
      additionalDirectories,
      origin,
      hasEnvironment,
      mcpServers,
      plugins,
      systemPrompt,
      configOverrides,
    }) => {
      if (core.draining()) {
        throw new RpcError(
          CycleErrorCode.DaemonStopped,
          "Daemon is draining for update and not accepting new executor sessions",
        );
      }
      if (origin?.kind !== "loop") {
        throw new RpcError(INVALID_PARAMS, "Executor channel only accepts loop sessions", {
          reason: "origin_not_allowed",
        });
      }
      if (hasEnvironment) {
        throw new RpcError(INVALID_PARAMS, "Executor channel does not allow session environments");
      }
      if (mcpServers !== undefined && mcpServers.length > 0) {
        throw new RpcError(INVALID_PARAMS, "Executor channel does not allow MCP servers", {
          reason: "mcp_not_allowed",
        });
      }
      // Only the session plugins this daemon ships, asked for by name (the Loop's roles load their skills this way).
      // Never a path, and never an installed plugin: `sessionPlugins` finds a name only among the shipped ones and
      // refuses any other (`unknown_plugin`).
      if (plugins !== undefined && plugins !== null) {
        const asked = SessionPluginsSchema.safeParse(plugins);
        if (!asked.success) {
          throw new RpcError(
            INVALID_PARAMS,
            "Executor channel only allows session plugins shipped with the daemon, by name",
            { reason: "plugins_not_allowed" },
          );
        }
        core.plugins.sessionPlugins(asked.data);
      }
      if (systemPrompt !== undefined && systemPrompt !== null) {
        throw new RpcError(
          INVALID_PARAMS,
          "Executor channel does not allow custom system prompts",
          {
            reason: "system_prompt_not_allowed",
          },
        );
      }
      for (const key of Object.keys(configOverrides)) {
        checkConfigKey(key);
      }
      const resolvedCwd = await repos.resolveSessionCwd(cwd);
      let resolvedAdditional: string[] | undefined;
      if (additionalDirectories !== undefined) {
        resolvedAdditional = [];
        for (const dir of additionalDirectories) {
          resolvedAdditional.push(await repos.assertAllowedAdditionalDir(dir));
        }
      }
      return {
        cwd: resolvedCwd,
        ...(resolvedAdditional !== undefined ? { additionalDirectories: resolvedAdditional } : {}),
      };
    },
  });

  registerAttach(app, core, me, { checkSession: requireLoopSession });
  registerPrompts(app, core, me, { checkSession: requireLoopSession });
  registerAgents(app, core, { readOnly: true });
  registerWorktreeExec(app, core, me, {
    programs: options.verifyPrograms,
    resolveRepoRoot: (raw) => repos.resolveRepoRoot(raw),
    checkWorktreeCwd: (raw) => repos.assertManagedWorktreeCwd(raw),
  });

  return app;
};
