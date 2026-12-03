import { rmSync } from "node:fs";
import { isAbsolute } from "node:path";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { assertNoReplayFrom, askForm as sendAskForm } from "@cycle/harness/adapter";
import { LineJsonRpcProcess, type LineRpcOptions, RpcError } from "@cycle/harness/line-rpc";
import {
  describePromptProblem,
  META,
  normalizePrompt,
  type SessionPluginLoad,
  sessionPluginLoadsOf,
} from "@cycle/protocol";
import { approval } from "./approval.ts";
import * as Ask from "./ask.ts";
import { itemUpdate } from "./items.ts";
import { PLAN_USAGE_UPDATE, planWindowsOf } from "./plan-usage.ts";
import {
  CODEX_NOTIFICATION_METHODS,
  CODEX_PROMPT_CAPABILITIES,
  CODEX_VERSION,
  codexAppServerArgs,
} from "./protocol.ts";
import * as Prov from "./providers.ts";
import { workspaceProfile } from "./sandbox.ts";
import * as Cfg from "./settings.ts";
import type * as W from "./wire.generated.ts";

export type AdapterConfig = {
  env: Record<string, string>;
  sessionEnv?: Record<string, string>;
  codexExecutable: string;
  denyRead?: string[];
  providers?: Prov.AdapterProviders;
  onServerExit?: () => void;
};
export { RpcError as CodexRpcError };

const rpcOpts = (c: AdapterConfig): LineRpcOptions => {
  if (
    !c.env.HOME ||
    !c.env.CODEX_HOME ||
    !isAbsolute(c.env.HOME) ||
    !isAbsolute(c.env.CODEX_HOME) ||
    !isAbsolute(c.codexExecutable)
  )
    throw new Error("Codex needs an explicit home, config directory and executable");
  return {
    name: "Codex app-server",
    executable: c.codexExecutable,
    args: codexAppServerArgs(),
    cwd: c.env.CODEX_HOME,
    env: c.env,
    jsonrpc: false,
    timeoutMs: 20_000,
  };
};

class AppServer extends LineJsonRpcProcess {
  constructor(
    c: AdapterConfig,
    onNotification: (m: string, p: unknown) => void,
    onExit: (e: Error) => void,
    onRequest: (m: string, p: unknown) => Promise<unknown>,
  ) {
    super(rpcOpts(c), { onNotification, onRequest, onExit });
  }
  async initialize() {
    const res = await this.request<{ userAgent?: string }>("initialize", {
      clientInfo: { name: "cycle", title: null, version: "1" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    if (typeof res.userAgent !== "string" || !res.userAgent.includes(CODEX_VERSION))
      throw new Error(`Codex app-server version is not the pinned ${CODEX_VERSION}`);
    this.notify("initialized", undefined);
  }
}

export const serverName = (name: string) => name.replace(/[^A-Za-z0-9_-]+/g, "_") || "mcp";

export const turnErrorMessage = (error: W.TurnError | null | undefined): string | undefined =>
  error?.codexErrorInfo === "unauthorized"
    ? "Codex is not signed in. Run `cycle login codex` on the daemon's machine."
    : error?.message;

const newTurn = () => ({
  id: undefined as string | undefined,
  cancelled: false,
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
  approvals: new AbortController(),
  streamed: new Set<string>(),
  tools: new Set<string>(),
  compactions: new Set<string>(),
});
type Turn = ReturnType<typeof newTurn>;

const kvPairs = (items: unknown) =>
  Object.fromEntries(
    ((items ?? []) as { name: string; value: string }[]).map((e) => [e.name, e.value]),
  );

export function createAdapter(config: AdapterConfig) {
  let [session, server, owner, turn] = [
    undefined as string | undefined,
    undefined as AppServer | undefined,
    undefined as acp.AgentContext | undefined,
    undefined as Turn | undefined,
  ];
  let [mode, catalog, onProviders, model, effort] = [
    "default" as Cfg.Mode,
    [] as Cfg.Catalog,
    false,
    "default",
    "default",
  ];
  let [threadModel, threadEffort, sentPlan, closing] = [
    undefined as string | undefined,
    null as string | null,
    false,
    false,
  ];
  let [additionalDirectories, sandboxNamed, catalogDir, clientCanElicit] = [
    [] as string[],
    false,
    undefined as string | undefined,
    false,
  ];
  let [cwd, skills, planUsage, sandboxNoticed, skillsLoad, skillsLoading] = [
    undefined as string | undefined,
    [] as W.SkillMetadata[],
    "",
    false,
    0,
    undefined as Promise<void> | undefined,
  ];
  const [children, allowedPrefixes, childTurns, childStreamed, childAsks, childEnded] = [
    new Set<string>(),
    new Set<string>(),
    new Map<string, string>(),
    new Set<string>(),
    new Map<string, AbortController>(),
    new Set<string>(),
  ];
  let childApprovals = new AbortController();

  const clearCatalog = () => {
    const dir = catalogDir;
    catalogDir = undefined;
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  };
  const childSignal = (tid: string) => {
    let asks = childAsks.get(tid);
    if (!asks) {
      asks = new AbortController();
      childAsks.set(tid, asks);
    }
    return AbortSignal.any([childApprovals.signal, asks.signal]);
  };
  const endChildAsks = (tid: string) => {
    childAsks.get(tid)?.abort();
    childAsks.delete(tid);
  };
  const notifyFor = (sessionId: string, update: acp.SessionUpdate) => {
    if (owner)
      void owner.notify(acp.methods.client.session.update, { sessionId, update }).catch(() => {});
  };
  const notify = (u: acp.SessionUpdate) => {
    if (session) notifyFor(session, u);
  };
  const emit = (sessionUpdate: string, rest: Record<string, unknown> = {}) =>
    notify({ sessionUpdate, ...rest } as unknown as acp.SessionUpdate);
  const emitTo = (tid: string, sessionUpdate: string, rest: Record<string, unknown> = {}) =>
    notifyFor(tid, { sessionUpdate, ...rest } as unknown as acp.SessionUpdate);

  const subagent = (
    tid: string,
    state: "running" | "idle",
    stopReason?: "end_turn" | "cancelled" | "error",
    ann?: { title?: string | undefined; toolCallId: string; parentId?: string },
  ) => {
    if (state === "idle") {
      if (childEnded.has(tid)) return;
      childEnded.add(tid);
      endChildAsks(tid);
    } else childEnded.delete(tid);
    const meta = ann
      ? {
          ...(ann.title ? { title: ann.title } : {}),
          capabilities: { cancel: {} },
          _meta: {
            "cycle/subagent": {
              toolCallId: ann.toolCallId,
              ...(ann.parentId ? { parentId: ann.parentId } : {}),
            },
          },
        }
      : {};
    emit("subagent_update", {
      sessionId: tid,
      state: { state, ...(stopReason ? { stopReason } : {}) },
      ...meta,
    });
  };

  const commands = (): acp.AvailableCommand[] => {
    const seen = new Set(["compact"]);
    const list: acp.AvailableCommand[] = [
      { type: "command", name: "compact", description: "Compact the Codex conversation context." },
    ];
    for (const s of skills) {
      if (!s.enabled || seen.has(s.name)) continue;
      seen.add(s.name);
      list.push({
        type: "command",
        name: s.name,
        description: s.interface?.shortDescription ?? s.shortDescription ?? s.description,
        input: { type: "text", hint: "What to do with it" },
      } as acp.AvailableCommand);
    }
    return list;
  };

  const loadSkills = (reload = false) => {
    if (!server || cwd === undefined) return Promise.resolve();
    const load = ++skillsLoad;
    skillsLoading = server
      .request<W.SkillsListResponse>("skills/list", { cwds: [cwd], forceReload: reload })
      .then((listed) => {
        if (load === skillsLoad) skills = listed.data.flatMap((e) => e.skills);
      })
      .catch(() => {});
    return skillsLoading;
  };

  const tellPlanUsage = (snapshot: W.GetAccountRateLimitsResponse["rateLimits"] | undefined) => {
    const windows = planWindowsOf(snapshot);
    const key = JSON.stringify(windows);
    if (!windows.length || key === planUsage) return;
    planUsage = key;
    emit(PLAN_USAGE_UPDATE, { windows, at: Date.now() });
  };

  const askForm = (form: Ask.Form, signal?: AbortSignal): Promise<Ask.FormAnswer> =>
    sendAskForm(owner, session, clientCanElicit, form, signal);

  const serverRequest = async (method: string, raw: unknown) => {
    const tid = (raw as { threadId?: string } | undefined)?.threadId ?? "";
    const child = children.has(tid);
    const signal = child ? childSignal(tid) : turn?.approvals.signal;
    if (method === "item/tool/requestUserInput") {
      const p = raw as W.ToolRequestUserInputParams;
      const ans =
        child || (tid === session && !!turn)
          ? await askForm(Ask.questionForm(p), signal)
          : "unavailable";
      return Ask.questionAnswers(p, ans);
    }
    if (method === "mcpServer/elicitation/request") {
      const form = Ask.elicitationForm(raw as W.McpServerElicitationRequestParams);
      const ans =
        form && (child || tid === session)
          ? await askForm(form, signal ?? childApprovals.signal)
          : undefined;
      return Ask.elicitationAnswer(ans);
    }
    return approval(
      method,
      raw,
      owner,
      session,
      turn?.id,
      signal,
      (id) => children.has(id),
      allowedPrefixes,
    );
  };

  const finish = (stopReason: "end_turn" | "error" | "cancelled", message?: string) => {
    if (!turn) return;
    turn.approvals.abort();
    clearTimeout(turn.timer);
    for (const compactionId of turn.compactions)
      emit("compaction_update", { compactionId, status: "failed" });
    const toolStatus = stopReason === "cancelled" ? "cancelled" : "failed";
    for (const toolCallId of turn.tools)
      emit("tool_call_update", { toolCallId, status: toolStatus });
    turn = undefined;
    const error =
      stopReason === "error"
        ? { error: { code: -32603, message: message ?? "Codex turn failed" } }
        : {};
    emit("state_update", { state: "idle", stopReason, ...error });
  };

  const interrupt = (active: Turn) => {
    if (active.id && server)
      void server.request("turn/interrupt", { threadId: session, turnId: active.id }).catch((e) => {
        if (turn === active) server?.close(e);
      });
  };

  const event = (method: string, raw: unknown) => {
    if (!(CODEX_NOTIFICATION_METHODS as readonly string[]).includes(method)) return;
    if (method === "account/rateLimits/updated") {
      if (session) tellPlanUsage((raw as W.AccountRateLimitsUpdatedNotification).rateLimits);
      return;
    }
    if (method === "skills/changed") {
      if (session)
        void loadSkills(true).then(() =>
          emit("available_commands_update", { availableCommands: commands() }),
        );
      return;
    }
    if (!raw || typeof raw !== "object" || !("threadId" in raw) || typeof raw.threadId !== "string")
      return;
    const tid = raw.threadId;
    if (!tid || (tid !== session && !children.has(tid))) return;
    const child = tid !== session;
    if (method === "thread/name/updated") {
      if (!child)
        emit("session_info_update", {
          title: (raw as W.ThreadNameUpdatedNotification).threadName ?? null,
        });
      return;
    }
    if (method === "thread/tokenUsage/updated") {
      const { tokenUsage: tu } = raw as W.ThreadTokenUsageUpdatedNotification;
      if (tu.modelContextWindow !== null)
        emitTo(tid, "usage_update", { used: tu.last.totalTokens, size: tu.modelContextWindow });
      return;
    }
    const active = turn;
    if (
      (!child && !active) ||
      (!child && active?.id && "turnId" in raw && raw.turnId !== active.id)
    )
      return;
    const streamed = active?.streamed ?? childStreamed;

    if (method === "turn/started") {
      const started = (raw as { turn?: { id?: unknown } }).turn?.id;
      if (child) {
        if (typeof started === "string") childTurns.set(tid, started);
        subagent(tid, "running");
      } else if (active && active.id === undefined && typeof started === "string") {
        active.id = started;
        if (active.cancelled) interrupt(active);
      }
      return;
    }
    if (child && "turnId" in raw && typeof raw.turnId === "string") childTurns.set(tid, raw.turnId);
    if (method === "turn/completed") {
      const res = (raw as W.TurnCompletedNotification).turn;
      const stop =
        res.status === "interrupted"
          ? "cancelled"
          : res.status === "completed"
            ? "end_turn"
            : "error";
      if (child) {
        childTurns.delete(tid);
        subagent(tid, "idle", stop);
      } else if (!active?.id || res.id === active.id) finish(stop, turnErrorMessage(res.error));
    } else if (method === "item/started" || method === "item/completed") {
      const [{ item }, done] = [raw as W.ItemCompletedNotification, method === "item/completed"];
      if (item.type === "contextCompaction") {
        if (!child && active) {
          if (done) active.compactions.delete(item.id);
          else active.compactions.add(item.id);
        }
        return emitTo(tid, "compaction_update", {
          compactionId: item.id,
          status: done ? "completed" : "in_progress",
        });
      }
      if (item.type === "subAgentActivity" && !done) {
        if (item.kind === "started") {
          children.add(item.agentThreadId);
          const title = item.agentPath.split("/").filter(Boolean).at(-1);
          subagent(item.agentThreadId, "running", undefined, {
            title,
            toolCallId: item.id,
            ...(child ? { parentId: tid } : {}),
          });
        } else if (
          (item.kind === "interrupted" || item.kind === "completed") &&
          children.has(item.agentThreadId)
        )
          subagent(
            item.agentThreadId,
            "idle",
            item.kind === "interrupted" ? "cancelled" : "end_turn",
          );
      }
      const update = itemUpdate(item, done, streamed.has(item.id), `${session ?? "codex"}-plan`);
      if (!child && active && update?.sessionUpdate === "tool_call_update") {
        if (done) active.tools.delete(item.id);
        else active.tools.add(item.id);
      }
      if (update) notifyFor(tid, update);
      if (
        done &&
        !sandboxNoticed &&
        item.type === "commandExecution" &&
        /bwrap: No permissions to create a new namespace/.test(item.aggregatedOutput ?? "")
      ) {
        sandboxNoticed = true;
        emit("notice", {
          severity: "warning",
          title:
            "Codex's sandbox cannot start on this machine, so its commands fail. Run Cycle where unprivileged user namespaces are allowed (in Docker: --security-opt seccomp=unconfined --security-opt apparmor=unconfined), or choose Full access.",
        });
      }
      if (item.type === "collabAgentToolCall") {
        for (const r of item.receiverThreadIds) {
          children.add(r);
          const s = item.agentsStates[r]?.status;
          subagent(
            r,
            (s === undefined ? !done : s === "running" || s === "pendingInit") ? "running" : "idle",
          );
        }
      }
    } else if (method === "turn/plan/updated") {
      const p = raw as W.TurnPlanUpdatedNotification;
      const entries = p.plan.map((i) => ({
        content: i.step,
        priority: "medium",
        status: i.status === "inProgress" ? "in_progress" : i.status,
      }));
      emitTo(tid, "plan_update", {
        plan: { type: "items", planId: `${p.threadId}-tasks`, entries },
      });
    } else if (method === "item/plan/delta") {
      const d = raw as W.PlanDeltaNotification;
      emitTo(tid, "agent_message_chunk", {
        messageId: d.itemId,
        content: { type: "text", text: d.delta },
      });
    } else if (
      method === "item/agentMessage/delta" ||
      method === "item/reasoning/textDelta" ||
      method === "item/reasoning/summaryTextDelta"
    ) {
      const { itemId, delta } = raw as W.AgentMessageDeltaNotification;
      streamed.add(itemId);
      const kind =
        method === "item/agentMessage/delta" ? "agent_message_chunk" : "agent_thought_chunk";
      emitTo(tid, kind, { messageId: itemId, content: { type: "text", text: delta } });
    }
  };

  const requireSession = (id: string) => {
    if (id !== session || !server) throw new acp.RequestError(-32002, "Codex session unavailable");
    return server;
  };
  const optionsOf = () => Cfg.options(mode, catalog, model, effort, threadModel);
  const supports = (forModel: string, val: string) =>
    Cfg.effortsOf(catalog, forModel, threadModel).some((i) => i.reasoningEffort === val);

  const turnSettings = () => {
    const chosenModel = model !== "default" ? model : threadModel;
    const chosenEffort =
      effort !== "default"
        ? effort
        : model === "default"
          ? threadEffort
          : (catalog.find((i) => i.model === model)?.defaultReasoningEffort ?? null);
    const plan = mode === "plan";
    const collaborationMode =
      chosenModel !== undefined && (plan || sentPlan)
        ? {
            mode: plan ? "plan" : "default",
            settings: {
              model: chosenModel,
              reasoning_effort: chosenEffort,
              developer_instructions: null,
            },
          }
        : undefined;
    if (collaborationMode) sentPlan = plan;
    const tp = Cfg.turnPolicy(mode, additionalDirectories);
    const { sandboxPolicy, ...withoutSandbox } = tp;
    const keepsProfile = !sandboxNamed && sandboxPolicy.type === "workspaceWrite";
    if (!keepsProfile) sandboxNamed = true;
    return {
      ...(keepsProfile ? withoutSandbox : tp),
      ...(chosenModel !== undefined ? { model: chosenModel } : {}),
      ...(chosenEffort !== null ? { effort: chosenEffort } : {}),
      ...(collaborationMode ? { collaborationMode } : {}),
    };
  };

  const open = async (
    params: acp.NewSessionRequest | acp.ResumeSessionRequest,
    client: acp.AgentContext,
    resume?: acp.ResumeSessionRequest,
  ) => {
    if (server) throw new acp.RequestError(-32600, "This adapter already has a session");
    assertNoReplayFrom(resume?.replayFrom);
    clearCatalog();
    [
      mode,
      sandboxNamed,
      model,
      effort,
      sentPlan,
      cwd,
      skills,
      planUsage,
      sandboxNoticed,
      closing,
      skillsLoading,
    ] = [
      "default",
      false,
      "default",
      "default",
      false,
      params.cwd,
      [],
      "",
      false,
      false,
      undefined,
    ];
    allowedPrefixes.clear();
    childApprovals = new AbortController();
    childAsks.clear();
    childEnded.clear();
    additionalDirectories = params.additionalDirectories ?? [];
    const developerInstructions =
      params.systemPrompt?.mode === "append"
        ? (params.systemPrompt.content as Array<{ type: string; text?: string }>)
            .flatMap((i) => (i.type === "text" ? [i.text ?? ""] : []))
            .join("\n")
        : undefined;
    const taken = new Set<string>();
    const serverKey = (name: string) => {
      const base = serverName(name);
      let key = base;
      for (let n = 2; taken.has(key); n++) key = `${base}_${n}`;
      taken.add(key);
      return key;
    };
    const mcpConfig = Object.fromEntries(
      (params.mcpServers ?? []).map((srv) => {
        if (srv.type === "http")
          return [
            serverKey(String(srv.name)),
            { url: srv.url, http_headers: kvPairs(srv.headers) },
          ];
        if (srv.type === "stdio")
          return [
            serverKey(String(srv.name)),
            { command: srv.command, args: srv.args ?? [], env: kvPairs(srv.env) },
          ];
        throw new acp.RequestError(-32602, "Unsupported MCP transport");
      }),
    );
    let sessionPlugins: SessionPluginLoad[];
    try {
      sessionPlugins = sessionPluginLoadsOf(params._meta);
    } catch (e) {
      throw new acp.RequestError(-32602, e instanceof Error ? e.message : String(e));
    }
    if (sessionPlugins.some((p) => /\./.test(`${p.name}${p.marketplace}`)))
      throw new acp.RequestError(-32602, "A session plugin's name cannot hold a dot");
    const trusted =
      typeof params._meta?.["cycle/trusted"] === "boolean"
        ? params._meta["cycle/trusted"]
        : undefined;
    const envPairs = Object.entries(config.sessionEnv ?? {})
      .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
      .map(([k, v]) => [`shell_environment_policy.set.${k}`, v]);
    let codexConfig: Record<string, unknown> = {
      ...(Object.keys(mcpConfig).length > 0 ? { mcp_servers: mcpConfig } : {}),
      ...Object.fromEntries(envPairs),
      ...(trusted !== undefined
        ? { projects: { [params.cwd]: { trust_level: trusted ? "trusted" : "untrusted" } } }
        : {}),
      ...Object.fromEntries(
        sessionPlugins.map((p) => [`plugins.${p.name}@${p.marketplace}.enabled`, true]),
      ),
      default_permissions: "cycle",
      permissions: {
        cycle: workspaceProfile({
          cwd: params.cwd,
          home: config.env.HOME ?? "",
          additionalDirectories,
          denyRead: config.denyRead,
        }),
      },
    };
    const wanted = params._meta?.[META.model];
    const chosen = config.providers?.models.find((i) => i.id === wanted);
    if (resume && !chosen && typeof wanted === "string" && wanted.includes("/"))
      throw new acp.RequestError(
        -32602,
        `This session runs on ${wanted}, which is no longer in your model providers. Add it back to continue it.`,
      );
    onProviders = chosen !== undefined;
    const srvCfg =
      config.providers && chosen
        ? { ...config, env: { ...config.env, [Prov.PROVIDER_TOKEN_ENV]: config.providers.token } }
        : config;
    const child = new AppServer(
      srvCfg,
      event,
      (err) => {
        finish(turn?.cancelled ? "cancelled" : "error", err.message);
        clearCatalog();
        if (session !== undefined && !closing) config.onServerExit?.();
      },
      serverRequest,
    );
    server = child;
    const { sandbox: _s, ...threadPolicy } = Cfg.policy(mode);
    type Thread = { thread: { id: string }; model?: string; reasoningEffort?: string | null };
    try {
      await child.initialize();
      if (onProviders && config.providers) {
        const bundled = await Prov.loadBundledModels({
          codexExecutable: config.codexExecutable,
          env: config.env,
        });
        const written = await Prov.writeProviderCatalog(
          Prov.providerCatalogDocument(config.providers.models, bundled),
        );
        catalogDir = written.dir;
        codexConfig = {
          ...codexConfig,
          ...Prov.providerThreadConfig(config.providers, written.path),
        };
        catalog = Prov.providerCatalog(config.providers.models);
      } else {
        catalog = [];
        try {
          let cursor: string | null = null;
          do {
            const page: { data: Cfg.Catalog[number][]; nextCursor: string | null } =
              await child.request("model/list", { cursor, limit: 100 });
            catalog = [...catalog, ...page.data];
            cursor = page.nextCursor;
          } while (cursor !== null);
        } catch {
          catalog = [];
        }
      }
      const settings = {
        cwd: params.cwd,
        ...threadPolicy,
        ...(chosen ? { model: chosen.id } : {}),
        config: codexConfig,
        ...(developerInstructions ? { developerInstructions } : {}),
      };
      let result: Thread;
      if (resume) {
        try {
          result = await child.request<Thread>("thread/resume", {
            ...settings,
            threadId: resume.sessionId,
            excludeTurns: true,
          });
        } catch (err) {
          if (
            resume._meta?.["cycle/hadTurn"] === true ||
            !(err instanceof RpcError) ||
            err.code !== -32600 ||
            err.message !== `no rollout found for thread id ${resume.sessionId}`
          )
            throw err;
          result = await child.request<Thread>("thread/start", settings);
        }
      } else result = await child.request<Thread>("thread/start", settings);
      [owner, session, threadModel, threadEffort] = [
        client,
        result.thread.id,
        result.model,
        result.reasoningEffort ?? null,
      ];
      if (resume)
        await client.notify(acp.methods.client.session.update, {
          sessionId: session,
          update: { sessionUpdate: "state_update", state: "idle" },
        });
      void loadSkills().then(() => {
        if (skills.length > 0 && session === result.thread.id)
          emit("available_commands_update", { availableCommands: commands() });
      });
      void child
        .request<W.GetAccountRateLimitsResponse>("account/rateLimits/read", {})
        .then((l) => tellPlanUsage(l.rateLimits))
        .catch(() => {});
      return {
        sessionId: session,
        configOptions: optionsOf(),
        availableCommands: commands(),
        ...(resume && session !== resume.sessionId
          ? { _meta: { "cycle/agentSessionId": session } }
          : {}),
      };
    } catch (err) {
      child.close();
      clearCatalog();
      server = undefined;
      throw err;
    }
  };

  const app = acp
    .agent({ name: "cycle-codex-adapter" })
    .onRequest(acp.methods.agent.initialize, ({ params }) => {
      clientCanElicit =
        (params as { capabilities?: { elicitation?: { form?: unknown } } }).capabilities
          ?.elicitation?.form != null;
      const sCap = {
        prompt: CODEX_PROMPT_CAPABILITIES,
        mcp: { http: {}, stdio: {} },
        additionalDirectories: {},
        systemPrompt: {},
      };
      return {
        protocolVersion: 2,
        info: { name: "cycle-codex-adapter", version: "0.0.0" },
        capabilities: { session: sCap },
      };
    })
    .onRequest(acp.methods.agent.session.new, ({ params, client }) => open(params, client))
    .onRequest(acp.methods.agent.session.resume, ({ params, client }) =>
      open(params, client, params),
    )
    .onRequest(acp.methods.agent.session.setConfigOption, ({ params }) => {
      requireSession(params.sessionId);
      if (params.type !== "id") throw new acp.RequestError(-32602, "Expected an option ID");
      if (params.configId === "mode") {
        const choice = Cfg.modes.find((m) => m.value === params.value);
        if (!choice) throw new acp.RequestError(-32602, "Unknown permission mode");
        mode = choice.value;
      } else if (params.configId === "model") {
        if (typeof params.value !== "string")
          throw new acp.RequestError(-32602, "Expected a string value");
        if (params.value !== "default" && !catalog.some((i) => i.model === params.value)) {
          if (
            (config.providers?.models.some((i) => i.id === params.value) ?? false) !== onProviders
          )
            throw new acp.RequestError(
              -32602,
              onProviders
                ? "This session runs on your own models; start a new session to use Codex's"
                : "This session runs on Codex's models; start a new session to use your own",
            );
          throw new acp.RequestError(-32602, "Unknown Codex model");
        }
        model = params.value;
        if (effort !== "default" && !supports(model, effort)) effort = "default";
      } else if (params.configId === "effort") {
        if (typeof params.value !== "string")
          throw new acp.RequestError(-32602, "Expected a string value");
        if (params.value !== "default" && !supports(model, params.value))
          throw new acp.RequestError(-32602, "Unknown Codex reasoning effort");
        effort = params.value;
      } else throw new acp.RequestError(-32602, "Unknown Codex setting");
      const configOptions = optionsOf();
      emit("config_option_update", { configOptions });
      return { configOptions };
    })
    .onRequest(acp.methods.agent.session.prompt, async ({ params }) => {
      const child = requireSession(params.sessionId);
      if (child.closed) throw new acp.RequestError(-32600, "Codex app-server has exited");
      const compact =
        params._meta?.["cycle/steer"] !== true &&
        params.prompt.length === 1 &&
        params.prompt[0]?.type === "text" &&
        (params.prompt[0] as { text?: unknown }).text === "/compact";
      let input: W.UserInput[] = [];
      if (!compact) {
        const norm = normalizePrompt(params.prompt, CODEX_PROMPT_CAPABILITIES, {
          limits: false,
          pdf: false,
        });
        if (!norm.ok)
          throw new acp.RequestError(-32602, describePromptProblem(norm.problem), norm.problem);
        input = norm.blocks.map((b): W.UserInput => {
          if (b.type === "image")
            return { type: "image", url: `data:${b.mimeType};base64,${b.data}` };
          if (b.type === "link")
            return { type: "text", text: `${b.name}\n${b.uri}`, text_elements: [] };
          if (b.type === "file")
            return { type: "text", text: `${b.uri}\n${b.text}`, text_elements: [] };
          if (b.type === "pdf") throw new acp.RequestError(-32602, "Codex takes no PDF");
          return { type: "text", text: b.text, text_elements: [] };
        });
        const first = input[0];
        const m = first?.type === "text" ? /^\/([^\s/]+)(?=\s|$)/.exec(first.text)?.[1] : undefined;
        if (m && m !== "compact" && first?.type === "text") {
          if (!skills.length) await skillsLoading;
          const skill = skills.find((s) => s.enabled && s.name === m);
          if (skill)
            input = [
              { type: "skill", name: skill.name, path: skill.path },
              { ...first, text: `$${first.text.slice(1)}` },
              ...input.slice(1),
            ];
        }
      }
      if (params._meta?.["cycle/steer"] === true) {
        if (!turn?.id) throw new acp.RequestError(-32600, "No Codex turn is running");
        const messageId = crypto.randomUUID();
        await child.request("turn/steer", {
          threadId: session,
          expectedTurnId: turn.id,
          clientUserMessageId: messageId,
          input,
        });
        emit("user_message", { messageId, content: params.prompt });
        return { messageId };
      }
      if (turn) throw new acp.RequestError(-32600, "A Codex turn is already running");
      const [messageId, active] = [crypto.randomUUID(), newTurn()];
      turn = active;
      emit("user_message", { messageId, content: params.prompt });
      emit("state_update", { state: "running" });
      if (compact) {
        void child.request("thread/compact/start", { threadId: session }).catch((e) => {
          if (turn === active) finish(active.cancelled ? "cancelled" : "error", String(e));
        });
        return { messageId };
      }
      void child
        .request<{ turn: { id: string } }>("turn/start", {
          threadId: session,
          input,
          ...turnSettings(),
        })
        .then(({ turn: started }) => {
          if (turn !== active || active.id !== undefined) return;
          active.id = started.id;
          if (active.cancelled) interrupt(active);
        })
        .catch((e) => {
          if (turn === active) finish(active.cancelled ? "cancelled" : "error", String(e));
        });
      return { messageId };
    })
    .onNotification(acp.methods.agent.session.cancel, ({ params }) => {
      if (children.has(params.sessionId)) {
        endChildAsks(params.sessionId);
        const ct = childTurns.get(params.sessionId);
        if (ct && server)
          void server
            .request("turn/interrupt", { threadId: params.sessionId, turnId: ct })
            .catch(() => {});
        return;
      }
      if (params.sessionId !== session || !turn || turn.cancelled) return;
      turn.cancelled = true;
      turn.approvals.abort();
      turn.timer = setTimeout(
        () => server?.close(new Error("Codex did not acknowledge cancellation")),
        4000,
      );
      interrupt(turn);
    })
    .onRequest(acp.methods.agent.session.close, ({ params }) => {
      requireSession(params.sessionId);
      closing = true;
      childApprovals.abort();
      finish("cancelled");
      server?.close();
      [server, session] = [undefined, undefined];
      clearCatalog();
      return {};
    });

  return {
    app,
    close: () => {
      closing = true;
      childApprovals.abort();
      server?.close();
      clearCatalog();
    },
  };
}
