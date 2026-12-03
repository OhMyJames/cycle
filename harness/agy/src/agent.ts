import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { isAbsolute } from "node:path";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { assertNoReplayFrom } from "@cycle/harness/adapter";
import { commandPrefixes } from "@cycle/harness/command-permissions";
import { CycleErrorCode, META } from "@cycle/protocol";
import { isDeniedToolCall } from "./deny-read.ts";
import * as Perm from "./permissions.ts";
import { PLAN_USAGE_UPDATE, PlanUsageReader } from "./plan-usage.ts";
import { AgyPlugins } from "./plugins.ts";
import * as Srv from "./server.ts";
import { withSessionPlugins } from "./session-plugins.ts";
import { DEFAULT_AGY_MODE, toV2ConfigOptions } from "./settings.ts";
import * as Tr from "./translate.ts";
import * as V1 from "./v1.ts";

const SUBAGENT_MAX_MS = 10 * 60_000;
const ALWAYS_OPTION_ID = "cycle-allow-session";
const NEVER_REMEMBERED_TOOL = /^mcp_.+_(apply_edits|run_checks)$/;
const TURN_ACTIVITY = new Set(
  "agent_message_chunk agent_thought_chunk tool_call tool_call_update plan".split(" "),
);
const TERMINAL_STATUS = new Set(["completed", "failed", "cancelled"]);

const newTurn = (autonomous: boolean) => ({
  inFlight: 0,
  autonomous,
  activeRequests: 0,
  cancelled: false,
  cancelTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  idleTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  assistantMessageId: randomUUID(),
  openTools: new Set<string>(),
  approvals: new AbortController(),
  subagents: new Map<string, { since: number; title: string }>(),
  subagentTicker: undefined as ReturnType<typeof setInterval> | undefined,
});
type ActiveTurn = ReturnType<typeof newTurn>;
type LaunchSpec = {
  cwd: string;
  mcpServers: unknown[];
  additionalDirectories?: string[];
  meta?: unknown;
};
type CallRecord = {
  name?: string | undefined;
  input?: unknown;
  status?: string | undefined;
  denied: boolean;
};

const curOpt = (opts: readonly V1.V1ConfigOption[], id: string) =>
  opts.find((o) => o.id === id || o.category === id);

const makeSession = (
  id: string,
  owner: acp.AgentContext,
  v1Opts: V1.V1ConfigOption[],
  availableModels: V1.V1ModelInfo[],
  toolPermission: Perm.ToolPermission,
  launch: LaunchSpec,
) => ({
  id,
  owner,
  turn: undefined as ActiveTurn | undefined,
  availableModels,
  v1ConfigOptions: v1Opts,
  lastCommandsJson: undefined as string | undefined,
  defaultModel: curOpt(v1Opts, "model")?.currentValue,
  defaultEffort: curOpt(v1Opts, "thought_level")?.currentValue,
  requestedModel: undefined as string | undefined,
  requestedEffort: undefined as string | undefined,
  toolPermission,
  pendingToolPermission: undefined as Perm.ToolPermission | undefined,
  rebuilding: undefined as Promise<void> | undefined,
  launch,
  configInFlight: 0,
  stepsPlans: new Tr.StepsPlans(),
  calls: new Map<string, CallRecord>(),
  allowedTools: new Set<string>(),
  allowedPrefixes: new Set<string>(),
});
type SessionState = ReturnType<typeof makeSession>;

const formatElapsed = (ms: number): string => {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
};

const startInDefaultMode = async (
  conn: Srv.AgyTransport,
  sessionId: string,
  opts: V1.V1ConfigOption[],
) => {
  const mode = curOpt(opts, "mode");
  if (
    !mode ||
    mode.currentValue === DEFAULT_AGY_MODE ||
    !(mode.options ?? []).some((o) => o.value === DEFAULT_AGY_MODE)
  )
    return opts;
  try {
    const body = { sessionId, configId: mode.id, value: DEFAULT_AGY_MODE };
    const r = await conn.request<{ configOptions?: V1.V1ConfigOption[] }>(
      "session/set_config_option",
      body,
    );
    return Array.isArray(r?.configOptions)
      ? r.configOptions
      : opts.map((o) => (o === mode ? { ...o, currentValue: DEFAULT_AGY_MODE } : o));
  } catch {
    return opts;
  }
};

const toReqErr = (e: unknown): acp.RequestError => {
  if (e instanceof acp.RequestError) return e;
  if (e instanceof Srv.AgyRpcError) {
    const msg =
      e.code === -32000
        ? "Authentication required. Run `cycle login agy` on the daemon's machine."
        : e.message;
    return new acp.RequestError(e.code, msg, e.data);
  }
  return new acp.RequestError(
    -32603,
    e instanceof Error ? e.message : "Unexpected agy adapter error",
  );
};

const isMissingSessionErr = (e: unknown): boolean =>
  e instanceof Srv.AgyRpcError &&
  (e.code === -32002 ||
    (e.code === -32603 &&
      /failed to read session|session not found|not found|no such/i.test(e.message)));

const systemPromptMeta = (
  sp: acp.NewSessionRequest["systemPrompt"],
): Record<string, unknown> | undefined => {
  if (sp == null) return undefined;
  if (sp.mode === "override")
    throw new acp.RequestError(-32602, "agy only supports systemPrompt in append mode");
  if (sp.mode !== "append" || !Array.isArray(sp.content))
    throw new acp.RequestError(-32602, "Invalid systemPrompt");
  const append = (sp.content as Array<{ type?: string; text?: string }>)
    .flatMap((b) => (b.type === "text" && typeof b.text === "string" ? [b.text] : []))
    .join("\n");
  return { antigravity: { systemPrompt: { append } } };
};

const launchBody = (l: LaunchSpec) => ({
  cwd: l.cwd,
  mcpServers: l.mcpServers,
  ...(l.additionalDirectories ? { additionalDirectories: l.additionalDirectories } : {}),
  ...(l.meta !== undefined ? { _meta: l.meta } : {}),
});

export function createAdapter(config: Srv.AdapterConfig) {
  let [transport, initialized] = [
    undefined as Srv.AgyTransport | undefined,
    undefined as Promise<V1.V1InitializeResult> | undefined,
  ];
  let [closing, clientCanElicit] = [false, false];
  const sessions = new Map<string, SessionState>();
  const emitUpdate = (s: SessionState, update: acp.SessionUpdate) => {
    void s.owner
      .notify(acp.methods.client.session.update, { sessionId: s.id, update } as never)
      .catch(() => undefined);
  };
  const emit = (s: SessionState, sessionUpdate: string, rest: Record<string, unknown> = {}) =>
    emitUpdate(s, { sessionUpdate, ...rest } as unknown as acp.SessionUpdate);

  const planUsage = new PlanUsageReader<SessionState>({
    executable: config.agyExecutable,
    env: config.env,
    tell: (windows, s) => emit(s, PLAN_USAGE_UPDATE, { windows, at: Date.now() }),
  });
  const pluginReader = new AgyPlugins({
    executable: () => config.agyExecutable,
    env: config.env,
    cwd: config.env.HOME && isAbsolute(config.env.HOME) ? config.env.HOME : tmpdir(),
  });
  const withPluginServers = async (given: Srv.V1McpServer[]): Promise<Srv.V1McpServer[]> => {
    const extra = await (config.pluginServers?.() ?? pluginReader.stdioServers()).catch(
      (): Srv.V1McpServer[] => [],
    );
    const named = new Set(given.map((s) => s.name));
    return [...given, ...extra.filter((s) => !named.has(s.name))];
  };

  const [cancelTimeoutMs, autonomousIdleMs] = [
    config.cancelTimeoutMs ?? 5_000,
    config.autonomousIdleMs ?? 5_000,
  ];
  const requiresGate = (config.denyRead?.length ?? 0) > 0 && !Srv.isOsDenyReadActive(config);
  const requestedPerm: Perm.ToolPermission = Perm.isToolPermission(config.toolPermission)
    ? config.toolPermission
    : config.skipPermissions === true
      ? "always-proceed"
      : Perm.DEFAULT_TOOL_PERMISSION;
  const autoApproveSafe = requiresGate && requestedPerm === "always-proceed";
  const initialPerm: Perm.ToolPermission = requiresGate ? "strict" : requestedPerm;

  const configOptionsOf = (s: SessionState): acp.SessionConfigOption[] =>
    toV2ConfigOptions(s.v1ConfigOptions, s.availableModels, {
      defaultModel: s.defaultModel,
      requestedModel: s.requestedModel,
      requestedEffort: s.requestedEffort,
      toolPermission: s.pendingToolPermission ?? s.toolPermission,
      ...(requiresGate ? { allowedToolPermissions: ["strict"] as const } : {}),
    });

  const matchesDeny = (
    s: SessionState,
    p: V1.V1ToolCallPayload,
    fallbackName?: string,
  ): boolean => {
    const base = { name: p.name ?? fallbackName, cwd: s.launch.cwd, home: config.env.HOME };
    return (
      Boolean(
        p.locations?.length &&
          isDeniedToolCall({ ...base, locations: p.locations }, config.denyRead),
      ) ||
      (p.rawInput !== undefined &&
        isDeniedToolCall({ ...base, input: p.rawInput }, config.denyRead)) ||
      (p.args !== undefined && isDeniedToolCall({ ...base, input: p.args }, config.denyRead))
    );
  };

  const startingWorker = <T>(level: Perm.ToolPermission, start: () => Promise<T>): Promise<T> => {
    const home = config.env.HOME;
    if (!home || !isAbsolute(home))
      throw new acp.RequestError(-32603, "agy needs an explicit absolute HOME");
    const path = Perm.agySettingsPath(home);
    return Perm.withSettingsLock(path, async () => {
      await Perm.writeManagedSettings(path, { toolPermission: level }).catch((e) => {
        throw new acp.RequestError(
          -32603,
          `Could not set agy's tool permission: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
      return start();
    });
  };

  const liveSubagents = (turn: ActiveTurn): number => {
    const now = Date.now();
    let n = 0;
    for (const sub of turn.subagents.values()) if (now - sub.since <= SUBAGENT_MAX_MS) n++;
    return n;
  };

  const releaseSubagents = (
    s: SessionState,
    turn: ActiveTurn,
    ids: Iterable<string>,
    status: "completed" | "failed" | "cancelled",
  ) => {
    for (const toolCallId of [...ids]) {
      const sub = turn.subagents.get(toolCallId);
      if (!sub) continue;
      turn.subagents.delete(toolCallId);
      if (status !== "failed")
        emit(s, "tool_call_update", { toolCallId, status, title: sub.title });
    }
  };

  const holdsTurn = (t: ActiveTurn) =>
    t.openTools.size > 0 || t.activeRequests > 0 || liveSubagents(t) > 0;
  const stopSubagentTicker = (t: ActiveTurn) => {
    if (t.subagentTicker) clearInterval(t.subagentTicker);
    t.subagentTicker = undefined;
  };

  const scheduleAutonomousIdle = (s: SessionState, turn: ActiveTurn) => {
    if (!turn.autonomous || s.turn !== turn) return;
    clearTimeout(turn.idleTimer);
    turn.idleTimer = undefined;
    if (holdsTurn(turn)) return;
    turn.idleTimer = setTimeout(() => {
      if (s.turn === turn && !holdsTurn(turn))
        finishTurn(s, turn, turn.cancelled ? "cancelled" : "end_turn");
    }, autonomousIdleMs);
    turn.idleTimer.unref?.();
  };

  const syncSubagentTicker = (s: SessionState, turn: ActiveTurn) => {
    const expired = [...turn.subagents]
      .filter(([, sub]) => Date.now() - sub.since > SUBAGENT_MAX_MS)
      .map(([id]) => id);
    releaseSubagents(s, turn, expired, "completed");
    if (liveSubagents(turn) === 0) {
      stopSubagentTicker(turn);
      return scheduleAutonomousIdle(s, turn);
    }
    if (turn.subagentTicker) return;
    turn.subagentTicker = setInterval(() => {
      if (s.turn !== turn) return stopSubagentTicker(turn);
      syncSubagentTicker(s, turn);
      if (!turn.subagentTicker) return;
      const now = Date.now();
      for (const [toolCallId, sub] of turn.subagents)
        emit(s, "tool_call_update", {
          toolCallId,
          status: "in_progress",
          title: `${sub.title} · working ${formatElapsed(now - sub.since)}`,
        });
    }, 5_000);
    turn.subagentTicker.unref?.();
  };

  const ensureAutonomousTurn = (s: SessionState): ActiveTurn => {
    if (s.turn) return s.turn;
    const turn = newTurn(true);
    s.turn = turn;
    emit(s, "state_update", { state: "running" });
    return turn;
  };

  const finishTurn = (
    s: SessionState,
    turn: ActiveTurn,
    stopReason: string,
    error?: { code: number; message: string },
  ) => {
    if (s.turn !== turn) return;
    clearTimeout(turn.cancelTimer);
    clearTimeout(turn.idleTimer);
    [turn.cancelTimer, turn.idleTimer] = [undefined, undefined];
    stopSubagentTicker(turn);
    s.calls.clear();
    releaseSubagents(
      s,
      turn,
      [...turn.subagents.keys()],
      turn.cancelled ? "cancelled" : "completed",
    );
    turn.approvals.abort();
    for (const toolCallId of turn.openTools)
      emit(s, "tool_call_update", { toolCallId, status: "cancelled" });
    turn.openTools.clear();
    s.turn = undefined;
    emit(s, "state_update", { state: "idle", stopReason, ...(error ? { error } : {}) });
    void planUsage.poll(s);
  };

  const handleNotification = (method: string, params: unknown) => {
    if (method !== "session/update") return;
    const note = params as V1.V1UpdateNotification | undefined;
    const s = note?.sessionId && note.update ? sessions.get(note.sessionId) : undefined;
    if (!s || !note) return;
    const u = note.update;

    if (u.sessionUpdate === "available_commands_update") {
      const json = JSON.stringify(u.availableCommands ?? []);
      if (json === s.lastCommandsJson) return;
      s.lastCommandsJson = json;
    } else if (u.sessionUpdate === "config_option_update") {
      const before = JSON.stringify(configOptionsOf(s));
      s.v1ConfigOptions = u.configOptions as V1.V1ConfigOption[];
      const thought = curOpt(s.v1ConfigOptions, "thought_level");
      if (
        s.requestedEffort &&
        s.requestedEffort !== "default" &&
        !(thought?.options ?? []).some((o) => o.value === s.requestedEffort)
      )
        s.requestedEffort = "default";
      const configOptions = configOptionsOf(s);
      if (s.configInFlight === 0 && JSON.stringify(configOptions) !== before)
        emit(s, "config_option_update", { configOptions });
      return;
    } else if (u.sessionUpdate === "current_mode_update") {
      const next = (u as { currentModeId: string }).currentModeId;
      if (s.v1ConfigOptions.length > 0) {
        s.v1ConfigOptions = s.v1ConfigOptions.map((o) =>
          o.id === "mode" || o.category === "mode" ? { ...o, currentValue: next } : o,
        );
        emit(s, "config_option_update", { configOptions: configOptionsOf(s) });
      }
      return;
    }

    if (!s.turn && TURN_ACTIVITY.has(u.sessionUpdate)) ensureAutonomousTurn(s);

    const isTool = u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update";
    if (isTool) {
      const p = u as V1.V1ToolCallPayload;
      const toolId = p.toolCallId;
      if (toolId) {
        const k = s.calls.get(toolId) ?? { denied: false };
        if (p.status === "pending" && k.status === "in_progress") p.status = "in_progress";
        s.calls.set(toolId, {
          name: p.name ?? k.name,
          input: p.rawInput ?? k.input,
          status: p.status ?? k.status,
          denied: k.denied || matchesDeny(s, p, k.name),
        });
      }
      const status = p.status;
      const done = status !== undefined && TERMINAL_STATUS.has(status);
      if (s.turn && toolId) {
        const turn = s.turn;
        const name = s.calls.get(toolId)?.name;
        if (name === "invoke_subagent" && !turn.subagents.has(toolId)) {
          if (status !== "failed" && status !== "cancelled") {
            const role = (p.rawInput as { Role?: unknown } | undefined)?.Role;
            const title = p.title ?? (typeof role === "string" && role ? role : "Sub-agent");
            turn.subagents.set(toolId, { since: Date.now(), title });
            syncSubagentTicker(s, turn);
          }
        } else if (turn.subagents.has(toolId) && (status === "failed" || status === "cancelled")) {
          releaseSubagents(s, turn, [toolId], "failed");
          syncSubagentTicker(s, turn);
        } else if (
          name === "manage_task" &&
          status === "completed" &&
          turn.subagents.size > 0 &&
          /status/i.test(JSON.stringify(s.calls.get(toolId)?.input ?? ""))
        ) {
          releaseSubagents(s, turn, [...turn.subagents.keys()], "completed");
          syncSubagentTicker(s, turn);
        }
      }
      if (toolId && done) s.calls.delete(toolId);
      if (s.turn) {
        if (u.sessionUpdate === "tool_call" || done) s.turn.assistantMessageId = randomUUID();
        if (toolId) {
          if (done) s.turn.openTools.delete(toolId);
          else s.turn.openTools.add(toolId);
        }
      }
    }

    const [msgId, planId] = [s.turn?.assistantMessageId ?? randomUUID(), `${s.id}-plan`];
    const translated = Tr.translateSimpleUpdate(u, msgId, planId, (kind) =>
      process.stderr.write(`[harness/agy] ignored unknown v1 sessionUpdate: ${kind}\n`),
    );
    const shownTitle = (translated as { title?: unknown } | undefined)?.title;
    const working = (u as { toolCallId?: string }).toolCallId;
    const sub = working ? s.turn?.subagents.get(working) : undefined;
    if (sub && typeof shownTitle === "string" && shownTitle) sub.title = shownTitle;
    const steps = isTool ? s.stepsPlans.see(u as V1.V1ToolCallPayload, planId) : undefined;
    if (translated)
      emitUpdate(
        s,
        steps?.plan ? ({ ...translated, kind: "think" } as acp.SessionUpdate) : translated,
      );
    if (steps?.update) emitUpdate(s, steps.update);
    if (s.turn?.autonomous && TURN_ACTIVITY.has(u.sessionUpdate)) scheduleAutonomousIdle(s, s.turn);
  };

  const permissionRule = (s: SessionState, req: V1.V1PermissionRequest) => {
    const known = s.calls.get(req.toolCall.toolCallId);
    const name = req.toolCall.name ?? known?.name;
    if (!name) return undefined;
    if (name.startsWith("mcp_"))
      return NEVER_REMEMBERED_TOOL.test(name)
        ? undefined
        : { tools: [name], prefixes: [] as string[] };
    if (name !== "run_command") return undefined;
    const cmd = ((req.toolCall.rawInput ?? known?.input) as { CommandLine?: unknown } | undefined)
      ?.CommandLine;
    const prefixes = typeof cmd === "string" ? commandPrefixes(cmd) : undefined;
    return prefixes ? { tools: [] as string[], prefixes } : undefined;
  };

  const withActiveReq = async <T>(
    s: SessionState,
    turn: ActiveTurn,
    work: () => Promise<T>,
  ): Promise<T> => {
    turn.activeRequests += 1;
    clearTimeout(turn.idleTimer);
    turn.idleTimer = undefined;
    try {
      return await work();
    } finally {
      turn.activeRequests = Math.max(0, turn.activeRequests - 1);
      if (turn.autonomous) scheduleAutonomousIdle(s, turn);
    }
  };

  const handleRequest = async (method: string, params: unknown): Promise<unknown> => {
    if (method === "session/request_permission") {
      const req = params as V1.V1PermissionRequest;
      const s = sessions.get(req.sessionId);
      if (!s) return { outcome: { outcome: "cancelled" } };
      const turn = ensureAutonomousTurn(s);
      const signal = turn.approvals.signal;
      if (signal.aborted) return { outcome: { outcome: "cancelled" } };
      const settle = <T>(v: T): T => {
        if (turn.autonomous) scheduleAutonomousIdle(s, turn);
        return v;
      };
      const selOut = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });
      const known = s.calls.get(req.toolCall.toolCallId);
      if (known?.denied || matchesDeny(s, req.toolCall, known?.name)) {
        const rej =
          req.options.find((o) => o.kind === "reject_once") ??
          req.options.find((o) => o.kind === "reject_always");
        return settle(rej ? selOut(rej.optionId) : { outcome: { outcome: "cancelled" } });
      }
      const allowOnce = req.options.find((o) => o.kind === "allow_once");
      if (autoApproveSafe && allowOnce) return settle(selOut(allowOnce.optionId));
      const rule = permissionRule(s, req);
      if (
        allowOnce &&
        rule?.tools.every((t) => s.allowedTools.has(t)) &&
        rule.prefixes.every((p) => s.allowedPrefixes.has(p))
      )
        return settle(selOut(allowOnce.optionId));
      const canRemember = Boolean(
        allowOnce && rule && !req.options.some((o) => o.kind === "allow_always"),
      );
      const options = canRemember
        ? [
            ...req.options,
            {
              optionId: ALWAYS_OPTION_ID,
              name: "Always allow in this session",
              kind: "allow_always",
            },
          ]
        : req.options;
      return withActiveReq(s, turn, async () => {
        const { sessionUpdate: _u, ...toolCall } = Tr.toV2ToolCallUpdate(
          req.toolCall,
          false,
        ) as Record<string, unknown>;
        const title = req.toolCall.title ?? req.toolCall.name ?? "Permission required";
        const answer = await s.owner
          .request(
            acp.methods.client.session.requestPermission,
            { sessionId: s.id, title, subject: { type: "tool_call", toolCall }, options } as never,
            { cancellationSignal: signal, stopWaitingOnCancel: true },
          )
          .catch(() => undefined);
        if (signal.aborted || !answer) return { outcome: { outcome: "cancelled" } };
        const picked = (answer as { outcome?: { outcome?: string; optionId?: string } }).outcome;
        if (
          canRemember &&
          rule &&
          allowOnce &&
          picked?.outcome === "selected" &&
          picked.optionId === ALWAYS_OPTION_ID
        ) {
          for (const t of rule.tools) s.allowedTools.add(t);
          for (const p of rule.prefixes) s.allowedPrefixes.add(p);
          return selOut(allowOnce.optionId);
        }
        return answer;
      });
    }

    if (method === "elicitation/create") {
      const req = params as V1.V1ElicitationRequest;
      const s = sessions.get(req.sessionId);
      if (!s || !clientCanElicit) return { action: "cancel" };
      const turn = ensureAutonomousTurn(s);
      const signal = turn.approvals.signal;
      if (signal.aborted) return { action: "cancel" };
      return withActiveReq(s, turn, async () => {
        const res = (await s.owner
          .request(
            acp.methods.client.elicitation.create,
            { ...req, sessionId: s.id, mode: req.mode ?? "form" } as never,
            { cancellationSignal: signal, stopWaitingOnCancel: true },
          )
          .catch(() => undefined)) as
          | {
              action?: "accept" | "decline" | "cancel";
              content?: Record<string, unknown> | null;
              _meta?: Record<string, unknown>;
            }
          | undefined;
        if (
          signal.aborted ||
          !res ||
          typeof res !== "object" ||
          res._meta?.[META.noClient] === true
        )
          return { action: "cancel" };
        const action = res.action ?? "cancel";
        return action === "accept" && res.content !== undefined
          ? { action, content: res.content }
          : { action };
      });
    }

    throw new Srv.AgyRpcError(-32601, `Unsupported client request from agy: ${method}`);
  };

  const ensureTransport = async (): Promise<{
    conn: Srv.AgyTransport;
    info: V1.V1InitializeResult;
  }> => {
    if (!transport || transport.closed) {
      const handlers = {
        onNotification: handleNotification,
        onRequest: handleRequest,
        onExit: (error: Error) => {
          [transport, initialized] = [undefined, undefined];
          for (const s of sessions.values())
            if (s.turn)
              finishTurn(s, s.turn, "error", {
                code: CycleErrorCode.AgentExited,
                message: error.message,
              });
          if (!closing) config.onServerExit?.();
        },
      };
      transport = config.connect ? config.connect(handlers) : new Srv.AgyProcess(config, handlers);
      initialized = undefined;
    }
    if (!initialized) {
      const conn = transport;
      const clientCapabilities = {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        ...(clientCanElicit ? { elicitation: { form: {} } } : {}),
      };
      initialized = conn
        .request<V1.V1InitializeResult>("initialize", {
          protocolVersion: 1,
          clientCapabilities,
          clientInfo: { name: "cycle", version: "1" },
        })
        .catch((e) => {
          initialized = undefined;
          throw e;
        })
        .then((res) => {
          const v = res.agentInfo?.version;
          if (!v || !V1.isVersionSupported(v, V1.AGY_MIN_VERSION)) {
            conn.close(
              new Error(`agy version ${v ?? "unknown"} is below minimum ${V1.AGY_MIN_VERSION}`),
            );
            throw new acp.RequestError(
              CycleErrorCode.AgentUnavailable,
              `agy version ${v ?? "unknown"} is below the required minimum ${V1.AGY_MIN_VERSION}`,
            );
          }
          return res;
        });
    }
    return { conn: transport, info: await initialized };
  };

  const connected = () =>
    ensureTransport().catch((e) => {
      throw toReqErr(e);
    });

  const rebuild = async (s: SessionState, level: Perm.ToolPermission): Promise<void> => {
    const { conn } = await connected();
    const before = s.v1ConfigOptions;
    const resume = (at: Perm.ToolPermission) =>
      startingWorker(at, () =>
        conn.request<V1.V1ResumeResponse>("session/resume", {
          sessionId: s.id,
          ...launchBody(s.launch),
        }),
      );
    const adopt = async (res: V1.V1ResumeResponse) => {
      s.v1ConfigOptions = res.configOptions ?? s.v1ConfigOptions;
      if (res.models?.availableModels) s.availableModels = res.models.availableModels;
      for (const id of ["mode", "model", "thought_level"]) {
        const wanted = curOpt(before, id)?.currentValue;
        const now = curOpt(s.v1ConfigOptions, id);
        if (
          !wanted ||
          !now ||
          now.currentValue === wanted ||
          !(now.options ?? []).some((o) => o.value === wanted)
        )
          continue;
        try {
          const r = await conn.request<{ configOptions?: V1.V1ConfigOption[] }>(
            "session/set_config_option",
            {
              sessionId: s.id,
              configId: now.id,
              value: wanted,
            },
          );
          if (Array.isArray(r?.configOptions)) s.v1ConfigOptions = r.configOptions;
        } catch {}
      }
    };
    await conn.request("session/close", { sessionId: s.id }).catch(() => undefined);
    try {
      await adopt(await resume(level));
      s.toolPermission = level;
    } catch (error) {
      await resume(s.toolPermission)
        .then(adopt)
        .catch(() => undefined);
      s.pendingToolPermission = undefined;
      emit(s, "config_option_update", { configOptions: configOptionsOf(s) });
      throw toReqErr(error);
    }
  };

  const rebuildWorker = (s: SessionState, level: Perm.ToolPermission): Promise<void> => {
    const task = (async () => {
      await s.rebuilding?.catch(() => undefined);
      if (level !== s.toolPermission) await rebuild(s, level);
    })();
    const tracked = task
      .catch(() => undefined)
      .finally(() => {
        if (s.rebuilding === tracked) s.rebuilding = undefined;
      });
    s.rebuilding = tracked;
    return task;
  };

  const prepareLaunch = async <
    T extends {
      cwd: string;
      additionalDirectories?: string[] | null;
      mcpServers?: acp.NewSessionRequest["mcpServers"];
      systemPrompt?: acp.NewSessionRequest["systemPrompt"];
      _meta?: unknown;
    },
  >(
    asked: T,
  ) => {
    let params: T;
    try {
      params = withSessionPlugins(asked, config.env.HOME ?? tmpdir());
    } catch (e) {
      throw new acp.RequestError(-32602, e instanceof Error ? e.message : String(e));
    }
    const meta = systemPromptMeta(params.systemPrompt);
    const pluginServers = withPluginServers(Srv.translateMcpServers(params.mcpServers));
    const { conn } = await connected();
    const launch: LaunchSpec = {
      cwd: params.cwd,
      mcpServers: await pluginServers,
      ...(params.additionalDirectories?.length
        ? { additionalDirectories: params.additionalDirectories }
        : {}),
      ...(meta !== undefined ? { meta } : {}),
    };
    return { params, conn, launch };
  };

  const tierOf = (raw: { _meta?: unknown }): string | undefined => {
    const t = (raw._meta as { antigravity?: { tier?: unknown } } | undefined)?.antigravity?.tier;
    return typeof t === "string" && t.trim() ? t.trim() : undefined;
  };

  const app = acp
    .agent({ name: "cycle-agy-adapter" })
    .onRequest(acp.methods.agent.initialize, async ({ params }) => {
      clientCanElicit =
        (params as { capabilities?: { elicitation?: { form?: unknown } } })?.capabilities
          ?.elicitation?.form != null;
      const { info } = await connected();
      const caps = info.agentCapabilities;
      return {
        protocolVersion: 2,
        info: {
          name: info.agentInfo?.name ?? "Antigravity ACP Server",
          version: info.agentInfo?.version ?? "0.0.0",
        },
        capabilities: {
          session: {
            prompt: V1.AGY_PROMPT_CAPABILITIES,
            mcp: { ...(caps?.mcpCapabilities?.http ? { http: {} } : {}), stdio: {} },
            ...(caps?.sessionCapabilities?.additionalDirectories
              ? { additionalDirectories: {} }
              : {}),
            systemPrompt: {},
          },
        },
      };
    })
    .onRequest(acp.methods.agent.session.new, async ({ params: asked, client }) => {
      const { conn, launch } = await prepareLaunch(asked);
      const created = await startingWorker(initialPerm, () =>
        conn.request<V1.V1SessionResponse>("session/new", launchBody(launch)),
      ).catch((e) => {
        throw toReqErr(e);
      });
      const v1Opts = await startInDefaultMode(conn, created.sessionId, created.configOptions ?? []);
      const s = makeSession(
        created.sessionId,
        client,
        v1Opts,
        created.models?.availableModels ?? [],
        initialPerm,
        launch,
      );
      sessions.set(s.id, s);
      const tier = tierOf(created);
      return {
        sessionId: s.id,
        configOptions: configOptionsOf(s),
        ...(tier ? { _meta: { antigravity: { tier } } } : {}),
      } as never;
    })
    .onRequest(acp.methods.agent.session.resume, async ({ params: asked, client }) => {
      assertNoReplayFrom(asked.replayFrom);
      const { params, conn, launch } = await prepareLaunch(asked);
      const hadTurn =
        (params._meta as Record<string, unknown> | undefined)?.[META.hadTurn] === true;
      let [res, resolvedId] = [undefined as unknown as V1.V1ResumeResponse, params.sessionId];
      try {
        res = await startingWorker(initialPerm, () =>
          conn.request<V1.V1ResumeResponse>("session/resume", {
            sessionId: params.sessionId,
            ...launchBody(launch),
          }),
        );
        if (typeof res.sessionId === "string" && res.sessionId.trim()) resolvedId = res.sessionId;
      } catch (e) {
        if (hadTurn || !isMissingSessionErr(e)) throw toReqErr(e);
        const created = await startingWorker(initialPerm, () =>
          conn.request<V1.V1SessionResponse>("session/new", launchBody(launch)),
        ).catch((err) => {
          throw toReqErr(err);
        });
        const configOptions = await startInDefaultMode(
          conn,
          created.sessionId,
          created.configOptions ?? [],
        );
        [res, resolvedId] = [{ ...created, configOptions }, created.sessionId];
      }
      const s = makeSession(
        resolvedId,
        client,
        res.configOptions ?? [],
        res.models?.availableModels ?? [],
        initialPerm,
        launch,
      );
      sessions.set(s.id, s);
      await client.notify(acp.methods.client.session.update, {
        sessionId: s.id,
        update: { sessionUpdate: "state_update", state: "idle" } as acp.SessionUpdate,
      });
      const tier = tierOf(res);
      const meta: Record<string, unknown> = {
        ...(resolvedId !== params.sessionId ? { [META.agentSessionId]: resolvedId } : {}),
        ...(tier ? { antigravity: { tier } } : {}),
      };
      return {
        configOptions: configOptionsOf(s),
        ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
      } as never;
    })
    .onRequest(acp.methods.agent.session.setConfigOption, async ({ params }) => {
      const s = sessions.get(params.sessionId);
      if (!s) throw new acp.RequestError(-32002, `Unknown session: ${params.sessionId}`);
      if (params.type !== "id" || typeof params.value !== "string")
        throw new acp.RequestError(-32602, "Expected a string option ID");
      await s.rebuilding;
      const { conn } = await connected();
      s.configInFlight += 1;
      const before = JSON.stringify(configOptionsOf(s));
      try {
        const applyV1 = async (configId: string, value: string) => {
          if (curOpt(s.v1ConfigOptions, configId)?.currentValue === value) return;
          const r = await conn
            .request<{ configOptions?: V1.V1ConfigOption[] }>("session/set_config_option", {
              sessionId: s.id,
              configId,
              value,
            })
            .catch((e) => {
              throw toReqErr(e);
            });
          if (Array.isArray(r?.configOptions)) s.v1ConfigOptions = r.configOptions;
        };
        if (params.configId === "mode") await applyV1("mode", params.value);
        else if (params.configId === "toolPermission") {
          if (!Perm.isToolPermission(params.value))
            throw new acp.RequestError(-32602, `Unknown tool permission: ${params.value}`);
          if (requiresGate && params.value !== "strict")
            throw new acp.RequestError(
              -32602,
              "Protected files require strict tool approval when OS sandbox deny is unavailable",
            );
          if (s.turn)
            s.pendingToolPermission = params.value === s.toolPermission ? undefined : params.value;
          else if (params.value !== s.toolPermission) await rebuildWorker(s, params.value);
        } else if (params.configId === "model") {
          if (params.value === "default") {
            s.requestedModel = "default";
            if (
              s.defaultModel &&
              curOpt(s.v1ConfigOptions, "model")?.currentValue !== s.defaultModel
            )
              await applyV1("model", s.defaultModel);
          } else {
            await applyV1("model", params.value);
            s.requestedModel = params.value;
          }
          const thought = curOpt(s.v1ConfigOptions, "thought_level");
          if (s.requestedEffort && s.requestedEffort !== "default") {
            if (!(thought?.options ?? []).some((o) => o.value === s.requestedEffort))
              s.requestedEffort = "default";
            else if (thought?.currentValue !== s.requestedEffort)
              await applyV1("thought_level", s.requestedEffort).catch(() => {
                s.requestedEffort = "default";
              });
          }
        } else if (params.configId === "effort") {
          const thought = curOpt(s.v1ConfigOptions, "thought_level");
          if (params.value === "default") {
            s.requestedEffort = "default";
            if (
              thought &&
              s.defaultEffort &&
              thought.currentValue !== s.defaultEffort &&
              (thought.options ?? []).some((o) => o.value === s.defaultEffort)
            )
              await applyV1("thought_level", s.defaultEffort).catch(() => undefined);
          } else {
            if (!thought || !(thought.options ?? []).length)
              throw new acp.RequestError(-32602, "Current model does not support effort levels");
            await applyV1("thought_level", params.value);
            s.requestedEffort = params.value;
          }
        } else if (curOpt(s.v1ConfigOptions, params.configId))
          await applyV1(params.configId, params.value);
        else throw new acp.RequestError(-32602, `Unknown agy setting: ${params.configId}`);
      } finally {
        s.configInFlight -= 1;
      }
      const configOptions = configOptionsOf(s);
      if (JSON.stringify(configOptions) !== before)
        emit(s, "config_option_update", { configOptions });
      return { configOptions } as never;
    })
    .onRequest(acp.methods.agent.session.prompt, async ({ params }) => {
      const s = sessions.get(params.sessionId);
      if (!s) throw new acp.RequestError(-32002, `Unknown session: ${params.sessionId}`);
      Tr.validatePromptBlocks(params.prompt);
      await s.rebuilding;
      const { conn } = await connected();
      const [messageId, blocks] = [randomUUID(), params.prompt];
      const steer =
        (params._meta as Record<string, unknown> | null | undefined)?.[META.steer] === true;
      let turn = s.turn;
      if (steer) {
        if (!turn || turn.inFlight === 0)
          throw new acp.RequestError(-32600, "No turn is running to steer");
        turn.assistantMessageId = randomUUID();
        emit(s, "user_message", { messageId, content: blocks });
      } else {
        if (turn) throw new acp.RequestError(-32600, "A turn is already running");
        if (s.pendingToolPermission !== undefined) {
          const pending = s.pendingToolPermission;
          s.pendingToolPermission = undefined;
          await rebuildWorker(s, pending);
        }
        if (s.turn) throw new acp.RequestError(-32600, "A turn is already running");
        turn = newTurn(false);
        s.turn = turn;
        emit(s, "user_message", { messageId, content: blocks });
        emit(s, "state_update", { state: "running" });
      }
      turn.inFlight += 1;
      const activeTurn = turn;
      void (async () => {
        try {
          const res = await conn.request<V1.V1PromptResult>(
            "session/prompt",
            { sessionId: s.id, prompt: blocks },
            0,
          );
          if (s.turn !== activeTurn) return;
          activeTurn.inFlight = Math.max(0, activeTurn.inFlight - 1);
          if (activeTurn.inFlight === 0)
            finishTurn(
              s,
              activeTurn,
              activeTurn.cancelled ? "cancelled" : (res?.stopReason ?? "end_turn"),
            );
        } catch (error) {
          if (s.turn !== activeTurn) return;
          activeTurn.inFlight = Math.max(0, activeTurn.inFlight - 1);
          if (activeTurn.inFlight === 0) {
            const rpc = toReqErr(error);
            finishTurn(s, activeTurn, activeTurn.cancelled ? "cancelled" : "error", {
              code: rpc.code,
              message: rpc.message,
            });
          }
        }
      })();
      return { messageId } as never;
    })
    .onNotification(acp.methods.agent.session.cancel, ({ params }) => {
      const s = sessions.get(params.sessionId);
      const turn = s?.turn;
      if (!s || !turn) return;
      turn.cancelled = true;
      turn.approvals.abort();
      transport?.notify("session/cancel", { sessionId: s.id });
      if (!turn.cancelTimer) {
        turn.cancelTimer = setTimeout(() => finishTurn(s, turn, "cancelled"), cancelTimeoutMs);
        turn.cancelTimer.unref?.();
      }
    })
    .onRequest(acp.methods.agent.session.close, async ({ params }) => {
      const s = sessions.get(params.sessionId);
      if (!s) return {} as never;
      if (s.turn) finishTurn(s, s.turn, "cancelled");
      sessions.delete(s.id);
      if (transport && !transport.closed)
        await transport.request("session/close", { sessionId: s.id }).catch(() => undefined);
      return {} as never;
    });

  return {
    app,
    close: () => {
      closing = true;
      transport?.close();
      sessions.clear();
    },
  };
}
