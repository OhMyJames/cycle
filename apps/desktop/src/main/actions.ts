import { agentOf, renameWhereOf, settingOf, sizeOf, viaOf } from "@cycle/analytics/events";
import type { CycleClient } from "@cycle/client";
import { CycleErrorCode } from "@cycle/protocol";
import type * as UI from "@cycle/ui";
import { ENVIRONMENT_REFUSALS } from "@cycle/ui/api";
import { authorizeInBrowser } from "./connector-auth.ts";
import type { Environments } from "./environments.ts";
import { messageOf, type Runtime } from "./runtime.ts";
import type { SessionWatcher } from "./watcher.ts";

const PROBLEMS = new Set(
  "invalid_name reserved_header invalid_cwd name_taken insecure_url state_mismatch no_registration managed auth_rejected unreachable".split(
    " ",
  ),
);
const TERMINAL_REASONS = new Set(
  "archived cwd_missing spawn_failed daemon_stopping unknown_action".split(" "),
);
const PLUGIN_REASONS = new Set("not_found needs_command unavailable timeout".split(" "));

type ErrShape = {
  code?: unknown;
  data?: { reason?: unknown; name?: unknown; files?: unknown; commits?: unknown; detail?: unknown };
};
const errOf = (e: unknown): ErrShape => (e ?? {}) as ErrShape;

export const environmentRefusalOf = (error: unknown): UI.EnvironmentRefusal | undefined => {
  const { code, data } = errOf(error);
  if (code !== -32602) return undefined;
  const reason = ENVIRONMENT_REFUSALS.find(
    (r) => r === data?.reason && r !== "missing" && r !== "needs_fix",
  );
  return reason
    ? { reason, ...(typeof data?.name === "string" ? { name: data.name } : {}) }
    : undefined;
};

export const unsavedWorkOf = (error: unknown): UI.UnsavedWork | undefined => {
  const { code, data } = errOf(error);
  if (code !== -32602 || data?.reason !== "unsaved_changes") return undefined;
  const strs = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  return { files: strs(data.files), commits: strs(data.commits) };
};

export const terminalProblemOf = (
  error: unknown,
): { problem: UI.TerminalProblem; message?: string } => {
  const { code, data } = errOf(error);
  if (typeof data?.reason === "string" && TERMINAL_REASONS.has(data.reason))
    return { problem: data.reason as UI.TerminalProblem };
  if (code === CycleErrorCode.TerminalLimit) return { problem: "limit" };
  return code === -32002
    ? { problem: "not_found" }
    : { problem: "failed", message: messageOf(error) };
};

export const connectorProblemOf = (
  error: unknown,
): { problem: UI.ConnectorProblem; message?: string } => {
  const { code, data } = errOf(error);
  if (typeof data?.reason === "string" && PROBLEMS.has(data.reason))
    return { problem: data.reason as UI.ConnectorProblem };
  if (code === -32002) return { problem: "not_found" };
  if (code === CycleErrorCode.ConnectorFailed) return { problem: "unreachable" };
  if (code === -32602) return { problem: "invalid" };
  const msg = messageOf(error);
  return msg.includes("too old to keep connectors")
    ? { problem: "unsupported" }
    : { problem: "failed", message: msg };
};

export const providerProblemOf = (
  error: unknown,
): { problem: UI.ProviderProblem; message?: string } => {
  const { code } = errOf(error);
  return code === -32002
    ? { problem: "not_found" }
    : { problem: code === -32602 ? "invalid" : "failed", message: messageOf(error) };
};

const vaultProblemOf = (error: unknown): { problem: UI.VaultProblem; message?: string } => ({
  problem: errOf(error).code === -32602 ? "invalid" : "failed",
  message: messageOf(error),
});

export const pluginProblemOf = (error: unknown): UI.PluginFailure => {
  const { code, data } = errOf(error);
  const detail = typeof data?.detail === "string" && data.detail !== "" ? data.detail : undefined;
  if (typeof data?.reason === "string" && PLUGIN_REASONS.has(data.reason))
    return {
      problem: data.reason as UI.PluginProblem,
      ...(detail !== undefined ? { message: detail } : {}),
    };
  if (code === -32002) return { problem: "not_found" };
  const msg = messageOf(error);
  return msg.includes("too old to keep plugins")
    ? { problem: "unsupported" }
    : { problem: "failed", message: detail ?? msg };
};

const runAction = async <T extends object, F extends object>(
  act: () => Promise<T>,
  problemOf: (error: unknown) => F,
  report?: (answer: T | F) => void,
): Promise<T | F> => {
  let answer: T | F;
  try {
    answer = await act();
  } catch (e) {
    answer = problemOf(e);
  }
  try {
    report?.(answer);
  } catch {}
  return answer;
};

const plugRes = (a: object): UI.PluginProblem | "ok" =>
  "problem" in a ? (a as UI.PluginFailure).problem : "ok";
const withDocReason = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (e) {
    const r = errOf(e).data?.reason;
    if (typeof r === "string" && e instanceof Error)
      throw new Error(`[${r}] ${e.message}`, { cause: e });
    throw e;
  }
};

export class LocationActions {
  readonly #rt: Runtime;
  readonly #watcher: SessionWatcher;
  protected readonly environmentStore: Environments;
  #signIn: AbortController | undefined;

  constructor(runtime: Runtime, watcher: SessionWatcher, environments: Environments) {
    this.#rt = runtime;
    this.#watcher = watcher;
    this.environmentStore = environments;
  }
  #c = (id: string): CycleClient => this.#rt.connection(id).client;

  createSession(
    locationId: string,
    params: Omit<UI.NewSession, "origin"> & {
      environmentId?: undefined;
      origin?: UI.SessionOrigin;
    },
  ): Promise<string>;
  createSession(
    locationId: string,
    params: Omit<UI.NewSession, "origin"> & { origin?: UI.SessionOrigin },
  ): Promise<string | { problem: UI.EnvironmentRefusal }>;
  async createSession(
    loc: string,
    p: Omit<UI.NewSession, "origin"> & { origin?: UI.SessionOrigin },
  ): Promise<string | { problem: UI.EnvironmentRefusal }> {
    const conn = this.#rt.connection(loc);
    let environment: UI.Environment | undefined;
    if (p.environmentId !== undefined) {
      const snap = await this.environmentStore.snapshot(p.environmentId);
      if ("problem" in snap) return snap;
      environment = snap;
    }
    const { environmentId: _chosen, ...rest } = p;
    if (p.worktree !== undefined && conn.client.capabilities.worktrees !== true)
      throw new Error("This daemon is too old to make a worktree");
    let sid: string;
    try {
      sid = await conn.client.newSession({ ...rest, ...(environment ? { environment } : {}) });
    } catch (e) {
      if (errOf(e).code === -32000) {
        this.#rt.track("agent_auth_required", {
          agent: agentOf(p.agent ?? ""),
          location: this.#rt.kindOf(loc),
        });
        const d = e instanceof Error ? e.message : "Authentication required";
        throw Object.assign(
          new Error(d.includes("-32000") ? d : `Authentication required (-32000): ${d}`),
          { code: -32000 },
        );
      }
      const refused = environmentRefusalOf(e);
      if (refused) return { problem: refused };
      throw e;
    }
    conn.made.set(sid, p.cwd);
    conn.madeAgent.set(sid, p.agent ?? "");
    this.#rt.track("session_created", {
      agent: agentOf(p.agent ?? ""),
      location: this.#rt.kindOf(loc),
      configured: Object.keys(p.config ?? {}).length > 0,
      worktree: p.worktree !== undefined,
    });
    return sid;
  }

  async prompt(
    loc: string,
    sid: string,
    content: string | UI.PromptBlock[],
    o: { steer?: boolean; via?: unknown } = {},
  ): Promise<void> {
    const blocks =
      typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
    const ps = this.#rt.options.promptSuggestions;
    await this.#c(loc).prompt(sid, blocks as Parameters<CycleClient["prompt"]>[1], {
      ...(o.steer === true ? { steer: true } : {}),
      ...(ps ? { promptSuggestions: ps() } : {}),
    });
    const cnt = (t: string) => blocks.filter((b) => b.type === t).length;
    this.#rt.track("prompt_sent", {
      agent: this.#rt.agentOf(loc, sid),
      location: this.#rt.kindOf(loc),
      size: sizeOf(blocks.reduce((n, b) => n + (b.type === "text" ? b.text.length : 0), 0)),
      images: cnt("image"),
      files: cnt("resource"),
      mentions: cnt("resource_link"),
      steered: o.steer === true,
      via: viaOf(o.via),
    });
  }

  async cancel(id: string, sid: string): Promise<void> {
    await this.#c(id).cancel(sid);
    this.#rt.track("prompt_cancelled", { agent: this.#rt.agentOf(id, sid) });
  }

  listFolders = (id: string, path?: string, hidden?: boolean) =>
    this.#c(id).listFolders(path, hidden);
  planUsage = (id: string) => this.#c(id).readPlanUsage();
  readTrust = (id: string, path: string) => this.#c(id).readTrust(path);
  setTrust = (id: string, path: string, trusted: boolean) => this.#c(id).setTrust(path, trusted);
  searchFiles = (id: string, w: { sessionId: string } | { cwd: string }, q: string) =>
    this.#c(id).searchFiles("sessionId" in w ? w.sessionId : { cwd: w.cwd }, q);
  listFiles = (id: string, sid: string, path: string) => this.#c(id).listFiles(sid, path);
  readFile = (id: string, sid: string, path: string, offset?: number, sc?: UI.FileReadScope) =>
    this.#c(id).readFile(sid, path, offset, sc === "artifact" ? "artifact" : undefined);
  docRead = (id: string, sid: string, path: string) =>
    withDocReason(() => this.#c(id).docRead(sid, path));
  docComment = (
    id: string,
    sid: string,
    c: { path: string; version: string; anchor: UI.DocAnchor; intent: UI.DocIntent; text: string },
  ) => withDocReason(() => this.#c(id).docComment({ sessionId: sid, ...c }));
  docReadStored = (id: string, documentId: string, version?: number) =>
    withDocReason(() =>
      this.#c(id).docRead({ documentId, ...(version !== undefined ? { version } : {}) }),
    );
  docCommentStored = (id: string, c: UI.StoredDocCommentInput) =>
    withDocReason(() => this.#c(id).docComment(c));
  readDocument = (id: string, documentId: string, version?: number) =>
    withDocReason(() => this.#c(id).readDocument(documentId, version));
  listDocuments = (id: string, projectKey: string) =>
    withDocReason(() => this.#c(id).listDocuments(projectKey));
  listTerminals = (id: string, sid: string) => this.#c(id).listTerminals(sid);

  createTerminal(id: string, sid: string, cols: number, rows: number, actionId?: unknown) {
    const act = typeof actionId === "string" ? actionId : undefined;
    return runAction(
      () => this.#c(id).createTerminal(sid, cols, rows, act),
      terminalProblemOf,
      (a) => {
        if (act !== undefined && !("problem" in a)) this.#rt.track("environment_action_run", {});
      },
    );
  }
  attachTerminal = (id: string, tid: string) => this.#c(id).attachTerminal(tid);
  detachTerminal = (id: string, tid: string) => this.#c(id).detachTerminal(tid);
  terminalInput = (id: string, tid: string, data: string) => this.#c(id).terminalInput(tid, data);
  resizeTerminal = (id: string, tid: string, cols: number, rows: number) =>
    this.#c(id).resizeTerminal(tid, cols, rows);
  closeTerminal = (id: string, tid: string) => this.#c(id).closeTerminal(tid);
  workspaceStatus = (id: string, sid: string) => this.#c(id).workspaceStatus(sid);
  workspaceFile = (id: string, sid: string, path: string) => this.#c(id).workspaceFile(sid, path);

  async ackReturn(id: string, sid: string, returnId: string): Promise<void> {
    if (await this.#c(id).ackReturn(sid, returnId)) this.#rt.track("queue_return_restored", {});
  }
  dequeue = async (id: string, sid: string, qid: string) =>
    (await this.#c(id).dequeue(sid, qid)) as UI.PromptBlock[];

  async setSessionConfig(id: string, sid: string, configId: string, value: string) {
    await this.#c(id).setConfig(sid, configId, value);
    this.#rt.track("session_config_changed", { setting: settingOf(configId) });
  }
  async renameSession(id: string, sid: string, title: string, where?: unknown) {
    await this.#c(id).rename(sid, title);
    this.#rt.track("session_renamed", { where: renameWhereOf(where) });
  }
  async dismissBackground(id: string, sid: string, taskIds: string[]): Promise<void> {
    const count = await this.#c(id).dismissBackground(sid, taskIds);
    if (count > 0) this.#rt.track("background_dismissed", { count });
  }
  async stopSubagent(
    id: string,
    sid: string,
    childId: string,
    background: boolean,
  ): Promise<boolean> {
    const stopping = await this.#c(id).stopSubagent(sid, childId);
    if (stopping) this.#rt.track("subagent_stopped", { background: background === true });
    return stopping;
  }
  async archiveSession(id: string, sid: string, archived: boolean): Promise<void> {
    await this.#c(id).archive(sid, archived);
    this.#rt.track("session_archived", { archived });
  }
  async markRead(id: string, sid: string): Promise<void> {
    const conn = this.#rt.connection(id);
    const row = (await this.#watcher.refresh(id, conn)).find((s) => s.sessionId === sid);
    if (row) await conn.client.markRead(sid, row.lastSeq);
  }

  async deleteSession(
    id: string,
    sid: string,
    discardWorktree?: boolean,
  ): Promise<{ unsaved: UI.UnsavedWork } | undefined> {
    const conn = this.#rt.connection(id);
    try {
      await conn.client.delete(sid, discardWorktree === true ? { discardWorktree: true } : {});
    } catch (e) {
      const unsaved = unsavedWorkOf(e);
      if (unsaved) return { unsaved };
      throw e;
    }
    this.#watcher.deleted(conn, sid);
    this.#rt.track("session_deleted", {});
    if (discardWorktree === true) this.#rt.track("worktree_discarded", {});
    return undefined;
  }

  async gitBranches(id: string, cwd: string): Promise<UI.GitBranches | null> {
    try {
      return await this.#c(id).gitBranches(cwd);
    } catch (e) {
      if (errOf(e).data?.reason === "not_a_repository") return null;
      throw e;
    }
  }

  agents = async (id: string): Promise<UI.AgentInfo[]> => (await this.#c(id).agents()).agents;
  agentDefaults = (id: string, agent: string) => this.#c(id).agentDefaults(agent);
  async setAgentDefaults(id: string, agent: string, config: Record<string, string>) {
    await this.#c(id).setAgentDefaults(agent, config);
    this.#rt.track("agent_defaults_saved", { agent: agentOf(agent) });
  }

  listConnectors = (id: string) => this.#c(id).listConnectors();
  addConnector = (id: string, draft: UI.ConnectorDraft): Promise<UI.ConnectorAnswer> =>
    runAction(
      async () => ({ connector: await this.#c(id).addConnector(draft) }),
      connectorProblemOf,
      (a) => {
        if ("connector" in a) {
          const c = a.connector;
          this.#rt.track("connector_added", {
            transport: c.transport.type,
            auth: c.auth.type,
            secrets: c.secrets.headers.length + c.secrets.env.length,
          });
        }
      },
    );

  updateConnector = (
    loc: string,
    id: string,
    change: UI.ConnectorChange,
  ): Promise<UI.ConnectorAnswer> => {
    const onlyEnabled = Object.keys(change).every((k) => k === "enabled");
    return runAction(
      async () => ({ connector: await this.#c(loc).updateConnector({ id, ...change }) }),
      connectorProblemOf,
      (a) => {
        if ("connector" in a) {
          const kind =
            onlyEnabled && change.enabled !== undefined
              ? change.enabled
                ? "enabled"
                : "disabled"
              : "edited";
          this.#rt.track("connector_changed", { change: kind });
        }
      },
    );
  };

  removeConnector = (loc: string, id: string) => {
    let transport: UI.ConnectorInfo["transport"]["type"] | undefined;
    return runAction(
      async () => {
        const c = this.#c(loc);
        transport = (await c.listConnectors()).find((x) => x.id === id)?.transport.type;
        await c.removeConnector(id);
        return { removed: true as const };
      },
      connectorProblemOf,
      (a) => {
        if ("removed" in a && transport) this.#rt.track("connector_removed", { transport });
      },
    );
  };

  readStorage = (id: string) => this.#c(id).readStorage();
  async cleanStorage(id: string, agent: string): Promise<UI.StorageCleanAnswer> {
    const ans = await this.#c(id).cleanStorage(agent);
    this.#rt.track("storage_cleaned", {
      agent: agentOf(agent),
      result: ans.cleaned ? "ok" : ans.problem,
    });
    return ans;
  }

  listProviders = (id: string) => this.#c(id).listProviders();
  providerCatalog = (id: string, kind: string) => this.#c(id).providerCatalog(kind);
  saveProvider = (id: string, draft: UI.ProviderDraft): Promise<UI.ProviderAnswer> =>
    runAction(async () => ({ provider: await this.#c(id).saveProvider(draft) }), providerProblemOf);
  removeProvider = (loc: string, id: string) =>
    runAction(async () => {
      await this.#c(loc).removeProvider(id);
      return { removed: true as const };
    }, providerProblemOf);

  listVault = (id: string) => this.#c(id).listVault();
  setVaultItem = (id: string, key: string, value: string): Promise<UI.VaultAnswer> =>
    runAction(
      async () => {
        await this.#c(id).setVaultItem(key, value);
        return { done: true as const };
      },
      vaultProblemOf,
      (a) => {
        if ("done" in a) this.#rt.track("vault_item_saved", {});
      },
    );
  removeVaultItem = (id: string, key: string): Promise<UI.VaultAnswer> =>
    runAction(
      async () => {
        await this.#c(id).removeVaultItem(key);
        return { done: true as const };
      },
      vaultProblemOf,
      (a) => {
        if ("done" in a) this.#rt.track("vault_item_removed", {});
      },
    );

  async authorizeConnector(
    loc: string,
    id: string,
  ): Promise<UI.ConnectorAnswer | { cancelled: true }> {
    this.#signIn?.abort();
    const signIn = new AbortController();
    this.#signIn = signIn;
    try {
      return await runAction<UI.ConnectorAnswer | { cancelled: true }, UI.ConnectorAnswer>(
        async () => {
          const [c, open, tm] = [
            this.#c(loc),
            this.#rt.options.openBrowser,
            this.#rt.options.authTimeoutMs,
          ];
          if (!open) throw new Error("This app cannot open a browser");
          const out = await authorizeInBrowser({
            start: (u) => c.startConnectorAuth(id, u),
            finish: (p) => c.finishConnectorAuth(p),
            open,
            signal: signIn.signal,
            ...(tm !== undefined ? { timeoutMs: tm } : {}),
          });
          return out.kind === "cancelled"
            ? { cancelled: true }
            : out.kind === "refused"
              ? { problem: "auth_rejected" }
              : { connector: out.value };
        },
        connectorProblemOf,
        (a) =>
          this.#rt.track("connector_authorized", {
            result: "cancelled" in a ? "cancelled" : "problem" in a ? "failed" : "ok",
          }),
      );
    } finally {
      if (this.#signIn === signIn) this.#signIn = undefined;
    }
  }
  cancelConnectorAuth = async (): Promise<void> => this.#signIn?.abort();
  signOutConnector = (loc: string, id: string): Promise<UI.ConnectorAnswer> =>
    runAction(
      async () => ({ connector: await this.#c(loc).clearConnectorAuth(id) }),
      connectorProblemOf,
      (a) => {
        if ("connector" in a) this.#rt.track("connector_signed_out", {});
      },
    );

  #plug = <T extends object>(
    loc: string,
    act: (c: CycleClient) => Promise<T>,
    report: (a: T | UI.PluginFailure) => void,
  ) => runAction(() => act(this.#c(loc)), pluginProblemOf, report);
  listPlugins = (id: string, agentId: string) => this.#c(id).listPlugins(agentId);
  availablePlugins = (
    id: string,
    q: { agentId: string; sourceId?: string; query?: string; cursor?: string; limit?: number },
  ) => this.#c(id).availablePlugins(q);

  installPlugin = (loc: string, a: string, id: string) =>
    this.#plug(
      loc,
      async (c) => ({ plugin: await c.installPlugin(a, id) }),
      (r) =>
        this.#rt.track("plugin_installed", {
          agent: agentOf(a),
          result: plugRes(r),
          servers: "plugin" in r ? (r.plugin.servers?.length ?? 0) : 0,
        }),
    );
  uninstallPlugin = (loc: string, a: string, id: string) =>
    this.#plug(
      loc,
      async (c) => {
        await c.uninstallPlugin(a, id);
        return { removed: true as const };
      },
      (r) => this.#rt.track("plugin_removed", { agent: agentOf(a), result: plugRes(r) }),
    );
  updatePlugin = (loc: string, a: string, id: string) =>
    this.#plug(
      loc,
      (c) => c.updatePlugin(a, id),
      (r) =>
        this.#rt.track("plugin_updated", {
          agent: agentOf(a),
          result: plugRes(r),
          updated: "updated" in r && r.updated,
        }),
    );
  setPluginEnabled = (loc: string, a: string, id: string, enabled: boolean) => {
    const on = enabled === true;
    return this.#plug(
      loc,
      async (c) => ({ plugin: await c.setPluginEnabled(a, id, on) }),
      (r) =>
        this.#rt.track("plugin_toggled", { agent: agentOf(a), enabled: on, result: plugRes(r) }),
    );
  };
  addPluginSource = (loc: string, a: string, location: string) =>
    this.#plug(
      loc,
      async (c) => ({ source: await c.addPluginSource(a, location) }),
      (r) =>
        this.#rt.track("plugin_source_added", {
          agent: agentOf(a),
          result: plugRes(r),
          kind: "source" in r ? r.source.kind : "other",
        }),
    );
  removePluginSource = (loc: string, a: string, id: string) =>
    this.#plug(
      loc,
      async (c) => {
        await c.removePluginSource(a, id);
        return { removed: true as const };
      },
      (r) => this.#rt.track("plugin_source_removed", { agent: agentOf(a), result: plugRes(r) }),
    );
  refreshPluginSources = (loc: string, a: string) =>
    this.#plug(
      loc,
      async (c) => {
        await c.refreshPluginSources(a);
        return { refreshed: true as const };
      },
      (r) => this.#rt.track("plugin_sources_refreshed", { agent: agentOf(a), result: plugRes(r) }),
    );
}
