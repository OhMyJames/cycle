import { agentOf, renameWhereOf, settingOf, sizeOf, viaOf } from "@cycle/analytics/events";
import type { CycleClient } from "@cycle/client";
import { CycleErrorCode } from "@cycle/protocol";
import type {
  AgentInfo,
  ConnectorAnswer,
  ConnectorChange,
  ConnectorDraft,
  ConnectorInfo,
  ConnectorProblem,
  DocAnchor,
  DocIntent,
  DocRead,
  Environment,
  EnvironmentRefusal,
  FileContent,
  FileListing,
  FileReadScope,
  FileSearch,
  FolderListing,
  FolderTrust,
  GitBranches,
  NewSession,
  PlanUsage,
  PluginFailure,
  PluginInfo,
  PluginProblem,
  PluginSourceInfo,
  PromptBlock,
  ProviderAnswer,
  ProviderDraft,
  ProviderModel,
  ProviderProblem,
  ProvidersRead,
  StorageAgent,
  StorageCleanAnswer,
  TerminalAttached,
  TerminalInfo,
  TerminalProblem,
  UnsavedWork,
  VaultAnswer,
  VaultProblem,
  WorkspacePatch,
  WorkspaceStatus,
} from "@cycle/ui";
import { ENVIRONMENT_REFUSALS } from "@cycle/ui/api";
import { authorizeInBrowser } from "./connector-auth.ts";
import type { Environments } from "./environments.ts";
import { messageOf, type Runtime } from "./runtime.ts";
import type { SessionWatcher } from "./watcher.ts";

const PROBLEMS: readonly ConnectorProblem[] = [
  "invalid_name",
  "reserved_header",
  "invalid_cwd",
  "name_taken",
  "insecure_url",
  "state_mismatch",
  "no_registration",
  "managed",
  "auth_rejected",
  "unreachable",
];
const TERMINAL_REASONS: readonly TerminalProblem[] = [
  "archived",
  "cwd_missing",
  "spawn_failed",
  "daemon_stopping",
  "unknown_action",
];
const PLUGIN_REASONS: readonly PluginProblem[] = [
  "not_found",
  "needs_command",
  "unavailable",
  "timeout",
];

export const environmentRefusalOf = (error: unknown): EnvironmentRefusal | undefined => {
  const { code, data } = (error ?? {}) as {
    code?: unknown;
    data?: { reason?: unknown; name?: unknown };
  };
  if (code !== -32602) return undefined;
  const reason = ENVIRONMENT_REFUSALS.find(
    (r) => r === data?.reason && r !== "missing" && r !== "needs_fix",
  );
  return reason === undefined
    ? undefined
    : { reason, ...(typeof data?.name === "string" ? { name: data.name } : {}) };
};

export const unsavedWorkOf = (error: unknown): UnsavedWork | undefined => {
  const { code, data } = (error ?? {}) as {
    code?: unknown;
    data?: { reason?: unknown; files?: unknown; commits?: unknown };
  };
  if (code !== -32602 || data?.reason !== "unsaved_changes") return undefined;
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  return { files: strings(data.files), commits: strings(data.commits) };
};

export const terminalProblemOf = (
  error: unknown,
): { problem: TerminalProblem; message?: string } => {
  const { code, data } = (error ?? {}) as { code?: unknown; data?: { reason?: unknown } };
  const reason = data?.reason;
  if (typeof reason === "string" && (TERMINAL_REASONS as readonly string[]).includes(reason))
    return { problem: reason as TerminalProblem };
  if (code === CycleErrorCode.TerminalLimit) return { problem: "limit" };
  if (code === -32002) return { problem: "not_found" };
  return { problem: "failed", message: messageOf(error) };
};

export const connectorProblemOf = (
  error: unknown,
): { problem: ConnectorProblem; message?: string } => {
  const { code, data } = (error ?? {}) as { code?: unknown; data?: { reason?: unknown } };
  const reason = data?.reason;
  if (typeof reason === "string" && (PROBLEMS as readonly string[]).includes(reason))
    return { problem: reason as ConnectorProblem };
  if (code === -32002) return { problem: "not_found" };
  if (code === CycleErrorCode.ConnectorFailed) return { problem: "unreachable" };
  if (code === -32602) return { problem: "invalid" };
  if (messageOf(error).includes("too old to keep connectors")) return { problem: "unsupported" };
  return { problem: "failed", message: messageOf(error) };
};

export const providerProblemOf = (
  error: unknown,
): { problem: ProviderProblem; message?: string } => {
  const { code } = (error ?? {}) as { code?: unknown };
  if (code === -32002) return { problem: "not_found" };
  return { problem: code === -32602 ? "invalid" : "failed", message: messageOf(error) };
};

const vaultProblemOf = (error: unknown): { problem: VaultProblem; message?: string } => ({
  problem: (error as { code?: unknown } | null)?.code === -32602 ? "invalid" : "failed",
  message: messageOf(error),
});

export const pluginProblemOf = (error: unknown): PluginFailure => {
  const { code, data } = (error ?? {}) as {
    code?: unknown;
    data?: { reason?: unknown; detail?: unknown };
  };
  const reason = data?.reason;
  const detail = typeof data?.detail === "string" && data.detail !== "" ? data.detail : undefined;
  if (typeof reason === "string" && (PLUGIN_REASONS as readonly string[]).includes(reason))
    return {
      problem: reason as PluginProblem,
      ...(detail !== undefined ? { message: detail } : {}),
    };
  if (code === -32002) return { problem: "not_found" };
  if (messageOf(error).includes("too old to keep plugins")) return { problem: "unsupported" };
  return { problem: "failed", message: detail ?? messageOf(error) };
};

const runAction = async <T extends object, F extends object>(
  act: () => Promise<T>,
  problemOf: (error: unknown) => F,
  report?: (answer: T | F) => void,
): Promise<T | F> => {
  let answer: T | F;
  try {
    answer = await act();
  } catch (error) {
    answer = problemOf(error);
  }
  try {
    report?.(answer);
  } catch {}
  return answer;
};

const pluginResultOf = (answer: object): PluginProblem | "ok" =>
  "problem" in answer ? (answer as PluginFailure).problem : "ok";

const withDocReason = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    const reason = (error as { data?: { reason?: unknown } } | null)?.data?.reason;
    if (typeof reason === "string" && error instanceof Error)
      throw new Error(`[${reason}] ${error.message}`, { cause: error });
    throw error;
  }
};

export class LocationActions {
  readonly #runtime: Runtime;
  readonly #watcher: SessionWatcher;
  protected readonly environmentStore: Environments;
  #signIn: AbortController | undefined;

  constructor(runtime: Runtime, watcher: SessionWatcher, environments: Environments) {
    this.#runtime = runtime;
    this.#watcher = watcher;
    this.environmentStore = environments;
  }

  #client(locationId: string): CycleClient {
    return this.#runtime.connection(locationId).client;
  }

  createSession(
    locationId: string,
    params: NewSession & { environmentId?: undefined },
  ): Promise<string>;
  createSession(
    locationId: string,
    params: NewSession,
  ): Promise<string | { problem: EnvironmentRefusal }>;
  async createSession(
    locationId: string,
    params: NewSession,
  ): Promise<string | { problem: EnvironmentRefusal }> {
    const connection = this.#runtime.connection(locationId);
    let environment: Environment | undefined;
    if (params.environmentId !== undefined) {
      const snapshot = await this.environmentStore.snapshot(params.environmentId);
      if ("problem" in snapshot) return snapshot;
      environment = snapshot;
    }
    const { environmentId: _chosen, ...rest } = params;
    if (params.worktree !== undefined && connection.client.capabilities.worktrees !== true)
      throw new Error("This daemon is too old to make a worktree");
    let sessionId: string;
    try {
      sessionId = await connection.client.newSession({
        ...rest,
        ...(environment !== undefined ? { environment } : {}),
      });
    } catch (error) {
      if ((error as { code?: unknown })?.code === -32000) {
        this.#runtime.track("agent_auth_required", {
          agent: agentOf(params.agent ?? ""),
          location: this.#runtime.kindOf(locationId),
        });
        const detail = error instanceof Error ? error.message : "Authentication required";
        const authError = new Error(
          detail.includes("-32000") ? detail : `Authentication required (-32000): ${detail}`,
        );
        (authError as { code?: number }).code = -32000;
        throw authError;
      }
      const refused = environmentRefusalOf(error);
      if (refused !== undefined) return { problem: refused };
      throw error;
    }
    connection.made.set(sessionId, params.cwd);
    connection.madeAgent.set(sessionId, params.agent ?? "");
    this.#runtime.track("session_created", {
      agent: agentOf(params.agent ?? ""),
      location: this.#runtime.kindOf(locationId),
      configured: Object.keys(params.config ?? {}).length > 0,
      worktree: params.worktree !== undefined,
    });
    return sessionId;
  }

  async prompt(
    locationId: string,
    sessionId: string,
    content: string | PromptBlock[],
    options: { steer?: boolean; via?: unknown } = {},
  ): Promise<void> {
    const blocks =
      typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
    await this.#client(locationId).prompt(
      sessionId,
      blocks as Parameters<CycleClient["prompt"]>[1],
      {
        ...(options.steer === true ? { steer: true } : {}),
        ...(this.#runtime.options.promptSuggestions !== undefined
          ? { promptSuggestions: this.#runtime.options.promptSuggestions() }
          : {}),
      },
    );
    this.#runtime.track("prompt_sent", {
      agent: this.#runtime.agentOf(locationId, sessionId),
      location: this.#runtime.kindOf(locationId),
      size: sizeOf(blocks.reduce((n, b) => n + (b.type === "text" ? b.text.length : 0), 0)),
      images: blocks.filter((b) => b.type === "image").length,
      files: blocks.filter((b) => b.type === "resource").length,
      mentions: blocks.filter((b) => b.type === "resource_link").length,
      steered: options.steer === true,
      via: viaOf(options.via),
    });
  }

  async cancel(locationId: string, sessionId: string): Promise<void> {
    await this.#client(locationId).cancel(sessionId);
    this.#runtime.track("prompt_cancelled", {
      agent: this.#runtime.agentOf(locationId, sessionId),
    });
  }

  listFolders = (id: string, path?: string, hidden?: boolean): Promise<FolderListing> =>
    this.#client(id).listFolders(path, hidden);
  planUsage = (id: string): Promise<Record<string, PlanUsage>> => this.#client(id).readPlanUsage();
  readTrust = (id: string, path: string): Promise<FolderTrust> => this.#client(id).readTrust(path);
  setTrust = (id: string, path: string, trusted: boolean): Promise<FolderTrust> =>
    this.#client(id).setTrust(path, trusted);
  searchFiles = (
    id: string,
    where: { sessionId: string } | { cwd: string },
    query: string,
  ): Promise<FileSearch> =>
    this.#client(id).searchFiles(
      "sessionId" in where ? where.sessionId : { cwd: where.cwd },
      query,
    );
  listFiles = (id: string, sid: string, path: string): Promise<FileListing> =>
    this.#client(id).listFiles(sid, path);
  readFile = (
    id: string,
    sid: string,
    path: string,
    offset?: number,
    scope?: FileReadScope,
  ): Promise<FileContent> =>
    this.#client(id).readFile(sid, path, offset, scope === "artifact" ? "artifact" : undefined);
  docRead = (id: string, sid: string, path: string): Promise<DocRead> =>
    withDocReason(() => this.#client(id).docRead(sid, path));
  docComment = (
    id: string,
    sid: string,
    comment: { path: string; version: string; anchor: DocAnchor; intent: DocIntent; text: string },
  ): Promise<{ commentId: string }> =>
    withDocReason(() => this.#client(id).docComment({ sessionId: sid, ...comment }));
  listTerminals = (id: string, sid: string): Promise<TerminalInfo[]> =>
    this.#client(id).listTerminals(sid);

  createTerminal(
    locationId: string,
    sessionId: string,
    cols: number,
    rows: number,
    actionId?: unknown,
  ): Promise<TerminalAttached | { problem: TerminalProblem; message?: string }> {
    const action = typeof actionId === "string" ? actionId : undefined;
    return runAction(
      () => this.#client(locationId).createTerminal(sessionId, cols, rows, action),
      terminalProblemOf,
      (answer) => {
        if (action !== undefined && !("problem" in answer))
          this.#runtime.track("environment_action_run", {});
      },
    );
  }

  attachTerminal = (id: string, tid: string): Promise<TerminalAttached> =>
    this.#client(id).attachTerminal(tid);
  detachTerminal = async (id: string, tid: string): Promise<void> => {
    await this.#client(id).detachTerminal(tid);
  };
  terminalInput = async (id: string, tid: string, data: string): Promise<void> => {
    await this.#client(id).terminalInput(tid, data);
  };
  resizeTerminal = async (id: string, tid: string, cols: number, rows: number): Promise<void> => {
    await this.#client(id).resizeTerminal(tid, cols, rows);
  };
  closeTerminal = async (id: string, tid: string): Promise<void> => {
    await this.#client(id).closeTerminal(tid);
  };
  workspaceStatus = (id: string, sid: string): Promise<WorkspaceStatus> =>
    this.#client(id).workspaceStatus(sid);
  workspaceFile = (id: string, sid: string, path: string): Promise<WorkspacePatch> =>
    this.#client(id).workspaceFile(sid, path);

  async ackReturn(locationId: string, sessionId: string, returnId: string): Promise<void> {
    if (await this.#client(locationId).ackReturn(sessionId, returnId))
      this.#runtime.track("queue_return_restored", {});
  }

  dequeue = async (id: string, sid: string, qid: string): Promise<PromptBlock[]> =>
    (await this.#client(id).dequeue(sid, qid)) as PromptBlock[];

  async setSessionConfig(locationId: string, sessionId: string, configId: string, value: string) {
    await this.#client(locationId).setConfig(sessionId, configId, value);
    this.#runtime.track("session_config_changed", { setting: settingOf(configId) });
  }

  async renameSession(locationId: string, sessionId: string, title: string, where?: unknown) {
    await this.#client(locationId).rename(sessionId, title);
    this.#runtime.track("session_renamed", { where: renameWhereOf(where) });
  }

  async dismissBackground(locationId: string, sessionId: string, taskIds: string[]): Promise<void> {
    const count = await this.#client(locationId).dismissBackground(sessionId, taskIds);
    if (count > 0) this.#runtime.track("background_dismissed", { count });
  }

  async stopSubagent(
    locationId: string,
    sessionId: string,
    childId: string,
    background: boolean,
  ): Promise<boolean> {
    const stopping = await this.#client(locationId).stopSubagent(sessionId, childId);
    if (stopping) this.#runtime.track("subagent_stopped", { background: background === true });
    return stopping;
  }

  async archiveSession(locationId: string, sessionId: string, archived: boolean): Promise<void> {
    await this.#client(locationId).archive(sessionId, archived);
    this.#runtime.track("session_archived", { archived });
  }

  async markRead(locationId: string, sessionId: string): Promise<void> {
    const connection = this.#runtime.connection(locationId);
    const row = (await this.#watcher.refresh(locationId, connection)).find(
      (s) => s.sessionId === sessionId,
    );
    if (row !== undefined) await connection.client.markRead(sessionId, row.lastSeq);
  }

  async deleteSession(
    locationId: string,
    sessionId: string,
    discardWorktree?: boolean,
  ): Promise<{ unsaved: UnsavedWork } | undefined> {
    const connection = this.#runtime.connection(locationId);
    try {
      await connection.client.delete(
        sessionId,
        discardWorktree === true ? { discardWorktree: true } : {},
      );
    } catch (error) {
      const unsaved = unsavedWorkOf(error);
      if (unsaved !== undefined) return { unsaved };
      throw error;
    }
    this.#watcher.deleted(connection, sessionId);
    this.#runtime.track("session_deleted", {});
    if (discardWorktree === true) this.#runtime.track("worktree_discarded", {});
    return undefined;
  }

  async gitBranches(locationId: string, cwd: string): Promise<GitBranches | null> {
    try {
      return await this.#client(locationId).gitBranches(cwd);
    } catch (error) {
      if ((error as { data?: { reason?: unknown } })?.data?.reason === "not_a_repository")
        return null;
      throw error;
    }
  }

  agents = async (id: string): Promise<AgentInfo[]> => (await this.#client(id).agents()).agents;
  agentDefaults = (id: string, agent: string): Promise<Record<string, string>> =>
    this.#client(id).agentDefaults(agent);

  async setAgentDefaults(locationId: string, agent: string, config: Record<string, string>) {
    await this.#client(locationId).setAgentDefaults(agent, config);
    this.#runtime.track("agent_defaults_saved", { agent: agentOf(agent) });
  }

  listConnectors = (id: string): Promise<ConnectorInfo[]> => this.#client(id).listConnectors();

  addConnector(locationId: string, draft: ConnectorDraft): Promise<ConnectorAnswer> {
    return runAction(
      async () => ({ connector: await this.#client(locationId).addConnector(draft) }),
      connectorProblemOf,
      (answer) => {
        if ("connector" in answer)
          this.#runtime.track("connector_added", {
            transport: answer.connector.transport.type,
            auth: answer.connector.auth.type,
            secrets: answer.connector.secrets.headers.length + answer.connector.secrets.env.length,
          });
      },
    );
  }

  updateConnector(
    locationId: string,
    id: string,
    change: ConnectorChange,
  ): Promise<ConnectorAnswer> {
    const onlyEnabled = Object.keys(change).every((k) => k === "enabled");
    return runAction(
      async () => ({
        connector: await this.#client(locationId).updateConnector({ id, ...change }),
      }),
      connectorProblemOf,
      (answer) => {
        if ("connector" in answer)
          this.#runtime.track("connector_changed", {
            change:
              onlyEnabled && change.enabled !== undefined
                ? change.enabled
                  ? "enabled"
                  : "disabled"
                : "edited",
          });
      },
    );
  }

  removeConnector(
    locationId: string,
    id: string,
  ): Promise<{ removed: true } | { problem: ConnectorProblem; message?: string }> {
    let transport: ConnectorInfo["transport"]["type"] | undefined;
    return runAction(
      async () => {
        const client = this.#client(locationId);
        transport = (await client.listConnectors()).find((c) => c.id === id)?.transport.type;
        await client.removeConnector(id);
        return { removed: true as const };
      },
      connectorProblemOf,
      (answer) => {
        if ("removed" in answer && transport !== undefined)
          this.#runtime.track("connector_removed", { transport });
      },
    );
  }

  readStorage = (id: string): Promise<StorageAgent[]> => this.#client(id).readStorage();

  async cleanStorage(locationId: string, agent: string): Promise<StorageCleanAnswer> {
    const answer = await this.#client(locationId).cleanStorage(agent);
    this.#runtime.track("storage_cleaned", {
      agent: agentOf(agent),
      result: answer.cleaned ? "ok" : answer.problem,
    });
    return answer;
  }

  listProviders = (id: string): Promise<ProvidersRead> => this.#client(id).listProviders();
  providerCatalog = (id: string, kind: string): Promise<ProviderModel[]> =>
    this.#client(id).providerCatalog(kind);
  saveProvider = (id: string, draft: ProviderDraft): Promise<ProviderAnswer> =>
    runAction(
      async () => ({ provider: await this.#client(id).saveProvider(draft) }),
      providerProblemOf,
    );
  removeProvider = (
    locationId: string,
    id: string,
  ): Promise<{ removed: true } | { problem: ProviderProblem; message?: string }> =>
    runAction(async () => {
      await this.#client(locationId).removeProvider(id);
      return { removed: true as const };
    }, providerProblemOf);

  listVault = (id: string): Promise<string[]> => this.#client(id).listVault();
  setVaultItem = (id: string, key: string, value: string): Promise<VaultAnswer> =>
    runAction(
      async () => {
        await this.#client(id).setVaultItem(key, value);
        return { done: true as const };
      },
      vaultProblemOf,
      (a) => {
        if ("done" in a) this.#runtime.track("vault_item_saved", {});
      },
    );
  removeVaultItem = (id: string, key: string): Promise<VaultAnswer> =>
    runAction(
      async () => {
        await this.#client(id).removeVaultItem(key);
        return { done: true as const };
      },
      vaultProblemOf,
      (a) => {
        if ("done" in a) this.#runtime.track("vault_item_removed", {});
      },
    );

  async authorizeConnector(
    locationId: string,
    id: string,
  ): Promise<ConnectorAnswer | { cancelled: true }> {
    this.#signIn?.abort();
    const signIn = new AbortController();
    this.#signIn = signIn;
    try {
      return await runAction<ConnectorAnswer | { cancelled: true }, ConnectorAnswer>(
        async () => {
          const client = this.#client(locationId);
          const open = this.#runtime.options.openBrowser;
          if (open === undefined) throw new Error("This app cannot open a browser");
          const outcome = await authorizeInBrowser({
            start: (redirectUri) => client.startConnectorAuth(id, redirectUri),
            finish: (params) => client.finishConnectorAuth(params),
            open,
            signal: signIn.signal,
            ...(this.#runtime.options.authTimeoutMs !== undefined
              ? { timeoutMs: this.#runtime.options.authTimeoutMs }
              : {}),
          });
          if (outcome.kind === "cancelled") return { cancelled: true };
          if (outcome.kind === "refused") return { problem: "auth_rejected" };
          return { connector: outcome.value };
        },
        connectorProblemOf,
        (a) =>
          this.#runtime.track("connector_authorized", {
            result: "cancelled" in a ? "cancelled" : "problem" in a ? "failed" : "ok",
          }),
      );
    } finally {
      if (this.#signIn === signIn) this.#signIn = undefined;
    }
  }

  cancelConnectorAuth = async (): Promise<void> => {
    this.#signIn?.abort();
  };

  signOutConnector = (locationId: string, id: string): Promise<ConnectorAnswer> =>
    runAction(
      async () => ({ connector: await this.#client(locationId).clearConnectorAuth(id) }),
      connectorProblemOf,
      (a) => {
        if ("connector" in a) this.#runtime.track("connector_signed_out", {});
      },
    );

  #pluginAction<T extends object>(
    locationId: string,
    act: (client: CycleClient) => Promise<T>,
    report: (answer: T | PluginFailure) => void,
  ): Promise<T | PluginFailure> {
    return runAction(() => act(this.#client(locationId)), pluginProblemOf, report);
  }

  listPlugins = (
    id: string,
    agentId: string,
  ): Promise<{ sources: PluginSourceInfo[]; plugins: PluginInfo[] }> =>
    this.#client(id).listPlugins(agentId);
  availablePlugins = (
    id: string,
    query: { agentId: string; sourceId?: string; query?: string; cursor?: string; limit?: number },
  ): Promise<{ plugins: PluginInfo[]; nextCursor?: string | undefined; total: number }> =>
    this.#client(id).availablePlugins(query);

  installPlugin = (locationId: string, agentId: string, id: string) =>
    this.#pluginAction(
      locationId,
      async (c) => ({ plugin: await c.installPlugin(agentId, id) }),
      (a) =>
        this.#runtime.track("plugin_installed", {
          agent: agentOf(agentId),
          result: pluginResultOf(a),
          servers: "plugin" in a ? (a.plugin.servers?.length ?? 0) : 0,
        }),
    );

  uninstallPlugin = (locationId: string, agentId: string, id: string) =>
    this.#pluginAction(
      locationId,
      async (c) => {
        await c.uninstallPlugin(agentId, id);
        return { removed: true as const };
      },
      (a) =>
        this.#runtime.track("plugin_removed", {
          agent: agentOf(agentId),
          result: pluginResultOf(a),
        }),
    );

  updatePlugin = (locationId: string, agentId: string, id: string) =>
    this.#pluginAction(
      locationId,
      (c) => c.updatePlugin(agentId, id),
      (a) =>
        this.#runtime.track("plugin_updated", {
          agent: agentOf(agentId),
          result: pluginResultOf(a),
          updated: "updated" in a && a.updated,
        }),
    );

  setPluginEnabled = (locationId: string, agentId: string, id: string, enabled: boolean) => {
    const on = enabled === true;
    return this.#pluginAction(
      locationId,
      async (c) => ({ plugin: await c.setPluginEnabled(agentId, id, on) }),
      (a) =>
        this.#runtime.track("plugin_toggled", {
          agent: agentOf(agentId),
          enabled: on,
          result: pluginResultOf(a),
        }),
    );
  };

  addPluginSource = (locationId: string, agentId: string, location: string) =>
    this.#pluginAction(
      locationId,
      async (c) => ({ source: await c.addPluginSource(agentId, location) }),
      (a) =>
        this.#runtime.track("plugin_source_added", {
          agent: agentOf(agentId),
          result: pluginResultOf(a),
          kind: "source" in a ? a.source.kind : "other",
        }),
    );

  removePluginSource = (locationId: string, agentId: string, id: string) =>
    this.#pluginAction(
      locationId,
      async (c) => {
        await c.removePluginSource(agentId, id);
        return { removed: true as const };
      },
      (a) =>
        this.#runtime.track("plugin_source_removed", {
          agent: agentOf(agentId),
          result: pluginResultOf(a),
        }),
    );

  refreshPluginSources = (locationId: string, agentId: string) =>
    this.#pluginAction(
      locationId,
      async (c) => {
        await c.refreshPluginSources(agentId);
        return { refreshed: true as const };
      },
      (a) =>
        this.#runtime.track("plugin_sources_refreshed", {
          agent: agentOf(agentId),
          result: pluginResultOf(a),
        }),
    );
}
